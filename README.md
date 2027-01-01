# Gravity Care

Tenant-scoped Express and PostgreSQL backend for replay-safe member and claim ingestion. It exposes golden records, care-manager search, and ranked call worklists.

## Run with Docker Compose

From the repository root, start Docker and run:

```sh
docker compose up --build -d --wait
curl -fsS http://localhost:8000/readyz
```

Open [the status page](http://localhost:8000/). Use `local-review-token` for **Load import status** and `local-lumenfield-token` for **Download CSV**. The database starts empty.

Run `docker compose logs app db` to troubleshoot startup. Run `docker compose down` to stop the stack and keep the database. Run `docker compose down -v` to delete the PostgreSQL volume and reset the data.

## Test with Bruno

Extract the bundled native Bruno collection. The unpacker uses `openssl` and `unzip`.

```sh
sh unpack-bruno.sh
```

Open the resulting **Gravity Care Docker** folder through **Open Collection** in Bruno and select the **Docker Compose** environment. If you changed the port or tokens, update `baseUrl`, `tenantToken`, and `exportToken` in that environment.

1. Run **Health**, **Readiness**, and **Import status**.
2. Import both member pages, then run **Golden member before claims**. Set `careManager` to the manager returned by lookup before running search and the worklist.
3. Run **Import claims**, then repeat lookup and worklist. The supplied late claim closes the matching gap.
4. Run the three replay requests and compare status. The supplied files should leave 115 golden members, 8 claims, and 3 import pages.
5. Run **Download SMS CSV** and **Reject tenant token for SMS** to check the four-column export and separate authentication.

The import requests include the three synthetic JSON fixtures. Use an empty database for the before-and-after claim comparison.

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

## Extended : Lumenfield SMS export

`GET /v1/exports/lumenfield/sms` returns a fresh Blue Mesa CSV with `export_id,phone,campaign_code,language_code`. The vendor schedules the daily pull. The dedicated `LUMENFIELD_EXPORT_TOKEN` grants access only to this export.

The campaign uses `LUMENFIELD_MEASURE_YEAR` (2026 by default). Each eligible golden member contributes one row with a North American E.164 phone and an `en` or `es` language code. Eligibility requires an open gap after claim reconciliation and an explicit clear `contact_prefs.do_not_contact` flag. Deceased members are excluded. Malformed destinations go to a tenant-scoped quarantine with a reason code. The fixed gap priority is EED, BCS-E, then CBP.

The server stores each pseudonymous export ID against the member’s source aliases. If golden records consolidate, the earliest issued ID among their retained aliases survives. Each pull checks current consent, enrollment, and gaps. Replaying a downloaded file after new member updates is a vendor-side risk.

Set `LUMENFIELD_CAMPAIGNS` privately in the Render service Environment as a JSON object mapping the three measures to distinct codes of the form `RMD-` followed by one uppercase letter. Use the agreed production mapping there. A synced Render Blueprint generates the vendor token. For a manually configured service, add a distinct `LUMENFIELD_EXPORT_TOKEN` in its Environment. The status page has a **Download CSV** form for that token.

## AI-usage note
I used an AI-driven development lifecycle (AI-DLC). I created the initial schema and asked Codex to review it. I then supplied a short PRD based on the stakeholder kickoff, and Codex implemented the Express service, regression tests, and deployment documentation in small PRs. Comparing the first API draft with the full Stage 2 brief exposed a missing care-manager filter. I supplied the full brief, and Codex revised search and worklists around care-manager assignments. I chose the stack, provided the assessment exports, and merged the review PRs.

## Sample screenshots

0. Status Page
<img width="789" height="780" alt="image" src="https://github.com/user-attachments/assets/1c53f612-f903-4919-8d20-28814baa641c" />

---

1. Import status
<img width="1261" height="617" alt="image" src="https://github.com/user-attachments/assets/a404977e-41dd-4f83-a3c4-dda4043b3872" />

---

2. Member search
<img width="1264" height="820" alt="image" src="https://github.com/user-attachments/assets/7dbe95eb-f973-4679-a525-363b496fc1b5" />

---

3. Worklist before claims
<img width="1262" height="804" alt="image" src="https://github.com/user-attachments/assets/8dd23dd1-00e9-4ae4-bfd0-92d7b8269e3d" />

---

4. Golden member lookup
<img width="1219" height="837" alt="image" src="https://github.com/user-attachments/assets/018e205c-e712-4f42-9a83-19073db1a0a7" />

---

5. Worklist after claim
<img width="1220" height="822" alt="image" src="https://github.com/user-attachments/assets/b931deba-7eb2-4943-92d8-15593275b74d" />
