import {readFileSync} from 'node:fs';

import {memoryDatabase} from './database.js';
import {Gravity} from './service.js';

export function fixture(name) {
  return JSON.parse(readFileSync(new URL('../fixtures/' + name, import.meta.url), 'utf8'));
}

const demoYear = 2026;
const demoMember = 'SYN-M-000123';

async function snapshot(service, receipt) {
  return {
    member: await service.memberBySource('enrollment', demoMember),
    queue: await service.queue(demoYear),
    receipt
  };
}

export async function runDemo() {
  const database = await memoryDatabase();
  try {
    const service = new Gravity(database);
    await service.ingest(fixture('enrollment.json'));
    const baseline = await service.ingest(fixture('care-team.json'));
    const before = await snapshot(service, baseline);
    const page = fixture('late-claim.json');
    const after = await snapshot(service, await service.ingest(page));
    const replay = await snapshot(service, await service.ingest(page));
    const claim = page.rows[0];
    const received = claim.received_at.slice(0, 10);
    const delay = (Date.parse(received) - Date.parse(claim.service_date)) / 86400000;
    return {
      measure_year: demoYear,
      claim: {
        claim_id: claim.claim_id,
        service_date: claim.service_date,
        received_date: received,
        delay_days: delay
      },
      before,
      after,
      replay
    };
  } finally {
    await database.close();
  }
}
