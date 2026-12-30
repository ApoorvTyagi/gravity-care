import assert from 'node:assert/strict';
import test from 'node:test';

import {InputIssue, parsePage, utc} from '../src/contracts.js';
import {memoryDatabase} from '../src/database.js';
import {fixture, runDemo} from '../src/demo.js';
import {Gravity, NotFound} from '../src/service.js';

const externalId = 'SYN-M-000123';
const year = 2026;

async function setup(t, enroll = true) {
  const database = await memoryDatabase();
  t.after(() => database.close());
  const service = new Gravity(database);
  if (enroll) await service.ingest(fixture('enrollment.json'));
  return service;
}

test('the synthetic demo closes EED after a 21-day delay and shows a stable replay receipt', async () => {
  const result = await runDemo();
  assert.equal(result.claim.delay_days, 21);
  assert.equal(result.before.member.gaps[0].status, 'open');
  assert.equal(result.after.member.gaps[0].status, 'closed');
  assert.equal(result.before.member.member_id, result.after.member.member_id);
  assert.equal(result.before.member.source_links.length, 2);
  assert.deepEqual(result.before.queue.map(row => row.display_name), ['Robert Hale', 'Nina Park']);
  assert.deepEqual(result.after.queue.map(row => row.display_name), ['Nina Park']);
  assert.deepEqual(result.after.queue, result.replay.queue);
  assert.equal(result.after.receipt.batch_id, result.replay.receipt.batch_id);
  assert.equal(result.replay.receipt.page_replayed, true);
  assert.ok(result.before.queue.every(row => !Object.hasOwn(row, 'phone')));
});

test('concurrent duplicate pages share one receipt and reshaped re-exports dedupe each row', async t => {
  const service = await setup(t, false);
  const page = fixture('enrollment.json');
  const results = await Promise.all(Array.from({length: 4}, () => service.ingest(page)));
  assert.equal(new Set(results.map(result => result.batch_id)).size, 1);
  assert.equal(results.filter(result => result.page_replayed).length, 3);
  const anotherDelivery = await service.ingest({...page, rows: page.rows.toReversed()});
  assert.notEqual(anotherDelivery.batch_id, results[0].batch_id);
  assert.equal(anotherDelivery.counts.duplicates, 3);
  assert.equal((await service.queue(year)).length, 2);
});

test('tenants can import the same keys, pages and claims without sharing any state', async t => {
  const database = await memoryDatabase();
  t.after(() => database.close());
  const first = new Gravity(database, 'enrollment', 'first-tenant');
  const second = new Gravity(database, 'enrollment', 'second-tenant');
  const page = fixture('enrollment.json');
  const [firstBatch, secondBatch] = await Promise.all([first.ingest(page), second.ingest(page)]);
  assert.equal(firstBatch.page_replayed, false);
  assert.equal(secondBatch.page_replayed, false);
  assert.notEqual(firstBatch.batch_id, secondBatch.batch_id);
  assert.ok((await first.ingest(page)).page_replayed);
  await assert.rejects(second.receipt(firstBatch.batch_id), NotFound);

  const firstMember = await first.memberBySource('enrollment', externalId);
  const secondMember = await second.memberBySource('enrollment', externalId);
  assert.notEqual(firstMember.member_id, secondMember.member_id);
  await assert.rejects(second.member(firstMember.member_id), NotFound);
  await assert.rejects(database.transaction(db => db.run(
    'INSERT INTO member_aliases (tenant_id, source, source_member_id, member_id) VALUES (?, ?, ?, ?)',
    ['second-tenant', 'claims', 'bad-reference', firstMember.member_id]
  ), {tenantId: 'second-tenant'}), /FOREIGN KEY constraint failed/);

  const claims = fixture('late-claim.json');
  claims.rows.push({...claims.rows[0], claim_id: 'invalid-date', service_date: 'bad-date'});
  const receipt = await first.ingest(claims);
  await assert.rejects(second.replay(receipt.quarantine[0].quarantine_id), NotFound);
  assert.equal((await first.member(firstMember.member_id)).gaps[0].status, 'closed');
  assert.equal((await second.member(secondMember.member_id)).gaps[0].status, 'open');
  assert.equal((await first.queue(year)).length, 1);
  assert.equal((await second.queue(year)).length, 2);
});

test('a stale member snapshot preserves newer profile fields and qualifying claim evidence', async t => {
  const service = await setup(t);
  await service.ingest(fixture('care-team.json'));
  await service.ingest(fixture('late-claim.json'));
  const stale = fixture('enrollment.json');
  stale.rows = [{...stale.rows[0], updated_at: '2026-10-20T11:00:00-07:00', risk_score: 2}];
  await service.ingest(stale);
  const result = await service.memberBySource('enrollment', externalId);
  assert.equal(result.risk_score, 92);
  assert.equal(result.display_name, 'Robert Hale');
  assert.equal(result.gaps[0].status, 'closed');
  assert.equal(result.source_links.length, 3);
  assert.ok(!Object.hasOwn(result, 'phone'));
  assert.ok(!Object.hasOwn(result, 'date_of_birth'));
});

