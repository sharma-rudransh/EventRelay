# API guide

The [OpenAPI contract](openapi.yaml) covers the event and organization APIs, signup, sign-in, sign-out and session lookup. For runnable curl and Node examples, start with [Publish your first webhook](quickstart.md).

Use a dashboard session for organization management, an `events:publish` bearer key to send events from an application and a separate `events:read` key to inspect them. A read key can retrieve full payloads.

## Publish and inspect an event

1. If you need a subscription, send `POST /v1/organizations/:org/endpoints` as the owner with the session cookie, `X-EventRelay-Request: 1`, `Content-Type: application/json` and `{"type":"order.created"}`. This creates an enabled subscription to the controlled receiver. For safe retries, use the [creation headers](#identity-and-tenant-access).
2. Use a bearer key with `events:publish` to send `POST /v1/events`. Set `Content-Type: application/json` and `Idempotency-Key` (1–128 ASCII letters, digits, dots, underscores, colons or hyphens). Send a body such as `{"type":"order.created","data":{"orderId":"demo-1"}}`.
3. A `202` response contains the event ID after the event and its matching deliveries commit together. An event with zero subscriptions is still accepted. While the event is retained, reusing the key within the organization with the same type and JSON data returns `200` and the original ID. Changed content returns `409`. After [retention](event-retention.md) deletes the event, the same key can create a new one. The API accepts up to 64 KiB of uncompressed JSON, with at most 64 levels below the data object. Send large integer identifiers as strings to preserve their digits.
4. Use an `events:read` bearer key from the same organization on `GET /v1/events/:id/deliveries` to see each delivery, its state, and its attempts with timestamps, outcome and HTTP status.

### Reading older attempts

**Client upgrade:** The first response now includes the latest 25 attempts per delivery, in ascending attempt order. `attempts.length` counts this page only. Replays travel with their triggering attempt (`afterAttempt`), even if the following attempt is on another page.

For a complete history, follow each delivery's `nextCursor` separately. Send it as the URL-encoded `after` parameter on the same event URL with the same read permission. Each continuation returns just that delivery. Prepend the older attempts and replays to that delivery's arrays until `nextCursor` is `null`. Clients that only need the latest result can keep reading the last attempt on the first page.

The cursor uses attempt numbers, so new attempts do not shift older pages. This is a live read: refresh the first page to see new attempts, replays or a completed in-flight attempt. A malformed cursor returns `400`; a missing or foreign event, or a delivery from another event, returns `404`.

### Search deliveries

**Find a delivery without its event ID.** With an owner or member session cookie, request `GET /v1/organizations/:org/deliveries?status=dead_letter&eventType=order.created`. To investigate one day, add e.g. `from=2026-12-07T00:00:00Z&until=2026-12-08T00:00:00Z` (event creation time, start inclusive, end exclusive). Narrow by `endpointId` or look up a known `deliveryId`. A retry inbox uses `status=retry_wait`.

Each item includes the delivery and event IDs, current state, attempt count, most recent attempt outcome and HTTP status, and the next scheduled retry time. A null HTTP status means no response status was recorded for that attempt. Use the returned `eventId` with `GET /v1/organizations/:org/dashboard?event=<eventId>` for the inspector, even outside the latest 24 events. Search pages contain metadata only. Pages default to 25 items (`limit=1`–`100`); pass `nextCursor` as `after` with the same filters until it is null. Start again from the first page to see new arrivals or changed states.

Each API instance admits two delivery searches at a time so searches cannot occupy all five API database connections. If you receive `429 delivery_search_busy`, wait for `Retry-After` (one second), then request the same page.

## Replay a dead letter

To replay a dead letter, an organization owner sends `POST /v1/organizations/:org/deliveries/:id/replay` with their session cookie, `X-EventRelay-Request: 1`, and a JSON body such as `{"afterAttempt":3}`. Use the last attempt number from the delivery history when making the replay decision. Missing or invalid attempt numbers return `400`. A new replay returns `202`, keeps the IDs and history, and starts a fresh two-hour window.

If the response is lost, retry with **the same attempt number**. A `200` confirms that replay was already accepted; it does not enqueue another delivery, even if the delivery has since failed again. A stale or inapplicable attempt with no accepted replay returns `409`. A new replay decision requires a fresh read of the dead letter. Members and owners of other organizations receive `404` for valid replay requests.

For a new replay to an older destination, review the pinned recipient and send `expectedCurrentRevision` with the current revision. A stale revision returns `409`. See [destination changes](receiver-verification.md) and [retry behavior](operations.md#retries-and-dead-letters).

## Tenant traffic limits

Each organization can register 16 subscriptions, accept 60 new events in a rolling minute, and have 64 active deliveries (pending, processing, or waiting to retry). These limits are shared across its keys and API processes. Publishing reserves room for the entire fan-out or accepts nothing. A duplicate of an accepted publish still returns its original ID even when the queue is full.

Registration at capacity returns `409 subscription_limit`. A rate-limited publish returns `429 publish_rate_limited` with `Retry-After: 60`. A publish or owner replay that would exceed queue capacity returns `429 delivery_queue_full` with `Retry-After: 1`; retry with the same publish key after capacity frees up. These are admission limits, not dedicated worker slots or a latency guarantee.

When several organizations have work ready, workers share claims among them, taking current delivery leases into account. One organization can still use every available worker when no other organization is ready. In-flight requests finish normally; a single busy worker cannot interrupt a slow request to serve another tenant. See the [worker fairness measurements](release.md#worker-fairness-comparison).

A busy admission returns `429 admission_busy` and `Retry-After: 1`. API-key publishes queue per organization in each API process; up to 16 more wait for at most a second without holding database connections. Dashboard sends, subscription changes and replay use organization-and-actor lanes. A competing database tenant lock returns backpressure immediately, including across API processes. Retry a publish with its original idempotency key. An API-key retry can return an already accepted event without acquiring the admission lock. A dashboard retry still checks ownership under the lock and may receive `429` before it can confirm the original event.

**Inventory limits:** New organizations stop at 32 currently owned by the account (`EVENTRELAY_MAX_OWNED_ORGS`) or 256 across the installation (`EVENTRELAY_MAX_ORGS`). Each organization can have 32 active keys (`EVENTRELAY_MAX_ACTIVE_KEYS`) and issue 10 per rolling minute (`EVENTRELAY_KEYS_PER_MINUTE`), including keys revoked during that minute. Configure positive integers up to 100000 and recreate the API. Capacity returns 409; rate limiting returns 429. Lowering a limit preserves existing records, revocation and recovery of prior issuance requests. Organization and key lists return up to 50 results. Pass the `X-EventRelay-Next` value as `?after=` for the next page.

## Identity and tenant access

Better Auth handles local email/password accounts and issues an HTTP-only session cookie. Use a cookie jar across requests. Base URL for local development is `http://127.0.0.1:3000`.

**Organization and endpoint creation:** Send a fresh UUID in `Idempotency-Key` and the account ID from the `X-EventRelay-User-ID` response header of `GET /v1/organizations` in `X-EventRelay-Expected-User`. Repeat both headers and the same details on retry. A `201` creates the record, `200` confirms the original ID and `409` indicates changed details. Omitting the key makes each request a separate creation.

| Method and path                                    | Credentials and behavior                                                                                                                                                              |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST /api/auth/sign-up/email                       | JSON fields `name`, `email`, `password`. Creates an account and signs in only when signup is enabled.                                                                                 |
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

**API key revocation:** New publishes recheck the key under a database lock before insertion. A publish that acquired that lock first can finish before revocation commits. Once revocation succeeds no new event can commit under that key. An already authenticated duplicate request may still confirm an earlier event, and previously queued deliveries continue.

### Dashboard clients

**Upgrading dashboard clients:** Deploy the API and dashboard together and reload open tabs. `GET /v1/organizations/:org/dashboard` no longer returns `detail.data`, even with `?event=`. To inspect the body, use `GET /v1/organizations/:org/events/:id/payload` with the session cookie and `X-EventRelay-Expected-User` from the `X-EventRelay-User-ID` header of `GET /v1/organizations`. A missing or mismatched account returns `412`; a missing event or membership returns `404`. Bearer-key clients still read the event at `GET /v1/events/:id`; see [Reading older attempts](#reading-older-attempts) for the delivery history change.

Email signup and sign-in now return only `user.id` in JSON. Use the HttpOnly session cookie for authentication. `GET /api/auth/get-session` returns `user.id`, `session.id` and `session.expiresAt`, or `null` when signed out. For targeted revocation, a fresh session can explicitly request `GET /api/auth/list-sessions` and pass the chosen session's `token` to `POST /api/auth/revoke-session`. Keep that list private.

Session listing uses a separate in-memory limit per account, shared across that account's devices. Other accounts using the same proxy have independent limits. After 100 admitted requests without a 10-second break, wait for the cooldown indicated by `X-Retry-After` on the `429` response. Revocation itself remains available during the cooldown.

### Authentication limits

Better Auth counts email signup and sign-in separately for each network peer. After 5 signup requests, the cooldown is 5 minutes. After 5 sign-in requests, it is 60 seconds. Successful and failed requests both count. Each cooldown starts at the last admitted request; blocked requests return `429` with `X-Retry-After` in seconds and do not extend the wait. Sign-out and the three session revocation routes are exempt from this per-peer limiter. A signed-in user can revoke a specific session, all other sessions, or all sessions for their own account. Client-supplied forwarding headers do not identify a peer. Clients behind the same NAT or proxy can share a limit (IPv6 addresses are grouped by /64). Limits are held in memory in the single API process and reset on restart. A shared limiter and a trusted proxy configuration would be needed before relying on per-client limits across public API replicas.

## Team membership

**Offboard a teammate:** Read the roster with an owner session. If `nextAfter` is not null, pass it as `after` on the next page. Confirm the account by `userId`, then send `DELETE` to that member's path. Both add and remove require `X-EventRelay-Roster-Version` from the roster page you reviewed and `X-EventRelay-Expected-User` from the `X-EventRelay-User-ID` response header on `GET /v1/organizations` when you opened the workspace. Keep both values on retry. A missing or different expected user returns `412 session_account_mismatch`: reload the account and roster before making a new decision. Each successful membership change gives the roster a new version. If pages have different versions, restart the listing before deciding.

A `204` means removal committed: an already signed-in user loses access to that organization on their next session request. Their account and other memberships still work. Keys issued before removal remain shared organization credentials. After removal succeeds, list the keys and revoke any the departing user should no longer hold. Key issuance and removal use the same organization lock, so that inventory includes any still-active key the departing owner successfully issued, even if their response was delayed. A revoked key returns `401` on its next request.

If a response is lost, retry with the **original version**. On `429 admission_busy`, wait for `Retry-After` first. A `412 roster_changed` means the version is stale; nothing was applied by that request. Read the roster again and make a new decision rather than automatically resubmitting with a fresh version. A missing version returns `428`, removing the last owner with a current version returns `409 last_owner`, and a non-owner or unavailable membership with a valid, current version receives `404`.

**Membership audit:** Updated API instances record each successful membership addition or removal in PostgreSQL `membership_audit`, including the founding owner of a new organization. The record contains the organization, actor and target account IDs, action, affected role and timestamp, and commits with the change. Migration 017 does not invent history for existing memberships; migration 018 supplies their organization's starting roster version. Direct SQL edits are outside this API contract.
