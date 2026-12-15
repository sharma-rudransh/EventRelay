# Operate EventRelay

Use the installation's Compose project and configuration. Start with the [queue report](#inspect-the-queue) for delayed deliveries or [logs](#trace-a-request) for a specific failure. For organization-level controls, use the [dashboard](dashboard.md).

## Check delivery health

`/health` checks whether the API process responds. Docker checks `/ready` instead: it asks PostgreSQL for `SELECT 1` through the API's pool, with a one-second response budget. `/ready` returns `503` if the probe fails, times out or the API is [shutting down](#shutdown-and-restart). A `200` does not test writes, schema compatibility, the worker or the receiver.

### Inspect the queue

If publishes succeed but deliveries appear stuck, check the worker and oldest due delivery. From the Compose checkout:

```sh
docker compose ps worker
docker compose logs worker
docker compose exec -T api node packages/database/src/queue-status-cli.ts
```

For native development, run `npm run --silent queue:status` with the operator's database settings. This read-only command reports one number for the whole installation; it is not a tenant API.

- `{"oldestDueAgeMs":null}`: no delivery is due to be claimed right now. A scheduled retry or a live worker lease does not count. An empty queue cannot tell you whether a worker is running.
- `{"oldestDueAgeMs":12000}`: the oldest claimable job became due 12 seconds ago, including jobs whose previous worker lease expired. Compare several samples; a growing age means work is waiting, not necessarily that the worker is stopped. Check `docker compose ps worker` and `docker compose logs worker`.
- A database error prints `Queue status unavailable` and exits nonzero. This is different from an empty queue.

**Investigate retries.** Run `npm run --silent queue:status -- --details`, or `docker compose exec -T api node packages/database/src/queue-status-cli.ts --details` in Compose. Use the operator's database settings. The report takes one read-only snapshot for the whole installation; the five-second monitor still reads only queue age and its login cannot run the detailed report.

- `asOf`, `oldestDueAgeMs`, `retries`: at the snapshot time, `due` counts deliveries waiting to retry now and `scheduled` counts deliveries waiting for a future retry. Both count only `retry_wait` rows. For example, after a 503, `oldestDueAgeMs: null` with `scheduled: 1` means a retry is waiting for its scheduled time. It does not mean the worker is stuck.
- `firstAttemptWait`: sample count and p95 milliseconds from event creation to the delivery's first recorded attempt. Only first attempts **started in the last 15 minutes** count. Retries and replays do not add another first attempt. No samples gives `p95Ms: null`.
- `attemptsLast15Minutes`: counts attempts started in that same window by their recorded outcome at `asOf`: `delivered`, `failed`, `abandoned`, or `unfinished` (no outcome recorded yet). A 503 followed by a 200 counts as one failed attempt and one delivered attempt, even though the retry backlog is now empty.
- `endpointsWithFailures`: up to ten endpoint IDs ordered by failed attempts in the window, highest first. An endpoint can remain listed after recovery. No payloads or destination URLs appear. A timeout, unavailable database or insufficient privileges exits nonzero with `Queue status unavailable`; an empty report exits successfully.

### Queue monitor

The Compose app starts an independent `queue-monitor`. Every five seconds it checks the oldest due delivery. At 30 seconds overdue it writes `ALERT queue overdue`; it writes `CLEARED queue overdue` once the oldest due age falls below the threshold. If PostgreSQL cannot be queried it reports `ALERT queue monitoring unavailable` instead. A failed query never clears an overdue alert. See `docker compose logs -f queue-monitor` for transitions or `docker compose ps` for current health. These are local alerts, with no external notification service.

The monitor's login can read only the queue-age metric among the application tables and views. A single monitor keeps its two open-alert flags in the `monitor-state` volume. After a restart or container replacement it compares those flags with its first samples, including recovery that happened while it was offline. An active alert can be repeated after a restart. Keep the volume across upgrades; deleting it discards the alert history needed to report an earlier recovery.

If the saved flags are malformed, the monitor moves the original file to `alerts.invalid-<id>.json` on the same volume, logs its name and resumes from current observations. Earlier recoveries are unknown. If the state cannot be read or written, the monitor continues sampling and reporting current alerts in memory, reports unhealthy, and retries storage on subsequent polls. Check available disk space and read/write access for the container's `node` user on `/var/lib/eventrelay-monitor`. Preserve the volume while repairing access. After repair, check the storage-restored log and current queue health.

## Trace a request

**Troubleshoot an API 500:** Take the `X-Request-ID` response header and find the matching `requestId` in `docker compose logs api`. The `api_request_error` JSON record contains the HTTP method, the configured route pattern (not the requested URL), and a safe error code. For example, `db_missing_relation` means PostgreSQL could not find a required table. Unknown causes use `internal_error`. The response body stays `{"error":"internal_error"}`. This is error logging, not an access log: ordinary client errors, rate limits, and an unavailable readiness probe do not create these records.

