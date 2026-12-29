import assert from 'node:assert/strict';
import test from 'node:test';

import {postgresDatabase} from '../src/database.js';
import {fixture} from '../src/demo.js';
import {Gravity} from '../src/service.js';

test('PostgreSQL serializes repeated writes and isolates a quarantined row', async t => {
  if (!process.env.POSTGRES_TEST_URL) throw new Error('Set POSTGRES_TEST_URL to an empty, disposable PostgreSQL database');
  const database = await postgresDatabase(process.env.POSTGRES_TEST_URL);
  t.after(() => database.close());
  const current = await database.transaction(db => db.one('SELECT COUNT(*) AS total FROM import_batches'));
  assert.equal(current.total, 0, 'Use a fresh test database for this check');

  const service = new Gravity(database);
  await service.ingest(fixture('enrollment.json'));
  const before = await service.queue(2026);
  assert.equal(before.length, 2);
  assert.equal(before[0].open_gap_count, 1);

  const page = fixture('late-claim.json');
  page.rows.push({
    ...page.rows[0], patient_id: 'CLM-M-4097', dob: '1940-02-01', phone_number: '202-555-0197'
  });
  const receipts = await Promise.all([service.ingest(page), service.ingest(page)]);
  assert.equal(receipts[0].batch_id, receipts[1].batch_id);
  assert.equal(receipts.filter(receipt => receipt.page_replayed).length, 1);
  assert.equal(receipts[0].counts.accepted, 1);
  assert.equal(receipts[0].quarantine[0].reason, 'identity_unmatched');
  assert.equal((await service.memberBySource('enrollment', 'SYN-M-000123')).gaps[0].status, 'closed');
  assert.equal((await service.queue(2026)).length, 1);
});
