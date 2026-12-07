# Set up an endpoint signing key

Owners can stage a key and check their receiver's signature verifier locally. No event or sample is sent to the receiver. The worker still signs controlled-receiver deliveries with its existing key. Staging a key does not activate a proposed URL.

## Operator setup

Set `EVENTRELAY_ENDPOINT_MASTER_KEYS` for the API to `key-id:64-hex-digits`. Generate an independent 32-byte random value (for example, locally with `node -p "require('node:crypto').randomBytes(32).toString('hex')"`). Keep it outside the database and source control, back it up separately, and recreate the API after changing it. Never use the demo signing key here.

To change wrapping keys, prepend a new `id:value` to the comma-separated list, keeping the old pair. The first entry wraps new endpoint keys; older entries can open existing ones. IDs must be distinct, 1–32 letters, digits, underscores or hyphens; at most eight pairs. Do not reuse an ID for a different value. Keep old pairs for as long as current rows or retained backups need them. If a key becomes unreadable, an owner can replace it with a new staged key under a valid configuration or revoke it. An unavailable wrapping key is never replaced by a shared default.

## Owner workflow

Use your owner session at `/v1/organizations/{org}/endpoints/{id}/signing-key`. Send `X-EventRelay-Request: 1` and JSON for each POST.

1. **GET** returns `{revision, state, changedAt}`. A new endpoint starts at revision `0`, state `none`. Reads never reveal the secret.
2. **POST** `{"action":"issue","expectedRevision":0}`. Save the `secret` from the `201` response in the receiver's secret store. Decode the hex to 32 bytes before verifying signatures. This is the only reveal.
3. **POST** `{"action":"sample","expectedRevision":1}`. Feed the returned headers and the **exact UTF-8 bytes of the `body` string** to your verifier. Use it within five minutes. This signs only a fixed synthetic body and does not enqueue a delivery.
4. To replace a staged key, issue again with the current revision. Install the newly returned secret. To disable further sample signing, post `{"action":"revoke","expectedRevision":2}` using the actual current revision. Revocation erases the stored envelope. Previously generated samples remain cryptographically valid for their timestamp window to anyone still trusting the old key; remove old secrets from your verifier.

**Lost setup response:** GET metadata first. If the revision advanced, the secret cannot be retrieved. Confirm you still intend to replace that revision (coordinate with other owners), then issue again. If it did not advance, retry the original request. A stale revision receives `409` and cannot silently replace another owner's key. Retiring the endpoint removes its staged key.
