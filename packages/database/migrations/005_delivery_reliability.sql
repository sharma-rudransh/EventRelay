ALTER TABLE deliveries DROP CONSTRAINT deliveries_state_check;
UPDATE deliveries SET state = 'dead_letter' WHERE state = 'failed';
ALTER TABLE deliveries
    ADD CHECK (state IN ('pending','processing','retry_wait','delivered','dead_letter')),
    ADD COLUMN cycle_start integer NOT NULL DEFAULT 0
        CHECK (cycle_start BETWEEN 0 AND attempt_count);

DROP INDEX deliveries_ready;
CREATE INDEX deliveries_ready ON deliveries (available_at, id)
    WHERE state IN ('pending','processing','retry_wait');

CREATE TABLE delivery_replays (
    delivery_id uuid NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
    after_attempt integer NOT NULL CHECK (after_attempt > 0),
    requested_by text REFERENCES "user"(id) ON DELETE SET NULL,
    requested_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (delivery_id, after_attempt)
);
