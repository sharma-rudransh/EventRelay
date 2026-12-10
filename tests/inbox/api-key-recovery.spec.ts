import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "@playwright/test";
import { Pool } from "pg";
import { createApp } from "../../apps/api/src/app.ts";
import { migrate } from "../../packages/database/src/migrate.ts";
import { saveEvent } from "../../packages/database/src/records.ts";

// The proxy sees the initial token so the test can verify its next use.
test.use({ trace: "off" });

test("recover the exact key after a lost creation response and revoke with the overview down", async ({
  page,
}) => {
  const schema = "keys_" + randomUUID().replaceAll("-", "");
  const admin = new Pool();
  const db = new Pool({ options: "-c search_path=" + schema });
  const server = createServer();
  try {
    await admin.query("CREATE SCHEMA " + schema);
    await migrate(db);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    server.on(
      "request",
      createApp(db, origin, randomBytes(32).toString("hex"), {
        allowSignup: true,
      }),
    );
    const signup = await page.request.post(origin + "/api/auth/sign-up/email", {
      data: {
        name: "Owner",
        email: randomUUID() + "@example.test",
        password: randomUUID(),
      },
    });
    expect(signup.status()).toBe(200);
    const headers = { "X-EventRelay-Request": "1" };
    const organizations = origin + "/v1/organizations";
    const created = await page.request.post(organizations, {
      headers,
      data: { name: "Orders" },
    });
    expect(created.status()).toBe(201);
    const { id: org } = await created.json();
    const root = `${organizations}/${org}`;
    const eventId = await saveEvent(db, org, "order.created", {});
    const data = { name: "Order reader", scope: "events:read" };
    const sibling = await page.request.post(root + "/keys", { headers, data });
    expect(sibling.status()).toBe(201);
    const known = await sibling.json();
    let lost: { id: string; token: string } | undefined;
    await page.route(root + "/key-requests/*", async (route) => {
      const response = await route.fetch();
      if (!lost) {
        expect(response.status()).toBe(201);
        lost = await response.json();
        await route.abort("connectionreset");
      } else {
        expect(response.status()).toBe(200);
        expect(await response.json()).toEqual({
          id: lost.id,
          scope: data.scope,
        });
        await route.fulfill({ response });
      }
    });
    await page.goto(origin);
    const tab = page.getByRole("button", { name: "API keys", exact: true });
    await tab.click();
    await page.getByLabel("Key name").fill(data.name);
    await page.getByRole("button", { name: "Create key", exact: true }).click();
    await expect(
      page
        .getByRole("alert")
        .filter({ hasText: "Could not confirm key creation" }),
    ).toBeVisible();
    await page.route(root + "/dashboard", (route) =>
      route.fulfill({ status: 503 }),
    );
    await page.reload();
    await tab.click();
    await expect(
      page.getByText("Delivery overview unavailable.", { exact: false }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Retry key request" }).click();
    await expect(
      page.getByRole("status").filter({ hasText: "Key identified:" }),
    ).toContainText(lost!.id);
    await expect(page.getByLabel("New API key")).toHaveCount(0);
    await page.getByRole("button", { name: "Refresh list" }).click();
    await expect(page.getByText(data.name, { exact: true })).toHaveCount(2);
    await page.setViewportSize({ width: 320, height: 800 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(320);
    const event = origin + "/v1/events/" + eventId;
    const read = async (token: string) =>
      (
        await page.request.get(event, {
          headers: { Authorization: "Bearer " + token },
        })
      ).status();
    expect(await read(lost!.token)).toBe(200);
    await page
      .getByRole("button", {
        name: `Revoke ${data.name}, ${lost!.id}`,
        exact: true,
      })
      .click();
    await expect(page.getByText(/Created .*Revoked/)).toBeVisible();
    expect(await read(lost!.token)).toBe(401);
    expect(await read(known.token)).toBe(200);
  } finally {
    server.closeAllConnections();
    if (server.listening)
      await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.end();
    try {
      await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    } finally {
      await admin.end();
    }
  }
});
