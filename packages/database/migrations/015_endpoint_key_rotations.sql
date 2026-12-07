-- Preparing a replacement never updates the current envelope. Bound storage
-- to one candidate per key slot, including after a candidate times out.
CREATE TABLE endpoint_key_rotations (
    organization_id uuid NOT NULL,
    endpoint_id uuid NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    base_revision integer NOT NULL CHECK (base_revision > 0),
    master_id text NOT NULL CHECK (master_id ~ '^[a-zA-Z0-9_-]{1,32}$'),
    sealed bytea NOT NULL CHECK (octet_length(sealed) = 60),
    expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '15 minutes'),
    PRIMARY KEY (organization_id,endpoint_id),
    FOREIGN KEY (organization_id,endpoint_id)
        REFERENCES endpoint_signing_keys(organization_id,endpoint_id) ON DELETE CASCADE
);

-- Includes direct replacement and emergency revocation by the 014 API.
CREATE FUNCTION discard_endpoint_rotation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM endpoint_key_rotations
        WHERE organization_id=NEW.organization_id AND endpoint_id=NEW.endpoint_id;
    RETURN NULL;
END $$;
CREATE TRIGGER signing_revision_changed AFTER UPDATE OF revision ON endpoint_signing_keys
    FOR EACH ROW WHEN (OLD.revision <> NEW.revision) EXECUTE FUNCTION discard_endpoint_rotation();
