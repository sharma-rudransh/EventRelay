CREATE INDEX events_by_organization_time ON events (organization_id, created_at);
CREATE INDEX active_deliveries_by_organization ON deliveries (organization_id)
    WHERE state IN ('pending','processing','retry_wait');
