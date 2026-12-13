# Set up an endpoint signing key

Owners can stage a key and check their receiver's signature verifier locally. No event or sample is sent to the receiver. The worker still signs controlled-receiver deliveries with its existing key. Staging a key does not activate a proposed URL.

## Operator setup

Set `EVENTRELAY_ENDPOINT_MASTER_KEYS` for the API and workers to `key-id:64-hex-digits`. Generate an independent 32-byte random value (for example, locally with `node -p "require('node:crypto').randomBytes(32).toString('hex')"`). Keep it outside the database and source control and back it up separately. Install a new wrapping key on every worker before allowing the API to wrap with it. Never use the demo signing key here.

To change wrapping keys, prepend a new `id:value` to the comma-separated list, keeping the old pair. The first entry wraps new endpoint keys; older entries can open existing ones. IDs must be distinct, 1–32 letters, digits, underscores or hyphens; at most eight pairs. Do not reuse an ID for a different value. Keep old pairs for as long as current rows or retained backups need them. If a key becomes unreadable, an owner can replace it with a new staged key under a valid configuration or revoke it. An unavailable wrapping key is never replaced by a shared default.

## Owner workflow

Use your owner session at `/v1/organizations/{org}/endpoints/{id}/signing-key`. Send `X-EventRelay-Request: 1` and JSON for each POST.

1. **GET** returns `{revision, state, changedAt, rotation}`. A new endpoint starts at revision `0`, state `none`, with `rotation: null`. Reads never reveal the secret.
2. **POST** `{"action":"issue","expectedRevision":0}`. Save the `secret` from the `201` response in the receiver's secret store. Decode the hex to 32 bytes before verifying signatures. This is the only reveal.
3. **POST** `{"action":"sample","expectedRevision":1}`. Feed the returned headers and the **exact UTF-8 bytes of the `body` string** to your verifier. Use it within five minutes. Both `sample` and `sample-prepared` sign a fixed synthetic body with the top-level `"control":"signing-sample"` marker. They do not enqueue a delivery. After verifying the signature, skip business effects for that marker. Do not skip ordinary events based on their type or fields inside `data`.
4. To replace a staged key, issue again with the current revision. Install the newly returned secret. To disable further sample signing, post `{"action":"revoke","expectedRevision":2}` using the actual current revision. Revocation erases the stored envelope. Previously generated samples remain cryptographically valid for their timestamp window to anyone still trusting the old key; remove old secrets from your verifier.

**Lost setup response:** GET metadata first. If the revision advanced, the secret cannot be retrieved. Confirm you still intend to replace that revision (coordinate with other owners), then issue again. If it did not advance, retry the original request. A stale revision receives `409` and cannot silently replace another owner's key. Retiring the endpoint removes its staged key.

## Rotate without replacing a working key during setup

Use this workflow instead of `issue` for a planned cutover. Start from the current revision returned by GET (here, `7`). Use the same URL, session and mutation header as above.

| POST body                                                               | What to do with the result                                                                                                                                          |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{"action":"prepare","expectedRevision":7}`                             | Save the one-time `secret`, `rotationId` and `expiresAt`. The current key still signs normal samples. Only one preparation can be pending at a time.                |
| `{"action":"sample-prepared","expectedRevision":7,"rotationId":"<id>"}` | Verify this sample locally with the new key. It reports the prospective revision `8`. Keep the old verifier key installed while setting up the new one.             |
| `{"action":"promote","expectedRevision":7,"rotationId":"<id>"}`         | Switch the endpoint to the prepared key. New normal samples use revision `8`; confirm one verifies with the new secret, then remove the old one from your verifier. |

A preparation expires after **15 minutes**. After that deadline it cannot sign a new sample or be promoted. The current key keeps working. Expiry applies to the candidate, not to the receiver's local key store. The expired envelope occupies at most one slot until canceled, overwritten or removed with the current key.

- **Lost prepare response:** GET exposes the pending ID but never its secret. Coordinate with other owners before canceling that exact ID (`cancel`, `expectedRevision`, `rotationId`); prepare again, or wait for expiry. A delayed cancellation cannot discard a newer candidate.
- **Lost promotion response:** GET the current revision and verify a fresh normal sample against the secret you installed. If the same ID is still prepared at the original revision, retry that promotion. A higher revision alone does not identify which key won.
- **Emergency:** `revoke` clears both envelopes immediately for future signing; `issue` replaces the current key immediately and discards any candidate. Remove revoked secrets from your receiver, too. EventRelay cannot recall samples already signed.

Rotation itself makes no outbound request. On an activated receiver the new current key signs subsequent attempts, including retries and replays pinned to an older URL. Install the new verifier key on every URL still serving those deliveries. A request already signed may arrive after promotion or revocation; for a planned rotation, allow the old verifier key briefly for in-flight requests. For an emergency, remove trust in the compromised key immediately.
