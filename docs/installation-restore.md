# Restore an EventRelay installation

PostgreSQL holds the queue and signing-key envelopes. It does not hold the keys that open those envelopes, or the receiver's record of which deliveries already had an effect. Recover all three from the same stopped installation before restarting delivery.

## Take a recovery point

In the shell examples, `src` and `dst` select different Compose projects. Set these variables to absolute paths and distinct project names first. Work in a new private backup directory outside the repository.

```sh
src() { docker compose -f "${COMPOSE_FILE_PATH:?}" --env-file "${SOURCE_ENV:?}" -p "${SOURCE_PROJECT:?}" "$@"; }
dst() { docker compose -f "${COMPOSE_FILE_PATH:?}" --env-file "${DEST_ENV:?}" -p "${DEST_PROJECT:?}" "$@"; }
```

1. Record the source Compose project, app version, database name and owner. Block publishing and administrative writes. Stop retention **before** the snapshot and leave it stopped for the [whole rollback window](event-retention.md#preview-enable-and-stop). Stop the API and all workers, let in-flight requests finish, then stop the controlled receiver. Preserve the source volumes. For developer-owned receivers, coordinate receipt and effect reconciliation with their owners.
2. With PostgreSQL still running, take a custom-format dump (`pg_dump -Fc`). Use PostgreSQL 18 tools and a private backup destination. For example, in the **source** project, with an unused archive path, run:

   ```sh
   src exec -T db sh -ec 'umask 077; test ! -e /tmp/eventrelay.dump; pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc -f /tmp/eventrelay.dump'
   src cp db:/tmp/eventrelay.dump ./eventrelay.dump
   src --profile app cp receiver:/var/lib/eventrelay-receiver ./receiver-backup
   ```

   Run file-copy commands from a protected backup location outside the checkout with your source Compose file, env file and project explicitly selected. Verify the copy before removing the temporary dump from the DB container.

3. Copy the stopped controlled receiver's **whole** `/var/lib/eventrelay-receiver` directory (including any SQLite sidecars) from its `receiver-data` volume. Keep receipts and the corresponding effect counts together. If monitoring continuity matters, also preserve `monitor-state`; its alert file is not delivery evidence.
4. Separately protect the versioned `EVENTRELAY_ENDPOINT_MASTER_KEYS` keyring (including older keys needed by the archive), `WEBHOOK_SIGNING_KEY`, `BETTER_AUTH_SECRET`, and the deployment configuration, including both receiver host allowlists. Keep receiver-side verification secrets with their owners. Do not put these values in the SQL dump, logs or Git. Record which protected copies belong to this recovery point.

## Restore without sending

1. Use a **new** isolated project, new volumes, separate loopback ports and the matching image. Start only `db`; do not run migrations against the empty target first. Verify the destination database is empty and owned by the matching database user. Keep API, workers, retention and outbound traffic disabled. Never run `pg_restore --clean` against the source.
2. For the **stock Compose grants** in this repository, copy the archive into the destination DB container and restore in one transaction:

   ```sh
   dst cp ./eventrelay.dump db:/tmp/eventrelay.dump
   dst exec -T db sh -ec 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --single-transaction --exit-on-error --no-acl /tmp/eventrelay.dump'
   ```

   These commands must select the **destination** project. `--no-acl` skips the old API, worker and monitor grants. Set distinct fresh `API_DB_PASSWORD`, `WORKER_DB_PASSWORD` and `QUEUE_MONITOR_PASSWORD` values on the destination. With only `db` running, run `dst --profile app run --rm --no-deps migrate`. Then run `dst --profile app run --rm --no-deps SERVICE` once for each of `provision-api`, `provision-worker` and `provision-monitor`. Confirm migration and all three provisioners exit successfully before starting the API or workers. If you use custom roles, grants or revocations, do not use this shortcut: restore and verify your role and privilege policy separately before allowing connections.

   `--no-acl` also skips the optional retention grants. Leave retention stopped. If you re-enable it after the rollback window, use a fresh `RETENTION_DB_PASSWORD` on the destination and follow the [provision and preview steps](event-retention.md#preview-enable-and-stop).

   **Before starting the API**, invalidate all restored browser sessions, pending authentication verifications, receiver proof candidates and prepared key rotations. Confirm `dst` is the isolated destination and the source remains fenced. With `COMPOSE_FILE_PATH` pointing to the checkout's `compose.yaml`, run:

   ```sh
   dst exec -T db sh -ec 'psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
     < "$(dirname "$COMPOSE_FILE_PATH")/scripts/invalidate-restored-sessions.sql"
   ```

   Require a successful commit. Every browser must sign in again, including sessions that were valid at backup time. This does not reset passwords or revoke API keys. Independently reconcile password changes since the snapshot, removed users, memberships, revoked API keys and receiver secrets before reopening access. If reconciliation is incomplete or the invalidation fails, keep the destination offline.

   Active signing keys, destination revisions and pinned deliveries are preserved. Remove temporary proof responses and discard unpromoted verifier secrets on the receiver after confirming which key is active. Restart any unfinished verification or rotation with a new candidate. Never activate or promote an ID saved before recovery.

3. Restore the receiver directory into the **empty destination** receiver volume, readable and writable by the image's `node` user (directory mode `0700`). With the receiver stopped, check `PRAGMA integrity_check` on the restored SQLite database and compare receipt IDs and effect counts with the source. Restore protected config and signing material through the normal secret mechanism. On a rehearsal, route **only** to controlled test receivers; a restored queue still contains its original URLs.

   ```sh
   # Run as the host operator who owns receiver-backup, using a new archive path.
   (umask 077; set -C; tar -C ./receiver-backup -cf - . > ./receiver-backup.tar) &&
     dst --profile app run --rm -T --no-deps receiver sh -ec '
       d=/var/lib/eventrelay-receiver
       test -z "$(ls -A "$d")"
       umask 077
       tar --no-same-owner --no-same-permissions -xf - -C "$d"
       test -s "$d/receipts.sqlite"
     ' < ./receiver-backup.tar
   ```

   The host operator reads the private backup; the container's `node` user reads only the archive stream and owns the restored files. The host and container user IDs need not match. If extraction or verification fails, keep the receiver stopped and retry into a fresh empty volume.

4. Compare the migration ledger, endpoint pauses and retirements, subscriptions and pinned destination revisions, event keys, pending deliveries, attempts and replay records to the stopped source. Compare current memberships, revoked credentials and current signing revisions too: an older backup may reintroduce access. Reconcile any work and receiver effects after the recovery point. If an ID, key, or effect cannot be accounted for, keep traffic and workers stopped. Starting a worker to “see what happens” can deliver a real pending job.
5. In the isolated rehearsal, sign in, verify a restored signature at the controlled receiver and retry an already recorded delivery ID. Check for a second acknowledgement but only one effect for that ID. For cutover, keep the old installation fenced; start the reconciled receiver and matching worker before reopening publishing. Leave retention off until the rollback window is closed.

## Run the repeatable drill

Use Node 24, `npm ci`, local Docker with the `postgres:18` image already present, and OpenSSL (the fixture also supports Git for Windows' bundled copy). From the repository root:

```sh
npm run check:restore
```

The drill uses two fresh loopback-only PostgreSQL containers in succession, temporary receiver databases, random keys, and the real API, worker and receiver code with a private TLS fixture. It compares the restored data before workers run. A worker missing the endpoint wrapping key must make no request and consume no attempt. With the key restored, an owner replay and an automatic retry of a lost acknowledgement must both return HTTP 200 with their original delivery IDs. The paused endpoint must receive no newly published work; the two distinct deliveries must produce exactly two receiver effects in total.

In a separate local check with PostgreSQL 18.7 and two disposable Compose projects, restoring the controlled receiver's volume preserved its original effect count of one. The destination monitor became healthy, and a fresh signed delivery received HTTP 200 and advanced the count to two.

This exercises the stock delivery and recovery path, not a live upgrade, external receiver backups or a guarantee about downtime. Normal completion and assertion failures clean up the drill's disposable containers and temp files. If interrupted, remove only the drill container identified in its output and its private temporary directory.
