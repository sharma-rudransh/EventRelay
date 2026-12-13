# EventRelay

EventRelay is a webhook delivery platform in development. Its API accepts tenant-scoped events into PostgreSQL. A worker delivers matching events to the controlled demo receiver or an explicitly activated HTTPS receiver and records each attempt.

**Try one delivery:** With Node 24.20+ (24.x) and Docker Compose running, run `npm run demo` (`npm.cmd run demo` in Windows PowerShell). From a fresh checkout, this starts an isolated stack, publishes an `order.created` event, prints the receiver's recorded HTTP 200 and removes the demo data. No `.env` or host `npm ci` is needed. See the [developer quickstart](docs/quickstart.md) for the curl and Node publishers and a runnable receiver.

**Self-hosted HTTPS:** To serve the dashboard and API behind a same-host TLS proxy, follow the [HTTPS installation and delivery check](docs/self-hosted-https.md). The API and PostgreSQL host ports stay on loopback.

**Before inviting a team:** Every member can read the organization's full event payloads, including older events. Review [operator privacy and data handling](docs/operator-privacy.md) before granting access or sending real data.

See the [delivery architecture](docs/architecture.md) for the path from publish to receipt, what survives a restart and where duplicate effects must be prevented.

## Run locally

**Keep a local installation:** From a fresh checkout, use Node.js 24.20+ (24.x) and a running local Docker engine with Compose supporting `up --wait --wait-timeout`. Leave loopback ports 3000 and 55432 free. No host `npm ci` is needed. In a private terminal at the repository root, run:

| Platform           | Command           |
| ------------------ | ----------------- |
| Windows PowerShell | `.\bootstrap.ps1` |
| Linux or macOS     | `./bootstrap.sh`  |

Enter your email, save the generated password in a password manager and type `saved`. Setup creates the first account privately. Registration stays closed. Sign in at <http://127.0.0.1:3000>, create an organization and [publish your first webhook](docs/quickstart.md#publish-on-a-stack-you-keep).

