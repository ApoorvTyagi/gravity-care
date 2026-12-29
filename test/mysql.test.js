import assert from 'node:assert/strict';
import test from 'node:test';

import {mysqlDatabase} from '../src/database.js';
import {fixture} from '../src/demo.js';
import {Gravity} from '../src/service.js';

test('MySQL persists late-claim evidence, row quarantine, and concurrent replay receipts', async t => {
  if (!process.env.MYSQL_TEST_URL) throw new Error('Set MYSQL_TEST_URL to an empty, disposable MySQL database');
  const database = await mysqlDatabase(process.env.MYSQL_TEST_URL, {
    tls: process.env.MYSQL_TEST_TLS !== '0',
    ca: process.env.MYSQL_CA_PEM
  });
  t.after(() => database.close());
  const current = await database.transaction(db => db.one('SELECT COUNT(*) AS total FROM import_batches'));
  assert.equal(Number(current.total), 0, 'Use a fresh test database for this check');
  const service = new Gravity(database);
  await service.ingest(fixture('enrollment.json'));
  assert.equal((await service.queue(2026)).length, 2);
  const page = fixture('late-claim.json');
  page.rows.push({...page.rows[0], claim_id: 'invalid-date', service_date: 'bad-date'});
  const receipts = await Promise.all([service.ingest(page), service.ingest(page)]);
  assert.equal(receipts[0].batch_id, receipts[1].batch_id);
  assert.equal(receipts.filter(receipt => receipt.page_replayed).length, 1);
  assert.equal(receipts[0].counts.accepted, 1);
  assert.equal(receipts[0].counts.quarantined, 1);
  assert.equal((await service.memberBySource('enrollment', 'SYN-M-000123')).gaps[0].status, 'closed');
  assert.equal((await service.queue(2026)).length, 1);
});
