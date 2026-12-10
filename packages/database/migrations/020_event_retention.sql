-- Stable defaults give pre-upgrade history a full grace period. No rows are deleted.
ALTER TABLE events ADD COLUMN retention_check_at timestamptz NOT NULL
    DEFAULT (statement_timestamp() + interval '720 hours');
CREATE INDEX events_due_for_retention ON events (retention_check_at, id);

-- available_at is a scheduling deadline, not a completion timestamp. Some
-- deliveries are canceled without ever producing an attempt.
ALTER TABLE deliveries ADD COLUMN state_changed_at timestamptz NOT NULL DEFAULT statement_timestamp();
CREATE FUNCTION stamp_delivery_state_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    NEW.state_changed_at := clock_timestamp();
    RETURN NEW;
END $$;
CREATE TRIGGER stamp_delivery_state_change BEFORE UPDATE OF state ON deliveries
    FOR EACH ROW WHEN (OLD.state IS DISTINCT FROM NEW.state)
    EXECUTE FUNCTION stamp_delivery_state_change();
