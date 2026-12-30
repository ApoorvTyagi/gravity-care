import assert from 'node:assert/strict';
import {once} from 'node:events';
import test from 'node:test';

import {createApp} from '../src/app.js';
import {memoryDatabase} from '../src/database.js';
import {fixture} from '../src/demo.js';

test('Express serves the demo and protects the persistent API contract', async t => {
  const database = await memoryDatabase();
  const server = createApp(database, {
    apiToken: 'synthetic-test-token',
    tenantTokens: {'second-tenant': 'second-tenant-test-token'}
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await database.close();
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  const call = (path, payload) => fetch(url + path, {
    headers: {Authorization: 'Bearer synthetic-test-token', 'Content-Type': 'application/json'},
    ...(payload ? {method: 'POST', body: JSON.stringify(payload)} : {})
  });
  assert.equal((await fetch(url + '/v1/queue?year=2026')).status, 401);
  assert.equal((await fetch(url + '/health')).status, 200);
  assert.match(await (await fetch(url + '/docs')).text(), /Gravity API/);
  assert.match(await (await fetch(url)).text(), /Import late claim|After claim import/);
  const demo = await (await fetch(url + '/demo/scenario')).json();
  assert.equal(demo.after.member.gaps[0].status, 'closed');
  assert.equal((await (await call('/v1/queue?year=2026')).json()).members.length, 0);
  for (const name of ['enrollment.json', 'care-team.json', 'late-claim.json']) {
    assert.equal((await call('/v1/ingest', fixture(name))).status, 200);
  }
  assert.equal((await (await call('/v1/queue?year=2026')).json()).members.length, 1);
  const member = await (await call('/v1/members/by-source/enrollment/SYN-M-000123')).json();
  assert.equal(member.gaps[0].status, 'closed');
  assert.ok(!Object.hasOwn(member, 'phone'));
  const crossTenantRead = await fetch(url + '/v1/members/' + member.member_id, {
    headers: {
      Authorization: 'Bearer second-tenant-test-token',
      'X-Tenant-Id': 'blue-mesa'
    }
  });
  assert.equal(crossTenantRead.status, 404);
  assert.equal((await call('/v1/queue?limit=1.5')).status, 422);
});
