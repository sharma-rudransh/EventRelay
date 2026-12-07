-- A candidate is not a delivery destination. At most one per endpoint;
-- replacing it invalidates the previous nonce and any outstanding result.
CREATE TABLE receiver_proofs (
    organization_id uuid NOT NULL,
    endpoint_id uuid NOT NULL,
    challenge_id uuid NOT NULL DEFAULT gen_random_uuid(),
    url text NOT NULL CHECK (char_length(url) BETWEEN 1 AND 2048),
    proof_digest bytea NOT NULL CHECK (octet_length(proof_digest)=32),
    issued_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    expires_at timestamptz NOT NULL DEFAULT (statement_timestamp()+interval '10 minutes'),
    attempted_at timestamptz,
    verified_at timestamptz,
    PRIMARY KEY (organization_id,endpoint_id),
    FOREIGN KEY (organization_id,endpoint_id) REFERENCES endpoints(organization_id,id) ON DELETE CASCADE,
    CHECK (verified_at IS NULL OR (attempted_at IS NOT NULL AND verified_at < expires_at))
);
