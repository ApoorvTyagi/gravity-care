# Gravity Care

Tenant-scoped Express and PostgreSQL backend for replay-safe Blue Mesa member and claim ingestion. It exposes golden records, care-manager search, and ranked call worklists.

## Run and verify

Use Node.js 24. The local demo keeps data in memory. For durable operation, set `DATABASE_URL` to PostgreSQL and run `npm start`.

    npm install
    npm test
    npm run test:http
    API_TOKEN=local-review-token npm start -- --demo

`API_TOKEN` authorizes the `blue-mesa` tenant. To configure additional tenants, set `TENANT_API_TOKENS` to a JSON object of tenant IDs and distinct private tokens. The request's bearer token selects the tenant. For a durable service, supply at least one token and keep its value in the deployment's environment settings.

The three supplied synthetic JSON exports are in `fixtures/`. `npm test` checks these files by default. To check copies from another directory, run:

    STAGE2_EXPORT_DIR=/path/to/exports npm test

To import through the API, run this in another terminal. Both member pages establish the baseline. The claims page changes the worklist, and the second pass returns the existing receipts.

    GRAVITY_URL=http://127.0.0.1:8000
    API_TOKEN=local-review-token
    EXPORT_DIR=fixtures

    ingest() {
      curl -fsS -w '\n' "$GRAVITY_URL/v1/ingest" \
        -H "Authorization: Bearer $API_TOKEN" \
        -H 'Content-Type: application/json' --data-binary "@$EXPORT_DIR/$1"
    }

    ingest members_page_1.json
    ingest members_page_2.json
    ingest recent_claims.json
    ingest members_page_1.json
    ingest members_page_2.json
    ingest recent_claims.json

The exact-file test imported 115 members across six care managers and eight claims. Four open gaps closed, and the combined manager worklists changed from 96 to 95 entries. Replaying the files preserved all stored rows and counts.

## API

The `/v1` routes require `Authorization: Bearer <API_TOKEN>`. Member identifiers and search criteria belong in JSON bodies. The status page requests a token and shows counts, timestamps, and rejection reasons.

| Method and path | Request or result |
| --- | --- |
| GET / | Minimal status view |
| GET /healthz | Process liveness |
| GET /readyz | Database readiness, with HTTP 503 if unavailable |
| POST /v1/ingest | One supplied member or claim export, or a normalized page with `source`, `feed`, and up to 100 `rows` |
| GET /v1/ingest/{batchId} | Tenant-scoped receipt and row-level rejection reasons |
| POST /v1/quarantine/{quarantineId}/replay | Retry a rejected row, optionally with a corrected `row` |
| POST /v1/members/lookup | Body `{"member_key":"<export key>"}`, `{"member_id":"<golden ID>"}`, or `{"source":"enrollment","source_member_id":"<source ID>"}` |
| POST /v1/members/search | Body `{"care_manager":"<manager from the export>","limit":20,"offset":0}` |
| POST /v1/queue | Body `{"care_manager":"<manager from the export>","year":2026,"limit":20,"offset":0}` with ranked eligible members |
| GET /v1/status | This tenant's last import, totals, and unresolved row rejections |

## Docker and Render

Export `DATABASE_URL` and `API_TOKEN` before starting the container. Use a PostgreSQL address reachable from the container.

    docker build -t gravity-care .
    docker run --rm -p 8000:8000 -e DATABASE_URL -e API_TOKEN gravity-care

The Render Blueprint starts Node and checks `/readyz`. PostgreSQL creates the `gravity_stage2` schema at startup. Re-import the supplied exports into that schema on the reviewed deployment. The previous demo data remains in 

## Docker Compose

With Docker running, start the app and PostgreSQL from the repository root.

