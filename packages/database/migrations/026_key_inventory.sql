CREATE INDEX api_keys_inventory ON api_keys (organization_id, created_at DESC, id DESC);
CREATE INDEX api_keys_active ON api_keys (organization_id) WHERE revoked_at IS NULL;
