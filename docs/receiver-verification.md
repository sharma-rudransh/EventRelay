# Verify a proposed HTTPS receiver

An organization owner can prove control of the exact URL they want to use. Verification alone does **not** change routing. Owners can then test and activate that URL for future publishes.

## Prepare

1. Configure `EVENTRELAY_RECEIVER_HOSTS` on the API and workers with the same comma-separated list of exact DNS names controlled or approved by the installation operator, then recreate the services. Empty (the default) allows no hosts. Use a name specific to the receiver, not a shared hosting platform or proxy. Allow outbound connections only to intended public networks in the deployment's network policy.
2. Use an HTTPS URL on port 443, with a certificate trusted by Node. Use a plain path such as `/hooks/orders`; queries, fragments, credentials, encoded paths, IP literals, and IPv6-only receivers are not supported. The receiver must be able to serve a temporary GET response at that path.
3. Sign into the dashboard as owner. For a new receiver, use **Endpoints → HTTPS setup (paused)** or include `"setup":"https"` alongside `type` when creating the endpoint. It cannot be resumed before activation. Hold the affected publisher or use a publisher outbox if you need continuous delivery: events accepted while paused are not backfilled. For a cutover, choose the existing non-retired endpoint and review its current destination. In the examples below, `base` is `/v1/organizations/<organization-id>/endpoints/<endpoint-id>/verification`. The calls use the existing same-origin session and mutation header; publishing keys cannot manage receivers.

## Issue, serve, check

```js
// From the signed-in dashboard's browser console, substitute your IDs and URL.
const base = "/v1/organizations/ORG_ID/endpoints/ENDPOINT_ID/verification";
const post = async (path, body) => {
  const r = await fetch(path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-EventRelay-Request": "1",
    },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`${r.status}: ${(await r.json()).error}`);
  return r.json();
};
const challenge = await post(base, {
  url: "https://receiver.example.com/hooks/orders",
});
```

Configure your receiver's **GET** handler at `challenge.url` to return HTTP 200 with `challenge.proof` as the entire uncompressed body, optionally followed by one LF. Keep the normal webhook POST handler separate. The value is returned only when issued; EventRelay stores its digest. Do not put it in the URL. The challenge expires in ten minutes.

```js
await post(`${base}/${challenge.id}/check`, {});
// { id: "...", state: "verified" }
await (await fetch(base)).json();
// { candidate: { id, url, state, expiresAt, verifiedAt } }
```

Remove the temporary proof from the receiver after confirmation. A generic HTTP 200 is not proof. The probe is a credential-free GET: it sends neither the expected value nor an event. It resolves IPv4 A records for each check, rejects non-public/special addresses, dials an approved literal directly, and validates TLS for the original hostname. It does not use proxies or follow redirects. The total deadline is four seconds, the header limit is 8 KiB, and the response body limit is 128 bytes.

## Retry or replace

Each challenge allows one check. Four verification slots are shared per API process. On the check route, `429 verification_busy` (all slots occupied) or `429 admission_busy` (write contention) means **this request did not spend the challenge**. Honor `Retry-After` and retry the same ID if it is still pending and unexpired.

`409 challenge_spent` means the receiver returned the correct proof, but contention prevented saving it. That check is over. Issue and install a fresh challenge rather than retrying the old one. A failed proof (`422`) also requires a fresh challenge. A premature connection close, an unsupported protocol switch, or the four-second deadline ends the check and releases its slot. Issuance is limited to once per minute per endpoint.

If the response was lost, read `base` and compare the candidate ID: `verified` means the check succeeded; `pending` means the challenge has not been claimed; `attempted` means it was claimed and may still be finishing. Reading status does not take the tenant's publish lock. A successful result records ownership at check time, not permanent reachability.

Issuing a new candidate replaces the old one, even for the same URL. An older check cannot verify its replacement. After expiry the candidate shows `expired` even if `verifiedAt` records a successful check. Expiry does not disable an active destination. Retired endpoints cannot issue or complete checks. The [restore procedure](installation-restore.md) clears old candidates; start a fresh verification after recovery.

For an `attempted` check with a lost response, wait for that candidate to become `verified` or `expired` before replacing it. This preserves a result that might still be in flight.

## Activate for future events

For each host that may receive event payloads, add its exact DNS name to `EVENTRELAY_DELIVERY_HOSTS` on the API and workers. When changing or removing a host in `.env`, first clear or update any shell overrides for both host lists: Compose gives exported variables precedence over `.env`. Run `docker compose --profile app up -d api worker` to recreate the services with the effective settings. Apply the change to every worker. For native processes, restart them with the updated environment. The delivery list is empty by default. Upgrading with only a verification allowlist still sends no external POSTs. Both lists apply to activation tests, delivery, retries and replay.

Install the [endpoint signing key](endpoint-signing.md) in your receiver first. Verify the signature over the raw bytes before parsing JSON. For a **top-level** `control` of `receiver-activation` or `signing-sample`, return a 2xx without applying a business effect. Published events never carry that top-level field: an ordinary event may have type `eventrelay.activation.test` or contain a marker inside `data` and must still be processed normally. EventRelay checks the HTTP result; the receiver verifies the signature.

From the same owner session, before the verified challenge's ten-minute expiry:

```js
const status = await (await fetch(base)).json();
const signing = await (
  await fetch(base.replace(/\/verification$/, "/signing-key"))
).json();
await post(`${base}/${status.candidate.id}/activate`, {
  destinationRevision: status.activeDestination.revision,
  signingRevision: signing.revision,
});
```

The API sends a fixed signed JSON test to the verified URL, then checks the owner, challenge, current key and destination again. Only a successful cutover changes routing. New matching events use the new revision; a paused endpoint stays paused. Old deliveries, automatic retries and owner replays keep their original URL. The worker rechecks the configured hosts, DNS, TLS and endpoint key for each new HTTPS attempt. It never falls back to the demo secret or demo URL.

Read `base` again and verify the full `activeDestination.url` and revision. To enable new matches, choose **Resume** for that revision or send `PATCH` to the endpoint with `{"enabled":true,"expectedCurrentRevision":2}` using the revision you reviewed. Send that revision with additional subscriptions too. A missing revision assumes revision 1; `412 destination_changed` means check again before acting. Pausing does not require a revision.

If the response is lost, GET `base`: `activeDestination.challengeId` identifies the activated proof and `url` shows the live URL (`null` for the controlled receiver). Repeating the original successful activation returns the same revision without another test while it is current. A `409` means refresh metadata before acting; a failed test (`422`) leaves routing unchanged. Honor `Retry-After` on `429`; one signed test per endpoint per minute, four concurrent setup requests per API process. Up to 64 HTTPS cutovers are retained per endpoint. Create a new endpoint once the limit is reached.

Use `GET /v1/events/{id}/deliveries` to inspect the HTTP result and the selected `signingRevision` when present. The worker records that revision before starting the request; it is not proof the request was sent. The worker checks the lease, endpoint and key again before sending. A request already started can still arrive after revocation.

Workers skip live HTTPS jobs outside their own host list or wrapping-key IDs, leaving them available for a capable worker. If none is configured, restore one within the retry window. A local unwrap failure or denied DNS answer sends no payload and uses normal bounded retries; each retry resolves the host again. A revoked endpoint key prevents signing. Proof reads and activation tests have a four-second deadline; event deliveries have five seconds.
