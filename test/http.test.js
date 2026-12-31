import assert from 'node:assert/strict';
import {once} from 'node:events';
import test from 'node:test';

import {createApp} from '../src/app.js';
import {memoryDatabase} from '../src/database.js';
import {fixture} from '../src/demo.js';

test('Express serves status and protects the tenant API contract', async t => {
  const database = await memoryDatabase();
  let databaseReady = true;
  const server = createApp({
    transaction(work, options) {
      if (!databaseReady) throw new Error('Database unavailable');
      return database.transaction(work, options);
    }
  }, {
    apiToken: 'synthetic-test-token',
    tenantTokens: {'second-tenant': 'second-tenant-test-token'},
    lumenfieldToken: 'synthetic-lumenfield-token',
    lumenfieldCampaigns: '{"EED":"RMD-X","BCS-E":"RMD-Y","CBP":"RMD-Z"}'
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await database.close();
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  const call = (path, payload, {token = 'synthetic-test-token', headers = {}} = {}) => fetch(url + path, {
    headers: {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...headers},
    method: 'POST',
    body: JSON.stringify(payload)
  });
  assert.equal((await fetch(url + '/v1/queue', {method: 'POST'})).status, 401);
  assert.equal((await fetch(url + '/healthz')).status, 200);
  assert.equal((await fetch(url + '/readyz')).status, 200);
  assert.match(await (await fetch(url)).text(), /Gravity Care status/);
  assert.equal((await fetch(url + '/demo/scenario')).status, 404);
  assert.equal((await fetch(url + '/v1/status')).status, 401);
  const filters = {care_manager: 'Manager A', year: 2026};
  assert.equal((await (await call('/v1/queue', filters)).json()).members.length, 0);
  const enrollment = fixture('enrollment.json');
  enrollment.rows.forEach((row, i) => { row.care_manager = i === 1 ? 'Manager B' : 'Manager A'; });
  assert.equal((await call('/v1/ingest', enrollment)).status, 200);
  for (const name of ['care-team.json', 'late-claim.json']) {
    assert.equal((await call('/v1/ingest', fixture(name))).status, 200);
  }
  assert.equal((await (await call('/v1/queue', filters)).json()).members.length, 0);
  assert.equal((await (await call('/v1/queue', {...filters, care_manager: 'Manager B'})).json()).members.length, 1);
  const smsPath = url + '/v1/exports/lumenfield/sms';
  assert.equal((await fetch(smsPath)).status, 401);
  assert.equal((await fetch(smsPath, {headers: {Authorization: 'Bearer synthetic-test-token'}})).status, 401);
  const vendorHeaders = {Authorization: 'Bearer synthetic-lumenfield-token'};
  const sms = await fetch(smsPath, {headers: vendorHeaders});
  assert.equal(sms.status, 200);
  assert.match(sms.headers.get('content-type'), /^text\/csv\b/);
  assert.match(sms.headers.get('content-disposition'), /attachment/);
  assert.equal(sms.headers.get('cache-control'), 'private, no-store');
  assert.match(await sms.text(), /^export_id,phone,campaign_code,language_code\r\n/);
  assert.equal((await fetch(url + '/v1/status', {headers: vendorHeaders})).status, 401);
  const memberLookup = await call('/v1/members/lookup', {member_key: 'SYN-M-000123'});
  assert.equal(memberLookup.headers.get('cache-control'), 'no-store');
  const member = await memberLookup.json();
  assert.equal(member.gaps[0].status, 'closed');
  assert.ok(!Object.hasOwn(member, 'phone'));
  const crossTenantRead = await call('/v1/members/lookup', {member_id: member.member_id, tenant_id: 'blue-mesa'}, {
    token: 'second-tenant-test-token',
    headers: {'X-Tenant-Id': 'blue-mesa'}
  });
  assert.equal(crossTenantRead.status, 404);
  const search = await (await call('/v1/members/search', {care_manager: 'Manager B'})).json();
  assert.equal(search.members.length, 1);
  assert.equal(search.members[0].care_manager, 'Manager B');
  const isolatedSearch = await call('/v1/members/search', {care_manager: 'Manager B'}, {token: 'second-tenant-test-token'});
  assert.deepEqual((await isolatedSearch.json()).members, []);
  const status = await (await fetch(url + '/v1/status', {headers: {Authorization: 'Bearer synthetic-test-token'}})).json();
  assert.equal(status.record_counts.golden_members, 3);
  const otherStatus = await fetch(url + '/v1/status', {headers: {Authorization: 'Bearer second-tenant-test-token'}});
  assert.equal((await otherStatus.json()).record_counts.golden_members, 0);
  assert.equal((await call('/v1/queue', {...filters, limit: 1.5})).status, 422);
  assert.equal((await call('/v1/queue', {year: 2026})).status, 422);
  assert.equal((await call('/v1/members/lookup', {})).status, 422);
  databaseReady = false;
  assert.equal((await fetch(url + '/healthz')).status, 200);
  assert.equal((await fetch(url + '/readyz')).status, 503);
});
