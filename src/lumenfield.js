import {randomUUID} from 'node:crypto';

import {DEFAULT_TENANT, measureYear} from './contracts.js';
import {OPEN_GAP} from './outreach.js';

const MEASURE_PRIORITY = ['EED', 'BCS-E', 'CBP'];
const NANP_PHONE = /^[2-9]\d{2}[2-9]\d{6}$/;
const CAMPAIGN_CODE = /^RMD-[A-Z]$/;
const SQL_BATCH_SIZE = 500;

export function parseLumenfieldCampaigns(setting) {
  if (typeof setting !== 'string') return null;
  let configured;
  try {
    configured = JSON.parse(setting);
  } catch {
    return null;
  }
  if (!configured || typeof configured !== 'object' || Object.keys(configured).length !== MEASURE_PRIORITY.length) {
    return null;
  }
  const codes = MEASURE_PRIORITY.map(measure => configured[measure]);
  if (!codes.every(code => typeof code === 'string' && CAMPAIGN_CODE.test(code)) || new Set(codes).size !== codes.length) {
    return null;
  }
  return Object.fromEntries(MEASURE_PRIORITY.map((measure, priority) => [measure, codes[priority]]));
}

function* batches(rows) {
  for (let offset = 0; offset < rows.length; offset += SQL_BATCH_SIZE) {
    yield rows.slice(offset, offset + SQL_BATCH_SIZE);
  }
}

async function selectRecipients(db, year) {
  const gaps = await db.all([
    'SELECT m.member_id, m.phone, m.preferred_language, m.contact_prefs, g.measure',
    'FROM care_gaps AS g JOIN members AS m ON m.tenant_id = g.tenant_id AND m.member_id = g.member_id',
    "WHERE g.tenant_id = ? AND g.measure_year = ? AND m.enrollment_status <> 'deceased'",
    'AND m.phone IS NOT NULL',
    'AND g.measure IN (?, ?, ?) AND ' + OPEN_GAP,
    'ORDER BY m.member_id, g.measure'
  ].join('\n'), [DEFAULT_TENANT, year, ...MEASURE_PRIORITY]);

  const recipients = new Map();
  const invalidNumbers = new Set();
  for (const row of gaps) {
    const {member_id: memberId, phone, preferred_language: language, contact_prefs: storedPrefs, measure} = row;
    const prefs = typeof storedPrefs === 'string' ? JSON.parse(storedPrefs) : storedPrefs;
    if (prefs?.do_not_contact !== false) continue;
    if (!NANP_PHONE.test(phone)) {
      invalidNumbers.add(memberId);
      continue;
    }

    const priority = MEASURE_PRIORITY.indexOf(measure);
    const previous = recipients.get(memberId);
    if (!previous || priority < previous.priority) {
      recipients.set(memberId, {phone: '+1' + phone, language: /^es(?:[-_]|$)/i.test(language) ? 'es' : 'en', measure, priority});
    }
  }
  return {recipients, invalidNumbers: [...invalidNumbers]};
}

async function exportAliases(db, memberIds) {
  const byMember = new Map();
  for (const group of batches(memberIds)) {
    const placeholders = group.map(() => '?').join(', ');
    const aliases = await db.all([
      'SELECT a.member_id, a.source, a.source_member_id, x.export_id, x.issued_at',
      'FROM member_aliases AS a LEFT JOIN lumenfield_sms_aliases AS x',
      'ON x.tenant_id = a.tenant_id AND x.source = a.source AND x.source_member_id = a.source_member_id',
      `WHERE a.tenant_id = ? AND a.member_id IN (${placeholders})`,
      'ORDER BY x.issued_at, x.export_id'
    ].join('\n'), [DEFAULT_TENANT, ...group]);
    for (const alias of aliases) {
      if (!byMember.has(alias.member_id)) byMember.set(alias.member_id, []);
      byMember.get(alias.member_id).push(alias);
    }
  }
  return byMember;
}

async function assignExportIds(db, recipients) {
  const aliasesByMember = await exportAliases(db, [...recipients.keys()]);
  const issuedAt = new Date().toISOString();
  const inserts = [];
  const rows = new Map();
  for (const [memberId, recipient] of recipients) {
    const aliases = aliasesByMember.get(memberId);
    if (!aliases?.length) continue;

    // Source aliases follow a member during a consolidation. Keep the earliest issued ID.
    const previous = aliases.find(alias => alias.export_id);
    const exportId = previous?.export_id ?? randomUUID();
    const firstIssuedAt = previous?.issued_at ?? issuedAt;
    for (const alias of aliases) {
      if (alias.export_id === exportId) continue;
      const key = [DEFAULT_TENANT, alias.source, alias.source_member_id];
      if (alias.export_id) {
        await db.run('UPDATE lumenfield_sms_aliases SET export_id = ?, issued_at = ? ' +
          'WHERE tenant_id = ? AND source = ? AND source_member_id = ?', [exportId, firstIssuedAt, ...key]);
      } else {
        inserts.push([...key, exportId, firstIssuedAt]);
      }
    }
    if (!rows.has(exportId)) rows.set(exportId, recipient);
  }

  for (const group of batches(inserts)) {
    const values = group.map(() => '(?, ?, ?, ?, ?)').join(', ');
    await db.run('INSERT INTO lumenfield_sms_aliases (tenant_id, source, source_member_id, export_id, issued_at) ' +
      'VALUES ' + values, group.flat());
  }
  return rows;
}

async function recordInvalidNumbers(db, memberIds) {
  await db.run('DELETE FROM lumenfield_sms_quarantine WHERE tenant_id = ?', [DEFAULT_TENANT]);
  for (const group of batches(memberIds)) {
    const values = group.map(() => '(?, ?, ?)').join(', ');
    await db.run('INSERT INTO lumenfield_sms_quarantine (tenant_id, member_id, reason) VALUES ' + values,
      group.flatMap(memberId => [DEFAULT_TENANT, memberId, 'invalid_phone']));
  }
}

export async function lumenfieldSmsCsv(database, year, campaigns) {
  measureYear(year);
  return database.transaction(async db => {
    const {recipients, invalidNumbers} = await selectRecipients(db, year);
    const rows = await assignExportIds(db, recipients);
    await recordInvalidNumbers(db, invalidNumbers);

    const lines = ['export_id,phone,campaign_code,language_code'];
    for (const exportId of [...rows.keys()].sort()) {
      const {phone, measure, language} = rows.get(exportId);
      lines.push(`${exportId},${phone},${campaigns[measure]},${language}`);
    }
    return lines.join('\r\n') + '\r\n';
  }, {tenantId: DEFAULT_TENANT});
}
