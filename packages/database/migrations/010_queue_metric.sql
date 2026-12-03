-- The monitor can read one installation-wide age without access to delivery rows.
CREATE VIEW queue_due_metric WITH (security_barrier = true) AS
SELECT floor(extract(epoch FROM statement_timestamp() - available_at) * 1000)::float8 AS age_ms
FROM deliveries
WHERE state IN ('pending','retry_wait','processing') AND available_at <= statement_timestamp()
ORDER BY available_at,id LIMIT 1;
