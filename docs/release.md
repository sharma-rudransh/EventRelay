# Local demo and release checks

## Independent operator walkthrough

Start from a fresh checkout on a test installation. Use the prerequisites in [manual installation](installation.md), a same-host dashboard proxy, and a receiver you control on a public IPv4 hostname with trusted HTTPS on port 443. You need to be able to change its GET and POST handlers. The one-command demo uses an internal receiver and does not exercise this path.

1. **Install and sign in.** Follow [HTTPS setup](self-hosted-https.md#configure-the-installation) using manual configuration. Before starting the API and workers, configure the [endpoint wrapping key](endpoint-signing.md#operator-setup) and put the receiver's exact hostname in both `EVENTRELAY_RECEIVER_HOSTS` and `EVENTRELAY_DELIVERY_HOSTS`. Check `/ready` through the dashboard origin. [Create the first account privately](account-recovery.md#manual-account-creation), close signup and sign in again. Create a fresh organization and skip the HTTPS guide's controlled `order.created` test. Record cold setup time separately.
2. **Connect your receiver.** In **Endpoints**, select **HTTPS setup (paused)** and add `order.created`. Open **Manage → Technical details** and copy the full organization and endpoint IDs. Use those IDs in [endpoint signing](endpoint-signing.md#owner-workflow) to install the key, then [prove ownership and activate the URL](receiver-verification.md). The GET must return the issued proof; the signed activation POST must succeed without applying a business effect. Choose **Resume** in **Endpoints** and confirm the active URL and revision. Events published while paused are not backfilled.
3. **Confirm a real delivery.** Open the browser developer tools’ **Network** panel. In **Events → Send event**, enter `order.created` and publish with the initial data row blank (`{}`). Check that `POST /v1/organizations/{org}/events` returned `202` and record the accepted event ID. Once **Inspect event** shows a `2xx` attempt, open **Inbox**. Choose **Delivered** and **Endpoint → Enter an endpoint ID**. Paste the HTTPS endpoint ID from step 2 and choose **Search**. Open the delivery and expand **Event type and IDs**. Check the event and endpoint IDs and match the full delivery ID to the receipt on **your receiver**. Record the time from publish to confirmation.
4. **Observe automatic recovery.** Create a separate `demo.created` subscription and leave it on the controlled receiver. In **Failure Lab**, select that endpoint and run **Temporary failure**. Look for **Matched** and the recorded sequence `503 → 200` without pressing replay.
5. **Replay a different dead letter.** Run **Permanent rejection** on that controlled endpoint. Inspect the new event's `410` in **Events**. As owner, choose **Replay delivery** and check for a new attempt on that delivery. The controlled receiver still rejects it: the new attempt is the evidence of replay.

For the release record, note the revision, elapsed times, and the observed results for each step. If a step requires help, record the first unclear instruction and what you saw; mark the run assisted. Use synthetic events and leave keys, cookies and challenge proofs out of the record.

## Show a delivery failing and recovering

Use the [local setup](../README.md#run-locally) and open the dashboard at <http://127.0.0.1:3000>. This demo runs on your computer and needs no hosted services.

1. Sign in with your bootstrap account or [create an account manually](account-recovery.md#manual-account-creation). Create an organization if you need one. Under **Endpoints**, add a controlled receiver subscription for `demo.created`.
2. Open **Failure Lab**, select that endpoint and run **Temporary failure**. Under **Latest test results**, look for **Matched**: HTTP 503 on attempt 1, then HTTP 200 on the automatic retry. If the first attempt was abandoned without a recorded response, a later 200 means the delivery succeeded but the experiment is **Inconclusive**.
3. Run **Permanent rejection**. In **Events**, inspect the HTTP 410 and the dead letter. The owner can replay it. An endpoint configured to reject will reject the replay as well.
4. Switch the browser offline after a snapshot loads. Restore connectivity and check that **Live** returns and the selected event stays visible.

Use synthetic payloads for a shared screen or recording. Members can inspect the full payload of events in their organization. The demo binds the API and database to loopback and keeps the receiver inside Compose. Public hosting would require a persistent PostgreSQL volume, an always-running worker, HTTPS and a review of sign-up and data visibility.

## Pause or retire a receiver

In **Endpoints**, an owner can use **Manage** to subscribe the same receiver to another event type. **Pause** stops new matches but lets queued deliveries and retries finish. **Retire this endpoint** is permanent: it cancels pending deliveries and scheduled retries and disables replay. A request already in flight can still reach the receiver.

The retirement receipt lists the deliveries canceled and those in flight **at the instant of retirement**. Open a retained event to inspect its latest attempt. Organization members can recover the same receipt after refresh under **Endpoints → View retired endpoints**. [Optional retention](event-retention.md) can expire event history without changing the receipt.

Each organization can keep up to 64 endpoint records in total, including paused and retired endpoints. The separate 16-subscription limit still applies to non-retired endpoints. At 64 records, creating another endpoint returns `409 endpoint_inventory_limit`. Retirement still works, but does not free an inventory slot or erase a receipt.

## Roll back the worker login on a retained cluster

Use this procedure only if a rollback would leave the restricted `eventrelay_worker` login unused, for example when returning to a worker that predates migration 022. Keep the migrated database, its grants and the `worker_login_identity` row. For a new cluster use [installation restore](installation-restore.md) instead. A password rotation between versions that both use the restricted login needs only the [normal upgrade procedure](installation.md#runtime-logins-and-password-rotation).

### Before switching versions

1. Confirm the Compose project, database volume and application version. Use the current checkout and image for maintenance. Block writes, stop automatic redeployments and stop retention [before taking a backup](event-retention.md#preview-enable-and-stop). Record pending delivery IDs, attempt counts and retry deadlines. The retry clock keeps running.
2. Drain and stop the API and **all** workers, including replicas outside this Compose project. Keep `db` running. Do not run concurrent role changes or provisioning.

   ```sh
   docker compose --profile app stop api worker
   docker compose --profile app build migrate
   docker compose --profile app run --rm --no-deps provision-worker node packages/database/src/worker-login-maintenance.ts retire
   ```

3. Require a successful exit. The command checks the cluster, database and role identifiers and refuses unexpected role memberships. It commits `NOLOGIN PASSWORD NULL` before checking for remaining sessions. **An incomplete retirement can leave the login disabled while old connections still work.** Have the administrator check all databases in the cluster:

   ```sql
   SELECT datname, pid, backend_start, state
   FROM pg_stat_activity WHERE usename = 'eventrelay_worker';
   ```

   Confirm each connection's owner and close it at the source. Rerun `retire` after draining. The command does not terminate sessions. If the role is missing or its identity differs, stop and investigate; do not create, drop or relabel roles to bypass the check.

4. Remove the retired password from the deployment configuration. Keep the old installation fenced until the administrator has verified compatibility with the retained schema, active destination revisions, signing keys and receiver. Retiring a login does not establish application compatibility. If the older release requires incompatible schema or routing behavior, use a coordinated restore or forward fix. Handle the API, monitor and retention credentials separately.

### Return to the restricted worker

Stop the old services and block writes again. With the current checkout, the same database and a **fresh** independent 64-character hex `WORKER_DB_PASSWORD` in the installation environment, run:

```sh
docker compose --profile app build migrate
docker compose --profile app run --rm --no-deps migrate
docker compose --profile app run --rm --no-deps provision-worker node packages/database/src/worker-login-maintenance.ts reactivate
```

Reactivation requires the same registered role, no login, no password and no remaining worker sessions. It checks the expected privileges, schema and password expiry before committing `LOGIN` and the replacement password together. A failed check rolls the change back. If the response was lost, check `rolcanlogin` in `pg_roles` and review the role with the administrator before retrying. The command refuses an already active login. PostgreSQL cannot compare a replacement password with a cleared one; generate a new value.

Start the [core services](installation.md#start-the-services) with the matching receiver and signing configuration. Before reopening writes, confirm readiness and check a signed delivery at the receiver. Compare the original delivery IDs and attempts in the Inbox. Review expired deadlines and replay eligible dead letters as owner. Keep cleanup off through the rollback window.

**Automated rehearsal:** With Node 24, installed dependencies and the local `postgres:18` image, run `npx --no-install vitest run tests/upgrade/worker-login.test.ts`. The tests use disposable clusters. They cover a populated upgrade, an intentionally open session, rejection of the old password, failed reactivation under privilege or schema drift, and a signed `503` followed by `200` on the same delivery after reactivation.

**Compatibility checked:** In a separate local drill with PostgreSQL 18 and migrations through 024, the restricted worker started a signed delivery to the controlled receiver. After retirement, the pre-022 worker code from `b337f30` used the installation login to complete the retry. A second delivery crossed the same boundary in reverse after reactivation. Both recorded `503` then `200` under their original delivery IDs, with two distinct receiver receipts in total. This checked the workers' `deliverOne` paths, not an older Compose stack, API or external receiver.

## Upgrade and roll back migration 012

If the source supports retention, [protect the rollback window](event-retention.md#preview-enable-and-stop): stop every cleanup process before taking the rollback snapshot and leave cleanup stopped until you no longer need to roll back to it. Stopping cleanup only at restore time is too late.

For deployments with verified HTTPS delivery (migration 016), stop the API and all workers before changing versions. Do not run an older worker against activated revisions: it will treat their URLs as blocked. Keep workers stopped on restore until destination revisions, tenant subscriptions, retirements, current signing keys, pending jobs and receiver receipts are reconciled with the stopped source. A backup may restore authority that was subsequently revoked. Keep the versioned wrapping keys separately. The historical drill below verifies legacy migration and retirement behavior, not a full external receiver disaster-recovery exercise.

Stop publishing and workers and back up PostgreSQL before upgrading. Migration 012 preserves each endpoint ID, including separate endpoints with the same URL. Each delivery pins its endpoint's destination revision; for legacy jobs the initial revision records the URL available at migration.

Run `node scripts/rehearse-publisher-rollback.mjs --endpoints` to rehearse with disposable PostgreSQL 18 and Git revision `1a1b413`. The rehearsal starts with one paused and two active endpoints, a successful attempt, a retry and waiting deliveries. It compares fan-out before and after upgrade and restores the pre-upgrade dump into a separate empty database. It verifies the old publisher can recover the same event by key and still publish to exactly the two active endpoint IDs.

**Before any new writes:** keep the API and workers stopped. Restore the pre-upgrade backup into a separate database and verify it with the previous application revision before switching services.

**After writes resume:** stop the API and workers again and retain the current database. Do not start schema-011 workers against the old snapshot if any endpoint was retired after the backup or you cannot establish whether one was retired. Pausing that endpoint is insufficient: the old worker can claim its previously queued deliveries, including scheduled retries once they become due. The rehearsal demonstrates this by claiming a delivery listed as canceled in the newer receipt, without sending HTTP.

Recover instead with a schema-012-compatible application and a database containing the retirements. Keep retention stopped on both sides. Compare the retired endpoints and their receipts with the stopped source. Verify that every retained canceled ID exists in terminal `canceled` state, no retired endpoint has pending or retrying work, and any remaining processing rows on retired endpoints have `stop_after_attempt` set. Reconcile in-flight attempts against receiver records, plus all events and effects newer than the recovery point. A retirement receipt alone cannot establish what happened after the snapshot. If records are missing or disagree and you cannot account for them, keep publishing and workers stopped.

## Rehearse a publisher rollback across migration 007

Run `node scripts/rehearse-publisher-rollback.mjs` with Node 24, the project's dependencies, local Docker with the `postgres:18` image, and Git history containing `96a2a79` and `17e4f29`. The script loads the historical publisher and migration functions from those commits without switching branches. It creates a loopback-only container and restores into a second, empty database, leaving the source available for comparison. On normal exit it removes the container and its volumes. If the process is killed, remove only the disposable container whose ID it printed.

In the local rehearsal, a schema-006 custom-format dump contained one event, two deliveries and one recorded HTTP 200 attempt. After the backup, the owner paused one of the two endpoints on schema 007. With publishing and worker claims stopped, `pg_restore` recovered the schema-006 migration ledger, endpoints, event, deliveries and attempt exactly as captured. The pause was newer than the backup: upgrading the restored database to 007 enabled both endpoints.

Before resuming publication, the owner reapplied the saved pause. Retrying the original key returned the original event ID; a fresh publish queued only the enabled endpoint. Existing deliveries and attempt history were unchanged. This is a publisher/database rehearsal with synthetic data and a recorded test outcome, not an HTTP delivery or a full installation restore. There were no post-backup events to reconcile in this fixture. In a real rollback, account for those events, attempts and downstream effects before restarting workers.

## Verify automatic recovery after a receiver outage

With the `PG*` settings pointed at a disposable PostgreSQL 18 database, run `npm run check:retry-outages`. Allow about 10–15 minutes. Each case uses its own temporary schema, signing key and local receiver. The worker first verifies signing readiness, then the listener closes for 10, 60 or 600 seconds. The script queues one event per case and polls the real worker without moving clocks, changing scheduled times or replaying the event.

Each case must reach `delivered`, with the original delivery ID seen at the receiver and no replay in PostgreSQL. `offlineMs` measures the listener outage; `recoveryMs` measures time from listener restoration to the incoming webhook, including any remaining backoff. These are individual recovery observations, not worst-case guarantees or a throughput benchmark.

Local observations with Node 24 and PostgreSQL 18, one delivery per outage per run. The repeat used the same Windows host and a fresh database. Times below are measured from listener restoration to receipt, not from enqueue:

| Listener outage | Earlier three-attempt policy (`a151645`) | First run (attempts) | Repeat (attempts) |
| --------------- | ---------------------------------------- | -------------------: | ----------------: |
| 10 seconds      | Dead letter after 2.963 s                |          1.597 s (5) |       2.639 s (5) |
| 60 seconds      | Dead letter after 2.223 s                |         28.085 s (8) |      50.687 s (8) |
| 10 minutes      | Dead letter after 2.274 s                |        55.937 s (11) |     45.311 s (11) |

## Reproduce the benchmark

Use Node 24, Docker with Linux containers, and the locked npm dependencies. Start Docker and run these commands from the repository root. On Windows PowerShell, use `npm.cmd` if script execution is restricted.

```sh
npm ci
npm run check:openapi
npm run check:release -- 90
```

The runner creates a dedicated Compose project, fresh credentials, loopback ports and an empty database. It builds the dashboard, applies all migrations, and fetches the dashboard, project license, dashboard dependency notices and font licenses. It then publishes an event, verifies idempotency, interrupts the test database with work queued and checks that the original worker completes the delivery after recovery. The reported recovery scenario duration includes setup, the outage and the final history read.

On a cold start with the monitor secret missing, the runner starts the API and worker with their dependencies and waits for core health. It then starts the monitor separately, verifies that provisioning rejected the missing secret, and publishes an event that the worker delivers without the monitor. The runner tries a reserved-name collision and extra direct and PUBLIC grants, checks that rejected provisioning preserves the password, and verifies a valid rotation by logging in. With the credential restored it starts the monitor, then checks from that container that the login can read the metric and receives permission errors for tenant data and queue writes.

The release run also replaces the receiver container and checks that the delivered event's count survived on its volume. A separate database integration test (`npm run test:db`) drops the first HTTP acknowledgement **after** the signed receiver has committed its effect, reopens the receiver and its file, and lets the worker retry on its normal schedule. It checks for two requests with one delivery ID, a failed attempt with no HTTP status followed by a `200`, and a final count of one. The historical throughput measurements below predate durable receiver writes.

The runner then kills the worker process inside its disposable container. Without issuing a start command, it waits for Docker's restart count to increase and for the worker to report a successful poll. During the subsequent database outage, the API must stay live (`/health` returns 200) but not ready (`/ready` returns 503). The monitor must report that it cannot read the queue. The worker must become unhealthy when its last successful poll goes stale, then return to healthy without a restart after PostgreSQL returns. `/ready` must recover to 200.

In a separate check the runner stops the worker and publishes a new event. The API stays ready while the due age grows. Once the monitor raises an overdue alert, the runner stops PostgreSQL, waits for the unavailable alert, then stops the monitor. PostgreSQL and the worker recover and deliver the original event while the monitor is offline. A newly created monitor container using the same state volume must log both recoveries and become healthy before the load phase starts.

A separate local check tested whether a working queue can still be overdue. One worker drained 30 deliveries to the signed receiver, with a two-second delay before each webhook response. The monitor raised one alert at an oldest due age of 32.297 seconds. While the monitor was unhealthy, successful deliveries rose from 19 to 28 and the worker stayed healthy. All 30 finished on their first attempt with HTTP 200, and the alert cleared. The alert measures waiting time; by itself it does not diagnose a stopped worker.

For the load phase, the runner starts three worker processes. Three k6 virtual users each publish sequentially to a separate organization with one subscription. Each synthetic event carries its sequence number. The runner checks PostgreSQL for one successful HTTP 200 attempt per expected organization and sequence. Missing, duplicate or dead-lettered deliveries fail the run. The runner removes its containers, network and volume at the end. The runner also removes its app image tag. Docker can reuse its build cache and downloaded base images.

| Measurement          | Definition                                                                                                                                                                        |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Publish latency      | Elapsed client time for a logical publish, including any wait requested by HTTP 429. k6 reports p50, p95 and p99.                                                                 |
| Delivery latency     | PostgreSQL time from inserting the event to completing its attempt. Percentiles use nearest rank.                                                                                 |
| Accepted per second  | Accepted events divided by k6 scenario duration.                                                                                                                                  |
| Delivered per second | Verified deliveries divided by elapsed time from launching the k6 container until the runner observes a drained queue. Includes container startup and up to one polling interval. |

The default is 90 events. The runner accepts 3–10,000. Normal tenant limits apply, including 60 new events per rolling minute per organization. A 10,000-event run with three organizations takes at least 55 minutes under that limit. Run sizes incrementally. This closed-loop workload measures the local controlled receiver and normal admission policy. Use separate experiments for internet delivery latency or peak capacity.

**User records and dashboard traffic (December 13, 2026).** These two local checks measure different things from the publish workload:

- `packages/database/test/dashboard-isolation.test.ts` runs with `npm run test:db`. On isolated PostgreSQL 18 it populated 200 organizations with 50 users each. Two callers signed up through the API; the other 9,998 were synthetic user and membership rows without credentials. The owner in the first organization and a member in the last each saw only their own organization, could read its dashboard and payload, and received `404` for cross-organization reads. This checks isolation with 10,000 user records. It does not measure concurrent users or signup capacity.
- In Chrome on loopback, one owner viewed **Team** with a single pending delivery, no worker and a single event of type `measure` containing a 32,768-character ASCII `data.label`. Four consecutive dashboard responses at `4c9d54b` were 33,539 bytes each. With on-demand payloads they were 751 bytes each, a 97.8% reduction in decoded JSON bytes for this fixture. This excludes HTTP headers and compression. The result depends on payload size and history. Opening the payload requires a separate request. `tests/inbox/delivery-inbox.spec.ts` checks the same exclusion and explicit read behavior with a longer history.

**History and scheduled retries (December 13, 2026).** Compared `8684441` with paged history on separate disposable PostgreSQL 18 databases. Each had one event, one delivery waiting five minutes, 1,000 synthetic failed HTTP 503 attempts and 499 replays after even attempts 2 through 998. Timestamps were whole UTC seconds. No worker ran.

- The UTF-8 size of `JSON.stringify` on the first `deliveryHistory` result fell from 163,488 to 4,324 bytes (97.4%). The new page returned attempts 976 through 1,000 and their 12 replays. This measures one response, not the cost of downloading all 40 pages.
- After `ANALYZE`, `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)` showed 1,000 attempt rows and 499 replay rows read before pagination. The new plan read 26 attempts backwards through the primary key, including one lookahead, and made 26 indexed replay lookups. No new index was needed.
- With one visible Chrome dashboard on loopback, the first three poll requests started at 0, 267 and 551 ms before, and 0, 2,049 and 4,090 ms after. These are single observations, not latency percentiles or a concurrency test. `tests/inbox/delivery-inbox.spec.ts` checks the longer wait and subsequent recovery; `packages/database/test/tenancy.test.ts` checks pagination with intervening writes and changes to access.

To reproduce the long run, use `npm run check:release -- 10000`. Keep the host awake. Each run prints its unique `eventrelay-release-<UUID>` project name. Recovery drills verify the loopback API and database ports and take an exclusive lock for that project before creating any test accounts. During the load phase, Ctrl+C cancels k6 and the runner tears down the disposable stack.

Teardown takes the same lock as a recovery drill before removing any services or volumes. If another drill holds it, the runner reports that teardown was skipped and leaves the stack and image intact.

After skipped teardown, a forcibly killed runner, or a Docker outage, confirm **all drills for the printed project** have stopped. Inspect `docker ps -a --filter name=<project>` and the Compose resources for that exact project. Remove its `<project>-k6` container and `<project>-drill-lock` if present, then use `docker compose -p <project> --profile app down --volumes` and `docker image rm <project>:local` for that run only. Run Compose from the repository root with the usual local setup. Do not use the operator project name or a global prune.

## Dashboard and publishing capacity

Use the same local prerequisites as the release benchmark, with `grafana/k6:1.0.0` already available in Docker. This mode builds its own disposable Compose project and runs only the capacity workload. It checks the loopback ports, uses the normal API and worker logins and sends to the controlled receiver. It does not use an existing installation.

```sh
node scripts/check-release.mjs --capacity smoke
```

The smoke uses two dashboard readers, two publishers, one worker, a two-second dashboard warm-up and six seconds at one event per second overall. It checks correctness, not sustained capacity. CI runs the benchmark verifier tests without starting a capacity workload.

**Local smoke, December 13, 2026:** Docker 29.10.1 reported 6 CPUs and 8,158,023,680 bytes of memory. The API used Node 24.23.0 with PostgreSQL 18.7 and k6 1.0.0. Setup took 1,577 ms. Both readers observed new deliveries across seven measured dashboard reads. All six publishes (47–49 JSON bytes) returned `202`, with zero `429`s. All six IDs matched first-attempt deliveries and receiver receipts. This small sample only verifies the workflow.

For a separate five-minute measurement, specify **dashboard clients**, **total events per second** and **workers**, in that order. Allowed values are `1`, `10`, `25` or `50` clients, `0`, `1` or `5` events/s, and `1` or `3` workers. Each command builds a fresh fixture. Examples:

```sh
node scripts/check-release.mjs --capacity 1 0 1
node scripts/check-release.mjs --capacity 10 1 1
node scripts/check-release.mjs --capacity 25 5 3
```

- **Setup:** 200 organizations of 50 users. The runner creates separate Better Auth accounts and sessions for participating owners before the test, with at least two for isolation checks. Other users are synthetic rows without credentials. Public signup stays closed. Each participating team starts with 24 older events without deliveries, then adds one subscription. The first and last owners must be able to read their own dashboard and payload and receive `404` for the other team's. `seedMs` includes these checks.
- **Readers:** Each k6 reader models one visible dashboard in a distinct organization. After each response it waits 250 ms for pending or processing deliveries, up to two seconds for scheduled retries, or two seconds when idle. It checks the viewer, event types, endpoint and absence of event bodies. Readers on publishing teams must see a new delivery. This measures HTTP polling on the Compose network, not browser rendering, internet latency, signup throughput or 10,000 simultaneous users.
- **Publishers:** Steady runs start with ten seconds of dashboard warm-up, excluded from measured requests. Rate zero measures idle polling. Otherwise ten organizations take turns publishing small JSON events with sequence numbers, one delivery each. The first ten readers overlap these publishers when present. Publishing uses fixed time slots and normal admission limits. Missing a full slot aborts the run. A `429` is counted and fails the target, without a retry masking the shortfall.
- **Results:** k6 reports client elapsed milliseconds for dashboard reads and accepted publishes, schedule lag, and the range of JSON body sizes in bytes. `acceptedPerSecond` divides successful responses by the scheduled measurement window. `elapsedSeconds` includes warm-up. PostgreSQL delivery latency runs from event creation through the successful attempt's finish, using nearest-rank percentiles. The runner samples oldest due age roughly once a second; three consecutive samples at or above five seconds stop the load. `drainMs` measures additional waiting after k6 exits, capped at 30 seconds.
- **Pass criteria:** Match each returned event ID, sequence, tenant and idempotency key to exactly one successful HTTP 200 attempt and a matching receiver receipt. Missing work, duplicate attempts, incomplete clients and failed access checks fail the run. Steady runs require dashboard p95 below 500 ms and, when publishing, publish p95 below 500 ms and delivery p95 below five seconds. These are targets. This workload does not measure database pool checkout time, multiple subscriptions per event or outage recovery.

### Five-minute mixed workload

On December 13, 2026, revision `13e6f71` passed all three latency targets in one local run:

```sh
node scripts/check-release.mjs --capacity 10 1 1
```

Ten signed-in k6 clients each polled a different organization's dashboard. The same ten organizations took turns publishing **one event per second in total** to one subscription each. The installation ran one API, one worker and the controlled receiver. Setup and access checks took 3.745 seconds for 10,000 user records across 200 organizations. The measured five minutes started after ten seconds of dashboard warm-up.

| Operation      | Samples |       p50 |       p95 |       p99 | p95 target |
| -------------- | ------: | --------: | --------: | --------: | ---------: |
| Dashboard read |   1,510 |     11 ms |     19 ms |     30 ms |    <500 ms |
| Publish        |     300 |     20 ms |  34.05 ms |  53.01 ms |    <500 ms |
| Delivery       |     300 | 284.33 ms | 513.78 ms | 535.45 ms |  <5,000 ms |

All 300 publishes returned `202`, with no `429` responses. Each accepted event ID matched a PostgreSQL delivery with one HTTP `200` attempt. The receiver's receipts matched all 300 delivery IDs and event types. Receipts do not independently record the event ID or payload sequence. All ten readers observed new deliveries, and the cross-organization access checks passed.

Publish bodies were 47–51 bytes. The maximum publishing schedule lag was 8 ms. The highest sampled age of due work was 399 ms. After k6 exited, the runner took 5 ms to confirm that no deliveries were outstanding.

The Windows host used an Intel Core i5-12450H. Docker Engine 29.10.1 reported 6 CPUs and 7.6 GiB of memory for Linux containers. The run used Compose 5.8.1, Node 24.23.0, PostgreSQL 18.7 and k6 1.0.0. This measures one offered workload on the local Compose network. It does not establish maximum throughput, concurrent use within one organization or performance on a hosted server.

## Measured local runs

On December 3, 2026, both runs used Docker Desktop Linux containers on Windows, an Intel Core i5-12450H host with 16 GiB RAM, Node 24.23 on the host, PostgreSQL 18, k6 1.0.0, one API and one controlled receiver. Each run started with three workers and an empty benchmark queue after the recovery check.

| Result                                    |                   90 events |                   183 events |
| ----------------------------------------- | --------------------------: | ---------------------------: |
| Delivered / attempts / HTTP 429 responses |                 90 / 90 / 0 |                183 / 183 / 3 |
| Publish p50 / p95 / p99                   |     9.00 / 15.10 / 24.11 ms | 16.00 / 31.80 / 60,061.06 ms |
| Delivery p50 / p95 / p99                  | 366.05 / 403.17 / 405.63 ms |  147.34 / 209.08 / 371.28 ms |
| Accepted / delivered per second           |              303.39 / 78.23 |                  3.00 / 2.95 |
| Publish / total wall time                 |               0.30 / 1.15 s |              61.08 / 61.99 s |
| Database restart to observed delivery     |                      4.31 s |                       4.24 s |

The restart interval includes the Compose health wait and the history read. The original worker stayed running in both cases. The first burst fit within the tenant quota. In the second run each tenant published 61 events, and the three rate-limited requests waited one minute before succeeding. That wait is included in publish latency. Delivery latency starts after admission. Neither run establishes sustained capacity at 10,000 events.

**10,000-event run (December 4, 2026).** Using the app at `31f991b` with durable receiver writes, three workers, three organizations and one subscription each, the runner verified all 10,000 expected deliveries with one HTTP 200 attempt each and no dead letters. The local Docker engine had six CPUs and about 7.6 GiB of memory available; the regular demo stack was also running. Publishing took 3,685.89 s; the queue was observed drained at 3,686.80 s. The observed 2.71 events/s was about 90% of the three tenants' combined long-run admission limit (180/min). The quota permits bursts; 3/s is not an instantaneous worker limit.

| Latency (ms)                |    p50 |      p95 |       p99 |
| --------------------------- | -----: | -------: | --------: |
| Publish, including 429 wait |   8.00 |    25.00 | 60,023.00 |
| Delivery, after admission   | 660.88 | 1,724.12 |  2,160.41 |

There were 165 HTTP 429 responses during publishing; k6 respected `Retry-After`. The roughly one-minute publish p99 includes that wait, not one minute of database or worker execution. The database restart drill before load took 7.092 s from restart to observed delivery. This single run measures correctness and latency under the configured quotas on a shared local host, not peak throughput.

Delivery p95 was 1,724 ms versus 403 and 209 ms in the earlier runs. All three percentiles increased. The run sizes, traffic patterns and receiver persistence differed, so the comparison does not isolate a cause. In a separate check on a fresh Docker volume, we timed only `receiverReceipts.accept()` (SQLite insert, counter trigger and commit): 100 warm-up calls, then 1,200 sequential unique delivery IDs for one event type, Node 24.23, DELETE journal, synchronous FULL. Nearest-rank p50/p95/p99 were **6.15/11.57/21.60 ms**. This excludes HTTP, queueing and concurrent work. One isolated write did not take seconds, but serialized writes can delay a burst. Distinguishing that backlog from worker polling or database waits requires timing enqueue-to-claim, receiver processing and completion during the same workload.

## How a slow tenant affects another tenant's deliveries

In this local burst test, delaying only the neighboring tenant increased the probe tenant's p95 queue wait in both passes. Three worker loops reduced the delay but did not isolate the tenants.

| Worker loops | Neighbor delay | Probe queue p95, pass 1 / 2 | Probe delivery p95, pass 1 / 2 |
| -----------: | -------------: | --------------------------: | -----------------------------: |
|            1 |           0 ms |               0.91 / 0.94 s |                  0.92 / 0.95 s |
|            1 |         150 ms |               4.17 / 4.16 s |                  4.18 / 4.17 s |
|            3 |           0 ms |               0.79 / 0.79 s |                  0.81 / 0.80 s |
|            3 |         150 ms |               1.35 / 1.31 s |                  1.36 / 1.32 s |

**Reproduce:** With Node 24, the locked dependencies, Docker running locally and the `postgres:18` image already present, run `node scripts/measure-tenant-latency.mjs`. It creates its own loopback-only PostgreSQL container and removes it on exit. If the runner is forcibly terminated, stop only the disposable container ID it printed. Output includes both tenants' p50 and p95 in milliseconds.

**Method:** Tested at `d186ba0` on Windows with Node 24.23.0 and PostgreSQL 18.7. Each case alternated 24 probe and 24 neighbor events across two fresh organizations with one subscription each. All 48 were admitted through `publishEvent` before draining began. One or three `verifiedWorker` loops ran in the same Node process with separate database pools and a signed loopback receiver backed by in-memory SQLite. Only the neighbor's webhook handler was delayed. The second pass reversed the order of the four cases. Across eight bursts, all 384 events produced one receiver request, one receipt and one recorded first-attempt HTTP 200.

**Interpretation:** Queue wait is PostgreSQL event creation to attempt start; delivery latency is creation to recorded finish. Both include the time spent filling the burst before the workers start. Each p95 is the 23rd of 24 sorted observations for that tenant and case, not a pooled percentile. The extra wait for the probe tenant was mainly before its worker claimed the delivery. These results describe a preloaded burst, not continuous traffic, production throughput or a fairness guarantee. They do not by themselves justify changing the scheduler or worker defaults.

### Worker fairness comparison

Workers now consider the oldest 65 due deliveries they are authorized to claim: one more than an organization's 64-active-delivery limit. Within that group, each organization's first due delivery ranks ahead of its second, with each live lease counting as a turn already taken. Ties favor an organization with no live lease, then the one whose oldest lease started more recently, then the oldest due delivery. Workers lock only the delivery they claim. If the whole group is locked, a worker can still claim the next eligible, unlocked delivery. This shares capacity without reserving idle slots or changing lease duration, retries, or receiver permissions.

**Result:** With three workers, adding 150 ms to the neighbor increased the probe tenant's mean per-burst queue p95 by **297 ms** under the old scheduler. Under the new scheduler the measured difference was **−56 ms**: no observable penalty in this run. The negative difference does not mean that a slower neighbor makes the probe faster. Healthy three-worker drain throughput changed from **177.9 to 177.2 deliveries/s** (−0.4%). This cleared the targets of halving the added wait and losing no more than 10% of healthy drain throughput.

| Workers | Neighbor delay | Probe queue p95, old → new | Neighbor queue p95, old → new | Drain deliveries/s, old → new |
| ------: | -------------: | -------------------------: | ----------------------------: | ----------------------------: |
|       1 |           0 ms |             1,063 → 938 ms |                1,055 → 938 ms |                   76.7 → 86.4 |
|       1 |         150 ms |           4,371 → 4,139 ms |              4,367 → 4,132 ms |                   10.2 → 10.8 |
|       3 |           0 ms |             1,142 → 772 ms |                1,122 → 774 ms |                 177.9 → 177.2 |
|       3 |         150 ms |             1,439 → 716 ms |              1,429 → 1,339 ms |                   30.2 → 31.8 |

**Reproduce:** Run `node scripts/measure-tenant-latency.mjs` with the same Node 24.23 / PostgreSQL 18.7 setup described above. For the baseline, use the same instrumented runner against the claim implementation from `5a1fe10`. The comparison ran four invocations in old/new/new/old order. Each invocation ran the four conditions forward and backward. The table averages four nearest-rank p95s per policy and condition; throughput is total deliveries divided by total drain time, from starting the already-warmed worker loops until their final empty polls. Queue wait includes filling the burst; drain throughput excludes it. Absolute timings varied between bursts.

**Progress under contention:** Both tenants drained in all 32 bursts: 1,536 deliveries, each with one signed request, one receipt and one recorded HTTP 200. A separate database integration test queued older jobs at a receiver returning repeated 503s, then a healthy tenant's job. It held three concurrent requests open: the healthy job received a slot and completed, the failing delivery recorded its second 503 and stayed retryable, and the remaining tenant could then use all three slots. These checks cover finite bursts, not a worst-case wait under continuous arrivals. An already-running request is never preempted; a lone worker still waits for it.

## Dashboard snapshot at growing event counts

On December 3, 2026, we compared the full dashboard SQL from `be136d2` (migration 008) with the tenant-scoped ordered lookup (migration 009). We used PostgreSQL 18.7 in a disposable local Docker container. Two organizations owned 99% and 1% of events respectively, with one endpoint each. Every event had one successful delivery and one attempt. Batches of 128 event sequence numbers shared a timestamp to exercise the UUID tie-break.

At each size we analyzed the tables, ran the original query, applied migration 009 to the same rows, then ran the revised query. Both used a valid member and the default event selection. The full snapshots matched for both tenants at all three sizes. Times below are PostgreSQL execution times from `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)`, taking the median of five consecutive runs after a first sample.

| Total events | 99% tenant before | 99% tenant after | 1% tenant before | 1% tenant after |
| -----------: | ----------------: | ---------------: | ---------------: | --------------: |
|       10,000 |          5.954 ms |         0.358 ms |         0.532 ms |        0.387 ms |
|      100,000 |         47.282 ms |         0.454 ms |         1.469 ms |        0.460 ms |
|    1,000,000 |        470.423 ms |         0.448 ms |         9.086 ms |        0.650 ms |

At one million events the old plan read 990,000 or 10,000 event rows before selecting 24. The new plan read 24 index entries for each tenant. Total shared block accesses (hits plus reads for the entire query) fell from 15,168 to 117 for the larger tenant and from 10,120 to 137 for the smaller. For each million-event query variant and tenant, we also restarted PostgreSQL before the first sample. Those first executions went from 653.598 to 1.809 ms and from 73.093 to 2.786 ms, respectively. The host filesystem cache remained available. These measurements cover one database reader without concurrent publishing, HTTP overhead or browser rendering.

Migration 009 builds the replacement index inside the migrator transaction, then drops the shorter index. The new index retains the organization and timestamp prefix used by publish admission. On a populated installation, schedule a maintenance window for the index build and allow disk space for both indexes until commit.
