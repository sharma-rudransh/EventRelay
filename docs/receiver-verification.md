# Verify a proposed HTTPS receiver

An organization owner can prove control of the exact URL they want to use. This is a setup check: a verified candidate does **not** change active subscriptions, queued deliveries, signing keys, or the worker's destination. The dashboard continues to use the controlled receiver.

## Prepare

1. Configure `EVENTRELAY_RECEIVER_HOSTS` on the API with a comma-separated list of exact DNS names controlled or approved by the installation operator, then recreate the API service. Empty (the default) allows no hosts. Use a name specific to the receiver, not a shared hosting platform or proxy. Allow outbound connections only to intended public networks in the deployment's network policy.
2. Use an HTTPS URL on port 443, with a certificate trusted by Node. Use a plain path such as `/hooks/orders`; queries, fragments, credentials, encoded paths, IP literals, and IPv6-only receivers are not supported. The receiver must be able to serve a temporary GET response at that path.
3. Sign into the dashboard as owner and choose a non-retired endpoint in your organization. In the examples below, `base` is `/v1/organizations/<organization-id>/endpoints/<endpoint-id>/verification`. The calls use the existing same-origin session and mutation header; publishing keys cannot manage receivers.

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

Issuing a new candidate replaces the old one, even for the same URL. An older check cannot verify its replacement. Retired endpoints cannot issue or complete checks. A stale backup can restore old proof metadata; do not use it as authorization for routing.

For an `attempted` check with a lost response, wait for that candidate to become `verified` or `expired` before replacing it. This preserves a result that might still be in flight.

Next: [Stage an endpoint signing key](endpoint-signing.md).
