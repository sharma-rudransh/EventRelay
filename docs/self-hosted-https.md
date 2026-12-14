# Serve the dashboard and API over HTTPS

Use one browser origin for both the dashboard and API. This setup assumes a single API instance and an operator-managed TLS reverse proxy **on the Compose host**:

```text
browser → https://relay.example.org → host proxy → http://127.0.0.1:3000 → Compose API
```

The API serves the dashboard files, `/api/auth/*`, and `/v1/*`. Forward the whole site unchanged. The worker's outbound webhook connections are separate; putting HTTPS in front of the dashboard does not activate a receiver.

## Configure the installation

Review [who can read events and where copies remain](operator-privacy.md) before you open registration or connect a receiver.

1. Choose a hostname that resolves to the proxy from the intended clients. Configure a certificate valid for that hostname and trusted by those clients. Use your existing certificate renewal process. Restrict access to the intended operators, including during first-owner signup.
2. Use [manual configuration](installation.md#configure-the-installation). The bootstrap scripts start the API with a loopback HTTP origin. **Before starting the API**, set `BETTER_AUTH_URL=https://relay.example.org` in the installation `.env`, replacing the example with the exact browser origin (including any nondefault port). Then [start the services](installation.md#start-the-services). If the API is already running, apply the change with `docker compose --profile app up --wait --no-deps api` after provisioning. Leave the API and PostgreSQL port bindings on `127.0.0.1`. The proxy talks **HTTP** to the API's published host port (`API_PORT`, default `3000`).
3. Configure the proxy to accept that hostname, preserve the request path, query, method, body and browser `Origin`, and relay `Set-Cookie` without rewriting it. Disable shared caching on this route. As an example, an existing nginx installation could use this server block; substitute your certificate files, hostname and API port:

   ```nginx
   server {
       listen 443 ssl;
       server_name relay.example.org;
       ssl_certificate     /path/to/fullchain.pem;
       ssl_certificate_key /path/to/private-key.pem;
       if ($host != relay.example.org) { return 404; }

       client_max_body_size 64k;
       proxy_set_header Host relay.example.org;
       proxy_set_header X-Forwarded-Proto https;
       proxy_set_header Forwarded "";
       proxy_set_header X-Forwarded-For "";
       proxy_set_header X-Forwarded-Host "";
       proxy_set_header X-EventRelay-Socket-IP "";
       proxy_cache off;
       location /api/auth/ {
           client_max_body_size 16k;
           proxy_pass http://127.0.0.1:3000;
       }
       location / {
           proxy_pass http://127.0.0.1:3000;
       }
   }
   ```

   The example uses standard port 443. For a nondefault HTTPS port, use that port in `listen`, the upstream `Host` header and `BETTER_AUTH_URL`. Validate and reload the proxy with its normal deployment procedure. Keep the private key on the proxy; EventRelay does not need it.

## Verify from a client

1. Open `https://relay.example.org/ready` with normal certificate validation. Expect HTTP `200` and `{"status":"ready"}`. A `502` from the proxy usually means the upstream address, port or protocol is wrong; an EventRelay `503` means the API is not ready.
2. Open the dashboard at that same HTTPS origin. If you need a first owner, follow [manual account creation](account-recovery.md#manual-account-creation) privately and close signup again. Confirm `GET /api/registration` returns `{"open":false}`. In a fresh browser session, sign in and open the workspace. In browser storage, confirm the session cookie belongs to the dashboard hostname and is **Secure** and **HttpOnly**. If the page loads but sign-in fails, compare the browser origin (including its port) with `BETTER_AUTH_URL` and confirm the proxy forwards the original `Origin` and cookies.
3. In **Endpoints**, add a subscription for `order.created` on the controlled receiver. In **Events → Send event**, enter `order.created`, leave the initial data row blank (`{}`) and publish. HTTP `202` means the API accepted the event. Choose **Inspect event**: the matching delivery should show **Attempt 1 · HTTP 200**. That second status comes from the receiver. To use a receiver you operate, follow [receiver verification and activation](receiver-verification.md) before publishing.

**Sign-in limits behind the proxy:** EventRelay uses the immediate socket peer for authentication rate limits. It does not trust a browser's forwarding headers. Users arriving via the same proxy peer share five sign-in attempts per 60 seconds and five signup attempts per 300 seconds, including successful attempts. A `429` can therefore affect a different user; wait for the indicated cooldown. This setup does not provide per-client limits behind a proxy or a shared limiter across API replicas.

## Repeat the local rehearsal

With the repository dependencies, Docker Compose, OpenSSL (or Git for Windows' bundled OpenSSL) and Playwright Chromium available, run `npm run check:https`. An already installed Chrome or Edge can be selected with `PLAYWRIGHT_CHANNEL=chrome` or `msedge`, respectively.

The check starts a disposable Compose project with generated credentials. A loopback Node TLS proxy stands in for the host proxy. The check validates the temporary certificate and hostname, uses an isolated browser with that certificate's public key pinned, signs in after signup is closed, verifies the shared sign-in limit, and publishes and inspects a real delivery. It does not install a certificate, change DNS or exercise your nginx configuration, DNS records or certificate renewal. Verify those on the intended host.
