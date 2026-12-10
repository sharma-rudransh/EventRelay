import { randomUUID } from "node:crypto";
import { test, expect } from "@playwright/test";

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
    route.fulfill({ json: { events: [], endpoints: [], detail: null } }),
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
