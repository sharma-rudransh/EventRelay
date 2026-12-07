-- One bounded setup slot per endpoint. Keep the revision after revocation
-- so a delayed setup request cannot recreate a key using an old precondition.
CREATE TABLE endpoint_signing_keys (
    organization_id uuid NOT NULL,
    endpoint_id uuid NOT NULL,
    revision integer NOT NULL CHECK (revision > 0),
    master_id text CHECK (master_id ~ '^[a-zA-Z0-9_-]{1,32}$'),
    sealed bytea CHECK (octet_length(sealed) = 60),
    changed_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    CHECK ((master_id IS NULL) = (sealed IS NULL)),
    PRIMARY KEY (organization_id,endpoint_id),
    FOREIGN KEY (organization_id,endpoint_id)
        REFERENCES endpoints(organization_id,id) ON DELETE CASCADE
);
