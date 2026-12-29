# Gravity care-gap MVP

Node.js 24 and Express service for merging synthetic member and claims feeds into golden member records and a care-gap outreach worklist. The Render deployment uses managed PostgreSQL. The public walkthrough runs its own in-memory fixture database and leaves API data isolated.

## Run and verify

    npm install
    npm test
    npm run test:http
    npm start -- --demo

Open [the local demo](http://127.0.0.1:8000/) and step through **Open worklist**, **After claim import**, and **After replay**. Two source IDs link to Robert. His qualifying EED claim arrives 21 days after service and closes his last open gap. He leaves the call worklist. Replay returns the existing import receipt and the same queue.

For a durable local service, provision an empty PostgreSQL database and set DATABASE_URL and API_TOKEN.

    export DATABASE_URL='postgresql://USER:PASSWORD@HOST:5432/DATABASE'
    export API_TOKEN='replace-with-a-local-test-token'
    npm start

Run the PostgreSQL integration check using a fresh, disposable database.

    POSTGRES_TEST_URL='postgresql://USER:PASSWORD@HOST:5432/GRAVITY_TEST' npm run test:postgres

For MySQL development, the service also accepts MYSQL_URL and API_TOKEN. MySQL connections use TLS by default. Set MYSQL_CA_PEM if the provider supplies a private CA. An isolated local database may use MYSQL_TLS=0. Set MYSQL_TEST_TLS=0 for a disposable integration database without TLS.

    MYSQL_TEST_URL='mysql://USER:PASSWORD@HOST:3306/GRAVITY_TEST' npm run test:mysql

## API surface

| Method and path | Purpose |
| --- | --- |
| GET / | Public walkthrough of the synthetic scenario |
| GET /health | Database-backed readiness |
| POST /v1/ingest | Import one page of up to 100 member or claim records |
| GET /v1/ingest/{batch_id} | Read the receipt and quarantine reasons |
| POST /v1/quarantine/{id}/replay | Replay one row, with an optional corrected row |
| GET /v1/members/{id} | Read a golden member and current gaps |
| GET /v1/members/by-source/{source}/{id} | Resolve a source alias and read the golden member |
| GET /v1/queue?year=2026&limit=20&offset=0 | Read the ranked call worklist |

Use a bearer token for the durable API. The supplied JSON fixtures demonstrate supported field aliases and the page envelope. Map the Stage 2 export metadata onto this contract when the exports are available.

    curl -fsS http://127.0.0.1:8000/v1/ingest \
      -H "Authorization: Bearer $API_TOKEN" \
      -H 'Content-Type: application/json' \
      --data-binary @fixtures/enrollment.json

    curl -fsS 'http://127.0.0.1:8000/v1/queue?year=2026' \
      -H "Authorization: Bearer $API_TOKEN"

## Decisions

- **Identity.** Enrollment IDs anchor golden members. Secondary IDs link through an established alias or a unique exact birth-date and normalized-phone match. Ambiguous and unmatched rows are quarantined with reason codes.
- **Event time.** Profiles keep per-field versions in UTC, and last contact uses its own clock. Gap rows use the member, measure, and measure year. A claim’s service date determines the year, while its revision time orders corrections. A qualifying claim closes a reported-open gap even when the claim arrives late.
- **Replay.** Page receipts and normalized row digests cover repeat delivery and reshaped exports. A database row lock serializes merge writers. A page transaction commits receipts, accepted rows, and quarantine entries together. Savepoints isolate rejected rows. Indexed reads continue concurrently.
- **Call outreach.** The worklist requires explicit call eligibility and an open gap. Rank by risk, then open gap count, then oldest contact, with stable member IDs breaking ties. Call consent and the worklist query live separately from ingest. Future Lumenfield SMS export requirements can define their own channel eligibility and payload using the existing golden member and gap state.
- **Scale.** Golden-record lookups target p95 under 200 ms at approximately 208,000 members. The fixture checks establish behavior. The full export adapter, sustained ingestion, and production-scale latency need their own measurements.

## Render setup

Deploy the Blueprint from master. It provisions a free Node web service and a free PostgreSQL database in the same region. Render supplies the internal DATABASE_URL and generates API_TOKEN. The database accepts connections on Render’s private network. Free PostgreSQL storage expires 30 days after creation.

Verify the health endpoint and run the before, after, and replay walkthrough at the hosted URL. Run authenticated ingest and lookup to exercise the hosted PostgreSQL connection.

- [Deploy an Express service on Render](https://render.com/docs/deploy-node-express-app)
- [Configure Render Blueprints](https://render.com/docs/infrastructure-as-code)
