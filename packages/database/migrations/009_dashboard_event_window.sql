-- The leading pair also serves the rolling tenant admission window from 006.
CREATE INDEX events_by_organization_recency ON events (organization_id, created_at DESC, id DESC);
DROP INDEX events_by_organization_time;
