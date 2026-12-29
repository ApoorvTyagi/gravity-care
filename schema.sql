CREATE TABLE IF NOT EXISTS ingest_writer (
    lock_id INTEGER NOT NULL PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS members (
    member_id VARCHAR(34) NOT NULL PRIMARY KEY,
    display_name VARCHAR(120),
    date_of_birth DATE,
    phone VARCHAR(10),
    risk_score DOUBLE PRECISION,
    call_opted_out INTEGER CHECK (call_opted_out IN (0, 1)),
    last_contact_at VARCHAR(32),
    field_versions JSON NOT NULL
);

CREATE TABLE IF NOT EXISTS member_aliases (
    source VARCHAR(40) NOT NULL,
    source_member_id VARCHAR(100) NOT NULL,
    member_id VARCHAR(34) NOT NULL,
    PRIMARY KEY (source, source_member_id),
    FOREIGN KEY (member_id) REFERENCES members (member_id)
);

CREATE TABLE IF NOT EXISTS care_gaps (
    member_id VARCHAR(34) NOT NULL,
    measure VARCHAR(16) NOT NULL,
    measure_year INTEGER NOT NULL,
    reported_status VARCHAR(6) NOT NULL CHECK (reported_status IN ('open', 'closed')),
    event_at VARCHAR(32) NOT NULL,
    source_priority INTEGER NOT NULL,
    closed_priority INTEGER NOT NULL,
    row_version VARCHAR(64) NOT NULL,
    PRIMARY KEY (member_id, measure, measure_year),
    FOREIGN KEY (member_id) REFERENCES members (member_id)
);

CREATE TABLE IF NOT EXISTS claims (
    source VARCHAR(40) NOT NULL,
    claim_id VARCHAR(100) NOT NULL,
    member_id VARCHAR(34) NOT NULL,
    measure VARCHAR(16) NOT NULL,
    measure_year INTEGER NOT NULL,
    service_date DATE NOT NULL,
    qualifies INTEGER NOT NULL CHECK (qualifies IN (0, 1)),
    event_at VARCHAR(32) NOT NULL,
    void_priority INTEGER NOT NULL,
    row_version VARCHAR(64) NOT NULL,
    PRIMARY KEY (source, claim_id),
    FOREIGN KEY (member_id) REFERENCES members (member_id)
);

CREATE TABLE IF NOT EXISTS import_batches (
    batch_id VARCHAR(32) NOT NULL PRIMARY KEY,
    source VARCHAR(40) NOT NULL,
    feed VARCHAR(7) NOT NULL,
    page_digest VARCHAR(64) NOT NULL,
    created_at VARCHAR(32) NOT NULL,
    summary JSON NOT NULL,
    UNIQUE (source, feed, page_digest)
);

CREATE TABLE IF NOT EXISTS applied_rows (
    source VARCHAR(40) NOT NULL,
    feed VARCHAR(7) NOT NULL,
    record_id VARCHAR(100) NOT NULL,
    row_version VARCHAR(64) NOT NULL,
    PRIMARY KEY (source, feed, record_id, row_version)
);

CREATE TABLE IF NOT EXISTS quarantine (
    quarantine_id VARCHAR(32) NOT NULL PRIMARY KEY,
    batch_id VARCHAR(32) NOT NULL,
    line_number INTEGER NOT NULL,
    payload JSON NOT NULL,
    reason VARCHAR(150) NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    resolved_at VARCHAR(32),
    UNIQUE (batch_id, line_number),
    FOREIGN KEY (batch_id) REFERENCES import_batches (batch_id)
);
