# Develop and test EventRelay

Use a separate checkout and disposable database for development. Give the checkout a unique directory name so Compose uses a separate project. Check that the configured ports are free. Do not point these checks at an installation you intend to keep. Use `npm.cmd` in Windows PowerShell and `npm` in a POSIX shell.

Use Node.js 24.20 or later in the 24.x line and its bundled npm. From the repository root, install the locked dependencies:

```powershell
npm.cmd ci
```

## Run native services

Configure a private `.env` as in [manual installation](installation.md#configure-the-installation). Use the local origin. Start only PostgreSQL in Docker:

```sh
docker compose up --wait db
npm run db:migrate
npm run build:dashboard
```

In separate terminals run `npm run start:api`, `npm run start:receiver` and `npm run start:worker`. For a dashboard account, follow [manual account creation](account-recovery.md#manual-account-creation), restarting the native API after each signup setting change. For [upgrades](installation.md#upgrades-and-rollback), stop application services before migrating and restart them with matching code and webhook keys.

Rebuild after dashboard changes and restart the API so it loads matching [script hashes](operations.md#dashboard-startup). Test the API and native controlled receiver from PowerShell. Compose does not publish the receiver's port.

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

## HTTP and code checks

```powershell
npm.cmd run format:check
npm.cmd run typecheck
npm.cmd test
```

Git checks out text files with LF line endings on Windows, Linux and macOS. Run `npm run format` to apply Prettier. GitHub Actions checks formatting, types and tests on pull requests and pushes to main. The HTTP tests exercise both Express apps on temporary ports.

Run `npm run check:openapi` to validate the [OpenAPI contract](openapi.yaml).

## PostgreSQL persistence

Stop the application processes before the database checks. Use Docker with Compose and the five `PG*` variables in [`.env.example`](../.env.example). If you already have an isolated PostgreSQL 18 database, set the variables for that database and skip the Docker commands.

```sh
docker compose up --wait db
npm run db:migrate
npm run test:db
docker compose stop db
```

Compose binds PostgreSQL to loopback port 55432 and keeps its data in a named volume between starts. Migrations apply each numbered SQL file once. Database integration tests also exercise the HTTP API with real sessions, independent cookie jars and tenant-scoped keys.

## Browser checks

Use a disposable stack with signup enabled for tests that create accounts. Keep registration closed on installations you use.

To run the browser checks against a disposable running stack, run `npx playwright install chromium` and `npm run test:browser`. The tests create accounts, organizations and deliveries. Set `PLAYWRIGHT_BASE_URL` if the API uses a different origin, or `PLAYWRIGHT_CHANNEL=chrome` to use an installed Chrome browser.

To verify delivery inbox recovery, start the disposable database again (`docker compose up --wait db` for Compose). Run `npm run build:dashboard` and `npm run test:inbox` with the same PostgreSQL settings as `npm run test:db`. This browser check starts its own loopback API and receiver, uses an isolated database schema, and removes it afterward.

## Release checks

Run `node scripts/check-bootstrap.mjs` from a Git checkout to exercise persistent setup, sign-in, a database restart and delivery on an isolated Compose project. The check copies tracked files and does not require host `npm ci`.

Run `npm run check:restore` to exercise a cold restore with synthetic data and two disposable PostgreSQL clusters.

For a [local demo and reproducible release benchmark](release.md), use the dashboard with synthetic data or run `npm run check:release` against a fresh, disposable Compose project.

For a short [mixed dashboard and publishing check](release.md#dashboard-and-publishing-capacity), run `node scripts/check-release.mjs --capacity smoke` with the `grafana/k6:1.0.0` image available locally. It uses two authenticated dashboard clients against 10,000 user records, sends six events and checks the receiver receipts.