**Retry a failed sign-out:** If the API cannot confirm session deletion, it logs `session_deletion_failed` and returns `503` with `Retry-After: 1`. The browser keeps its cookie so it can retry the same sign-out request. Treat the session as active until sign-out succeeds.

With signup enabled, `account_creation_failed` distinguishes a failed account write from an ordinary duplicate signup, even though both return 422. If expired-session cleanup fails, the API returns a generic 500 with a request ID and preserves Better Auth’s cookie expirations so the browser can discard the stale session.

**Trace a worker attempt:** Find the event ID from the dashboard in `docker compose logs worker`. A `delivery_attempt_failed` record means PostgreSQL recorded a failed attempt, not necessarily a dead letter. Use `deliveryId` and `attempt` to match the history; `workerId` identifies the worker process. `httpStatus` is the observed response or `null`. The `reason` distinguishes HTTP responses, blocked destinations and recognized transport errors such as DNS, TLS, timeout or connection refusal; an unrecognized transport error stays `transport_unknown`.

`stale_completion` means PostgreSQL rejected a write because the attempt no longer owned a live lease. `completion_unconfirmed` means the database write ended in an error; check the delivery history before assuming the outcome. Completion retries emit at most one of these attempt records per send. Recorded successes and empty polls are quiet. The records omit payloads, URLs, headers, keys and raw error messages.

### Dashboard startup

The dashboard’s Content Security Policy allows same-origin scripts and the inline startup scripts identified by that page’s build hashes. Rebuild the dashboard and restart the API together: the API loads the hashes at startup. The API also sends headers that prevent framing and MIME sniffing and tell browsers not to send a referrer.

If the API logs `dashboard_csp_manifest_invalid` at startup, it could not load a valid dashboard policy. The API stays available, but browsers will block dashboard scripts until you restore a complete build and restart the API.

## Retries and dead letters

Each queued delivery has a **two-hour window** to start attempts. PostgreSQL stores the deadline and the next eligible time, shown as `nextAttemptAt` while waiting. Restarting a worker does not reset either time. A receiver outage can still fill the organization's 64 active delivery slots; a new publish that needs another slot receives `429 delivery_queue_full`.

Waiting between retries holds a queue slot, not a worker. If a publish would overflow the queue, it can retire that organization's expired waiting retries and reuse their slots. It does not discard a retry that still has time left or take a slot from an in-flight request. The two-hour deadline is not an alarm: without worker activity or a new publish, an expired row may still appear active. A receiver that accepts a connection but never responds occupies a worker for up to the request timeout each time it is tried.

Each delivery request has a five-second budget. A 2xx completes the delivery; a transport error, timeout, HTTP 408, 425, 429 or 5xx can be retried. The first wait is 0.5–1 second. The range doubles on each failure until it reaches 2.5–5 minutes. On retryable responses, `Retry-After` (whole seconds or a standard GMT HTTP date) can lengthen the wait to at most 15 minutes. Invalid or past values do not shorten ordinary backoff. If the next attempt cannot start before the deadline, the delivery goes to `dead_letter`. Permanent HTTP responses, including redirects, stop the delivery. If DNS returns any denied address, the worker opens no connection and schedules a bounded retry with fresh DNS. A worker missing the configured host or wrapping-key ID skips the job so another worker can send it.

A claim already in flight can finish after the two hours if its lease is still live. If no worker was available before the deadline, the next worker retires the expired delivery without sending HTTP. A cycle with no previous claim records that unsent claim as `abandoned`, with no HTTP status, so the owner has an attempt number to replay.

If the receiver processes a webhook and its response is lost, EventRelay may send it again. The controlled receiver deduplicates its local count by the stable `X-EventRelay-Delivery-Id` across retries and manual replays. This does not guarantee exactly-once HTTP delivery or protect a separate external side effect: each receiver must commit its own deduplication record together with the change it needs to protect.

