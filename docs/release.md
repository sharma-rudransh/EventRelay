# Local demo and release checks

## Show a delivery failing and recovering

Use the [local setup](../README.md#run-locally) and open the dashboard at <http://127.0.0.1:3000>. This demo runs on your computer and needs no hosted services.

1. Create a demo account and organization. Under **Endpoints**, add a subscription for `demo.created`.
2. Open **Failure Lab**, select that endpoint and run **Temporary failure**. Inspect the event until its history shows HTTP 503 followed by HTTP 200. The attempt history shows which responses the receiver actually returned.
3. Run **Permanent rejection**. In **Events**, inspect the HTTP 410 and the dead letter. The owner can replay it. An endpoint configured to reject will reject the replay as well.
4. Switch the browser offline after a snapshot loads. Restore connectivity and check that **Live** returns and the selected event stays visible.

Use synthetic payloads for a shared screen or recording. Members can inspect the full payload of events in their organization. The demo binds the API and database to loopback and keeps the receiver inside Compose. Public hosting would require a persistent PostgreSQL volume, an always-running worker, HTTPS and a review of sign-up and data visibility.

## Reproduce the benchmark

Use Node 24, Docker with Linux containers, and the locked npm dependencies. Start Docker and run these commands from the repository root. On Windows PowerShell, use `npm.cmd` if script execution is restricted.

```sh
npm ci
npm run check:openapi
npm run check:release -- 90
```

The runner creates a dedicated Compose project, fresh credentials, loopback ports and an empty database. It builds the dashboard, applies all migrations, and fetches the dashboard and bundled font licenses. It then publishes an event, verifies idempotency, interrupts the test database with work queued and checks that the original worker completes the delivery after recovery. The reported recovery scenario duration includes setup, the outage and the final history read.

For the load phase, the runner starts three worker processes. Three k6 virtual users each publish sequentially to a separate organization with one subscription. Each synthetic event carries its sequence number. The runner checks PostgreSQL for one successful HTTP 200 attempt per expected organization and sequence. Missing, duplicate or dead-lettered deliveries fail the run. The runner removes its containers, network and volume at the end. The runner also removes its app image tag. Docker can reuse its build cache and downloaded base images.

| Measurement          | Definition                                                                                                                                                                        |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Publish latency      | Elapsed client time for a logical publish, including any wait requested by HTTP 429. k6 reports p50, p95 and p99.                                                                 |
| Delivery latency     | PostgreSQL time from inserting the event to completing its attempt. Percentiles use nearest rank.                                                                                 |
| Accepted per second  | Accepted events divided by k6 scenario duration.                                                                                                                                  |
| Delivered per second | Verified deliveries divided by elapsed time from launching the k6 container until the runner observes a drained queue. Includes container startup and up to one polling interval. |

The default is 90 events. The runner accepts 3–10,000. Normal tenant limits apply, including 60 new events per rolling minute per organization. A 10,000-event run with three organizations takes at least 55 minutes under that limit. Run sizes incrementally. This closed-loop workload measures the local controlled receiver and normal admission policy. Use separate experiments for internet delivery latency or peak capacity.

## Measured local runs

On December 3, 2026, both runs used Docker Desktop Linux containers on Windows, an Intel Core i5-12450H host with 16 GiB RAM, Node 24.23 on the host, PostgreSQL 18, k6 1.0.0, one API and one controlled receiver. Each run started with three workers and an empty benchmark queue after the recovery check.

| Result                                    |                   90 events |                   183 events |
| ----------------------------------------- | --------------------------: | ---------------------------: |
| Delivered / attempts / HTTP 429 responses |                 90 / 90 / 0 |                183 / 183 / 3 |
| Publish p50 / p95 / p99                   |     9.00 / 15.10 / 24.11 ms | 16.00 / 31.80 / 60,061.06 ms |
| Delivery p50 / p95 / p99                  | 366.05 / 403.17 / 405.63 ms |  147.34 / 209.08 / 371.28 ms |
| Accepted / delivered per second           |              303.39 / 78.23 |                  3.00 / 2.95 |
| Publish / total wall time                 |               0.30 / 1.15 s |              61.08 / 61.99 s |
| Database restart to observed delivery     |                      4.31 s |                       4.24 s |

The restart interval includes the Compose health wait and the history read. The original worker stayed running in both cases. The first burst fit within the tenant quota. In the second run each tenant published 61 events, and the three rate-limited requests waited one minute before succeeding. That wait is included in publish latency. Delivery latency starts after admission. Neither run establishes sustained capacity at 10,000 events.
