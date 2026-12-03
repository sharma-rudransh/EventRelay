ALTER TABLE deliveries ADD COLUMN retry_until timestamptz NOT NULL
    DEFAULT (statement_timestamp() + interval '2 hours');

-- Keep the age of already queued work, including a more recent owner replay.
-- Terminal deliveries stay terminal. Replay resets retry_until to its default.
UPDATE deliveries d SET retry_until = COALESCE(
    (SELECT r.requested_at FROM delivery_replays r
     WHERE r.delivery_id = d.id AND r.after_attempt = d.cycle_start),
    e.created_at
) + interval '2 hours'
FROM events e WHERE d.event_id = e.id
    AND d.state IN ('pending','processing','retry_wait');
