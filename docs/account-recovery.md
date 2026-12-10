# First owner and account recovery

Creating an account lets you sign in. Creating an organization makes you the owner of **that organization**. The first account on the installation has no special access to other teams.

## Bootstrap the first workspace

1. Follow [Run locally](../README.md#run-locally) to configure the loopback installation. Set `EVENTRELAY_ALLOW_SIGNUP=true` in the root `.env` before starting the API. If the stack is already running, apply the change with `docker compose --profile app up -d --no-deps api`. For a native API, restart the process after each configuration change.
2. Open the dashboard at the configured `BETTER_AUTH_URL`. Choose **Create an account** and save the owner's sign-in credentials in a password manager. On **Name your organization**, enter the workspace name and choose **Create organization**. Open **Team** and confirm your account ID is listed as `owner`.
3. Set `EVENTRELAY_ALLOW_SIGNUP=false` and apply the change to the API as in step 1. In a fresh browser session, the sign-in page should say **New account registration is closed**. Sign in with the saved owner credentials and confirm you can still open **Team**. You can also check `/api/registration`: it should return `{"open":false}`.

## Restore a member's workspace access

EventRelay does not send password-reset emails. If a member cannot recover their password, an owner who can still sign in can grant workspace access to a replacement account. This restores membership in the selected workspace, not the old account or its other memberships.

1. Confirm the person's identity through a trusted channel. Signup does not verify email ownership. Identify the old account by its full ID in **Team**, not by display name alone.
2. Remove the old membership with **Remove → Confirm removal**. Its existing session loses access to this organization on its next request. Shared organization API keys still work; under **API keys**, revoke any credentials the former account holder should no longer be able to use.
3. Have the person sign in to their replacement account. If they need a new one, temporarily open registration as above, register with an unused email address and close registration again. On **Name your organization**, choose **Copy ID** instead of creating a new workspace. An account already in a workspace can copy its ID from **Team**.
4. Confirm the replacement ID with the person. In the intended workspace, enter it in **Team → Add member**. Have the person choose **Check for workspace access** on the setup screen or reload their dashboard. Verify that the workspace appears and that the replacement ID is listed as `member`.

## If the only owner is locked out

There is no supported password reset or ownership transfer for a sole owner who has lost both the password and session access. **Add member** grants the `member` role, and the last owner cannot be removed. Reopening signup or creating another organization does not recover ownership of the original one. An event API key also cannot sign in to the dashboard or administer the team.

Recover the original sign-in credentials from the owner's password manager if available. Restoring a database that contains the same password hash does not reset that password. Do not treat direct edits to authentication or membership tables as a supported recovery procedure.
