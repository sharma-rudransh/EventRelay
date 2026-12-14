# How EventRelay delivers a webhook

An accepted publish and a successful delivery are separate outcomes. `202` means PostgreSQL committed the event and its matching delivery rows. Each receiver can succeed, retry or stop independently. An event with no enabled match has no delivery rows.

```mermaid
flowchart LR
    Owner[Dashboard user] -->|Session| API
    App[Publisher] -->|Scoped API key| API
    subgraph Installation[Self-hosted installation]
        API[Express API and dashboard] -->|One publish transaction| DB[(PostgreSQL)]
        DB -->|Due deliveries| Worker[Delivery workers]
        Worker -->|Lease and attempt history| DB
        Worker -->|Signed demo request| Demo[Controlled receiver]
        Demo --> Receipts[(SQLite receipts)]
        Monitor[Queue monitor] -->|Queue age view| DB
        Cleanup[Optional retention] -->|Eligible events| DB
    end
    API -->|Ownership check and activation test| Receiver[Approved HTTPS receiver]
    Worker -->|Signed delivery| Receiver
```

## What survives a failure

| Boundary                                    | What EventRelay does                                                                                                                                          | What the caller must do                                                                                                                                                                     |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The publisher loses the HTTP response       | A repeat of the same organization, key and content returns the saved event while it is retained. Different content with that key conflicts.                   | Retry with the original key. To survive a crash between a business transaction and publication, save the pending event and its key with the business change, then publish from that record. |
| A worker disappears                         | The delivery remains in PostgreSQL. Another worker can reclaim expired work. A late worker cannot complete an attempt after losing its lease.                 | Check the delivery history, including attempts with no confirmed response.                                                                                                                  |
| A receiver commits but the response is lost | Retries and owner replays keep the delivery ID and append attempts. A second request can reach the receiver.                                                  | Verify the signed bytes and timestamp, then record the delivery ID atomically with the business effect. Acknowledge duplicates without repeating that effect.                               |
| A destination changes                       | A delivery keeps its original destination revision. Pausing stops new matches; retirement cancels waiting work. A request already in flight can still arrive. | Reconcile pending work and receiver receipts before restoring a backup or retiring a destination.                                                                                           |

## Why these boundaries matter

- **PostgreSQL is the queue.** Saving events and scheduling deliveries in the same transaction avoids a second write to a broker. Claims and attempt history share database capacity with publishing. [Fair claiming](release.md#worker-fairness-comparison) helps distribute available slots, but it cannot preempt an in-flight send.
- **The dashboard and API share an origin.** The API enforces organization access. Database logins limit each service's privileges, not the tenants each process can see. The installation login handles migrations and provisioning. See [service roles and setup](installation.md#service-roles).
- **Receiver authority is separate from publisher authority.** The operator approves hostnames; an owner proves control of the URL and activates it with a signed test. Endpoint keys are encrypted with operator-held wrapping keys. The controlled receiver uses a separate installation key. See [verification](receiver-verification.md) and [key rotation](endpoint-signing.md).
- **Recovery spans more than the database.** Keep receiver receipts, wrapping keys and configuration recoverable alongside the database. [Event retention](event-retention.md) is optional and does not clean up external receiver effects. Follow the [restore procedure](installation-restore.md) before resuming dispatch.
