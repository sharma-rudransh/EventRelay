ALTER TABLE destination_revisions
    ADD COLUMN verified_challenge uuid,
    ADD UNIQUE (organization_id,endpoint_id,verified_challenge),
    ADD CHECK (verified_challenge IS NULL OR url LIKE 'https://%');

ALTER TABLE receiver_proofs ADD COLUMN last_activation_test_at timestamptz;
ALTER TABLE delivery_attempts ADD COLUMN signing_revision integer CHECK (signing_revision > 0);
