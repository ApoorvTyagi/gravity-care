import assert from 'node:assert/strict';
import test from 'node:test';

import {memoryDatabase} from '../src/database.js';
import {lumenfieldSmsCsv, parseLumenfieldCampaigns} from '../src/lumenfield.js';
import {Gravity} from '../src/service.js';

const YEAR = 2026;
const EVENT = '2026-12-20T00:00:00Z';
const allowed = {phone: true, sms: true, do_not_contact: false};
const testCampaigns = parseLumenfieldCampaigns('{"EED":"RMD-X","BCS-E":"RMD-Y","CBP":"RMD-Z"}');

function member(key, phone, overrides = {}) {
  return {
    member_id: key, phone, display_name: 'Synthetic ' + key, preferred_language: 'en',
    date_of_birth: '1970-01-01', event_at: EVENT, enrollment_status: 'active', contact_prefs: allowed,
    gaps: [{measure: 'EED', measure_year: YEAR, status: 'open'}], ...overrides
  };
}

const memberPage = (rows, source = 'enrollment') => ({source, feed: 'members', rows});
const pull = database => lumenfieldSmsCsv(database, YEAR, testCampaigns);
const deliveryRows = csv => csv.trimEnd().split('\r\n').slice(1).map(line => line.split(','));
const destinations = csv => deliveryRows(csv).map(([, phone, code, language]) => [phone, code, language].join(',')).sort();

test('Lumenfield receives only eligible Blue Mesa numbers and one open-gap template each', async t => {
  const db = await memoryDatabase();
  t.after(() => db.close());
  const gravity = new Gravity(db);
  const rows = [
    member('eligible', '2065550101', {preferred_language: 'es-MX', gaps: [
      {measure: 'CBP', measure_year: YEAR, status: 'open'},
      {measure: 'EED', measure_year: YEAR, status: 'open'}
    ]}),
    member('eligible-bcs-e', '2065550102', {gaps: [{measure: 'BCS-E', measure_year: YEAR, status: 'open'}]}),
    member('no-sms-opt-in', '2065550103', {contact_prefs: {phone: false, sms: false, do_not_contact: false}}),
    member('global-opt-out', '2065550104', {contact_prefs: {...allowed, do_not_contact: true}}),
    member('deceased', '2065550105', {enrollment_status: 'deceased'}),
    member('pending', '2065550106', {enrollment_status: 'pending', contact_prefs: {phone: true, do_not_contact: false}}),
    member('missing-preferences', '2065550107', {contact_prefs: null}),
    member('bad-number', '0000000000'),
    member('closed', '2065550109', {gaps: [{measure: 'EED', measure_year: YEAR, status: 'closed'}]}),
    member('older-year', '2065550110', {gaps: [{measure: 'EED', measure_year: YEAR - 1, status: 'open'}]})
  ];
  assert.equal((await gravity.ingest(memberPage(rows))).counts.accepted, rows.length);
  await new Gravity(db, 'enrollment', 'second-tenant').ingest(memberPage([member('other-tenant', '2065550111')]));

  const csv = await pull(db);
  assert.ok(csv.startsWith('export_id,phone,campaign_code,language_code\r\n'));
  const ids = new Set();
  for (const [exportId] of deliveryRows(csv)) {
    assert.match(exportId, /^[a-f0-9-]{36}$/);
    ids.add(exportId);
  }
  assert.equal(ids.size, 4);
  assert.deepEqual(destinations(csv), [
    '+12065550101,RMD-X,es', '+12065550102,RMD-Y,en', '+12065550103,RMD-X,en', '+12065550106,RMD-X,en'
  ]);
  const invalid = await gravity.lookupMember({member_key: 'bad-number'});
  const quarantine = () => db.transaction(tx => tx.all('SELECT member_id, reason FROM lumenfield_sms_quarantine'));
  assert.deepEqual((await quarantine()).map(row => ({...row})), [{member_id: invalid.member_id, reason: 'invalid_phone'}]);

  await gravity.ingest({source: 'enrollment', feed: 'claims', rows: [{
    member_id: 'eligible', claim_id: 'late-eye-exam', measure: 'EED', service_date: '2026-12-08',
    qualifies: true, event_at: '2026-12-29T00:00:00Z'
  }]});
  const rerun = await pull(db);
  const [before] = deliveryRows(csv).find(([, number]) => number === '+12065550101');
  const [after, , code] = deliveryRows(rerun).find(([, number]) => number === '+12065550101');
  assert.equal(after, before);
  assert.equal(code, 'RMD-Z');
  assert.equal((await quarantine()).length, 1);
});

test('a golden-record consolidation retains the issued export ID and later suppressions', async t => {
  t.mock.timers.enable({apis: ['Date'], now: new Date('2026-12-30T14:00:00Z')});
  const db = await memoryDatabase();
  t.after(() => db.close());
  const gravity = new Gravity(db);
  await gravity.ingest(memberPage([member('original', '2065550120')]));
  const first = await pull(db);
  assert.equal(deliveryRows(first).length, 1);
  const {member_id: goldenId} = await gravity.lookupMember({member_key: 'original'});

  await gravity.ingest(memberPage([{
    member_id: 'linked', display_name: 'Updated synthetic name', date_of_birth: '1970-01-01',
    phone: '2065550120', event_at: '2026-12-21T00:00:00Z'
  }], 'care-team'));
  assert.equal((await gravity.lookupMember({source: 'care-team', source_member_id: 'linked'})).member_id, goldenId);
  assert.equal(await pull(db), first);

  t.mock.timers.setTime(Date.parse('2026-12-31T14:00:00Z'));
  await gravity.ingest(memberPage([member('survivor', '2065550120')]));
  const {member_id: survivorId} = await gravity.lookupMember({member_key: 'survivor'});
  assert.notEqual(survivorId, goldenId);
  const beforeMerge = deliveryRows(await pull(db));
  assert.equal(new Set(beforeMerge.map(([exportId]) => exportId)).size, 2);
  assert.ok(beforeMerge.some(([exportId]) => exportId === deliveryRows(first)[0][0]));
  // Reproduce the lineage left by a consolidation that chose the other golden record.
  await db.transaction(async tx => {
    await tx.run('UPDATE member_aliases SET member_id = ? WHERE tenant_id = ? AND member_id = ?', [survivorId, 'blue-mesa', goldenId]);
    await tx.run('DELETE FROM care_gaps WHERE tenant_id = ? AND member_id = ?', ['blue-mesa', goldenId]);
    await tx.run('DELETE FROM members WHERE tenant_id = ? AND member_id = ?', ['blue-mesa', goldenId]);
  }, {tenantId: 'blue-mesa'});
  assert.equal(await pull(db), first);

  await gravity.ingest(memberPage([member('survivor', '2065550120', {
    event_at: '2026-12-22T00:00:00Z', contact_prefs: {...allowed, do_not_contact: true}
  })]));
  assert.deepEqual(deliveryRows(await pull(db)), []);

  await gravity.ingest(memberPage([member('survivor', '2065550120', {event_at: '2026-12-23T00:00:00Z'})]));
  assert.equal(await pull(db), first);
  await gravity.ingest(memberPage([member('survivor', '2065550120', {
    event_at: '2026-12-24T00:00:00Z', enrollment_status: 'deceased'
  })]));
  assert.deepEqual(deliveryRows(await pull(db)), []);
});
