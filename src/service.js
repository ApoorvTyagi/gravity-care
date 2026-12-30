import {createHash, randomUUID} from 'node:crypto';

import {DEFAULT_TENANT, InputIssue, parsePage, parseRow, utc, validateSource} from './contracts.js';
import {callQueue, OPEN_GAP} from './outreach.js';

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

function digest(value) {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

const id = () => randomUUID().replaceAll('-', '');
const now = () => utc(new Date().toISOString());
const decode = text => typeof text === 'string' ? JSON.parse(text) : text;

function wins(incoming, existing) {
  if (!existing) return true;
  for (const [index, value] of incoming.entries()) {
    if (value !== existing[index]) return value > existing[index];
  }
  return false;
}

export class NotFound extends Error {}

export class Gravity {
  constructor(database, enrollmentSource = 'enrollment', tenantId = DEFAULT_TENANT) {
    this.database = database;
    this.enrollmentSource = validateSource(enrollmentSource);
    this.tenantId = validateSource(tenantId);
  }

  ingest(input) {
    const page = parsePage(input);
    const pageVersion = digest(page.rows);
    return this.database.transaction(async db => {
      const previous = await db.one(
        'SELECT batch_id FROM import_batches WHERE tenant_id = ? AND source = ? AND feed = ? AND page_digest = ?',
        [this.tenantId, page.source, page.feed, pageVersion]
      );
      if (previous) return {...await this.receiptFrom(db, previous.batch_id), page_replayed: true};

      const batchId = id();
      const counts = {received: page.rows.length, accepted: 0, duplicates: 0, quarantined: 0};
      await db.run(
        'INSERT INTO import_batches (tenant_id, batch_id, source, feed, page_digest, created_at, summary) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?)',
        [this.tenantId, batchId, page.source, page.feed, pageVersion, now(), JSON.stringify(counts)]
      );
      for (const [index, row] of page.rows.entries()) {
        const result = await this.applyRow(db, page.source, page.feed, row);
        counts[result.outcome]++;
        if (result.reason) {
          await db.run(
            'INSERT INTO quarantine (tenant_id, quarantine_id, batch_id, line_number, payload, reason) ' +
              'VALUES (?, ?, ?, ?, ?, ?)',
            [this.tenantId, id(), batchId, index + 1, JSON.stringify(row), result.reason]
          );
        }
      }
      await db.run('UPDATE import_batches SET summary = ? WHERE tenant_id = ? AND batch_id = ?', [
        JSON.stringify(counts), this.tenantId, batchId
      ]);
      return {...await this.receiptFrom(db, batchId), page_replayed: false};
    }, {tenantId: this.tenantId});
  }

  receipt(batchId) {
    return this.database.transaction(db => this.receiptFrom(db, batchId));
  }

  async receiptFrom(db, batchId) {
    const batch = await db.one(
      'SELECT batch_id, source, feed, created_at, summary FROM import_batches WHERE tenant_id = ? AND batch_id = ?',
      [this.tenantId, batchId]
    );
    if (!batch) throw new NotFound('Import receipt was not found');
    const {summary, ...metadata} = batch;
    const quarantine = await db.all(
      'SELECT quarantine_id, line_number, reason, attempts, resolved_at FROM quarantine ' +
        'WHERE tenant_id = ? AND batch_id = ? ORDER BY line_number',
      [this.tenantId, batchId]
    );
    return {
      ...metadata,
      counts: decode(summary),
      quarantine: quarantine.map(({line_number, ...entry}) => ({...entry, row_number: line_number}))
    };
  }

  replay(quarantineId, correctedRow) {
    return this.database.transaction(async db => {
      const entry = await db.one(
        'SELECT q.*, b.source, b.feed FROM quarantine AS q JOIN import_batches AS b USING (tenant_id, batch_id) ' +
          'WHERE q.tenant_id = ? AND q.quarantine_id = ?',
        [this.tenantId, quarantineId]
      );
      if (!entry) throw new NotFound('Quarantined row was not found');
      if (entry.resolved_at !== null) return {quarantine_id: quarantineId, outcome: 'already_resolved'};
      const row = correctedRow ?? decode(entry.payload);
      const result = await this.applyRow(db, entry.source, entry.feed, row);
      if (result.reason) {
        await db.run('UPDATE quarantine SET attempts = attempts + 1, reason = ? WHERE tenant_id = ? AND quarantine_id = ?', [
          result.reason, this.tenantId, quarantineId
        ]);
      } else {
        await db.run('UPDATE quarantine SET attempts = attempts + 1, resolved_at = ? WHERE tenant_id = ? AND quarantine_id = ?', [
          now(), this.tenantId, quarantineId
        ]);
      }
      return {quarantine_id: quarantineId, outcome: result.outcome, reason: result.reason ?? null};
    }, {tenantId: this.tenantId});
  }

  async applyRow(db, source, feed, raw) {
    let row;
    try {
      row = parseRow(raw, feed);
    } catch (error) {
      if (!(error instanceof InputIssue)) throw error;
      return {outcome: 'quarantined', reason: error.message};
    }

    const recordId = feed === 'members' ? row.source_member_id : row.claim_id;
    const version = digest(row);
    const key = [this.tenantId, source, feed, recordId, version];
    if (await db.one(
      'SELECT 1 FROM applied_rows WHERE tenant_id = ? AND source = ? AND feed = ? AND record_id = ? AND row_version = ?', key
    )) {
      return {outcome: 'duplicates'};
    }

    await db.run('SAVEPOINT apply_row');
    try {
      if (feed === 'members') await this.mergeMember(db, source, row, version);
      else await this.mergeClaim(db, source, row, version);
    } catch (error) {
      if (!(error instanceof InputIssue)) throw error;
      await db.run('ROLLBACK TO SAVEPOINT apply_row');
      await db.run('RELEASE SAVEPOINT apply_row');
      return {outcome: 'quarantined', reason: error.message};
    }
    await db.run('INSERT INTO applied_rows (tenant_id, source, feed, record_id, row_version) VALUES (?, ?, ?, ?, ?)', key);
    await db.run('RELEASE SAVEPOINT apply_row');
    return {outcome: 'accepted'};
  }

  async resolveMember(db, source, row, create = false) {
    const existing = await db.one(
      'SELECT m.member_id, m.date_of_birth FROM member_aliases AS a JOIN members AS m USING (tenant_id, member_id) ' +
        'WHERE a.tenant_id = ? AND a.source = ? AND a.source_member_id = ?',
      [this.tenantId, source, row.source_member_id]
    );
    if (existing) {
      if (existing.date_of_birth && row.date_of_birth && existing.date_of_birth !== row.date_of_birth) {
        throw new InputIssue('identity_birth_date_conflict');
      }
      return existing.member_id;
    }

    let memberId;
    if (create) {
      memberId = 'M-' + id();
      await db.run('INSERT INTO members (tenant_id, member_id, field_versions) VALUES (?, ?, ?)', [
        this.tenantId, memberId, '{}'
      ]);
    } else {
      if (!row.date_of_birth || !row.phone) throw new InputIssue('identity_missing_birth_date_or_phone');
      const candidates = await db.all(
        'SELECT member_id FROM members WHERE tenant_id = ? AND date_of_birth = ? AND phone = ? LIMIT 2',
        [this.tenantId, row.date_of_birth, row.phone]
      );
      if (candidates.length === 0) throw new InputIssue('identity_unmatched');
      if (candidates.length !== 1) throw new InputIssue('identity_ambiguous');
      memberId = candidates[0].member_id;
    }
    await db.run('INSERT INTO member_aliases (tenant_id, source, source_member_id, member_id) VALUES (?, ?, ?, ?)', [
      this.tenantId, source, row.source_member_id, memberId
    ]);
    return memberId;
  }

  async mergeMember(db, source, row, version) {
    const enrollment = source === this.enrollmentSource;
    const memberId = await this.resolveMember(db, source, row, enrollment);
    const member = await db.one('SELECT * FROM members WHERE tenant_id = ? AND member_id = ?', [this.tenantId, memberId]);
    const clocks = decode(member.field_versions);
    for (const key of ['display_name', 'date_of_birth', 'phone', 'risk_score', 'call_opted_out']) {
      const value = row[key];
      if (value === null || (key === 'call_opted_out' && value === false && !enrollment)) continue;
      const clock = [row.event_at, Number(key === 'call_opted_out' && value === true), Number(enrollment), source, version];
      if (wins(clock, clocks[key])) {
        member[key] = key === 'call_opted_out' ? Number(value) : value;
        clocks[key] = clock;
      }
    }
    if (row.last_contact_at && row.last_contact_at > (member.last_contact_at ?? '')) {
      member.last_contact_at = row.last_contact_at;
    }
    await db.run(
      'UPDATE members SET display_name = ?, date_of_birth = ?, phone = ?, risk_score = ?, ' +
        'call_opted_out = ?, last_contact_at = ?, field_versions = ? WHERE tenant_id = ? AND member_id = ?',
      [
        member.display_name, member.date_of_birth, member.phone, member.risk_score, member.call_opted_out,
        member.last_contact_at, JSON.stringify(clocks), this.tenantId, memberId
      ]
    );
    for (const gap of row.gaps) await this.mergeReportedGap(db, memberId, enrollment, row.event_at, gap);
  }

  async mergeReportedGap(db, memberId, enrollment, eventAt, gap) {
    const key = [this.tenantId, memberId, gap.measure, gap.measure_year];
    const existing = await db.one(
      'SELECT event_at, source_priority, closed_priority, row_version FROM care_gaps ' +
        'WHERE tenant_id = ? AND member_id = ? AND measure = ? AND measure_year = ?', key
    );
    const version = [gap.event_at ?? eventAt, Number(enrollment), Number(gap.status === 'closed'), digest(gap)];
    if (existing) {
      const previous = [existing.event_at, existing.source_priority, existing.closed_priority, existing.row_version];
      if (!wins(version, previous)) return;
      await db.run('UPDATE care_gaps SET reported_status = ?, event_at = ?, source_priority = ?, closed_priority = ?, ' +
        'row_version = ? WHERE tenant_id = ? AND member_id = ? AND measure = ? AND measure_year = ?',
      [gap.status, ...version, ...key]);
      return;
    }
    await db.run('INSERT INTO care_gaps (tenant_id, member_id, measure, measure_year, reported_status, event_at, ' +
      'source_priority, closed_priority, row_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [...key, gap.status, ...version]);
  }

  async mergeClaim(db, source, row, rowVersion) {
    const memberId = await this.resolveMember(db, source, row);
    const key = [this.tenantId, source, row.claim_id];
    const existing = await db.one(
      'SELECT member_id, event_at, void_priority, row_version FROM claims WHERE tenant_id = ? AND source = ? AND claim_id = ?',
      key
    );
    const serviceMidnight = row.service_date + 'T00:00:00.000000+00:00';
    const version = [row.event_at ?? serviceMidnight, Number(!row.qualifies), rowVersion];
    const fields = [row.measure, Number(row.service_date.slice(0, 4)), row.service_date, Number(row.qualifies), ...version];
    if (existing) {
      if (existing.member_id !== memberId) throw new InputIssue('claim_member_conflict');
      if (!wins(version, [existing.event_at, existing.void_priority, existing.row_version])) return;
      await db.run('UPDATE claims SET measure = ?, measure_year = ?, service_date = ?, qualifies = ?, event_at = ?, ' +
        'void_priority = ?, row_version = ? WHERE tenant_id = ? AND source = ? AND claim_id = ?', [...fields, ...key]);
      return;
    }
    await db.run('INSERT INTO claims (tenant_id, source, claim_id, member_id, measure, measure_year, service_date, qualifies, ' +
      'event_at, void_priority, row_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [...key, memberId, ...fields]);
  }

  member(memberId) {
    return this.database.transaction(db => this.memberView(db, memberId));
  }

  memberBySource(source, sourceMemberId) {
    return this.database.transaction(async db => {
      const alias = await db.one('SELECT member_id FROM member_aliases WHERE tenant_id = ? AND source = ? AND source_member_id = ?', [
        this.tenantId, source, sourceMemberId
      ]);
      if (!alias) throw new NotFound('Source member was not found');
      return this.memberView(db, alias.member_id);
    });
  }

  async memberView(db, memberId) {
    const member = await db.one(
      'SELECT member_id, display_name, risk_score, call_opted_out, last_contact_at FROM members ' +
        'WHERE tenant_id = ? AND member_id = ?', [this.tenantId, memberId]
    );
    if (!member) throw new NotFound('Golden member was not found');
    const {call_opted_out: optedOut, ...profile} = member;
    const sourceLinks = await db.all(
      'SELECT source, source_member_id FROM member_aliases WHERE tenant_id = ? AND member_id = ? ORDER BY source, source_member_id',
      [this.tenantId, memberId]
    );
    const gaps = await db.all(
      "SELECT g.measure, g.measure_year, g.reported_status, CASE WHEN " + OPEN_GAP + " THEN 'open' ELSE 'closed' END AS status " +
        'FROM care_gaps AS g WHERE g.tenant_id = ? AND g.member_id = ? ORDER BY g.measure_year DESC, g.measure',
      [this.tenantId, memberId]
    );
    return {...profile, opted_out: optedOut === null ? null : Boolean(optedOut), source_links: sourceLinks, gaps};
  }

  queue(year, limit, offset) {
    return callQueue(this.database, this.tenantId, year, limit, offset);
  }
}
