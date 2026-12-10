ALTER TABLE api_keys ADD COLUMN request_id uuid;
CREATE UNIQUE INDEX api_keys_by_request ON api_keys (organization_id, request_id)
    WHERE request_id IS NOT NULL;
