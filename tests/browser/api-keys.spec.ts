import { randomUUID } from "node:crypto";
import { test, expect } from "@playwright/test";

test("a same-workspace account switch removes the previous owner's token without an action", async ({
  page,
  context,
}) => {
  let user = "owner";
  await context.route("**/v1/organizations", (r) =>
    r.fulfill({
      headers: { "X-EventRelay-User-ID": user },
      json: [{ id: "orders", name: "Orders", role: user }],
    }),
  );
  await context.route("**/orders/dashboard", (r) =>
    r.fulfill({
      json: {
        viewerId: user,
        viewerRole: user,
        events: [],
        endpoints: [],
        detail: null,
      },
    }),
  );
  await context.route("**/orders/keys", (r) => r.fulfill({ json: [] }));
  await context.route("**/orders/members", (r) =>
    r.fulfill({
      json: {
        items: [
          { userId: "private", name: "Private teammate", role: "member" },
        ],
        version: "v1",
        nextAfter: null,
      },
    }),
  );
  await context.route("**/orders/key-requests/*", (r) =>
    r.fulfill({ json: { id: randomUUID(), token: "synthetic-key" } }),
  );
  await context.route("**/api/auth/sign-out", (r) => {
    user = "member";
    return r.fulfill({ json: { success: true } });
  });
  const sibling = await context.newPage();
  await sibling.goto("/");
  const roster = await context.newPage();
  await roster.goto("/");
  await roster.getByRole("button", { name: "Events", exact: true }).click();
  await roster.getByText("Send event", { exact: true }).click();
  await roster.getByLabel("Event type", { exact: true }).fill("private.draft");
  await roster.getByRole("button", { name: "Team", exact: true }).click();
  await expect(roster.getByText("Private teammate")).toBeVisible();
  await page.goto("/");
  const keys = page.getByRole("button", { name: "API keys", exact: true });
  await keys.click();
  await page.getByLabel("Key name").fill("Test key");
  await page.getByRole("button", { name: "Create key", exact: true }).click();
  await expect(page.getByLabel("New API key")).toHaveValue("synthetic-key");
  await sibling.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByLabel("New API key")).toHaveCount(0);
  await page.getByRole("button", { name: "Team", exact: true }).click();
  await expect(page.getByLabel("Your account ID")).toHaveValue("member");
  await expect(keys).toHaveCount(0);
  await expect(roster.getByText("Private teammate")).toHaveCount(0);
  await expect(roster.locator('input[value="private.draft"]')).toHaveCount(0);
  await roster.getByRole("button", { name: "Events", exact: true }).click();
  await expect(roster.getByText("Send event", { exact: true })).toHaveCount(0);
});

test("a late issuance response cannot reveal a secret to a new owner when a broadcast is missed", async ({
  page,
}) => {
  let viewer = "first";
  const release = Promise.withResolvers<void>();
  await page.route("**/v1/organizations", (r) =>
    r.fulfill({
      headers: { "X-EventRelay-User-ID": viewer },
      json: [{ id: "orders", name: "Orders", role: "owner" }],
    }),
  );
  await page.route("**/orders/dashboard", (r) =>
    r.fulfill({
      json: {
        viewerId: viewer,
        viewerRole: "owner",
        events: [],
        endpoints: [],
        detail: null,
      },
    }),
  );
  await page.route("**/orders/keys", (r) => r.fulfill({ json: [] }));
  await page.route("**/orders/key-requests/*", async (r) => {
    viewer = "second";
    await release.promise;
    await r.fulfill({
      json: { id: randomUUID(), token: "synthetic-late-key" },
    });
  });
  await page.goto("/");
  const keys = page.getByRole("button", { name: "API keys", exact: true });
  await keys.click();
  await page.getByLabel("Key name").fill("Private key");
  await page.getByRole("button", { name: "Create key", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Delivery overview" }),
  ).toBeVisible();
  await keys.click();
  const response = page.waitForResponse((r) =>
    r.url().includes("/key-requests/"),
  );
  release.resolve();
  await response;
  await expect(page.getByLabel("Key name")).toHaveValue("");
  await expect(page.getByLabel("New API key")).toHaveCount(0);
});

// Use only a synthetic token in browser traces. Real key/permission semantics
// are exercised against a disposable PostgreSQL database in tenancy.test.ts.
test("owner can save a token once; revisiting or refreshing only shows metadata", async ({
  page,
}) => {
  const org = randomUUID();
  const id = randomUUID();
  const token = "synthetic-one-time-token";
  const row = {
    id,
    name: "Order exporter",
    scope: "events:read",
    createdAt: "2026-10-09T12:00:00.000Z",
    revokedAt: null as string | null,
  };
  let created = false;
  await page.route("**/v1/organizations", (route) =>
    route.fulfill({
      headers: { "X-EventRelay-User-ID": "owner" },
      json: [{ id: org, name: "Orders", role: "owner" }],
    }),
  );
  await page.route(`**/${org}/dashboard`, (route) =>
    route.fulfill({
      json: {
        viewerId: "owner",
        viewerRole: "owner",
        events: [],
        endpoints: [],
        detail: null,
      },
    }),
  );
  await page.route(`**/${org}/keys`, (route) => {
    return route.fulfill({ json: created ? [row] : [] });
  });
  await page.route(`**/${org}/key-requests/*`, (route) => {
    expect(route.request().method()).toBe("PUT");
    expect(route.request().postDataJSON()).toEqual({
      name: row.name,
      scope: row.scope,
    });
    created = true;
    return route.fulfill({
      status: 201,
      json: { id, token, scope: row.scope },
    });
  });
  await page.route(`**/${org}/keys/${id}`, (route) => {
    expect(route.request().method()).toBe("DELETE");
    row.revokedAt = new Date().toISOString();
    return route.fulfill({ status: 204 });
  });
  await page.goto("/");
  const tab = page.getByRole("button", { name: "API keys", exact: true });
  await tab.click();
  await expect(page.getByText("No API keys yet.")).toBeVisible();
  await page.getByLabel("Key name").fill(row.name);
  await page.getByRole("button", { name: "Create key", exact: true }).click();
  const secret = page.getByLabel("New API key");
  await expect(secret).toHaveValue(token);
  await expect(
    page.getByRole("region", { name: "Organization keys" }),
  ).not.toContainText(token);
  expect(
    await page.evaluate(() => JSON.stringify([localStorage, sessionStorage])),
  ).not.toContain(token);
  await page.getByRole("button", { name: "Overview", exact: true }).click();
  await tab.click();
  await expect(page.getByText(row.name, { exact: true })).toBeVisible();
  await expect(secret).toHaveCount(0);
  await page.reload();
  await tab.click();
  await expect(secret).toHaveCount(0);
  await page.getByRole("button", { name: `Revoke ${row.name}` }).click();
  await expect(page.getByText(/Created .*Revoked/)).toBeVisible();
  await expect(
    page.getByRole("button", { name: `Revoke ${row.name}` }),
  ).toHaveCount(0);
  for (const width of [1440, 375, 320]) {
    await page.setViewportSize({ width, height: 800 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
  }
});
