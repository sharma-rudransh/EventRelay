# Use the delivery dashboard

Open the dashboard at your installation's `BETTER_AUTH_URL` (locally, <http://127.0.0.1:3000>). The Express API serves the built Next.js dashboard on the same origin. For account setup and recovery, see [First owner and account recovery](account-recovery.md).

## Set up a subscription

Sign in with your bootstrap account, or create one while signup is open. When registration is closed, the sign-in page shows a notice instead of a signup link. Accounts without memberships can **Create organization** or [join an existing team](#manage-access). Existing members go straight to their workspace. Select the organization name in the sidebar to switch, create or join an organization. On a phone, open **Menu** first.

As an owner, open **Endpoints**, enter an event type such as `order.created`, choose **Controlled receiver** and select **Add endpoint**. Pausing a subscription excludes it from new deliveries. Previously queued deliveries keep their destination.

Open **Manage** (**View** for members) to see subscriptions or go to **View deliveries**. **Technical details** shows the full endpoint and organization IDs and exact event types. **Rename endpoint** sets a [personal label for this tab](operator-privacy.md#what-sign-out-clears); it does not change routing.

For a new HTTPS receiver, choose **HTTPS setup (paused)** in **Endpoints**. [Verify and activate the receiver](receiver-verification.md#activate-for-future-events) on an operator-approved host after [installing its signing key](endpoint-signing.md#owner-workflow). Before you resume a verified endpoint or add a subscription to it, check the full active URL and revision in the confirmation prompt. Events published while paused are not backfilled. Already accepted deliveries keep their original URL through retry and replay.

## Send an event

As an organization owner, open **Events → Send event**. Choose a suggested type or enter its exact identifier. Check the matching endpoints before selecting **Publish event**. The preview uses the last dashboard update; routing uses enabled subscriptions at publish time. An event with no matches is still saved. No API key is needed.

Add text, number or yes/no fields, or select **Edit JSON** for a nested object. Use text for IDs with leading zeros or large integers. Leave the initial row blank to send `{}`. **Inspect event** opens the saved event and its delivery attempts.

**Overview** defaults to the latest 24 events. Use **Delivery counts by event** for a text breakdown of the chart. In **Events**, filter by event name, exact type or ID. The inspector shows the latest six attempts per delivery. Expand **Event type and IDs** for exact identifiers or **Event payload** to fetch the body after a new membership check. Closing the payload, changing events, hiding the tab or losing the dashboard connection clears the displayed body. Reconnecting refreshes delivery metadata while keeping the selected event.

Visible dashboards normally wait two seconds between polls. Pending or processing deliveries in the selected event shorten the wait to 250 ms. For scheduled retries, the dashboard uses the earliest remaining wait reported by PostgreSQL, bounded between 250 ms and two seconds. Hidden tabs pause polling.

### Recover a submission

If the response is lost, use **Retry submission**: it resends the same content with the original idempotency key. If your session expires, sign back into the same account in the same tab and reopen **Events → Send event** in that organization. An access refusal does not mean the original event was rejected. A confirmed payload validation error lets you edit and publish the corrected draft.

If a proxy rejects a retry as too large, check event and receiver history first. **Discard retry and edit** abandons the original key. A new submission could duplicate an event that was already accepted.

If another tab changes the signed-in account, the server refuses to publish the old account's submission and the dashboard refreshes the workspace.

Recovery stays in memory. After a reload or explicit sign-out, the original submission key is lost. **Events** lists only the latest 24 events; even an empty database lookup cannot rule out a send still in progress, and identical payloads can belong to different events. If the outcome remains uncertain, do not publish again with a new key. **Send another** intentionally starts a distinct event even if the content is identical.

## Failure Lab and Inbox

In **Failure Lab**, select an enabled controlled receiver and run **Temporary failure**. With matching worker and receiver versions, the receiver returns 503 for attempt one and 200 for a later attempt. If the first worker lease expires before the request is sent, the receiver can see attempt two first. Check the recorded HTTP statuses to confirm the scenario. **Permanent rejection** returns 410 and produces a dead letter. Owners can run one scenario per request and replay a dead letter. Members can inspect events and full payloads in their own organization. Lab runs use the normal tenant rate and queue limits.

In the dashboard, open **Inbox** to find deliveries beyond the 24 recent events. It opens on dead letters. Choose **Scheduled retries** to see the latest result and next retry time, or **All statuses** to look up a delivery after it succeeds. Choose **Search** to apply filters; time filters use event creation time in your local time zone, including the start and excluding the end. Open a result to inspect that delivery’s attempts. An owner can replay an eligible dead letter from the inspector. **Back to results** refreshes the same page and filters, so a recovered delivery leaves the dead-letter list.

A replay keeps the delivery ID and original destination. A receiver that still rejects the request will reject the replay too. See [retry policy](operations.md#retries-and-dead-letters) and [replay requests](api.md#replay-a-dead-letter).

## Manage access

Open **Team** to copy your account ID. If you haven’t joined a workspace yet, use **Copy ID** on the organization setup screen. An owner can paste that ID into **Team → Add member**. Use **Check for workspace access** on the setup screen, or **Create or join organization → Join → Check for access** in the organization picker. To offboard someone, check their full ID in the roster, choose **Remove**, then **Confirm removal**. If the roster changed, review the refreshed list before deciding again.

Members can read full event payloads. Removing a teammate does not revoke shared credentials. Review [operator privacy](operator-privacy.md) and [offboarding](api.md#team-membership).

### Keys and sessions

Sessions expire 24 hours after issuance or renewal; eligible interactive requests can renew at most once per hour, with a server-side ceiling seven days after sign-in. Dashboard polling and event payload reads neither renew sessions nor write cookies, so delayed responses cannot overwrite a newer sign-in. Sign out from the workspace, setup or connection recovery screen. Other tabs recheck the account on return.

Save new API keys immediately. The one-time display clears after one minute, on tab hide, loss of connectivity or session verification, or when sign-out starts.

If **API keys** loses a creation response, select **Retry key request** in the same browser tab, account and organization. The tab keeps the request across reloads, but never stores the token. If the key was created, the result identifies its exact ID even when several keys share a name. If you didn’t save its token, revoke the identified key before creating a replacement. **Refresh list** and **Revoke** work while the delivery overview is unavailable, provided the keys API is reachable. A retry started during that outage shows only the ID, even if the retry creates the key. Wait for reconnection if you need to save a new token.

### Recover organization or endpoint creation

If the response is lost, retry with the same details in the same tab and account. The dashboard saves the pending details and request ID across reloads. For direct requests, use the [API creation headers](api.md#identity-and-tenant-access).
