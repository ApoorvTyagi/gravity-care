import {memoryDatabase} from './database.js';
import {Gravity} from './service.js';

// Small scenarios for regression tests. The assessment exports live in fixtures/.
const regressionPages = new Map(Object.entries({
  "enrollment.json": {
    "source": "enrollment",
    "feed": "members",
    "rows": [
      {
        "member_id": "SYN-M-000123",
        "name": "Robert Hale",
        "date_of_birth": "1956-05-16",
        "phone": "(202) 555-0101",
        "updated_at": "2026-10-20T12:00:00-07:00",
        "risk_score": 92,
        "opted_out": false,
        "last_contact_at": "2026-08-11T09:00:00-07:00",
        "gaps": [
          {
            "measure": "EED",
            "measure_year": 2026,
            "status": "open"
          }
        ]
      },
      {
        "member_id": "SYN-M-000124",
        "name": "Nina Park",
        "date_of_birth": "1958-08-14",
        "phone": "(202) 555-0102",
        "updated_at": "2026-10-20T19:00:00Z",
        "risk_score": 76,
        "opted_out": false,
        "last_contact_at": "2026-09-09T16:30:00Z",
        "gaps": [
          {
            "measure": "BCS-E",
            "measure_year": 2026,
            "status": "open"
          }
        ]
      },
      {
        "member_id": "SYN-M-000125",
        "name": "Owen Lee",
        "date_of_birth": "1952-01-20",
        "phone": "(202) 555-0103",
        "updated_at": "2026-10-20T19:00:00Z",
        "risk_score": 99,
        "opted_out": true,
        "last_contact_at": "2026-08-03T18:00:00Z",
        "gaps": [
          {
            "measure": "CBP",
            "measure_year": 2026,
            "status": "open"
          }
        ]
      }
    ]
  },
  "care-team.json": {
    "source": "care-team",
    "feed": "members",
    "rows": [
      {
        "patient_id": "CT-9001",
        "full_name": "Bob Hale",
        "dob": "1956-05-16",
        "phone_number": "+1 202 555 0101",
        "as_of": "2026-10-20T19:00:00Z",
        "gaps": [
          {
            "measure": "EED",
            "measure_year": 2026,
            "status": "open"
          }
        ]
      }
    ]
  },
  "late-claim.json": {
    "source": "claims",
    "feed": "claims",
    "rows": [
      {
        "patient_id": "CLM-M-4096",
        "claim_id": "SYN-C-1024",
        "dob": "1956-05-16",
        "phone_number": "202-555-0101",
        "measure": "EED",
        "service_date": "2026-10-03",
        "received_at": "2026-10-24T13:00:00Z",
        "qualifies": true
      }
    ]
  }
}));

export function fixture(name) {
  if (!regressionPages.has(name)) throw new Error('Unknown regression fixture: ' + name);
  return structuredClone(regressionPages.get(name));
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
