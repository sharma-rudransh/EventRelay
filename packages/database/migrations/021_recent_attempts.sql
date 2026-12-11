-- Support the operator's time-window report without scanning retained history.
CREATE INDEX delivery_attempts_by_start ON delivery_attempts (started_at);
