CREATE TABLE IF NOT EXISTS members (
    member_id TEXT PRIMARY KEY,
    display_name TEXT,
    date_of_birth TEXT,
    phone TEXT,
    risk_score DOUBLE PRECISION,
    opted_out INTEGER CHECK (opted_out IN (0, 1)),
    last_contact_at TEXT,
    field_versions TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS members_identity_idx ON members (date_of_birth, phone);

CREATE TABLE IF NOT EXISTS member_aliases (
    source TEXT NOT NULL,
    source_member_id TEXT NOT NULL,
    member_id TEXT NOT NULL REFERENCES members (member_id),
    PRIMARY KEY (source, source_member_id)
);

CREATE INDEX IF NOT EXISTS aliases_member_idx ON member_aliases (member_id);

CREATE TABLE IF NOT EXISTS care_gaps (
    member_id TEXT NOT NULL REFERENCES members (member_id),
    measure TEXT NOT NULL,
    measure_year INTEGER NOT NULL,
    reported_status TEXT NOT NULL CHECK (reported_status IN ('open', 'closed')),
    event_at TEXT NOT NULL,
    source_priority INTEGER NOT NULL,
    closed_priority INTEGER NOT NULL,
    row_version TEXT NOT NULL,
    PRIMARY KEY (member_id, measure, measure_year)
);

CREATE INDEX IF NOT EXISTS gaps_queue_idx
    ON care_gaps (measure_year, reported_status, member_id);

CREATE TABLE IF NOT EXISTS claims (
    source TEXT NOT NULL,
    claim_id TEXT NOT NULL,
    member_id TEXT NOT NULL REFERENCES members (member_id),
    measure TEXT NOT NULL,
    measure_year INTEGER NOT NULL,
    service_date TEXT NOT NULL,
    qualifies INTEGER NOT NULL CHECK (qualifies IN (0, 1)),
    event_at TEXT NOT NULL,
    void_priority INTEGER NOT NULL,
    row_version TEXT NOT NULL,
    PRIMARY KEY (source, claim_id)
);

CREATE INDEX IF NOT EXISTS claims_gap_idx
    ON claims (member_id, measure, measure_year, qualifies);

CREATE TABLE IF NOT EXISTS import_batches (
    batch_id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    feed TEXT NOT NULL,
    page_digest TEXT NOT NULL,
    created_at TEXT NOT NULL,
    summary TEXT NOT NULL,
    UNIQUE (source, feed, page_digest)
);

CREATE TABLE IF NOT EXISTS applied_rows (
    source TEXT NOT NULL,
    feed TEXT NOT NULL,
    record_id TEXT NOT NULL,
    row_version TEXT NOT NULL,
    PRIMARY KEY (source, feed, record_id, row_version)
);

CREATE TABLE IF NOT EXISTS quarantine (
    quarantine_id TEXT PRIMARY KEY,
    batch_id TEXT NOT NULL REFERENCES import_batches (batch_id),
    row_number INTEGER NOT NULL,
    payload TEXT NOT NULL,
    reason TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    resolved_at TEXT,
    UNIQUE (batch_id, row_number)
);
