# Operator privacy and data handling

The operator of each installation decides who can use it, where data goes and how long to keep it. Installing EventRelay does not give the software maintainer an account on your system. Use this guide to prepare a notice for your installation.

## Before the first event

1. Restrict access to the intended operators. The [local bootstrap](account-recovery.md#bootstrap-the-first-workspace) keeps registration closed. If you [create accounts manually](account-recovery.md#manual-account-creation), close signup again. Check that `GET /api/registration` returns `{"open":false}`. Existing accounts can still sign in.
2. Decide who may see **full event payloads**. Both owners and members can request them, including events from before they joined. Dashboard polling omits bodies, but expanding **Event payload** fetches one after a fresh membership check.
3. Give publishers an `events:publish` key. An `events:read` key can retrieve the full event by ID without a browser session. Removing a member blocks their next workspace request but leaves shared keys active. [Revoke keys separately](account-recovery.md#restore-a-members-workspace-access).
4. Send only the fields the receiver needs. Use synthetic events for demonstrations. Keep secrets and personal details out of event types, labels and idempotency keys. Event bodies can describe people who have no EventRelay account.

## Where copies remain

| Location                        | What to account for                                                                                                                                                                                                                                                                           |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL                      | Account names, email addresses, password hashes, session tokens and times, user agents and connection addresses. Behind a proxy, the API sees its immediate network peer. Membership history records who changed access, for whom and when.                                                   |
| Workspace records in PostgreSQL | Event types, payloads, publish idempotency keys, delivery attempts and replays, receiver URLs and verification records, encrypted endpoint signing keys, API key hashes and key metadata. Restrict database and backup access because administrators can read event data.                     |
| Receivers                       | Matching receivers receive signed requests with event data and identifiers. The controlled receiver stores delivery IDs, event types and per-type counts in a separate SQLite volume. Its receipts have no automatic expiry. External receivers control their own copies and logs.            |
| Operational logs                | Worker diagnostics can include event and delivery IDs, attempt numbers and HTTP outcomes. API errors can include a request ID, method, route pattern and error category. Check proxy, database and host logging separately, especially for request bodies, cookies and authorization headers. |

**Changing a URL does not redirect existing deliveries.** After [receiver activation](receiver-verification.md), new matching events use the new destination. Retries and replays keep the original URL. Review outstanding deliveries before retiring a recipient or replaying a failure.

## What sign-out clears

The browser uses a signed, HttpOnly session cookie. [Verify it is Secure over HTTPS](self-hosted-https.md#verify-from-a-client). Sessions last up to 24 hours after issue or renewal, with a seven-day limit from creation. Eligible activity can renew a session at most once an hour. Dashboard polling and payload reads do not renew it. Successful sign-out revokes the current session. If sign-out fails, treat the session as active and retry.

**Creation retries can survive sign-out and reload in the same tab.** To recover a lost response without creating a duplicate, the dashboard keeps the account ID, request path and request ID in `sessionStorage` along with one of the following:

- Organization name.
- Endpoint event type and HTTPS setup choice.
- API key name and permission.

These entries do not contain the issued token, password, event body or receiver URL. Someone using the same browser profile may still see the labels. Use a dedicated profile. Resolve unconfirmed creations before clearing site data.

**Personal endpoint names** are optional. The tab keeps them in `sessionStorage` with the account, organization and endpoint IDs across reloads and sign-out. They are not sent to the server. Use non-sensitive labels. To remove a name, clear **Personal name** and select **Save name**.

If a key request is unconfirmed, reconnect and use **Retry key request** in the same tab, account and organization. This can create the key if the original request never arrived. If it already exists, the retry identifies the key without revealing its token again. Revoke a key whose token you lost before creating a replacement. Dismissing a token does not revoke it.

**Event submissions work differently.** Their retry state lives in memory. Use **Retry submission** before reloading or signing out, since either action loses the original submission key. If the outcome remains uncertain, do not publish again with a new key.

## Retention and requests

Automatic event cleanup is **off by default**. With [cleanup enabled](event-retention.md), events without deliveries become eligible after 30 days. Otherwise, all deliveries must have finished and at least 30 days must have passed since the last one finished. Replay restarts that wait when the delivery finishes again. These are minimum ages, not deletion deadlines.

Cleanup removes the event, its publish idempotency key and its delivery history together. The same publish can then create a new event. Set separate schedules for accounts, memberships and audit history, credentials, endpoints, receiver receipts, logs and backups. Removing an event cannot recall downstream copies. After a [restore](installation-restore.md), reconcile deletions and revoked access before reopening the installation.

Tell users who operates the installation, how to contact them privately, what data is needed and why, which hosts and receivers handle it, where they process it and how long each keeps it. Explain how someone without an account can request access, correction or deletion. Ask for the organization, approximate time and record ID through a private channel. Keep payloads, credentials and cookies out of public support reports.
