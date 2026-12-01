# EventRelay

EventRelay is a webhook delivery platform in development. The first milestone provides two independent TypeScript services: an API with a liveness endpoint and a controlled receiver for exercising webhook requests. Both listen on the local loopback interface.

## Run locally

Use Node.js 24.20 or later in the 24.x line and its bundled npm. From the repository root, install the locked dependencies:

```powershell
npm.cmd ci
```

In one terminal run `npm.cmd run start:api`. In a second terminal run `npm.cmd run start:receiver`. Use `npm` in shells outside Windows and press Ctrl+C in each service terminal to stop it.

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

```powershell
npm.cmd run format:check
npm.cmd run typecheck
npm.cmd test
```

Git checks out text files with LF line endings on Windows, Linux and macOS. Run `npm run format` to apply Prettier. GitHub Actions checks formatting, types and tests on pull requests and pushes to main. The HTTP tests exercise both Express apps on temporary ports.
