-- Cleanup locks deliveries against replay and completion. A generated column
-- satisfies PostgreSQL's UPDATE privilege requirement without a writable value.
ALTER TABLE deliveries ADD COLUMN retention_lock boolean GENERATED ALWAYS AS (true) VIRTUAL;

CREATE TABLE retention_login_identity (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    cluster_id bigint NOT NULL,
    database_oid oid NOT NULL,
    login_oid oid NOT NULL
);
