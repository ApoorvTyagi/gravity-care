import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

import {DEFAULT_TENANT} from '../src/contracts.js';
import {memoryDatabase} from '../src/database.js';
import {Gravity} from '../src/service.js';

const year = 2026;

async function setup(t) {
  const database = await memoryDatabase();
  t.after(() => database.close());
  return {database, service: new Gravity(database)};
}

function member(memberKey, manager, overrides = {}) {
  return {
    member_key: memberKey,
    first_name: 'Sample',
    last_name: 'Member',
    care_manager: manager,
    phone: '202-555-0141',
    risk_score: 2,
    open_gaps: ['EED'],
    enrollment_status: 'active',
    contact_prefs: {phone: true, sms: false, do_not_contact: false},
    ...overrides
  };
}

test('Blue Mesa imports retain manager scope, consent, and evidence of late gap closure', async t => {
  const {service} = await setup(t);
  const page = {snapshot_date: '2026-12-23', page: 1, data: [
    member('sample-a', 'Manager Ä'),
    member('sample-b', 'Manager B'),
    member('sample-pending', 'Manager Ä', {enrollment_status: 'pending'}),
    member('sample-consent', 'Manager Ä', {contact_prefs: {phone: false, sms: true, do_not_contact: false}}),
    member('sample-opt-out', 'Manager Ä', {contact_prefs: {phone: true, sms: true, do_not_contact: true}}),
    member('sample-invalid', 'Manager Ä', {last_contact_at: 'invalid'})
  ]};
  const members = await service.ingest(page);
  assert.deepEqual(members.counts, {received: 6, accepted: 5, duplicates: 0, quarantined: 1});
  assert.equal(members.quarantine[0].reason, 'invalid_value:last_contact_at');
  const filter = {care_manager: 'Manager Ä', year};
  const target = await service.lookupMember({member_key: 'sample-a'});
  assert.deepEqual((await service.worklist(filter)).members.map(item => item.member_id), [target.member_id]);
  assert.equal((await service.searchMembers(filter)).members.length, 4);
  const claim = {member_key: 'sample-a', code: 'EED', service_date: '2026-12-10', received_date: '2026-12-29'};
  await service.ingest({data: [{...claim, note: 'informational'}]});
  assert.equal((await service.worklist(filter)).members.length, 1);
  const closingClaim = {data: [{...claim, received_date: '2026-12-30', note: 'closes_gap'}]};
  const receipt = await service.ingest(closingClaim);
  assert.equal((await service.lookupMember({member_id: target.member_id})).gaps[0].status, 'closed');
  assert.equal((await service.worklist(filter)).members.length, 0);
  assert.equal((await service.worklist({...filter, care_manager: 'Manager B'})).members.length, 1);
  assert.deepEqual(await service.ingest(closingClaim), {...receipt, page_replayed: true});
  const status = await service.importStatus();
  assert.equal(status.record_counts.rejected_rows, 1);
  assert.equal(status.flagged_rows[0].reason, 'invalid_value:last_contact_at');
  assert.equal(status.last_ingest.feed, 'claims');
  const replay = await service.replay(members.quarantine[0].quarantine_id, {
    ...page.data[5],
    last_contact_at: '2026-12-20T09:00:00-06:00'
  });
  assert.equal(replay.outcome, 'accepted');
  assert.deepEqual((await service.importStatus()).flagged_rows, []);
});

test('a newer complete snapshot closes a previously listed gap and older snapshots preserve that decision', async t => {
  const {service} = await setup(t);
  const initial = {snapshot_date: '2026-12-23', page: 1, data: [member('sample-a', 'Manager A')]};
  await service.ingest(initial);
  await service.ingest({
    ...initial, snapshot_date: '2026-12-24', data: [{...initial.data[0], open_gaps: []}]
  });
  await service.ingest({...initial, snapshot_date: '2026-12-22'});
  const view = await service.lookupMember({member_key: 'sample-a'});
  assert.equal(view.gaps[0].reported_status, 'closed');
});

async function fingerprint(database) {
  const tables = ['ingest_writer', 'members', 'member_aliases', 'care_gaps', 'claims', 'import_batches', 'applied_rows', 'quarantine'];
  const rows = await database.transaction(async db => {
    const contents = [];
    for (const table of tables) {
      const records = await db.all('SELECT * FROM ' + table + ' WHERE tenant_id = ?', [DEFAULT_TENANT]);
      contents.push(records.map(record => JSON.stringify(record)).sort());
    }
    return contents;
  });
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

test('the supplied Stage 2 exports retain all counts and records after replay', async t => {
  const {database, service} = await setup(t);
  const exportDir = process.env.STAGE2_EXPORT_DIR ?? fileURLToPath(new URL('../fixtures/', import.meta.url));
  const load = async name => JSON.parse(await readFile(join(exportDir, name), 'utf8'));
  const [page1, page2, recentClaims] = await Promise.all([
    load('members_page_1.json'), load('members_page_2.json'), load('recent_claims.json')
  ]);
  assert.equal(page1.page_size, 100);
  assert.equal(page2.page_size, page1.page_size);
  assert.equal(page2.snapshot_date, page1.snapshot_date);
  assert.equal(page2.next_page, null);
  const members = [...page1.data, ...page2.data];
  const managers = [...new Set(members.map(row => row.care_manager))];
  const queueSize = async () => {
    let count = 0;
    for (const care_manager of managers) {
      const filter = {care_manager, year, limit: 100};
      count += (await service.worklist(filter)).members.length;
    }
    return count;
  };
  for (const page of [page1, page2]) {
    const receipt = await service.ingest(page);
    assert.equal(receipt.counts.accepted, page.data.length);
  }
  const before = await queueSize();
  const receipt = await service.ingest(recentClaims);
  assert.equal(receipt.counts.accepted, recentClaims.data.length);
  let closures = 0;
  for (const claim of recentClaims.data) {
    if (claim.note !== 'closes_gap') continue;
    const record = await service.lookupMember({member_key: claim.member_key});
    assert.equal(record.gaps.find(gap => gap.measure === claim.code && gap.measure_year === year)?.status, 'closed');
    closures++;
  }
  const after = await queueSize();
  assert.ok(after < before);
  const original = await fingerprint(database);
  for (const page of [page1, page2, recentClaims]) {
    assert.equal((await service.ingest(page)).page_replayed, true);
  }
  assert.equal(await fingerprint(database), original, 'all tenant rows are identical after replay');
  const {record_counts: counts} = await service.importStatus();
  assert.equal(counts.golden_members, members.length);
  assert.equal(counts.claims, recentClaims.data.length);
  assert.equal(counts.import_pages, 3);
  t.diagnostic(`${members.length} member rows, ${managers.length} care managers, ${recentClaims.data.length} claims, ${closures} gap closures, worklist ${before} → ${after}`);
});
