# Event retention

Retention is off in the normal Compose app profile. When enabled, it permanently deletes an event, its payload and publish idempotency key, and **all** of its deliveries, attempts and replay records together. The event disappears from the dashboard and event reads return `404`. Before actual deletion, retrying the same publish with its original organization, key and body returns the original ID. After deletion the same request can be accepted as a new event with new delivery IDs. A receiver that deduplicates by delivery ID will see those as new deliveries.

## When can an event expire?

- With no matching subscriptions, an event is eligible 30 days (720 hours) after creation.
- With deliveries, every sibling must be `delivered`, `dead_letter` or `canceled`. Keep the whole event for at least 30 days after the last terminal transition. A pending, processing or retrying sibling protects all its history, regardless of age.
- An accepted replay makes the delivery active again. Its next terminal transition starts a fresh window. If deletion commits first, a later replay returns `404`.
- Migration 020 deletes nothing. It gives pre-upgrade history at least 30 days from migration before its first check, even for events that already look old. Allow a maintenance window for the new index.

The scheduler examines up to 50 due **events** per transaction using the `events_due_for_retention` index. A catch-up cycle starts at most six transactions in two seconds, stops after a partial batch and waits ten seconds before trying again. An in-flight transaction can finish beyond that budget. A busy event can be checked later; expiration is a minimum age, not a deletion deadline.

Watch `event_retention` logs for `due` (remaining scheduled checks, capped at 10001), `dueChange` (change since the prior cycle, initially relative to zero), and `oldestSeconds` (age of the oldest overdue check, including locked rows). Route `retention_lag` warnings to the operator: three consecutive cycles at least five minutes behind trigger a warning. Check disk space, database waits and incoming volume. Reduce publishing if lag keeps growing. The cap can hide backlog growth, so watch age too. These are checks due, not necessarily deletable events.

## Preview, enable and stop

Use the intended Compose project and database. First update the app image and apply migrations as in [Upgrades and rollback](installation.md#upgrades-and-rollback). Before enabling deletion, [back up and rehearse a restore](installation-restore.md) with sending and retention stopped. Stopping the scheduler cannot undo a committed batch.

**If a backup is your rollback point, keep cleanup off for the whole rollback window.** Stop all retention processes and let any in-flight batch finish **before** taking the snapshot. Leave them stopped even if publishing and delivery resume. This preserves the source records for events published, delivered or replayed after the snapshot. Enable cleanup only when you have closed that rollback window. To establish a new point for a later upgrade, stop cleanup again before taking the new snapshot.

If cleanup ran during the window, the snapshot and source may both lack an event that was published, delivered and then expired. A receiver receipt cannot recover its publish key or attempt history. Use independently preserved records covering the gap or a verified later recovery point with complete evidence. If you cannot establish what was sent and reconcile its effects, keep publishing and workers stopped; do not republish to fill the gap.

1. Leave all schedulers stopped for upgrade or password rotation. [Generate a separate 64-character hex secret](installation.md#configure-the-installation) for `RETENTION_DB_PASSWORD` and set it in the installation environment. Apply migration 024 before provisioning. It adds a lock-only column and a login identity record; it does not create a login or run cleanup. Provision the login, then preview the next batch:

   ```sh
   docker compose --profile retention run --rm --no-deps provision-retention
   docker compose --profile retention run --rm --no-deps retention node packages/database/src/retention-cli.ts --preview
   ```

   Continue only if provisioning succeeds. A missing password, conflicting role identity or unexpected grants must be resolved before startup; there is no fallback to the installation login. Preview uses a read-only transaction. `examined` is the number of due events inspected, `eligible` is how many qualify in that snapshot, and `deleted` is zero. Repeating the preview does not advance it. Actual cleanup rechecks under locks.

2. Once the retention period and backup are acceptable, explicitly start the service:

   ```sh
   docker compose --profile retention up -d retention
   docker compose --profile retention logs retention
   ```

   The first batch runs at startup. Nonempty batches report counts without payloads or credentials. A failed transaction rolls back, and Compose restarts the service on process exit.

3. To pause cleanup, run `docker compose --profile retention stop retention`. An in-flight batch can finish. Stop this optional service explicitly before an upgrade or restore; stopping the app profile alone is not sufficient. Keep retention stopped when inspecting a restored backup: existing timestamps are restored too.

Retention does not delete organizations, endpoints, retirement receipts, memberships, API keys, signing keys or receiver-side receipts. A retirement receipt can still reference a delivery whose history expired. The controlled receiver keeps its deduplication receipts in its own SQLite volume; external receivers set their own retention policy. A PostgreSQL backup alone is not a backup of those receipts or the operator's signing-key recovery material.

Protect `eventrelay_retention` as a deletion credential. It can read scheduling timestamps, event IDs and delivery states, postpone checks, and delete event rows across tenants (with cascading history deletion). The scheduler enforces the age and batch limits; direct SQL with this credential is not limited to eligible events. It cannot read event payloads, sessions or signing keys, rewrite delivery outcomes, or change the installation schema. To retire this access on rollback, stop the scheduler, have the DBA verify the registered role, disable login, clear its password and close its sessions. To re-enable on upgrade, verify the same role, enable login with its password still cleared, then provision with a fresh secret and preview before starting cleanup.
