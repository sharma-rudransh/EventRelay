# First owner and account recovery

Creating an account lets you sign in. Creating an organization makes you the owner of **that organization**. The first account on the installation has no special access to other teams.

## Bootstrap the first workspace

For a new local installation, use the [bootstrap script](../README.md#run-locally). It generates six independent installation secrets in `.env` and starts the core services. A one-off container checks for an existing account and uses Better Auth directly to create the first one. The running API keeps signup disabled. The script waits for the queue monitor before reporting success.

Use a private terminal without recording or transcription. The account password appears once and may remain in terminal history. It is separate from `.env`. Save it **before** typing `saved`. There is no password reset by email. Sign in, choose **Create organization** and check your `owner` role under **Team**.

### Retry a local setup

- If you cancel before confirmation, no account is created. Rerun the script for a new password. If interrupted after confirmation, keep the saved credentials. Setup skips account creation when a user already exists.
- A failed setup can leave services running. Check `docker compose --profile app ps -a`, correct the reported problem and retry. The first build needs network access to Docker images and npm. If an abrupt exit left an empty `.env.bootstrap.lock` directory, remove that empty directory only after confirming that no setup or Compose startup is still running.
- Use the same checkout and Docker daemon. The script uses `compose.yaml` and the generated `.env`, ignoring shell overrides for application and Compose settings. Avoid conflicting shell variables when running Compose manually. If `.env` is missing but volumes remain, recover the original file. Do not create replacement secrets for an existing database.
- Setup writes a private `.env.bootstrap.pending` file first. It reserves the PostgreSQL volume with a fingerprint of that configuration before publishing `.env`. If another checkout wins the same Compose project, continue from the winning checkout. Do not copy the losing settings over it. A missing volume or mismatched fingerprint stops automatic startup. For an older installation without this label, use the [manual Compose instructions](installation.md#start-the-services) with its original credentials.
- If interrupted before `.env` appears, retry from the same checkout. Setup can resume from a complete pending file. If setup reports an incomplete pending file, confirm no setup is running and no installation volumes exist before moving the file to private storage and retrying. Treat pending files as secrets.
- For an edited or manual `.env`, use [manual setup](installation.md#configure-the-installation). The script checks for edits and will not overwrite the file. Follow [upgrade instructions](installation.md#upgrades-and-rollback) before changing revisions.
- On Windows, use a private checkout on NTFS with Windows PowerShell 5.1. Setup creates `.env` with access restricted to the current account and checks this on reruns. If the check fails, use the original Windows account and inspect the file's Security settings. Setup does not change existing permissions. If others could read the secrets, rotate them before relying on the installation.
- PostgreSQL and the application services use `restart: unless-stopped`. Docker restarts an exited service unless you explicitly stopped it. This requires the Docker engine to be running.

### Manual account creation

For a manual installation or an additional account, keep access private during registration:

1. For a new installation, follow [manual configuration](installation.md#configure-the-installation) using the intended browser origin. Set `EVENTRELAY_ALLOW_SIGNUP=true` in the root `.env` and [start the services](installation.md#start-the-services). If the stack is already running, keep the existing origin and apply the signup change with `docker compose --profile app up --wait --no-deps api`. For a native API, restart the process after each configuration change.
2. Open the dashboard at the configured `BETTER_AUTH_URL`. Choose **Create an account** and save the sign-in credentials in a password manager.
3. Set `EVENTRELAY_ALLOW_SIGNUP=false` and apply the change to the running API as in step 1. Check that `/ready` returns `200` and `/api/registration` returns `{"open":false}`. In a fresh browser session, the sign-in page should say **New account registration is closed**.
4. Sign in with the saved credentials. For a new workspace, choose **Create organization** and confirm your `owner` role in **Team**. To join an existing workspace, [give its owner your account ID](dashboard.md#manage-access) instead.

## Restore a member's workspace access

EventRelay does not send password-reset emails. If a member cannot recover their password, an owner who can still sign in can grant workspace access to a replacement account. This restores membership in the selected workspace, not the old account or its other memberships.

1. Confirm the person's identity through a trusted channel. Signup does not verify email ownership. Identify the old account by its full ID in **Team**, not by display name alone.
2. Remove the old membership with **Remove → Confirm removal**. Its existing session loses access to this organization on its next request. Shared organization API keys still work; under **API keys**, revoke any credentials the former account holder should no longer be able to use.
3. Have the person sign in to their replacement account. If they need a new one, temporarily open registration as above, register with an unused email address and close registration again. On **Name your organization**, choose **Copy ID** instead of creating a new workspace. An account already in a workspace can copy its ID from **Team**.
4. Confirm the replacement ID with the person. In the intended workspace, enter it in **Team → Add member**. Have the person choose **Check for workspace access** on the setup screen or reload their dashboard. Verify that the workspace appears and that the replacement ID is listed as `member`.

## If the only owner is locked out

There is no supported password reset or ownership transfer for a sole owner who has lost both the password and session access. **Add member** grants the `member` role, and the last owner cannot be removed. Reopening signup or creating another organization does not recover ownership of the original one. An event API key also cannot sign in to the dashboard or administer the team.

Recover the original sign-in credentials from the owner's password manager if available. Restoring a database that contains the same password hash does not reset that password. Do not treat direct edits to authentication or membership tables as a supported recovery procedure.