```sh
docker compose up --build -d --wait
curl -fsS http://localhost:8000/readyz# Gravity Care

Tenant-scoped Express and PostgreSQL backend for replay-safe Blue Mesa member and claim ingestion. It exposes golden records, care-manager search, and ranked call worklists.

## Run and verify

Use Node.js 24. The local demo keeps data in memory. For durable operation, set `DATABASE_URL` to PostgreSQL and run `npm start`.

    npm install
    npm test
    npm run test:http
    API_TOKEN=local-review-token npm start -- --demo

`API_TOKEN` authorizes the `blue-mesa` tenant. To configure additional tenants, set `TENANT_API_TOKENS` to a JSON object of tenant IDs and distinct private tokens. The request's bearer token selects the tenant. For a durable service, supply at least one token and keep its value in the deployment's environment settings.

The three supplied synthetic JSON exports are in `fixtures/`. `npm test` checks these files by default. To check copies from another directory, run:

    STAGE2_EXPORT_DIR=/path/to/exports npm test

To import through the API, run this in another terminal. Both member pages establish the baseline. The claims page changes the worklist, and the second pass returns the existing receipts.

    GRAVITY_URL=http://127.0.0.1:8000
    API_TOKEN=local-review-token
    EXPORT_DIR=fixtures

    ingest() {
      curl -fsS -w '\n' "$GRAVITY_URL/v1/ingest" \
        -H "Authorization: Bearer $API_TOKEN" \
        -H 'Content-Type: application/json' --data-binary "@$EXPORT_DIR/$1"
    }

    ingest members_page_1.json
    ingest members_page_2.json
    ingest recent_claims.json
    ingest members_page_1.json
    ingest members_page_2.json
    ingest recent_claims.json

The exact-file test imported 115 members across six care managers and eight claims. Four open gaps closed, and the combined manager worklists changed from 96 to 95 entries. Replaying the files preserved all stored rows and counts.

## API

The `/v1` routes require `Authorization: Bearer <API_TOKEN>`. Member identifiers and search criteria belong in JSON bodies. The status page requests a token and shows counts, timestamps, and rejection reasons.

| Method and path | Request or result |
| --- | --- |
| GET / | Minimal status view |
| GET /healthz | Process liveness |
| GET /readyz | Database readiness, with HTTP 503 if unavailable |
| POST /v1/ingest | One supplied member or claim export, or a normalized page with `source`, `feed`, and up to 100 `rows` |
| GET /v1/ingest/{batchId} | Tenant-scoped receipt and row-level rejection reasons |
| POST /v1/quarantine/{quarantineId}/replay | Retry a rejected row, optionally with a corrected `row` |
| POST /v1/members/lookup | Body `{"member_key":"<export key>"}`, `{"member_id":"<golden ID>"}`, or `{"source":"enrollment","source_member_id":"<source ID>"}` |
| POST /v1/members/search | Body `{"care_manager":"<manager from the export>","limit":20,"offset":0}` |
| POST /v1/queue | Body `{"care_manager":"<manager from the export>","year":2026,"limit":20,"offset":0}` with ranked eligible members |
| GET /v1/status | This tenant's last import, totals, and unresolved row rejections |

## Docker Compose

With Docker running, start the app and PostgreSQL from the repository root.

```sh
docker compose up --build -d --wait
curl -fsS http://localhost:8000/readyz
```

Open [the status page](http://localhost:8000/) and use `local-review-token` to load import status. The database starts empty. Import the three files using the [API import commands above](#run-and-verify), with `GRAVITY_URL=http://localhost:8000`. After importing, use `local-lumenfield-token` in **Download CSV** to try the SMS export with the sample campaign mapping.

Run `docker compose logs app db` to troubleshoot startup. Run `docker compose down` to stop the stack and keep its data. Use `docker compose down -v` to delete the PostgreSQL volume and reset the demo.

## Docker and Render

Export `DATABASE_URL` and `API_TOKEN` before starting the container. Use a PostgreSQL address reachable from the container.

    docker build -t gravity-care .
    docker run --rm -p 8000:8000 -e DATABASE_URL -e API_TOKEN gravity-care

The Render Blueprint starts Node and checks `/readyz`. PostgreSQL creates the `gravity_stage2` schema at startup. Re-import the supplied exports into that schema on the reviewed deployment. The previous demo data remains in its original schema. To run the PostgreSQL integration test, supply an empty disposable database via `POSTGRES_TEST_URL` and run `npm run test:postgres`.

## Assumptions

- Blue Mesa's `member_key` is authoritative within a tenant. Other source IDs resolve by an existing alias or a unique exact birth-date and phone match. The official exports contain birth year only, so it is insufficient for that fallback.
- A member page describes the open gaps at `snapshot_date`. A newer complete snapshot can close a previously reported gap omitted from that year. Qualifying claim evidence is matched by member, measure, and service year. The feed's received date orders revisions of the same derived claim.
- The call worklist includes active members with phone permission, a stored number, and an open gap. An opt-out blocks calls. Rank by risk, open gap count, then oldest last contact. Treat missing contact time as unknown and sort it first within otherwise equal priorities. Golden IDs break ties.

## Data issues, handling, and impact

| Observed in the supplied files | Handling | Result |
| --- | --- | --- |
| 30 normalized phone numbers occur on multiple member rows | Keep the tenant and export key as the identity | All 115 distinct member keys stay separate |
| UTC and offset timestamps, plus 23 missing last-contact times | Normalize valid timestamps to UTC and preserve missing values | Contact ordering is consistent and unknown dates stay visible |
| 10 pending members, 10 do-not-contact flags, and 4 rows without phone permission | Filter worklist eligibility using enrollment and both consent fields | Outreach excludes those rows when applying eligibility |
| Claims lack claim IDs and include four informational rows | Derive a key from member, code, and service date. Only a recognized measure marked `closes_gap` counts as closure evidence | Replays stay safe and informational claims preserve gap status |
| Four gap-closing claims arrive separately from the snapshot | Apply the matching service-year evidence before generating each worklist | Four gaps close and one member leaves the queue |

