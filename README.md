# Gravity care-gap MVP

FastAPI service for ingesting synthetic member and claims pages, resolving a golden member record, and serving a ranked outreach worklist.

## Run the demo

    python3 -m venv .venv
    source .venv/bin/activate
    python -m pip install -r requirements-dev.txt
    python -m unittest discover -s tests -v
    python -m uvicorn gravity.main:app --no-access-log

Open [the local demo](http://127.0.0.1:8000/) and use **Open worklist**, **After claim import**, then **After replay**. Robert and Bob resolve to one member using different source IDs. The eye exam occurred 21 days before its claim arrived. The claim closes Robert’s only open gap, so Nina moves to first in the queue. The opt-out fixture stays off the worklist throughout. Replay returns the same receipt and state.

The public demo runs the full import and query code on a fresh in-memory database on each run, using only bundled fixtures. Regular API imports persist in PostgreSQL when configured or SQLite locally. The public demo and the operational database have independent data.

## Data model

| Table | Key and role |
| --- | --- |
| members | Golden member ID. Holds current profile, eligibility, last contact, and per-field version metadata. |
| member_aliases | Source and source-local member ID. Maps each alias to the golden ID. |
| care_gaps | Golden member ID, measure, and measure year. Keeps the source-reported state and its event time. |
| claims | Source and claim ID. Keeps the latest revision, service date, measure, and qualification. An indexed evidence check derives effective gap state. |
| import_batches and applied_rows | Unique page receipt and unique normalized source record versions. Protect both exact retries and reshaped re-exports. |
| quarantine | Import receipt and row number. Stores the payload privately with the error code and replay status. |

### Input contract

Send a JSON page with a source, a feed of members or claims, and an array named rows with 1–100 records. The bundled pages in gravity/fixtures demonstrate supported shapes. Field aliases are defined in gravity/contracts.py. Map the Stage 2 metadata and exports there when they are available. The fixture claim qualification flag comes from the demo data contract.

    curl -fsS http://127.0.0.1:8000/v1/ingest \
      -H 'Content-Type: application/json' \
      --data-binary @gravity/fixtures/enrollment.json
    curl -fsS http://127.0.0.1:8000/v1/ingest \
      -H 'Content-Type: application/json' \
      --data-binary @gravity/fixtures/care-team.json
    curl -fsS 'http://127.0.0.1:8000/v1/queue?year=2026'
    curl -fsS http://127.0.0.1:8000/v1/ingest \
      -H 'Content-Type: application/json' \
      --data-binary @gravity/fixtures/late-claim.json
    curl -fsS 'http://127.0.0.1:8000/v1/members/by-source/enrollment/SYN-M-000123'
    curl -fsS http://127.0.0.1:8000/v1/ingest \
      -H 'Content-Type: application/json' \
      --data-binary @gravity/fixtures/late-claim.json

### Endpoints

| Method and path | Behavior |
| --- | --- |
| GET / | Three-step public synthetic demo. |
| GET /health | Database-backed readiness check. |
| POST /v1/ingest | Ingest a page and return its receipt. Valid new versions are counted as accepted, even if their business state is older than current state. |
| GET /v1/ingest/{batch_id} | Receipt, counts, row numbers, and safe quarantine reasons. |
| POST /v1/quarantine/{quarantine_id}/replay | Retry one failed row. An optional JSON body with a row property supplies a correction. |
| GET /v1/members/{member_id} | Agent lookup by golden ID. |
| GET /v1/members/by-source/{source}/{source_member_id} | Resolve an alias and return the same golden view. |
| GET /v1/queue?year=2026&limit=20&offset=0 | Ranked, paginated outreach queue. Pass the measure year explicitly for the demo. |

With API_TOKEN configured, all /v1 calls require an Authorization header with a Bearer token. Use the hosted service’s private environment value in a local client or the API docs’ authorization dialog. The demo, API documentation, and health check are public.

## Decisions and assumptions

- **Identity.** Enrollment source IDs anchor new golden members. Known aliases match directly. A new secondary alias requires exactly one member with the same birth date and normalized phone. A conflicting birth date, no candidate, or multiple candidates are reviewable issues. This assumes stable enrollment IDs and current identifying evidence across the demo feeds.
- **Clocks.** Profile fields use offset-aware event times normalized to UTC. Last contact uses its own timestamp. Enrollment wins profile ties after consent precedence. Source name and normalized record digest break remaining ties consistently. Gap ties prefer enrollment, then closed status at the same authority. An omitted value leaves the current value intact.
- **Claims.** Service date determines the measure year. The claim’s revision event time orders corrections, with service date at UTC midnight used when no revision time is supplied. A void wins an equal-time claim tie. A late qualifying claim can close a gap independently of the member snapshot clock. The synthetic fixture supplies qualification directly. A newer void can reopen a gap when the source still reports it open and there is no other qualifying claim.
- **Outreach.** Only explicitly eligible members with open gaps appear. Explicit opt-outs from any linked source suppress outreach. Only a newer enrollment opt-in can clear a known opt-out, and opt-out wins an equal-time tie. The default sort is risk score descending, open gap count descending, then oldest contact first, with never-contacted members first at that sort level and golden ID as the final tie-breaker. Read responses omit matching fields and quarantine payloads, and the demo keeps member payloads out of browser logs.
- **Durability.** One page transaction commits data, dedupe records, quarantine entries, and the receipt together. A savepoint isolates a rejected row. Imports serialize across app processes for consistent identity resolution. Indexed reads run concurrently. PostgreSQL uses a bounded connection pool. Page size and the write model fit the time-boxed slice. Live polling, sustained throughput, and production-volume latency remain to be validated.
- **Scope.** This is one plan with synthetic data. The golden-record lookup target is p95 below 200 ms at roughly 208,000 members. The bundled checks establish behavior on fixtures. A live adapter would paginate at 100 records and respect the declared 10 requests/sec rate limit. Ranking weights, additional identity evidence, and the full export contract depend on the Stage 2 inputs.

## Deploy from a private GitHub repository

From an extracted source bundle, authenticate as ApoorvTyagi with GitHub CLI. Verify the login before creating the repository.

    gh auth login --hostname github.com
    gh api user --jq .login
    git init -b main
    git add .
    git commit -m "Build Gravity care-gap demo"
    gh repo create ApoorvTyagi/gravity-care-gap-mvp --private --source=. --remote=origin --push

In the [Render dashboard](https://dashboard.render.com/), create a **Blueprint**, connect the private repository, and deploy the root render.yaml. It configures a free web service, an internal PostgreSQL database, a generated API token, and the health check. The web service’s URL is the app link. Keep the repo private and grant the reviewer the access specified by the test.

Once the service is healthy, open the home page and step through all three states. Check /health and exercise /v1/ingest and /v1/queue with the supplied fixture pages and the token to verify the hosted PostgreSQL path. The demo verifies merge behavior in its isolated fixture database. The authenticated check verifies hosted persistence.

## Stage 2 clock

| Time | Checkpoint |
| --- | --- |
| 0–15 min | Push the runnable slice and start the hosting build. Open the official export metadata and record the field mapping. |
| 15–40 min | Adapt the import boundary to the official sample pages. Verify the late claim and duplicate delivery locally. |
| 40–60 min | Deploy the working revision. Walk through the before, after, and replay states at the live URL. |
| 60–100 min | Verify reordered re-exports, stale updates, claim corrections, opt-outs, and mixed valid/invalid pages. |
| 100–120 min | Run authenticated hosted checks, verify reviewer access, and capture the actual inputs and results. |
| 120–140 min | Submit the app URL, repo link, written decisions, what you tested, and an accurate AI-use note. |

### Reference documentation

- [GitHub CLI repository creation](https://cli.github.com/manual/gh_repo_create)
- [Render Blueprints](https://render.com/docs/infrastructure-as-code)
- [Render free instance limits](https://render.com/docs/free)