To investigate or replay a dead letter, use the [Inbox](dashboard.md#failure-lab-and-inbox) or [API](api.md#replay-a-dead-letter).

## Controlled receiver

The receiver expects an `application/json` object with a nonblank `type` of up to 128 characters and a `data` object. Its sample effect is to increment a count for that event type. Before replying `200`, it records the signed delivery ID and increments the count in one transaction in its own SQLite file (using Node's built-in `node:sqlite`). A repeated delivery ID gets the same successful acknowledgement without a second increment. Two subscriptions to the same event get different delivery IDs and count separately. A storage error returns `503`; invalid requests, signing probes and intentional Failure Lab rejections don't apply the effect.

Compose keeps this file on the `receiver-data` volume across receiver replacements. With `npm run start:receiver` it lives under `apps/mock-receiver/tmp/receiver/`. The receiver stores delivery IDs and event types, not payloads or signing keys, and needs no access to the relay's PostgreSQL database. Keep this state as long as deliveries can be replayed. There is no automatic expiry: deleting the volume, restoring an older copy, or upgrading from the previous in-memory receiver leaves no record of some earlier deliveries.

Each attempt carries `X-EventRelay-Timestamp` (Unix seconds), `X-EventRelay-Delivery-Id`, `X-EventRelay-Event-Id`, and `X-EventRelay-Signature`. To verify, hex-decode the 32-byte secret and compute HMAC-SHA256 over the UTF-8 prefix `v1.<timestamp>.<delivery-id>.<event-id>.` followed by the exact uncompressed request body bytes. The signature is `v1=` followed by the lowercase hex digest. The receiver checks the digest before parsing JSON and allows five minutes of clock skew in either direction. A valid request can be repeated within that window; use the stable delivery ID to deduplicate effects. This installation key is for the single controlled receiver, not for distribution to tenants. Controlled subscriptions do not take a custom URL and the worker does not follow redirects.

**Signing readiness and key changes.** The worker probes `POST /ready/signing` only on the controlled receiver before claiming its deliveries. If the probe fails, controlled deliveries wait without spending attempts; configured verified HTTPS deliveries can still progress. A controlled `401` triggers another readiness check. An external `401` affects that delivery only. Each verified HTTPS attempt selects its endpoint's current key after DNS validation; see [key rotation](endpoint-signing.md#rotate-without-replacing-a-working-key-during-setup).

For upgrades, rotation or rollback, stop **all** workers first, deploy the receiver and matching worker version and key together, then restart workers. Older workers cannot perform this check. If a delivery already failed with `401`, confirm a signed delivery succeeds after recovery, then have its organization owner replay it; wait for queue capacity if replay returns `429`. Changing the key alone does not replay dead letters.

## Worker capacity and recovery

### Run concurrent workers

To start with three workers, add `--scale worker=3` before `api worker` in the [first Compose startup command](installation.md#start-the-services). For native development, run `npm run start:worker` in each of three terminals. Each process handles one delivery at a time, so three workers can make up to three simultaneous receiver requests. Workers skip rows locked by their peers.

The database accepts a completion only for the current attempt while its lease is live. It checks the deadline after obtaining the row lock, including when the completion had to wait. If the lease expires, a peer can reclaim the delivery and history records the original attempt as abandoned.

### Database timeouts

PostgreSQL enforces these limits on each service connection:

| Service | One SQL statement | Waiting for one lock | Idle in an open transaction |
| ------- | ----------------: | -------------------: | --------------------------: |
| API     |               3 s |               750 ms |                         5 s |
| Worker  |               5 s |                1.5 s |                        10 s |

These are separate from the five-second pool checkout limit and are not deadlines for a whole request. Migrations and maintenance commands inherit their database settings. If a publish times out during fan-out, its event insert rolls back; retry with the same idempotency key and body.

If a database lock or statement timeout prevents recording a delivery outcome, the worker retries the database write for the same attempt while its lease is live. It does not resend the webhook during that retry. A connection failure before a response is recorded as a failed attempt with no HTTP status and the normal retry backoff. An HTTP response retains its status and any applicable `Retry-After` delay. If the lease expires before the outcome is recorded, the delivery can be sent again or, if its retry window has closed, marked as a dead letter.

### Shutdown and restart

Docker automatically restarts PostgreSQL, the API, receiver, worker and queue monitor after a process exit. An intentional `docker compose stop` stays in effect until you start the service. Each worker's health check requires a completed poll within the last 30 seconds; empty polls count. Docker reports an unhealthy service but does not restart a still-running container solely for being unhealthy.

On SIGTERM or SIGINT, the API stops taking new connections, lets active HTTP requests finish, then closes its database pool. A `/ready` request handled during the drain returns `503`; a new connection after the listener closes is refused instead. The shutdown budget is eight seconds in total (Compose allows twelve). If the budget expires or a connection drops before a publish response arrives, the client may not know whether the event committed. Once the API is ready again, retry with the **same idempotency key and body**. Use bounded backoff; a matching retry of a committed event returns its original ID instead of creating a second event.

On the same signals, the worker stops starting claims and lets an in-flight delivery finish. It can retry recording the outcome until the original lease expires or 30 seconds after the signal, whichever comes first. It never resends the webhook during shutdown retries. A database write already in progress can finish after that cutoff. The process has a 42-second hard exit deadline, inside Compose’s 45-second grace period. If the outcome could not be recorded, the attempt remains subject to normal lease recovery, so a receiver that already accepted the webhook can see it again.

## Retention and backups

**Event history retention is opt-in.** The normal app profile does not expire history. To preview and enable the 30-day cleanup policy, see [Event retention](event-retention.md). Once an event is deleted, its publish idempotency key can create a new event and new deliveries.

For backups, see [Restore an EventRelay installation](installation-restore.md). For the disposable restore test, see [development checks](development.md#release-checks).
