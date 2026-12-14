# Manual installation and upgrades

Use this guide for a custom origin, an existing `.env` or a version change. For a new local installation with generated credentials, use [Run locally](../README.md#run-locally). For a deployment behind a TLS proxy, start with [HTTPS setup](self-hosted-https.md).

Run commands from the repository root with Node.js 24.20 or newer in the 24.x line and Docker Compose supporting `up --wait`. Compose builds the application and installs its dependencies inside Docker. For native processes and tests, see [development](development.md).

## Configure the installation

Keep the checkout and `.env` accessible only to the intended operators. On an existing installation, retain the original Compose project, volumes and credentials. Read [Upgrades and rollback](#upgrades-and-rollback) before starting a newer revision.

For a **new installation only**, copy [`.env.example`](../.env.example) to `.env` in the repository root. In a private terminal, run this command once per row and save each result in the indicated variable:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

| Variable                 | Used for                                                    |
| ------------------------ | ----------------------------------------------------------- |
| `PGPASSWORD`             | PostgreSQL installation login, migrations and provisioning  |
| `API_DB_PASSWORD`        | API database login                                          |
| `WORKER_DB_PASSWORD`     | Worker database login                                       |
| `QUEUE_MONITOR_PASSWORD` | Queue monitor database login                                |
| `BETTER_AUTH_SECRET`     | Browser authentication                                      |
| `WEBHOOK_SIGNING_KEY`    | Signing and verifying deliveries to the controlled receiver |

Keep the six values independent and stable across restarts. Use the same origin as `BETTER_AUTH_URL` when calling the API. The local defaults bind the API to `127.0.0.1:3000` and PostgreSQL to `127.0.0.1:55432`.

If the API logs `weak_auth_secret` during initialization, Better Auth considers the active authentication secret too predictable. The warning does not print the secret or stop startup.

For HTTPS, set `BETTER_AUTH_URL` to the exact browser origin **before starting the API**. To deliver to your own receiver, also configure [endpoint signing](endpoint-signing.md#operator-setup) on the API and workers. Add the exact hostname to both `EVENTRELAY_RECEIVER_HOSTS` for [verification](receiver-verification.md#prepare) and `EVENTRELAY_DELIVERY_HOSTS` for [delivery](receiver-verification.md#activate-for-future-events). Leaving both lists empty permits only the controlled receiver.

## Start the services

Start the delivery services first. Once the first command succeeds, start the queue monitor:

```sh
docker compose --profile app up --build --wait api worker
docker compose --profile app up --wait queue-monitor
```

The first command runs the migrations and waits for the core services, including the receiver, to become healthy. The second provisions the monitor login and waits for the monitor. If provisioning fails, the API and worker are already serving; follow [Monitor provisioning](#monitor-provisioning). Starting everything in one Compose command can leave the worker unstarted if monitor setup fails while Compose is waiting for receiver health. The receiver is reachable inside the Compose network. Use `docker compose --profile app stop` to stop the services.

If using a reverse proxy, finish [proxy configuration](self-hosted-https.md#configure-the-installation) now. Check `/ready` at the configured origin. Expect `200` and `{"status":"ready"}`.

Registration is closed by default, including on upgrade. If you need a first account, follow [manual account creation](account-recovery.md#manual-account-creation) in private, then close registration again. Check [delivery health](operations.md#check-delivery-health) and [send a test event](dashboard.md#send-an-event).

### Monitor provisioning

If monitor setup fails, check `docker compose logs provision-monitor`. If the registered monitor login has expired, have the database administrator renew its validity before rotation. Setup refuses to change an expired login’s password. Correct the credential or grants and run `docker compose --profile app up -d provision-monitor queue-monitor`. For rotation, stop the monitor first and replace the value in the ignored `.env` before running the same command. A reserved-name login from an older preview or a restore can lack a matching identity record. Have the database administrator inspect its grants and dependencies, retire or rename that login, and let setup create its own. On rollback, stop the monitor and disable the retired login; existing sessions must also be closed to retire its access immediately. Database-only native development requires no monitor credential.

### Service roles

Use a dedicated PostgreSQL cluster for this stack. The Compose API connects as `eventrelay_api`. It manages authentication and tenant data across the installation; tenant authorization remains the API's responsibility. It can queue and replay deliveries and inspect attempts, but cannot write attempt history, change the installation schema or administer other logins. The migrator and login provisioners use the installation login. The optional [retention service](event-retention.md) has its own login; the core stack does not need its password.

The worker connects as `eventrelay_worker`. It can read queued event data and signing material across tenants, lock the recipient and key during dispatch, update delivery leases and record attempts. It cannot read auth sessions or API keys, edit signing keys or destinations, or change the installation schema. The monitor reads only the queue-age view.

## Upgrades and rollback

Before upgrading, review the version boundaries below. Block new writes, drain and stop the API, workers and retention, and [take a recovery point](installation-restore.md#take-a-recovery-point). Keep retention off during the rollback window. Run [both startup commands](#start-the-services) with the new code. Check a signed delivery and the queue before reopening traffic.

If migration fails with `canceling statement due to lock timeout` (`55P03`), the pending batch has rolled back. The migrator waits at most three seconds **per lock acquisition**, including when another migrator is running. A shorter configured lock timeout still applies. Let the competing transaction finish, then rerun the migration before starting the application. An index build can take longer once it has its locks; plan a maintenance window for populated upgrades.

### Runtime logins and password rotation

**Upgrading to migration 023 or rotating the API password:** Block new writes, then drain and stop every API instance. For an upgrade, stop workers and retention before migration. Set `API_DB_PASSWORD` to an independent random 64-character hex secret, then use the [core startup command](#start-the-services). It runs `provision-api` before starting the API; an empty password fails provisioning. Before reopening writes, sign in, check an existing workspace and run the [detailed queue report](operations.md#check-delivery-health). Resume retention only after the rollback window if previously enabled.

**Upgrading or rotating the worker password:** Block new writes, review pending retry deadlines, and stop all workers, including replicas. Drain time and migration time count against retry deadlines. Set `WORKER_DB_PASSWORD` to an independent 64-character hex secret in the installation environment, then use the [core startup command](#start-the-services). Migration 022 preserves delivery IDs and history. The worker depends on successful provisioning; a missing password does not fall back to `PGPASSWORD`. After restart, check an actual delivery attempt and its receiver response. Have the owner review and replay eligible dead letters if deadlines expired during maintenance.

**Rolling back the worker on the same cluster:** Before switching to a worker that uses the installation login, [retire its restricted login and check for open sessions](release.md#roll-back-the-worker-login-on-a-retained-cluster). Normal startup will not reactivate a disabled login.

The provisioners check the recorded cluster, database and role identity before rotating an existing password. If setup rejects an unrelated login or unexpected privileges, keep the affected service stopped and have the administrator review the conflict. Do not drop a pre-existing role to make setup pass. Password changes do not close existing sessions. If rolling the API back to a version using the installation login on the same cluster, have the administrator verify the registered API role, disable it (`NOLOGIN PASSWORD NULL`) and close its existing sessions. On re-upgrade, verify the same identity, enable `LOGIN` with the password still cleared, and run `provision-api` with a fresh secret before starting the API.

### Migration boundaries

**Upgrading to migration 027:** Apply migrations and provision the API before starting the updated services. Existing endpoints retain their enabled state. When resuming or adding subscriptions, API clients must send `expectedCurrentRevision` for destinations beyond revision 1. For a new replay to a previous destination, review the pinned recipient and supply the current revision too.

**Migration 025:** Existing sessions may require a fresh sign-in. Upgrade the [dashboard and API clients](api.md#dashboard-clients) together.

**Migration 021:** The [detailed queue report](operations.md#inspect-the-queue) uses an index on attempt start times. On an existing installation, schedule the index build in a maintenance window; it can block attempt writes until it finishes.

**Upgrade before enabling removal:** Stop incoming API traffic, let in-flight requests finish, and stop **every old API instance**. Apply migrations through 018, deploy the matching API and dashboard, and update membership clients to send both the reviewed account ID and roster version before reopening traffic. Do not mix old and new writers: old instances may ignore these preconditions or authorize a grant or key while a newer instance is removing its owner.

For migration 012, follow the [upgrade and rollback procedure](release.md#upgrade-and-roll-back-migration-012).

**Upgrading across migration 008:** Stop incoming API traffic, let in-flight requests finish, and stop all old API instances and workers before migrating. Apply 008, start the matching API and workers, then reopen traffic. Existing active deliveries keep a deadline based on their original event or latest replay. Terminal deliveries stay terminal.

An old API can accept an owner replay without renewing its deadline. If that happened during a mixed-version rollout, repeating the same replay request only confirms the recorded decision. After the upgrade, read the delivery history; if the delivery was retired again, replay using its new last attempt number. For a rollback, pause traffic and stop both services again. Old workers revert to three attempts even if the new column is present. Prefer a forward fix; use a coordinated restore if the old policy and database state must both be restored.

During a rollback across migration 007, keep event publishing stopped while an older publisher is deployed. That publisher ignores saved subscription pauses and can create deliveries for disabled endpoints. Resume publishing after a compatible version is running and the owner has checked the paused subscriptions. Any deliveries already created keep their destination.

A pre-007 backup cannot contain endpoint pauses. Before restoring it, save the paused endpoint IDs with their organization IDs and reconcile any events or attempts newer than the backup. After upgrading again, reapply the pauses before reopening publishing: migration 007 enables existing endpoints by default. See the [rollback rehearsal](release.md#rehearse-a-publisher-rollback-across-migration-007).

An application-only downgrade across migration 005 is unsupported: pre-005 workers cannot process scheduled retries. Prefer a forward fix. If a downgrade across that boundary is unavoidable, stop publishers and workers and plan a coordinated restore of matching application code and a verified pre-upgrade database backup. A restore can discard newer events and attempt history; reconcile those changes before restarting traffic.
