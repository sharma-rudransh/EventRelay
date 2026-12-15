# EventRelay

EventRelay is a self-hostable webhook delivery service built with TypeScript and PostgreSQL. Publish an event once. Each enabled subscription gets its own signed delivery, retry schedule and attempt history.

Use the dashboard to see which receivers responded, investigate failures and replay dead letters. Organizations have separate events, subscriptions and API keys.

[Try a webhook](#run-locally) · [Architecture](docs/architecture.md) · [API guide](docs/api.md) · [Benchmarks](docs/release.md#five-minute-mixed-workload)

## Run locally

Use **Node.js 24.20+ (24.x)** with its bundled npm and a running local Docker engine with Compose supporting `up --wait --wait-timeout`. The first build downloads images and npm packages. Neither option requires `npm ci` on the host.

```sh
git clone https://github.com/sharma-rudransh/EventRelay.git
cd EventRelay
```

Choose one path from the repository root:

| Goal                                           | Windows PowerShell | Linux or macOS   |
| ---------------------------------------------- | ------------------ | ---------------- |
| Verify one delivery and remove the demo data   | `npm.cmd run demo` | `npm run demo`   |
| Keep a dashboard, account and delivery history | `.\bootstrap.ps1`  | `./bootstrap.sh` |

**Disposable demo:** Watch for `publish HTTP 202`, `same-key retry HTTP 200` and `receiver HTTP 200`. The first two responses confirm a single saved event. The third confirms the worker delivered it. The [demo](docs/quickstart.md#run-the-disposable-demo) uses a separate Compose project and cleans up when it finishes.

**Persistent installation:** Leave loopback ports `3000` and `55432` free. Use a private terminal and checkout. On Windows, use NTFS and Windows PowerShell 5.1.

1. Enter your email, save the generated password in a password manager and type `saved`. Setup creates the first account while public registration stays closed.
2. Sign in at <http://127.0.0.1:3000> and create an organization. You are its owner.
3. Keep the generated `.env` private and [back it up with your data](docs/installation-restore.md).

If setup stops early, see [retry and account recovery](docs/account-recovery.md#retry-a-local-setup). There is no password reset by email.

### Manual setup and development

For an existing `.env`, custom settings or an upgrade, follow the [manual Compose instructions](docs/installation.md). For a TLS proxy, start with [HTTPS setup](docs/self-hosted-https.md) so the browser origin is set before startup. To run services outside Docker, see [development](docs/development.md).

## Send your first event

On the persistent installation, try the built-in receiver without an API key:

1. In **Endpoints**, enter `order.created`, select **Controlled receiver** and choose **Add endpoint**.
2. In **Events → Send event**, enter `order.created` as the event type. Choose **Edit JSON** and replace `{}` with `{"orderId":"order-42"}`.
3. Select **Publish event**, then **Inspect event**. Look for HTTP `200` on the delivery attempt.

In **Failure Lab**, try **Temporary failure** to see a `503` followed by an automatic retry. **Permanent rejection** returns `410` and creates a dead letter. Replaying it sends another request to the same rejecting receiver.

### Publish from your application

Keep the `order.created` subscription. In **API keys**, create a **Publish events** key and supply it to your shell as `EVENTRELAY_PUBLISH_KEY`. From the repository root, run this example twice:

```sh
node examples/publish.mjs order-42-created-v1
```

The first call returns `202`. The second returns `200` with the same event ID. See the [curl example and retry guidance](docs/quickstart.md#publish-on-a-stack-you-keep). To send to your own receiver, [verify and activate an approved HTTPS URL](docs/receiver-verification.md). External hosts are disabled by default.

When you're done, stop the local installation with `docker compose --profile app stop`. To restart, rerun the bootstrap script from the same checkout with the original `.env`.

## How delivery works

```mermaid
flowchart LR
    Publisher -->|POST /v1/events| API[Express API]
    Dashboard[Next.js dashboard] -->|Session| API
    API -->|Save event and deliveries together| DB[(PostgreSQL)]
    DB -->|Lease due deliveries| Worker
    Worker -->|Signed POST| Receiver
    Worker -->|Record attempts| DB
```

- **Acceptance and delivery are separate.** HTTP `202` means the event and matching deliveries committed. With no enabled match, only the event is saved.
- **Retry a publish with the same key and content.** Within the same organization, a matching retry returns the original ID while the event is retained. Changed content returns `409`.
- **Receivers can see duplicates.** Workers retry transient failures for up to two hours. A lost response can cause a second send. [Deduplicate by delivery ID](docs/quickstart.md#verify-on-the-receiving-side) when applying the business change.

In one [five-minute local benchmark](docs/release.md#five-minute-mixed-workload), 10 signed-in dashboard clients made 1,510 reads while one worker delivered 300 events to the controlled receiver on the first attempt. At one event per second overall, p95 delivery latency was 514 ms. This measures that workload, not maximum capacity.

## Documentation

| Task                 | Guides                                                                                                                                   |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Install and maintain | [Configuration and upgrades](docs/installation.md) · [HTTPS](docs/self-hosted-https.md) · [Account recovery](docs/account-recovery.md)   |
| Publish and inspect  | [Quickstart](docs/quickstart.md) · [Dashboard](docs/dashboard.md) · [API guide](docs/api.md) · [OpenAPI](docs/openapi.yaml)              |
| Connect a receiver   | [Signing keys](docs/endpoint-signing.md) · [Verification and activation](docs/receiver-verification.md)                                  |
| Diagnose failures    | [Queue health, logs and retries](docs/operations.md) · [Delivery architecture](docs/architecture.md)                                     |
| Manage data          | [Operator privacy](docs/operator-privacy.md) · [Retention](docs/event-retention.md) · [Backup and restore](docs/installation-restore.md) |
| Develop and verify   | [Development and tests](docs/development.md) · [Release checks and benchmarks](docs/release.md)                                          |

Before inviting teammates, review [payload access](docs/operator-privacy.md#before-the-first-event). Members and holders of `events:read` keys can read full event bodies, including older events. Automatic event cleanup is opt-in.

## License

EventRelay's code and documentation are available under the [MIT License](LICENSE). Keep the copyright and permission notice with copies or substantial portions of the software.

Third-party components retain their own licenses. The dashboard serves the project license at `/licenses/eventrelay.txt` and notices for Lucide (including Feather), Next.js, React, React DOM, Recharts and Tailwind CSS at `/licenses/dashboard.txt`. The [IBM Plex Sans](apps/dashboard/public/licenses/ibm-plex-sans.txt) and [IBM Plex Mono](apps/dashboard/public/licenses/ibm-plex-mono.txt) fonts use the SIL Open Font License 1.1.
