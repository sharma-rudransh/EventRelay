# EventRelay

EventRelay is a webhook delivery platform in development. Its loopback API manages developer sessions, organization memberships and scoped API keys. A separate mock receiver acknowledges local webhook requests.

## Run locally

Use Node.js 24.20 or later in the 24.x line and its bundled npm. From the repository root, install the locked dependencies:

```powershell
npm.cmd ci
```

For first-time setup, copy `.env.example` to `.env`. Set a private `PGPASSWORD` and generate a random signing secret with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`. Save that value as `BETTER_AUTH_SECRET` in the ignored root `.env` and keep it stable across restarts. Use the same origin as `BETTER_AUTH_URL` when calling the API.

Run `docker compose up --wait db` and `npm.cmd run db:migrate` before starting the API. In one terminal run `npm.cmd run start:api`. In a second terminal run `npm.cmd run start:receiver`. Use `npm` in shells outside Windows and press Ctrl+C in each service terminal to stop it.

## Exercise the services

```powershell
Invoke-RestMethod http://127.0.0.1:3000/health

$event = @{ type = 'order.created'; data = @{ orderId = 'demo-1' } } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:4000/webhooks -ContentType 'application/json' -Body $event
```

| Request                                | Expected result                                                     |
| -------------------------------------- | ------------------------------------------------------------------- |
| `GET /health` on port 3000             | `200 {"status":"ok"}`                                               |
| Valid `POST /webhooks` on port 4000    | `200 {"received":true,"type":"order.created"}` for the sample above |
| Malformed JSON or invalid event fields | 400                                                                 |
| Body over 64 KiB                       | 413                                                                 |
| Unsupported content type or encoding   | 415                                                                 |

The receiver expects an `application/json` object with a nonblank `type` of up to 128 characters and a `data` object. Its acknowledgement confirms receipt in memory. Durable ingestion, forwarding and delivery workers are future milestones.

## Verify

### Identity and tenant access

Better Auth handles local email/password accounts and issues an HTTP-only session cookie. Use a cookie jar across requests. Base URL for local development is `http://127.0.0.1:3000`.

| Method and path                        | Credentials and behavior                                                                                      |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| POST /api/auth/sign-up/email           | JSON fields `name`, `email`, `password`. Creates an account and signs in.                                     |
| POST /api/auth/sign-in/email           | JSON fields `email`, `password`. Issues a fresh session.                                                      |
| GET /api/auth/get-session              | Reads the current session and user.                                                                           |
| POST /api/auth/sign-out                | Send the session cookie and an empty JSON object. Invalidates this session.                                   |
| POST /v1/organizations                 | Signed-in user sends `name` and becomes the owner.                                                            |
| GET /v1/organizations                  | Lists organizations and roles for the signed-in user.                                                         |
| POST /v1/organizations/:org/members    | Owner sends an existing account's `userId` to add it as a member.                                             |
| POST /v1/organizations/:org/keys       | Owner sends `name` and one `scope`. Store the returned token at issuance.                                     |
| DELETE /v1/organizations/:org/keys/:id | Owner revokes the key. Subsequent requests with it receive 401.                                               |
| GET /v1/events/:id                     | Requires `Authorization: Bearer <token>` and the `events:read` scope. A foreign or missing event returns 404. |

Send `Content-Type: application/json` for JSON bodies and `X-EventRelay-Request: 1` for organization mutations. Organization membership is granted by account ID. Local sign-up does not verify email ownership. The `events:publish` scope is reserved for the ingestion milestone.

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