Rejected input rows are quarantined with a reason and can be replayed after correction. Application logs and URLs omit member identifiers. Worklist UI, live polling, metrics, and a full merge audit trail are outside this submission.

## Scaling note

For 5 million records per tenant, enqueue each 100-record page with tenant, feed, and delivery identity. Use bounded per-tenant queues and cap requests at the upstream rate of 10 per second. Slow publishers when queue depth or database latency rises. Retry transient failures with exponential backoff and respect upstream `Retry-After`. Acknowledge a page after its transaction commits. A repeated page returns its receipt and rows repeated in a different delivery are skipped by their version keys.

PostgreSQL gives transactional merge, replay, and quarantine updates, plus indexed tenant, source alias, and care-manager reads. A per-tenant writer lock keeps page and row decisions consistent and limits parallel write throughput for a single tenant. At higher volume, test a partitioned worker strategy that preserves identity and claim order. Measure lookup p95 under concurrent imports against the 200 ms target before claiming it.

## Lumenfield SMS export

`GET /v1/exports/lumenfield/sms` returns a fresh Blue Mesa CSV with `export_id,phone,campaign_code,language_code`. The vendor schedules the daily pull. The dedicated `LUMENFIELD_EXPORT_TOKEN` grants access only to this export.

The campaign uses `LUMENFIELD_MEASURE_YEAR` (2026 by default). Each eligible golden member contributes one row with a North American E.164 phone and an `en` or `es` language code. Eligibility requires an open gap after claim reconciliation and an explicit clear `contact_prefs.do_not_contact` flag. Deceased members are excluded. Malformed destinations go to a tenant-scoped quarantine with a reason code. The fixed gap priority is EED, BCS-E, then CBP.

The server stores each pseudonymous export ID against the member’s source aliases. If golden records consolidate, the earliest issued ID among their retained aliases survives. Each pull checks current consent, enrollment, and gaps. Replaying a downloaded file after new member updates is a vendor-side risk.

Set `LUMENFIELD_CAMPAIGNS` privately in the Render service Environment as a JSON object mapping the three measures to distinct codes of the form `RMD-` followed by one uppercase letter. Use the agreed production mapping there. A synced Render Blueprint generates the vendor token. For a manually configured service, add a distinct `LUMENFIELD_EXPORT_TOKEN` in its Environment. The status page has a **Download CSV** form for that token.

Start a local demo with these sample campaign codes and import the three fixture pages using the run steps above.

```sh
API_TOKEN=local-review-token LUMENFIELD_EXPORT_TOKEN=local-lumenfield-token \
  LUMENFIELD_CAMPAIGNS='{"EED":"RMD-X","BCS-E":"RMD-Y","CBP":"RMD-Z"}' npm start -- --demo
```

Use the token from your service environment for a hosted pull. For the local demo, use `local-lumenfield-token`.

```sh
curl -fsS "$GRAVITY_URL/v1/exports/lumenfield/sms" \
  -H "Authorization: Bearer $LUMENFIELD_EXPORT_TOKEN" \
  --output lumenfield-sms.csv
```

## AI-usage note
I used an AI-driven development lifecycle (AI-DLC). I created the initial schema and asked Codex to review it. I then supplied a short PRD based on the stakeholder kickoff, and Codex implemented the Express service, regression tests, and deployment documentation in small PRs. Comparing the first API draft with the full Stage 2 brief exposed a missing care-manager filter. I supplied the full brief, and Codex revised search and worklists around care-manager assignments. I chose the stack, provided the assessment exports, and merged the review PRs.

```

Open [the status page](http://localhost:8000/) and use `local-review-token` to load import status. The database starts empty. Import the three files using the [API import commands above](#run-and-verify), with `GRAVITY_URL=http://localhost:8000`. After importing, use `local-lumenfield-token` in **Download CSV** to try the SMS export with the sample campaign mapping.

Run `docker compose logs app db` to troubleshoot startup. Run `docker compose down` to stop the stack and keep its data. Use `docker compose down -v` to delete the PostgreSQL volume and reset the demo.

its original schema. To run the PostgreSQL integration test, supply an empty disposable database via `POSTGRES_TEST_URL` and run `npm run test:postgres`.

## Assumptions

- Blue Mesa's `member_key` is authoritative within a tenant. Other source IDs resolve by an existing alias or a unique exact birth-date and phone match. The official exports contain birth year only, so it is insufficient for that fallback.
- A member page describes the open gaps at `snapshot_date`. A newer complete snapshot can close a previously reported gap omitted from that year. Qualifying claim evidence is matched by member, measure, and service year. The feed's received date orders revisions of the same derived claim.
- The call worklist includes active members with phone permission, a stored number, and an open gap. An opt-out blocks calls. Rank by risk, open gap count, then oldest last contact. Treat missing contact time as unknown and sort it first within otherwise equal priorities. Golden IDs break ties.

