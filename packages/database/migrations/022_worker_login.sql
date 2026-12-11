-- FOR SHARE requires UPDATE privilege on at least one column of each locked
-- table. A virtual constant grants that ability without a writable field.
ALTER TABLE endpoints ADD COLUMN worker_lock boolean GENERATED ALWAYS AS (true) VIRTUAL;
ALTER TABLE endpoint_signing_keys ADD COLUMN worker_lock boolean GENERATED ALWAYS AS (true) VIRTUAL;

CREATE TABLE worker_login_identity (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    cluster_id bigint NOT NULL,
    database_oid oid NOT NULL,
    login_oid oid NOT NULL
);
