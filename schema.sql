CREATE TABLE IF NOT EXISTS ingest_writer (
    tenant_id VARCHAR(40) NOT NULL PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS members (
    tenant_id VARCHAR(40) NOT NULL,
    member_id VARCHAR(34) NOT NULL,
    display_name VARCHAR(120),
    date_of_birth DATE,
    phone VARCHAR(10),
    care_manager VARCHAR(120),
    enrollment_status VARCHAR(12) NOT NULL DEFAULT 'active'
        CHECK (enrollment_status IN ('active', 'pending', 'deceased')),
    preferred_language VARCHAR(24),
    contact_prefs JSON,
    risk_score DOUBLE PRECISION,
    call_opted_out INTEGER CHECK (call_opted_out IN (0, 1)),
    last_contact_at VARCHAR(32),
    last_contact_outcome VARCHAR(40),
    field_versions JSON NOT NULL,
    PRIMARY KEY (tenant_id, member_id)
);

CREATE TABLE IF NOT EXISTS member_aliases (
    tenant_id VARCHAR(40) NOT NULL,
    source VARCHAR(40) NOT NULL,
    source_member_id VARCHAR(100) NOT NULL,
    member_id VARCHAR(34) NOT NULL,
    PRIMARY KEY (tenant_id, source, source_member_id),
    FOREIGN KEY (tenant_id, member_id) REFERENCES members (tenant_id, member_id)
);

CREATE TABLE IF NOT EXISTS care_gaps (
    tenant_id VARCHAR(40) NOT NULL,
    member_id VARCHAR(34) NOT NULL,
    measure VARCHAR(16) NOT NULL,
    measure_year INTEGER NOT NULL,
    reported_status VARCHAR(6) NOT NULL CHECK (reported_status IN ('open', 'closed')),
    event_at VARCHAR(32) NOT NULL,
    source_priority INTEGER NOT NULL,
    closed_priority INTEGER NOT NULL,
    row_version VARCHAR(64) NOT NULL,
    PRIMARY KEY (tenant_id, member_id, measure, measure_year),
    FOREIGN KEY (tenant_id, member_id) REFERENCES members (tenant_id, member_id)
);

CREATE TABLE IF NOT EXISTS claims (
    tenant_id VARCHAR(40) NOT NULL,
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
    PRIMARY KEY (tenant_id, source, claim_id),
    FOREIGN KEY (tenant_id, member_id) REFERENCES members (tenant_id, member_id)
);

CREATE TABLE IF NOT EXISTS import_batches (
    tenant_id VARCHAR(40) NOT NULL,
    batch_id VARCHAR(32) NOT NULL,
    source VARCHAR(40) NOT NULL,
    feed VARCHAR(7) NOT NULL,
    page_digest VARCHAR(64) NOT NULL,
    created_at VARCHAR(32) NOT NULL,
    format VARCHAR(12) NOT NULL DEFAULT 'canonical',
    snapshot_date DATE,
    summary JSON NOT NULL,
    PRIMARY KEY (tenant_id, batch_id),
    UNIQUE (tenant_id, source, feed, page_digest)
);

CREATE TABLE IF NOT EXISTS applied_rows (
    tenant_id VARCHAR(40) NOT NULL,
    source VARCHAR(40) NOT NULL,
    feed VARCHAR(7) NOT NULL,
    record_id VARCHAR(100) NOT NULL,
    row_version VARCHAR(64) NOT NULL,
    PRIMARY KEY (tenant_id, source, feed, record_id, row_version)
);

CREATE TABLE IF NOT EXISTS quarantine (
    tenant_id VARCHAR(40) NOT NULL,
    quarantine_id VARCHAR(32) NOT NULL,
    batch_id VARCHAR(32) NOT NULL,
    line_number INTEGER NOT NULL,
    payload JSON NOT NULL,
    reason VARCHAR(150) NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    resolved_at VARCHAR(32),
    PRIMARY KEY (tenant_id, quarantine_id),
    UNIQUE (tenant_id, batch_id, line_number),
    FOREIGN KEY (tenant_id, batch_id) REFERENCES import_batches (tenant_id, batch_id)
);

CREATE TABLE IF NOT EXISTS lumenfield_sms_aliases (
    tenant_id VARCHAR(40) NOT NULL,
    source VARCHAR(40) NOT NULL,
    source_member_id VARCHAR(100) NOT NULL,
    export_id VARCHAR(36) NOT NULL,
    issued_at VARCHAR(24) NOT NULL,
    PRIMARY KEY (tenant_id, source, source_member_id)
);

CREATE TABLE IF NOT EXISTS lumenfield_sms_quarantine (
    tenant_id VARCHAR(40) NOT NULL,
    member_id VARCHAR(34) NOT NULL,
    reason VARCHAR(40) NOT NULL,
    PRIMARY KEY (tenant_id, member_id),
    FOREIGN KEY (tenant_id, member_id) REFERENCES members (tenant_id, member_id) ON DELETE CASCADE
);