test('valid rows commit alongside quarantine and the failed row can be corrected separately', async t => {
  const service = await setup(t);
  const page = fixture('late-claim.json');
  const correction = {
    ...page.rows[0], claim_id: 'SYN-C-1025', patient_id: 'CLM-M-4050',
    dob: '1958-08-14', phone_number: '202-555-0102', measure: 'BCS-E'
  };
  page.rows.push({...correction, service_date: 'not-a-date'});
  const batch = await service.ingest(page);
  assert.deepEqual(batch.counts, {received: 2, accepted: 1, duplicates: 0, quarantined: 1});
  const [failed] = batch.quarantine;
  assert.match(failed.reason, /service_date/);
  assert.ok(!Object.hasOwn(failed, 'payload'));
  assert.equal((await service.queue(year)).length, 1);
  assert.equal((await service.replay(failed.quarantine_id)).outcome, 'quarantined');
  assert.equal((await service.replay(failed.quarantine_id, correction)).outcome, 'accepted');
  assert.equal((await service.queue(year)).length, 0);
  assert.equal((await service.replay(failed.quarantine_id, correction)).outcome, 'already_resolved');
  const final = await service.receipt(batch.batch_id);
  assert.equal(final.quarantine[0].attempts, 2);
  assert.ok(final.quarantine[0].resolved_at);
});

test('ambiguous identity evidence leaves both candidate member gaps open', async t => {
  const service = await setup(t, false);
  const page = fixture('enrollment.json');
  const duplicateIdentity = 'SYN-M-000129';
  page.rows.push({...page.rows[0], member_id: duplicateIdentity, name: 'Robin Hale'});
  await service.ingest(page);
  const receipt = await service.ingest(fixture('late-claim.json'));
  assert.equal(receipt.quarantine[0].reason, 'identity_ambiguous');
  for (const member of [externalId, duplicateIdentity]) {
    assert.equal((await service.memberBySource('enrollment', member)).gaps[0].status, 'open');
  }
});

test('a conflicting claim reassignment rolls back its new alias', async t => {
  const service = await setup(t);
  const page = fixture('late-claim.json');
  await service.ingest(page);
  page.rows[0] = {...page.rows[0], patient_id: 'CLM-M-4010', dob: '1958-08-14', phone_number: '202-555-0102'};
  const receipt = await service.ingest(page);
  assert.equal(receipt.quarantine[0].reason, 'claim_member_conflict');
  await assert.rejects(service.memberBySource('claims', 'CLM-M-4010'), NotFound);
});

test('a newer void can reopen a gap and an older revision cannot undo it', async t => {
  const service = await setup(t);
  const page = fixture('late-claim.json');
  await service.ingest(page);
  await service.ingest({...page, rows: [{
    ...page.rows[0], event_at: '2026-10-25T09:00:00-07:00', qualifies: false
  }]});
  await service.ingest({...page, rows: [{...page.rows[0], event_at: '2026-10-25T08:00:00-07:00'}]});
  assert.equal((await service.memberBySource('enrollment', externalId)).gaps[0].status, 'open');
  assert.equal((await service.queue(year))[0].display_name, 'Robert Hale');
});

test('call opt-out wins an equal-time conflict and only enrollment can clear it', async t => {
  const service = await setup(t);
  const alternate = fixture('care-team.json');
  alternate.rows[0].do_not_call = true;
  await service.ingest(alternate);
  assert.ok((await service.memberBySource('enrollment', externalId)).opted_out);
  await service.ingest({...alternate, rows: [{
    patient_id: 'CT-9001', do_not_call: false, as_of: '2026-10-21T22:00:00Z'
  }]});
  assert.ok((await service.memberBySource('enrollment', externalId)).opted_out);
  assert.deepEqual((await service.queue(year)).map(row => row.display_name), ['Nina Park']);
  await service.ingest({source: 'enrollment', feed: 'members', rows: [{
    member_id: externalId, updated_at: '2026-10-22T00:00:00Z', opted_out: false
  }]});
  assert.equal((await service.memberBySource('enrollment', externalId)).opted_out, false);
  assert.deepEqual((await service.queue(year)).map(row => row.display_name), ['Robert Hale', 'Nina Park']);
});

test('UTC normalization preserves microsecond ordering and rejects impossible dates', async t => {
  const service = await setup(t);
  assert.equal(utc('2026-10-20T12:00:00.000002-07:00'), '2026-10-20T19:00:00.000002+00:00');
  assert.throws(() => utc('2026-02-30T12:00:00Z'), InputIssue);
  assert.throws(() => parsePage({source: 'claims', feed: 'claims', rows: []}), InputIssue);
  for (const [updated_at, risk_score] of [
    ['2026-10-20T12:00:00.000002-07:00', 80], ['2026-10-20T19:00:00.000001Z', 99]
  ]) {
    await service.ingest({source: 'enrollment', feed: 'members', rows: [{member_id: externalId, updated_at, risk_score}]});
  }
  assert.equal((await service.memberBySource('enrollment', externalId)).risk_score, 80);
});