## Data issues, handling, and impact

| Observed in the supplied files | Handling | Result |
| --- | --- | --- |
| 30 normalized phone numbers occur on multiple member rows | Keep the tenant and export key as the identity | All 115 distinct member keys stay separate |
| UTC and offset timestamps, plus 23 missing last-contact times | Normalize valid timestamps to UTC and preserve missing values | Contact ordering is consistent and unknown dates stay visible |
| 10 pending members, 10 do-not-contact flags, and 4 rows without phone permission | Filter worklist eligibility using enrollment and both consent fields | Outreach excludes those rows when applying eligibility |
| Claims lack claim IDs and include four informational rows | Derive a key from member, code, and service date. Only a recognized measure marked `closes_gap` counts as closure evidence | Replays stay safe and informational claims preserve gap status |
| Four gap-closing claims arrive separately from the snapshot | Apply the matching service-year evidence before generating each worklist | Four gaps close and one member leaves the queue |

Rejected input rows are quarantined with a reason and can be replayed after correction. Application logs and URLs omit member identifiers. Worklist UI, live polling, metrics, and a full merge audit trail are outside this submission.

## Scaling note

For 5 million records per tenant, enqueue each 100-record page with tenant, feed, and delivery identity. Use bounded per-tenant queues and cap requests at the upstream rate of 10 per second. Slow publishers when queue depth or database latency rises. Retry transient failures with exponential backoff and respect upstream `Retry-After`. Acknowledge a page after its transaction commits. A repeated page returns its receipt and rows repeated in a different delivery are skipped by their version keys.

PostgreSQL gives transactional merge, replay, and quarantine updates, plus indexed tenant, source alias, and care-manager reads. A per-tenant writer lock keeps page and row decisions consistent and limits parallel write throughput for a single tenant. At higher volume, test a partitioned worker strategy that preserves identity and claim order. Measure lookup p95 under concurrent imports against the 200 ms target before claiming it.

## Lumenfield SMS export

`GET /v1/exports/lumenfield/sms` returns a fresh Blue Mesa CSV with `export_id,phone,campaign_code,language_code`. The vendor schedules the daily pull. The dedicated `LUMENFIELD_EXPORT_TOKEN` grants access only to this export.

The campaign uses `LUMENFIELD_MEASURE_YEAR` (2026 by default). Each eligible golden member contributes one row with a North American E.164 phone and an `en` or `es` language code. Eligibility requires an open gap after claim reconciliation and an explicit clear `contact_prefs.do_not_contact` flag. Deceased members are excluded. Malformed destinations go to a tenant-scoped quarantine with a reason code. The fixed gap priority is EED, BCS-E, then CBP.

The server stores each pseudonymous export ID against the member’s source aliases. If golden records consolidate, the earliest issued ID among their retained aliases survives. Each pull checks current consent, enrollment, and gaps. Replaying a downloaded file after new member updates is a vendor-side risk.

Set `LUMENFIELD_CAMPAIGNS` privately in the Render service Environment as a JSON object mapping the three measures to distinct codes of the form `RMD-` followed by one uppercase letter. Use the agreed production mapping there. A synced Render Blueprint generates the vendor token. For a manually configured service, add a distinct `LUMENFIELD_EXPORT_TOKEN` in its Environment. The status page has a **Download CSV** form for that token.

Start a local demo with these sample campaign codes and import the three fixture pages using the run steps above.

```sh
API_TOKEN=local-review-token LUMENFIELD_EXPORT_TOKEN=local-lumenfield-token \
  LUMENFIELD_CAMPAIGNS='{"EED":"RMD-X","BCS-E":"RMD-Y","CBP":"RMD-Z"}' npm start -- --demo
```

Use the token from your service environment for a hosted pull. For the local demo, use `local-lumenfield-token`.

```sh
curl -fsS "$GRAVITY_URL/v1/exports/lumenfield/sms" \
  -H "Authorization: Bearer $LUMENFIELD_EXPORT_TOKEN" \
  --output lumenfield-sms.csv
```

## AI-usage note
I used an AI-driven development lifecycle (AI-DLC). I created the initial schema and asked Codex to review it. I then supplied a short PRD based on the stakeholder kickoff, and Codex implemented the Express service, regression tests, and deployment documentation in small PRs. Comparing the first API draft with the full Stage 2 brief exposed a missing care-manager filter. I supplied the full brief, and Codex revised search and worklists around care-manager assignments. I chose the stack, provided the assessment exports, and merged the review PRs.