Keep the generated `.env` private and [back it up with the installation](docs/installation-restore.md). Use `docker compose --profile app stop` to stop the stack. Rerun the same script in the same checkout to resume or retry setup. See [account setup and troubleshooting](docs/account-recovery.md#bootstrap-the-first-workspace) for interrupted runs. For upgrades, custom settings or a manually configured `.env`, use the instructions below.

### Manual setup and development

Use Node.js 24.20 or later in the 24.x line and its bundled npm. From the repository root, install the locked dependencies:

```powershell
npm.cmd ci
```

For first-time setup, copy `.env.example` to `.env` and set a private `PGPASSWORD`. Run `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"` five times. Save a separate value for each of `BETTER_AUTH_SECRET`, `WEBHOOK_SIGNING_KEY`, `API_DB_PASSWORD`, `WORKER_DB_PASSWORD` and `QUEUE_MONITOR_PASSWORD` in the ignored root `.env`. Keep them stable across restarts. Only the worker and controlled receiver need the webhook key. Use the same origin as `BETTER_AUTH_URL` when calling the API.

If the API logs `weak_auth_secret` during initialization, Better Auth considers the active authentication secret too predictable. The warning does not print the secret or stop startup.

**Account setup:** Signup is closed by default, including on upgrade. Follow [First owner and account recovery](docs/account-recovery.md) to open registration temporarily, create the first workspace and verify sign-in after closing registration. Direct smoke and browser checks that create accounts need signup open on their disposable stack; `check:release` sets this itself.

Use a dedicated PostgreSQL cluster for this stack. The Compose API connects as `eventrelay_api`. It manages authentication and tenant data across the installation; tenant authorization remains the API's responsibility. It can queue and replay deliveries and inspect attempts, but cannot write attempt history, change the installation schema or administer other logins. The migrator and login provisioners use the installation login. The optional [retention service](docs/event-retention.md) has its own login; the core stack does not need its password.

The worker connects as `eventrelay_worker`. It can read queued event data and signing material across tenants, lock the recipient and key during dispatch, update delivery leases and record attempts. It cannot read auth sessions or API keys, edit signing keys or destinations, or change the installation schema. The monitor reads only the queue-age view.

**Upgrading to migration 023 or rotating the API password:** Block new writes, then drain and stop every API instance. For an upgrade, stop workers and retention before migration. Set `API_DB_PASSWORD` to an independent random 64-character hex secret, then use the core startup command below. It runs `provision-api` before starting the API; an empty password fails provisioning. Before reopening writes, sign in, check an existing workspace and run the [detailed queue report](#check-delivery-health). Resume retention if previously enabled.

**Upgrading or rotating the worker password:** Block new writes, review pending retry deadlines, and stop all workers, including replicas. Drain time and migration time count against retry deadlines. Set `WORKER_DB_PASSWORD` to an independent 64-character hex secret in the installation environment, then use the core startup command below. Migration 022 preserves delivery IDs and history. The worker depends on successful provisioning; a missing password does not fall back to `PGPASSWORD`. After restart, check an actual delivery attempt and its receiver response. Have the owner review and replay eligible dead letters if deadlines expired during maintenance.

**Rolling back the worker on the same cluster:** Before switching to a worker that uses the installation login, [retire its restricted login and check for open sessions](docs/release.md#roll-back-the-worker-login-on-a-retained-cluster). Normal startup will not reactivate a disabled login.

The provisioners check the recorded cluster, database and role identity before rotating an existing password. If setup rejects an unrelated login or unexpected privileges, keep the affected service stopped and have the administrator review the conflict. Do not drop a pre-existing role to make setup pass. Password changes do not close existing sessions. If rolling the API back to a version using the installation login on the same cluster, have the administrator verify the registered API role, disable it (`NOLOGIN PASSWORD NULL`) and close its existing sessions. On re-upgrade, verify the same identity, enable `LOGIN` with the password still cleared, and run `provision-api` with a fresh secret before starting the API.

If monitor setup fails, check `docker compose logs provision-monitor`. If the registered monitor login has expired, have the database administrator renew its validity before rotation. Setup refuses to change an expired login’s password. Correct the credential or grants and run `docker compose --profile app up -d provision-monitor queue-monitor`. For rotation, stop the monitor first and replace the value in the ignored `.env` before running the same command. A reserved-name login from an older preview or a restore can lack a matching identity record. Have the database administrator inspect its grants and dependencies, retire or rename that login, and let setup create its own. On rollback, stop the monitor and disable the retired login; existing sessions must also be closed to retire its access immediately. Database-only native development requires no monitor credential.

Start the delivery services first. Once the first command succeeds, start the queue monitor:

```sh
docker compose --profile app up --build --wait api worker
docker compose --profile app up --wait queue-monitor
```

The first command runs the migrations and waits for the core services, including the receiver, to become healthy. The second provisions the monitor login and waits for the monitor. If provisioning fails, the API and worker are already serving; fix the monitor as described above. Starting everything in one Compose command can leave the worker unstarted if monitor setup fails while Compose is waiting for receiver health. The receiver is reachable inside the Compose network. Use `docker compose --profile app stop` to stop the services.

For native Node development, start only the database with `docker compose up --wait db`, then run `npm.cmd run db:migrate`. In separate terminals start `npm.cmd run start:api`, `npm.cmd run start:receiver` and `npm.cmd run start:worker`. Use `npm` outside Windows. When upgrading an existing installation, stop the application services before migrating; restart them together with matching code and webhook keys. Older workers are incompatible with the delivery states introduced in migration 005.

If migration fails with `canceling statement due to lock timeout` (`55P03`), the pending batch has rolled back. The migrator waits at most three seconds **per lock acquisition**, including when another migrator is running. A shorter configured lock timeout still applies. Let the competing transaction finish, then rerun the migration before starting the application. An index build can take longer once it has its locks; plan a maintenance window for populated upgrades.

## Exercise the services

The [OpenAPI contract](docs/openapi.yaml) describes the public API and the session calls used by the dashboard. Run `npm run check:openapi` to validate it locally.

**Event history retention is opt-in.** The normal app profile does not expire history. To preview and enable the 30-day cleanup policy, see [Event retention](docs/event-retention.md). Once an event is deleted, its publish idempotency key can create a new event and new deliveries.

For backups, see [Restore an EventRelay installation](docs/installation-restore.md). Run `npm run check:restore` to exercise a cold restore with synthetic data and two disposable PostgreSQL clusters.

For a new HTTPS receiver, choose **HTTPS setup (paused)** in **Endpoints**. [Verify and activate the receiver](docs/receiver-verification.md#activate-for-future-events) on an operator-approved host, review the destination and revision, then resume. Events published while paused are not backfilled. Already accepted deliveries keep their original URL through retry and replay.

**Upgrading to migration 027:** Apply migrations and provision the API before starting the updated services. Existing endpoints retain their enabled state. When resuming or adding subscriptions, API clients must send `expectedCurrentRevision` for destinations beyond revision 1. For a new replay to a previous destination, review the pinned recipient and supply the current revision too.

**Creation retries:** If organization or endpoint creation loses its response, retry with the same details in the same tab and account. The dashboard saves the pending details and request ID across reloads. API clients should send a fresh UUID in `Idempotency-Key` and the signed-in account ID in `X-EventRelay-Expected-User`. Repeat both on retry. A `200` confirms the original ID, `201` creates a new record, and a changed intent under the same ID returns `409`. Omitting the key makes each call a separate creation.

**Troubleshoot an API 500:** Take the `X-Request-ID` response header and find the matching `requestId` in `docker compose logs api`. The `api_request_error` JSON record contains the HTTP method, the configured route pattern (not the requested URL), and a safe error code. For example, `db_missing_relation` means PostgreSQL could not find a required table. Unknown causes use `internal_error`. The response body stays `{"error":"internal_error"}`. This is error logging, not an access log: ordinary client errors, rate limits, and an unavailable readiness probe do not create these records.

**Retry a failed sign-out:** If the API cannot confirm session deletion, it logs `session_deletion_failed` and returns `503` with `Retry-After: 1`. The browser keeps its cookie so it can retry the same sign-out request. Treat the session as active until sign-out succeeds.

**API key revocation:** New publishes recheck the key under a database lock before insertion. A publish that acquired that lock first can finish before revocation commits. Once revocation succeeds no new event can commit under that key. An already authenticated duplicate request may still confirm an earlier event, and previously queued deliveries continue.

**Inventory limits:** New organizations stop at 32 currently owned by the account (`EVENTRELAY_MAX_OWNED_ORGS`) or 256 across the installation (`EVENTRELAY_MAX_ORGS`). Each organization can have 32 active keys (`EVENTRELAY_MAX_ACTIVE_KEYS`) and issue 10 per rolling minute (`EVENTRELAY_KEYS_PER_MINUTE`), including keys revoked during that minute. Configure positive integers up to 100000 and recreate the API. Capacity returns 409; rate limiting returns 429. Lowering a limit preserves existing records, revocation and recovery of prior issuance requests. Organization and key lists return up to 50 results. Pass the `X-EventRelay-Next` value as `?after=` for the next page.

**Browser sessions:** Apply migration 025 before starting the updated API. Existing sessions may require a fresh sign-in. Sessions expire 24 hours after issuance or renewal; eligible interactive requests can renew at most once per hour, with a server-side ceiling seven days after sign-in. Dashboard polling and event payload reads neither renew sessions nor write cookies, so delayed responses cannot overwrite a newer sign-in. Sign out from the workspace, setup or connection recovery screen. Other tabs recheck the account on return. Save new API keys immediately. The one-time display clears after one minute, on tab hide, loss of connectivity or session verification, or when sign-out starts.

**Trace a worker attempt:** Find the event ID from the dashboard in `docker compose logs worker`. A `delivery_attempt_failed` record means PostgreSQL recorded a failed attempt, not necessarily a dead letter. Use `deliveryId` and `attempt` to match the history; `workerId` identifies the worker process. `httpStatus` is the observed response or `null`. The `reason` distinguishes HTTP responses, blocked destinations and recognized transport errors such as DNS, TLS, timeout or connection refusal; an unrecognized transport error stays `transport_unknown`.

`stale_completion` means PostgreSQL rejected a write because the attempt no longer owned a live lease. `completion_unconfirmed` means the database write ended in an error; check the delivery history before assuming the outcome. Completion retries emit at most one of these attempt records per send. Recorded successes and empty polls are quiet. The records omit payloads, URLs, headers, keys and raw error messages.

With signup enabled, `account_creation_failed` distinguishes a failed account write from an ordinary duplicate signup, even though both return 422. If expired-session cleanup fails, the API returns a generic 500 with a request ID and preserves Better Auth’s cookie expirations so the browser can discard the stale session.

For a [local demo and reproducible release benchmark](docs/release.md), use the dashboard with synthetic data or run `npm run check:release` against a fresh, disposable Compose project.

For a short [mixed dashboard and publishing check](docs/release.md#dashboard-and-publishing-capacity), run `node scripts/check-release.mjs --capacity smoke` with the `grafana/k6:1.0.0` image available locally. It uses two authenticated dashboard clients against 10,000 user records, sends six events and checks the receiver receipts.

In a [five-minute local benchmark](docs/release.md#five-minute-mixed-workload), 10 signed-in dashboard clients made 1,510 reads while one worker delivered all 300 events on the first attempt. At one event per second overall, p95 latency was 19 ms for dashboard reads, 34 ms for publishing and 514 ms for delivery to the controlled receiver.

### Delivery console and Failure Lab

If **API keys** loses a creation response, select **Retry key request** in the same browser tab, account and organization. The tab keeps the request across reloads, but never stores the token. If the key was created, the result identifies its exact ID even when several keys share a name. If you didn’t save its token, revoke the identified key before creating a replacement. **Refresh list** and **Revoke** work while the delivery overview is unavailable, provided the keys API is reachable. A retry started during that outage shows only the ID, even if the retry creates the key. Wait for reconnection if you need to save a new token.

As an organization owner, open **Events → Send event**, enter an event type and a JSON object, and select **Publish event**. No API key is needed. To see a delivery, first add an enabled subscription for that type under **Endpoints**. **Inspect event** opens the saved event and its delivery attempts.

If the response is lost, use **Retry submission**: it resends the same content with the original idempotency key. If your session expires, sign back into the same account in the same tab and reopen **Events → Send event** in that organization. An access refusal does not mean the original event was rejected. A confirmed payload validation error lets you edit and publish the corrected draft.

If a proxy rejects a retry as too large, check event and receiver history first. **Discard retry and edit** abandons the original key. A new submission could duplicate an event that was already accepted.

If another tab changes the signed-in account, the server refuses to publish the old account's submission and the dashboard refreshes the workspace.

Recovery stays in memory. After a reload or explicit sign-out, the original submission key is lost. **Events** lists only the latest 24 events; even an empty database lookup cannot rule out a send still in progress, and identical payloads can belong to different events. If the outcome remains uncertain, do not publish again with a new key. **Send another** intentionally starts a distinct event even if the content is identical.

Open `http://127.0.0.1:3000/` after starting the Compose app profile. The API serves the built Next.js dashboard on the same origin as the session cookie. For native development, run `npm run build:dashboard` after frontend changes and start the API, receiver and worker as above.

The dashboard’s Content Security Policy allows same-origin scripts and the inline startup scripts identified by that page’s build hashes. Rebuild the dashboard and restart the API together: the API loads the hashes at startup. The API also sends headers that prevent framing and MIME sniffing and tell browsers not to send a referrer.

If the API logs `dashboard_csp_manifest_invalid` at startup, it could not load a valid dashboard policy. The API stays available, but browsers will block dashboard scripts until you restore a complete build and restart the API.

Sign in with your bootstrap account, or create one while signup is open. Create an organization. Open **Endpoints** and add a subscription such as `order.created`. Pausing a subscription excludes it from new deliveries. Previously queued deliveries keep their destination.

When registration is closed, the sign-in page shows a notice above the email field instead of a signup link. After sign-in, the dashboard offers **Create organization** only to accounts with no memberships. Existing members go straight to their workspace; the organization switcher appears for accounts with multiple memberships. Adding an existing user is an owner action through the API, not a self-service join flow.

In **Failure Lab**, select an active endpoint and run **Temporary failure**. With matching worker and receiver versions, the receiver returns 503 for attempt one and 200 for a later attempt. If the first worker lease expires before the request is sent, the receiver can see attempt two first. Check the recorded HTTP statuses to confirm the scenario. **Permanent rejection** returns 410 and produces a dead letter. Owners can run one scenario per request and replay a dead letter. Members can inspect events and full payloads in their own organization. Lab runs use the normal tenant rate and queue limits.

**Overview** summarizes deliveries for the latest 24 events. **Events** shows delivery states and the latest six attempts per delivery. Expand **Event payload** to fetch the body after a new membership check. Closing it, changing events, hiding the tab or losing the dashboard connection clears the displayed payload. Reconnecting refreshes delivery metadata while keeping the selected event.

Visible dashboards normally wait two seconds between polls. Pending or processing deliveries in the selected event shorten the wait to 250 ms. For scheduled retries, the dashboard uses the earliest remaining wait reported by PostgreSQL, bounded between 250 ms and two seconds. Hidden tabs pause polling.

**Upgrading dashboard clients:** Deploy the API and dashboard together and reload open tabs. `GET /v1/organizations/:org/dashboard` no longer returns `detail.data`, even with `?event=`. To inspect the body, use `GET /v1/organizations/:org/events/:id/payload` with the session cookie and `X-EventRelay-Expected-User` from the `X-EventRelay-User-ID` header of `GET /v1/organizations`. A missing or mismatched account returns `412`; a missing event or membership returns `404`. Bearer-key clients still read the event at `GET /v1/events/:id`; see [Reading older attempts](#reading-older-attempts) for the delivery history change.

Email signup and sign-in now return only `user.id` in JSON. Use the HttpOnly session cookie for authentication. `GET /api/auth/get-session` returns `user.id`, `session.id` and `session.expiresAt`, or `null` when signed out. For targeted revocation, a fresh session can explicitly request `GET /api/auth/list-sessions` and pass the chosen session's `token` to `POST /api/auth/revoke-session`. Keep that list private.

Session listing uses a separate in-memory limit per account, shared across that account's devices. Other accounts using the same proxy have independent limits. After 100 admitted requests without a 10-second break, wait for the cooldown indicated by `X-Retry-After` on the `429` response. Revocation itself remains available during the cooldown.

To run the browser checks against a disposable running stack, run `npx playwright install chromium` and `npm run test:browser`. The tests create accounts, organizations and deliveries. Set `PLAYWRIGHT_BASE_URL` if the API uses a different origin, or `PLAYWRIGHT_CHANNEL=chrome` to use an installed Chrome browser.

To verify delivery inbox recovery, run `npm run build:dashboard` and `npm run test:inbox` with the same PostgreSQL settings as `npm run test:db`. This browser check starts its own loopback API and receiver, uses an isolated database schema, and removes it afterward.

An application-only downgrade across migration 005 is unsupported: pre-005 workers cannot process scheduled retries. Prefer a forward fix. If a downgrade across that boundary is unavoidable, stop publishers and workers and plan a coordinated restore of matching application code and a verified pre-upgrade database backup. A restore can discard newer events and attempt history; reconcile those changes before restarting traffic.

During a rollback across migration 007, keep event publishing stopped while an older publisher is deployed. That publisher ignores saved subscription pauses and can create deliveries for disabled endpoints. Resume publishing after a compatible version is running and the owner has checked the paused subscriptions. Any deliveries already created keep their destination.

A pre-007 backup cannot contain endpoint pauses. Before restoring it, save the paused endpoint IDs with their organization IDs and reconcile any events or attempts newer than the backup. After upgrading again, reapply the pauses before reopening publishing: migration 007 enables existing endpoints by default. See the [rollback rehearsal](docs/release.md#rehearse-a-publisher-rollback-across-migration-007).

```powershell
Invoke-RestMethod http://127.0.0.1:3000/health

Invoke-RestMethod http://127.0.0.1:4000/health
```

| Request                                       | Expected result                                                           |
| --------------------------------------------- | ------------------------------------------------------------------------- |
| `GET /health` on port 3000                    | `200 {"status":"ok"}`                                                     |
| `GET /ready` on port 3000                     | `200 {"status":"ready"}` or `503 {"status":"unavailable"}`                |
| Signed `POST /webhooks` on port 4000          | `200 {"received":true,"type":"order.created"}` for an order.created event |
| Missing, incorrect or expired signature       | 401                                                                       |
| Signed malformed JSON or invalid event fields | 400                                                                       |
| Request or serialized delivery over 64 KiB    | 413 (compact decimal exponents can expand when normalized)                |
| Unsupported content type or encoding          | 415                                                                       |

The receiver expects an `application/json` object with a nonblank `type` of up to 128 characters and a `data` object. Its sample effect is to increment a count for that event type. Before replying `200`, it records the signed delivery ID and increments the count in one transaction in its own SQLite file (using Node's built-in `node:sqlite`). A repeated delivery ID gets the same successful acknowledgement without a second increment. Two subscriptions to the same event get different delivery IDs and count separately. A storage error returns `503`; invalid requests, signing probes and intentional Failure Lab rejections don't apply the effect.

Compose keeps this file on the `receiver-data` volume across receiver replacements. With `npm run start:receiver` it lives under `apps/mock-receiver/tmp/receiver/`. The receiver stores delivery IDs and event types, not payloads or signing keys, and needs no access to the relay's PostgreSQL database. Keep this state as long as deliveries can be replayed. There is no automatic expiry: deleting the volume, restoring an older copy, or upgrading from the previous in-memory receiver leaves no record of some earlier deliveries.

Each attempt carries `X-EventRelay-Timestamp` (Unix seconds), `X-EventRelay-Delivery-Id`, `X-EventRelay-Event-Id`, and `X-EventRelay-Signature`. To verify, hex-decode the 32-byte secret and compute HMAC-SHA256 over the UTF-8 prefix `v1.<timestamp>.<delivery-id>.<event-id>.` followed by the exact uncompressed request body bytes. The signature is `v1=` followed by the lowercase hex digest. The receiver checks the digest before parsing JSON and allows five minutes of clock skew in either direction. A valid request can be repeated within that window; use the stable delivery ID to deduplicate effects. This installation key is for the single controlled receiver, not for distribution to tenants. Subscriptions cannot specify a URL and the worker does not follow redirects.

**Signing readiness and key changes.** The worker probes `POST /ready/signing` only on the controlled receiver before claiming its deliveries. If the probe fails, controlled deliveries wait without spending attempts; configured verified HTTPS deliveries can still progress. A controlled `401` triggers another readiness check. An external `401` affects that delivery only. Each verified HTTPS attempt selects its endpoint's current key after DNS validation; see [key rotation](docs/endpoint-signing.md#rotate-without-replacing-a-working-key-during-setup).

For upgrades, rotation or rollback, stop **all** workers first, deploy the receiver and matching worker version and key together, then restart workers. Older workers cannot perform this check. If a delivery already failed with `401`, confirm a signed delivery succeeds after recovery, then have its organization owner replay it; wait for queue capacity if replay returns `429`. Changing the key alone does not replay dead letters.

## Publish and inspect an event

1. As an organization owner, send `POST /v1/organizations/:org/endpoints` with the session cookie, `X-EventRelay-Request: 1` and `{"type":"order.created"}`. Each registration creates one subscription to the controlled receiver.
2. Use a bearer key with `events:publish` to send `POST /v1/events`. Set `Content-Type: application/json` and `Idempotency-Key` (1–128 ASCII letters, digits, dots, underscores, colons or hyphens). Send a body such as `{"type":"order.created","data":{"orderId":"demo-1"}}`.
3. A `202` response contains the event ID after the event and its matching deliveries commit together. An event with zero subscriptions is still accepted. Reusing the key within the organization with the same type and JSON data returns `200` and the original ID. Changed content returns `409`. The API accepts up to 64 KiB of uncompressed JSON, with at most 64 levels below the data object. Send large integer identifiers as strings to preserve their digits.
4. Use an `events:read` bearer key from the same organization on `GET /v1/events/:id/deliveries` to see each delivery, its state, and its attempts with timestamps, outcome and HTTP status.

### Reading older attempts

**Client upgrade:** The first response now includes the latest 25 attempts per delivery, in ascending attempt order. `attempts.length` counts this page only. Replays travel with their triggering attempt (`afterAttempt`), even if the following attempt is on another page.

For a complete history, follow each delivery's `nextCursor` separately. Send it as the URL-encoded `after` parameter on the same event URL with the same read permission. Each continuation returns just that delivery. Prepend the older attempts and replays to that delivery's arrays until `nextCursor` is `null`. Clients that only need the latest result can keep reading the last attempt on the first page.

The cursor uses attempt numbers, so new attempts do not shift older pages. This is a live read: refresh the first page to see new attempts, replays or a completed in-flight attempt. A malformed cursor returns `400`; a missing or foreign event, or a delivery from another event, returns `404`.

### Tenant traffic limits

Each organization can register 16 subscriptions, accept 60 new events in a rolling minute, and have 64 active deliveries (pending, processing, or waiting to retry). These limits are shared across its keys and API processes. Publishing reserves room for the entire fan-out or accepts nothing. A duplicate of an accepted publish still returns its original ID even when the queue is full.

Registration at capacity returns `409 subscription_limit`. A rate-limited publish returns `429 publish_rate_limited` with `Retry-After: 60`. A publish or owner replay that would exceed queue capacity returns `429 delivery_queue_full` with `Retry-After: 1`; retry with the same publish key after capacity frees up. These are admission limits, not dedicated worker slots or a latency guarantee.

When several organizations have work ready, workers share claims among them, taking current delivery leases into account. One organization can still use every available worker when no other organization is ready. In-flight requests finish normally; a single busy worker cannot interrupt a slow request to serve another tenant. See the [worker fairness measurements](docs/release.md#worker-fairness-comparison).

A busy admission returns `429 admission_busy` and `Retry-After: 1`. API-key publishes queue per organization in each API process; up to 16 more wait for at most a second without holding database connections. Dashboard sends, subscription changes and replay use organization-and-actor lanes. A competing database tenant lock returns backpressure immediately, including across API processes. Retry a publish with its original idempotency key. An API-key retry can return an already accepted event without acquiring the admission lock. A dashboard retry still checks ownership under the lock and may receive `429` before it can confirm the original event.

### Check delivery health

`/health` checks whether the API process responds. Docker checks `/ready` instead: it asks PostgreSQL for `SELECT 1` through the API's pool, with a one-second response budget. A `503` means the database could not be reached or queried in time. A `200` does not test writes, schema compatibility, the worker or the receiver.

PostgreSQL enforces these limits on each service connection:

| Service | One SQL statement | Waiting for one lock | Idle in an open transaction |
| ------- | ----------------: | -------------------: | --------------------------: |
| API     |               3 s |               750 ms |                         5 s |
| Worker  |               5 s |                1.5 s |                        10 s |

These are separate from the five-second pool checkout limit and are not deadlines for a whole request. Migrations and maintenance commands inherit their database settings. If a publish times out during fan-out, its event insert rolls back; retry with the same idempotency key and body.

If a database lock or statement timeout prevents recording a delivery outcome, the worker retries the database write for the same attempt while its lease is live. It does not resend the webhook during that retry. A connection failure before a response is recorded as a failed attempt with no HTTP status and the normal retry backoff. An HTTP response retains its status and any applicable `Retry-After` delay. If the lease expires before the outcome is recorded, the delivery can be sent again or, if its retry window has closed, marked as a dead letter.

The Compose app starts an independent `queue-monitor`. Every five seconds it checks the oldest due delivery. At 30 seconds overdue it writes `ALERT queue overdue`; it writes `CLEARED queue overdue` once the oldest due age falls below the threshold. If PostgreSQL cannot be queried it reports `ALERT queue monitoring unavailable` instead. A failed query never clears an overdue alert. See `docker compose logs -f queue-monitor` for transitions or `docker compose ps` for current health. These are local alerts, with no external notification service.

The monitor's login can read only the queue-age metric among the application tables and views. A single monitor keeps its two open-alert flags in the `monitor-state` volume. After a restart or container replacement it compares those flags with its first samples, including recovery that happened while it was offline. An active alert can be repeated after a restart. Keep the volume across upgrades; deleting it discards the alert history needed to report an earlier recovery.

If the saved flags are malformed, the monitor moves the original file to `alerts.invalid-<id>.json` on the same volume, logs its name and resumes from current observations. Earlier recoveries are unknown. If the state cannot be read or written, the monitor continues sampling and reporting current alerts in memory, reports unhealthy, and retries storage on subsequent polls. Check available disk space and read/write access for the container's `node` user on `/var/lib/eventrelay-monitor`. Preserve the volume while repairing access. After repair, check the storage-restored log and current queue health.

Docker automatically restarts the API, receiver, worker and queue monitor after a process exit. An intentional `docker compose stop` stays in effect until you start the service. Each worker's health check requires a completed poll within the last 30 seconds; empty polls count. Docker reports an unhealthy service but does not restart a still-running container solely for being unhealthy.

On SIGTERM or SIGINT, the API stops taking new connections, lets active HTTP requests finish, then closes its database pool. A `/ready` request handled during the drain returns `503`; a new connection after the listener closes is refused instead. The shutdown budget is eight seconds in total (Compose allows twelve). If the budget expires or a connection drops before a publish response arrives, the client may not know whether the event committed. Once the API is ready again, retry with the **same idempotency key and body**. Use bounded backoff; a matching retry of a committed event returns its original ID instead of creating a second event.

On the same signals, the worker stops starting claims and lets an in-flight delivery finish. It can retry recording the outcome until the original lease expires or 30 seconds after the signal, whichever comes first. It never resends the webhook during shutdown retries. A database write already in progress can finish after that cutoff. The process has a 42-second hard exit deadline, inside Compose’s 45-second grace period. If the outcome could not be recorded, the attempt remains subject to normal lease recovery, so a receiver that already accepted the webhook can see it again.

If publishes succeed but deliveries appear stuck, run `npm run --silent queue:status` with the operator's database settings. In Compose, use `docker compose exec -T api node packages/database/src/queue-status-cli.ts`. This read-only command reports one number for the whole installation; it is not a tenant API.

- `{"oldestDueAgeMs":null}`: no delivery is due to be claimed right now. A scheduled retry or a live worker lease does not count. An empty queue cannot tell you whether a worker is running.
- `{"oldestDueAgeMs":12000}`: the oldest claimable job became due 12 seconds ago, including jobs whose previous worker lease expired. Compare several samples; a growing age means work is waiting, not necessarily that the worker is stopped. Check `docker compose ps worker` and `docker compose logs worker`.
- A database error prints `Queue status unavailable` and exits nonzero. This is different from an empty queue.

**Investigate retries.** Run `npm run --silent queue:status -- --details`, or `docker compose exec -T api node packages/database/src/queue-status-cli.ts --details` in Compose. Use the operator's database settings. The report takes one read-only snapshot for the whole installation; the five-second monitor still reads only queue age and its login cannot run the detailed report.

- `asOf`, `oldestDueAgeMs`, `retries`: at the snapshot time, `due` counts deliveries waiting to retry now and `scheduled` counts deliveries waiting for a future retry. Both count only `retry_wait` rows. For example, after a 503, `oldestDueAgeMs: null` with `scheduled: 1` means a retry is waiting for its scheduled time. It does not mean the worker is stuck.
- `firstAttemptWait`: sample count and p95 milliseconds from event creation to the delivery's first recorded attempt. Only first attempts **started in the last 15 minutes** count. Retries and replays do not add another first attempt. No samples gives `p95Ms: null`.
- `attemptsLast15Minutes`: counts attempts started in that same window by their recorded outcome at `asOf`: `delivered`, `failed`, `abandoned`, or `unfinished` (no outcome recorded yet). A 503 followed by a 200 counts as one failed attempt and one delivered attempt, even though the retry backlog is now empty.
- `endpointsWithFailures`: up to ten endpoint IDs ordered by failed attempts in the window, highest first. An endpoint can remain listed after recovery. No payloads or destination URLs appear. A timeout, unavailable database or insufficient privileges exits nonzero with `Queue status unavailable`; an empty report exits successfully.

Migration 021 indexes attempt start times for the report. On an existing installation, schedule the index build in a maintenance window; it can block attempt writes until it finishes.

### Retries and dead letters

Each queued delivery has a **two-hour window** to start attempts. PostgreSQL stores the deadline and the next eligible time, shown as `nextAttemptAt` while waiting. Restarting a worker does not reset either time. A receiver outage can still fill the organization's 64 active delivery slots; a new publish that needs another slot receives `429 delivery_queue_full`.

Waiting between retries holds a queue slot, not a worker. If a publish would overflow the queue, it can retire that organization's expired waiting retries and reuse their slots. It does not discard a retry that still has time left or take a slot from an in-flight request. The two-hour deadline is not an alarm: without worker activity or a new publish, an expired row may still appear active. A receiver that accepts a connection but never responds occupies a worker for up to the request timeout each time it is tried.

Each delivery request has a five-second budget. A 2xx completes the delivery; a transport error, timeout, HTTP 408, 425, 429 or 5xx can be retried. The first wait is 0.5–1 second. The range doubles on each failure until it reaches 2.5–5 minutes. On retryable responses, `Retry-After` (whole seconds or a standard GMT HTTP date) can lengthen the wait to at most 15 minutes. Invalid or past values do not shorten ordinary backoff. If the next attempt cannot start before the deadline, the delivery goes to `dead_letter`. Permanent HTTP responses, including redirects, stop the delivery. If DNS returns any denied address, the worker opens no connection and schedules a bounded retry with fresh DNS. A worker missing the configured host or wrapping-key ID skips the job so another worker can send it.

A claim already in flight can finish after the two hours if its lease is still live. If no worker was available before the deadline, the next worker retires the expired delivery without sending HTTP. A cycle with no previous claim records that unsent claim as `abandoned`, with no HTTP status, so the owner has an attempt number to replay.

**Find a delivery without its event ID.** With an owner or member session cookie, request `GET /v1/organizations/:org/deliveries?status=dead_letter&eventType=order.created`. To investigate one day, add e.g. `from=2026-12-07T00:00:00Z&until=2026-12-08T00:00:00Z` (event creation time, start inclusive, end exclusive). Narrow by `endpointId` or look up a known `deliveryId`. A retry inbox uses `status=retry_wait`.

Each item includes the delivery and event IDs, current state, attempt count, most recent attempt outcome and HTTP status, and the next scheduled retry time. A null HTTP status means no response status was recorded for that attempt. Use the returned `eventId` with `GET /v1/organizations/:org/dashboard?event=<eventId>` for the inspector, even outside the latest 24 events. Search pages contain metadata only. Pages default to 25 items (`limit=1`–`100`); pass `nextCursor` as `after` with the same filters until it is null. Start again from the first page to see new arrivals or changed states.

Each API instance admits two delivery searches at a time so searches cannot occupy all five API database connections. If you receive `429 delivery_search_busy`, wait for `Retry-After` (one second), then request the same page.

In the dashboard, open **Inbox** to find deliveries beyond the 24 recent events. It opens on dead letters. Choose **Scheduled retries** to see the latest result and next retry time, or **All statuses** to look up a delivery after it succeeds. Choose **Search** to apply filters; time filters use event creation time in your local time zone, including the start and excluding the end. Open a result to inspect that delivery’s attempts. An owner can replay an eligible dead letter from the inspector. **Back to results** refreshes the same page and filters, so a recovered delivery leaves the dead-letter list.

To replay a dead letter, an organization owner sends `POST /v1/organizations/:org/deliveries/:id/replay` with their session cookie, `X-EventRelay-Request: 1`, and a JSON body such as `{"afterAttempt":3}`. Use the last attempt number from the delivery history when making the replay decision. Missing or invalid attempt numbers return `400`. A new replay returns `202`, keeps the IDs and history, and starts a fresh two-hour window.

If the response is lost, retry with **the same attempt number**. A `200` confirms that replay was already accepted; it does not enqueue another delivery, even if the delivery has since failed again. A stale or inapplicable attempt with no accepted replay returns `409`. A new replay decision requires a fresh read of the dead letter. Members and owners of other organizations receive `404` for valid replay requests.

If the receiver processes a webhook and its response is lost, EventRelay may send it again. The controlled receiver deduplicates its local count by the stable `X-EventRelay-Delivery-Id` across retries and manual replays. This does not guarantee exactly-once HTTP delivery or protect a separate external side effect: each receiver must commit its own deduplication record together with the change it needs to protect.

**Upgrading across migration 008:** Stop incoming API traffic, let in-flight requests finish, and stop all old API instances and workers before migrating. Apply 008, start the matching API and workers, then reopen traffic. Existing active deliveries keep a deadline based on their original event or latest replay. Terminal deliveries stay terminal.

An old API can accept an owner replay without renewing its deadline. If that happened during a mixed-version rollout, repeating the same replay request only confirms the recorded decision. After the upgrade, read the delivery history; if the delivery was retired again, replay using its new last attempt number. For a rollback, pause traffic and stop both services again. Old workers revert to three attempts even if the new column is present. Prefer a forward fix; use a coordinated restore if the old policy and database state must both be restored.

### Run concurrent workers

To start with three workers, add `--scale worker=3` before `api worker` in the first startup command above. For native development, run `npm run start:worker` in each of three terminals. Each process handles one delivery at a time, so three workers can make up to three simultaneous receiver requests. Workers skip rows locked by their peers.

The database accepts a completion only for the current attempt while its lease is live. It checks the deadline after obtaining the row lock, including when the completion had to wait. If the lease expires, a peer can reclaim the delivery and history records the original attempt as abandoned.

## Verify

### Identity and tenant access

Better Auth handles local email/password accounts and issues an HTTP-only session cookie. Use a cookie jar across requests. Base URL for local development is `http://127.0.0.1:3000`.

| Method and path                                    | Credentials and behavior                                                                                                                                                              |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST /api/auth/sign-up/email                       | JSON fields `name`, `email`, `password`. Creates an account and signs in.                                                                                                             |
| POST /api/auth/sign-in/email                       | JSON fields `email`, `password`. Issues a fresh session.                                                                                                                              |
| GET /api/auth/get-session                          | Reads the account ID, session ID and expiry, or `null` when signed out.                                                                                                               |
| POST /api/auth/sign-out                            | Send the session cookie and an empty JSON object. Invalidates this session.                                                                                                           |
| POST /v1/organizations                             | Signed-in user sends `name` and becomes the owner.                                                                                                                                    |
| GET /v1/organizations                              | Lists organizations and roles for the signed-in user.                                                                                                                                 |
| GET /v1/organizations/:org/members                 | Owner lists user IDs, display names and roles. Returns up to 50 per page.                                                                                                             |
| POST /v1/organizations/:org/members                | Owner sends an existing account's `userId` to add it as a member.                                                                                                                     |
| DELETE /v1/organizations/:org/members/:userId      | Owner removes this user's access to this organization. The last owner cannot be removed.                                                                                              |
| POST /v1/organizations/:org/keys                   | Owner sends `name` and one `scope`. Store the returned token at issuance.                                                                                                             |
| PUT /v1/organizations/:org/key-requests/:requestId | Owner retries with the same request UUID, name, scope and expected-user header. First issuance returns `201` with a token; a retry returns `200` with the original ID and scope only. |
| DELETE /v1/organizations/:org/keys/:id             | Owner revokes the key. Subsequent requests with it receive 401.                                                                                                                       |
| GET /v1/events/:id                                 | Requires `Authorization: Bearer <token>` and the `events:read` scope. A foreign or missing event returns 404.                                                                         |

Send `Content-Type: application/json` for JSON bodies and `X-EventRelay-Request: 1` for organization mutations. Organization membership is granted by account ID. Local sign-up does not verify email ownership.

**Manage teammates in the dashboard:** Open **Team** to copy your account ID. If you haven’t joined a workspace yet, use **Copy ID** on the organization setup screen. An owner can paste that ID into **Team → Add member**. Use **Check for workspace access** on the setup screen, or reload an existing workspace to update the organization picker. To offboard someone, check their full ID in the roster, choose **Remove**, then **Confirm removal**. If the roster changed, review the refreshed list before deciding again.

**Offboard a teammate:** Read the roster with an owner session. If `nextAfter` is not null, pass it as `after` on the next page. Confirm the account by `userId`, then send `DELETE` to that member's path. Both add and remove require `X-EventRelay-Roster-Version` from the roster page you reviewed and `X-EventRelay-Expected-User` from the `X-EventRelay-User-ID` response header on `GET /v1/organizations` when you opened the workspace. Keep both values on retry. A missing or different expected user returns `412 session_account_mismatch`: reload the account and roster before making a new decision. Each successful membership change gives the roster a new version. If pages have different versions, restart the listing before deciding.

A `204` means removal committed: an already signed-in user loses access to that organization on their next session request. Their account and other memberships still work. Keys issued before removal remain shared organization credentials. After removal succeeds, list the keys and revoke any the departing user should no longer hold. Key issuance and removal use the same organization lock, so that inventory includes any still-active key the departing owner successfully issued, even if their response was delayed. A revoked key returns `401` on its next request.

If a response is lost, retry with the **original version**. On `429 admission_busy`, wait for `Retry-After` first. A `412 roster_changed` means the version is stale; nothing was applied by that request. Read the roster again and make a new decision rather than automatically resubmitting with a fresh version. A missing version returns `428`, removing the last owner with a current version returns `409 last_owner`, and a non-owner or unavailable membership with a valid, current version receives `404`.

**Upgrade before enabling removal:** Stop incoming API traffic, let in-flight requests finish, and stop **every old API instance**. Apply migrations through 018, deploy the matching API and dashboard, and update membership clients to send both the reviewed account ID and roster version before reopening traffic. Do not mix old and new writers: old instances may ignore these preconditions or authorize a grant or key while a newer instance is removing its owner.

**Membership audit:** Updated API instances record each successful membership addition or removal in PostgreSQL `membership_audit`, including the founding owner of a new organization. The record contains the organization, actor and target account IDs, action, affected role and timestamp, and commits with the change. Migration 017 does not invent history for existing memberships; migration 018 supplies their organization's starting roster version. Direct SQL edits are outside this API contract.

Better Auth counts email signup and sign-in separately for each network peer. After 5 signup requests, the cooldown is 5 minutes. After 5 sign-in requests, it is 60 seconds. Successful and failed requests both count. Each cooldown starts at the last admitted request; blocked requests return `429` with `X-Retry-After` in seconds and do not extend the wait. Sign-out and the three session revocation routes are exempt from this per-peer limiter. A signed-in user can revoke a specific session, all other sessions, or all sessions for their own account. Client-supplied forwarding headers do not identify a peer. Clients behind the same NAT or proxy can share a limit (IPv6 addresses are grouped by /64). Limits are held in memory in the single API process and reset on restart. A shared limiter and a trusted proxy configuration would be needed before relying on per-client limits across public API replicas.

### PostgreSQL persistence

Use Docker with Compose or an isolated PostgreSQL 18 database configured with the five `PG*` variables in the example.

```sh
docker compose up --wait db
npm run db:migrate
npm run test:db
docker compose stop db
```

Compose binds PostgreSQL to loopback port 55432 and keeps its data in a named volume between starts. Migrations apply each numbered SQL file once. Database integration tests also exercise the HTTP API with real sessions, independent cookie jars and tenant-scoped keys.

### HTTP and code checks

```powershell
npm.cmd run format:check
npm.cmd run typecheck
npm.cmd test
```

Git checks out text files with LF line endings on Windows, Linux and macOS. Run `npm run format` to apply Prettier. GitHub Actions checks formatting, types and tests on pull requests and pushes to main. The HTTP tests exercise both Express apps on temporary ports.

## License

EventRelay's code and documentation are available under the [MIT License](LICENSE). Keep the copyright and permission notice with copies or substantial portions of the software.

Third-party components retain their own licenses. The dashboard serves the project license at `/licenses/eventrelay.txt` and notices for Lucide (including Feather), Next.js, React, React DOM, Recharts and Tailwind CSS at `/licenses/dashboard.txt`. The [IBM Plex Sans](apps/dashboard/public/licenses/ibm-plex-sans.txt) and [IBM Plex Mono](apps/dashboard/public/licenses/ibm-plex-mono.txt) fonts use the SIL Open Font License 1.1.
