# Publish your first webhook

## Run the disposable demo

From the repository root, use Node 24.20 or later in the 24.x line and a running Docker engine with Compose supporting `up --wait --wait-timeout`:

```sh
npm run demo
```

On Windows PowerShell use `npm.cmd run demo`. Docker needs access to the base images and npm packages on its first build. The demo uses generated credentials, loopback ports and a separate Compose project. It does not require a local `.env`, account or installed npm packages.

The demo creates an owner, organization, `order.created` subscription and scoped keys. It submits the same event twice and checks for one event ID and one delivery. Look for three results:

| Output                    | What it confirms                                                      |
| ------------------------- | --------------------------------------------------------------------- |
| `publish HTTP 202`        | The API saved the event and its matching delivery.                    |
| `same-key retry HTTP 200` | The API returned the original event ID.                               |
| `receiver HTTP 200`       | The worker reached the controlled receiver and recorded its response. |

The output includes setup time and elapsed time from publish to observing the receiver response. These are walkthrough timings, not capacity measurements. On completion the demo removes its containers, volumes and app image.

If startup fails, check that Docker is running and can access the images and packages. Retry with `npm run demo` after cleanup. To diagnose a recurring failure, inspect the log path printed beside `Demo Compose build` or `Demo Compose up` **while the command runs**. Cleanup removes that log.

Press Ctrl+C to cancel. If the terminal closes during startup, run the **recovery command** printed at startup from the same checkout once Docker is available. Keep `tmp/quickstart` until cleanup finishes: the run record there lets recovery wait for an active build or startup, then prevents another startup for that project. If the wait times out, rerun the command. The demo keeps its original named Docker context; if you use `DOCKER_HOST` directly, restore the same connection settings for recovery. Cleanup checks the daemon ID and removes only the demo project and image. It is safe to rerun on the original daemon.

## Publish on a stack you keep

Choose the [persistent installation](../README.md#run-locally), sign in as an owner and open **Endpoints**. If you haven't already, add a **Controlled receiver** subscription for `order.created` and make sure it is enabled **before** publishing. Under **API keys**, enter a name, select **Publish events** (`events:publish`) and choose **Create key**. Save the token immediately and supply it to your shell as `EVENTRELAY_PUBLISH_KEY`. Keep it out of source files and shell history.

The examples below send [the same JSON](../examples/order-created.json). Pick a submission key **once per intended event**. Both clients use the API's same idempotency namespace: with the same organization, key and content, the first call returns `202` and the next returns `200` with the original event ID. Changing the content while reusing the key returns `409`.

**Node** (PowerShell or POSIX shell):

```sh
node examples/publish.mjs order-42-created-v1
```

**curl** (POSIX shell):

```sh
curl -sS -i http://127.0.0.1:3000/v1/events \
  -H "Authorization: Bearer $EVENTRELAY_PUBLISH_KEY" \
  -H "Idempotency-Key: order-42-created-v1" \
  --json @examples/order-created.json
```

In PowerShell, use `curl.exe` (8.x) in a single line:

```powershell
curl.exe -sS -i http://127.0.0.1:3000/v1/events -H "Authorization: Bearer $env:EVENTRELAY_PUBLISH_KEY" -H "Idempotency-Key: order-42-created-v1" --json "@examples/order-created.json"
```

Open **Events**, paste the ID into **Filter recent events**, select the match and check the delivery attempt for HTTP 200. **Event type and IDs** shows the full identifiers. If there are no deliveries, check the subscription type and whether it was enabled when the event was published. To use a different port, change the curl URL or set `EVENTRELAY_ORIGIN` for Node. On a timeout or `429`, retain the same payload and submission key; respect `Retry-After`. Generate a fresh key only for a distinct event.

## Publish reliably after a business transaction

If creating an order must also notify a receiver, a crash after saving the order but before calling EventRelay can lose the notification. Keep a small **outbox** in the publisher's own database:

1. In the transaction that creates the order, insert a pending record containing the destination organization, a unique submission key (for example `order-42-created-v1`), event type and a snapshot of the data. Commit both writes together.
2. After commit, have a background job read the pending record and call `POST /v1/events` using that organization's publish credential. Keep the credential separate from the outbox. Send the saved key and body even if the order has since changed.
3. On `202` or `200`, save the returned event ID and mark the record accepted. If the job stops before saving the ID, retry the same submission. A `409` means the key and content disagree: stop and reconcile the record. For `429`, wait for `Retry-After`; for timeouts and server errors, back off between retries.
4. Set a retry cutoff within the installation's [event retention window](event-retention.md). If the original event might already have been deleted, reconcile the order with the receiver before resending. A new delivery ID can produce a second effect.

The outbox tracks acceptance by EventRelay. To check delivery, inspect the returned event ID and the receiver's receipt.

## Verify on the receiving side

The [Node receiver](../examples/receiver.mjs) is an independent example using only Node's built-in modules. Run its HTTP contract check without Docker:

```sh
node --test examples/receiver.test.mjs
```

The check sends a request signed by the real worker signing helper. The receiver verifies the HMAC on **the original bytes** before parsing JSON. A wrong key, changed bytes or a correctly signed but stale timestamp returns `401` and makes no inbox entry. Two valid requests with the same delivery ID both return `200` but insert only one inbox entry. The SQLite primary key enforces that rule; for a different local business effect, commit the receipt and effect in the same transaction.

To run the sample as a listener, set `WEBHOOK_SIGNING_KEY` to a **test** 32-byte hex secret shared with your fixture. From the repository root, create the ignored `tmp` directory if needed, then run:

```sh
node examples/receiver.mjs tmp/inbox.sqlite
```

It listens on `127.0.0.1:4100/webhooks` and keeps its inbox across restarts. This POST-only listener demonstrates signature checking and deduplication. To route real deliveries to a receiver you control, follow the [self-hosted operator walkthrough](release.md#independent-operator-walkthrough), including the HTTPS ownership challenge and signed activation test.
