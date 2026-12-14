import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { Pool } from "pg";
import { createApp } from "../../apps/api/src/app.ts";
import { deliverOne } from "../../apps/worker/src/worker.ts";
import { publishEvent } from "../../packages/database/src/ingestion.ts";
import { migrate } from "../../packages/database/src/migrate.ts";

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

test("find, inspect and replay an older failed delivery after receiver recovery", async ({
  browser,
  page,
}) => {
  const schema = "inbox_" + randomUUID().replaceAll("-", "");
  const admin = new Pool(),
    db = new Pool({ options: "-c search_path=" + schema });
  const key = randomBytes(32);
  let response = 503;
  const receiver = createServer((req, res) => {
    req.resume();
    res.writeHead(response).end();
  });
  const server = createServer();
  const peer = await browser.newContext();
  const member = await peer.newPage();
  let created = false;
  try {
    await admin.query("CREATE SCHEMA " + schema);
    created = true;
    await migrate(db);
    const target = await listen(receiver),
      origin = await listen(server);
    server.on(
      "request",
      createApp(db, origin, randomBytes(32).toString("hex"), {
        allowSignup: true,
      }),
    );
    const send = () => deliverOne(db, target, key);
    const headers = { "X-EventRelay-Request": "1" };
    const post = async (
      client: APIRequestContext,
      path: string,
      data: object,
      status: number,
      extraHeaders: Record<string, string> = {},
    ) => {
      const r = await client.post(origin + path, {
        headers: { ...headers, ...extraHeaders },
        data,
      });
      expect(r.status()).toBe(status);
      return r.json();
    };
    const account = (client: APIRequestContext) =>
      post(
        client,
        "/api/auth/sign-up/email",
        {
          name: "Operator",
          email: randomUUID() + "@example.test",
          password: randomUUID() + randomUUID(),
        },
        200,
      );
    const { user: owner } = await account(page.request);
    const { user } = await account(member.request);
    const orgs = "/v1/organizations";
    const { id: org } = await post(
      page.request,
      orgs,
      { name: "Dispatch" },
      201,
    );
    const { id: other } = await post(
      member.request,
      orgs,
      { name: "Other team" },
      201,
    );
    const root = `${orgs}/${org}`;
    const roster = await page.request.get(origin + root + "/members");
    expect(roster.status()).toBe(200);
    await post(page.request, root + "/members", { userId: user.id }, 201, {
      "X-EventRelay-Expected-User": owner.id,
      "X-EventRelay-Roster-Version": (await roster.json()).version,
    });
    for (const type of ["invoice.closed", "invoice.closed", "invoice.new"]) {
      await post(page.request, root + "/endpoints", { type }, 201);
    }
    const { id: eventId } = await publishEvent(
      db,
      org,
      randomUUID(),
      "invoice.closed",
      { note: "Historical invoice" },
    );
    await db.query(
      "UPDATE events SET created_at=now()-interval '1 day' WHERE id=$1",
      [eventId],
    );
    await send(); // One fan-out delivery schedules a retry; its sibling succeeds.
    response = 200;
    await send();
    const [{ id }] = (
      await db.query<{ id: string }>(
        "SELECT id FROM deliveries WHERE event_id=$1 AND state='retry_wait'",
        [eventId],
      )
    ).rows;
    for (let i = 0; i < 25; i++)
      expect(
        (
          await publishEvent(
            db,
            org,
            randomUUID(),
            "invoice.new",
            i === 24 ? { note: "x".repeat(32768) } : {},
          )
        ).status,
      ).toBe(202);
    const recent = await (
      await page.request.get(origin + root + "/dashboard")
    ).json();
    expect(recent.events).toHaveLength(24);
    expect(recent.events.map((e: { id: string }) => e.id)).not.toContain(
      eventId,
    );
    let payloadReads = 0;
    member.on("request", (request) => {
      if (request.url().endsWith("/payload")) payloadReads++;
    });
    await member.goto(origin);
    const select = member.getByRole("combobox", { name: "Organization" });
    await select.selectOption(org);
    await member.getByRole("button", { name: "Team", exact: true }).click();
    for (let i = 0; i < 4; i++) {
      const poll = await member.waitForResponse(origin + root + "/dashboard");
      const snapshot = await poll.json();
      expect(snapshot.detail.type).toBe("invoice.new");
      expect(snapshot.detail).not.toHaveProperty("data");
      expect((await poll.body()).length).toBeLessThan(32768);
    }
    await member.getByRole("button", { name: "Inbox", exact: true }).click();
    const search = member.getByRole("button", { name: "Search", exact: true });
    await member
      .getByRole("combobox", { name: "Status", exact: true })
      .selectOption("retry_wait");
    await search.click();
    const retry = member.getByRole("button", {
      name: /Invoice closed.*Next retry/,
    });
    await expect(retry).toContainText("HTTP 503");
    // A distant retry should use the idle cadence, even in the inspector.
    await db.query(
      "UPDATE deliveries SET available_at=now()+interval '5 minutes' WHERE id=$1",
      [id],
    );
    const selected = `${origin}${root}/dashboard?event=${eventId}`;
    const firstPoll = member.waitForResponse(selected);
    await retry.click();
    const firstResponse = await firstPoll;
    const secondResponse = await member.waitForResponse(selected);
    expect(
      secondResponse.request().timing().startTime -
        firstResponse.request().timing().startTime,
    ).toBeGreaterThanOrEqual(1900);
    await member.getByRole("button", { name: "Back to results" }).click();
    // Keep deterministic control of which delivery is due, without waiting for backoff.
    await db.query(
      "UPDATE deliveries SET available_at=now()-interval '1 day' WHERE id=$1",
      [id],
    );
    response = 410;
    await send();
    response = 200;
    for (let i = 0; i < 25; i++) await send();
    await member
      .getByRole("combobox", { name: "Status", exact: true })
      .selectOption("dead_letter");
    await search.click();
    await member
      .getByRole("button", { name: /Invoice closed.*HTTP 410/ })
      .click();
    await expect(member.locator(".delivery")).toHaveCount(1);
    const memberSnapshot = await member.request.get(
      `${origin}${root}/dashboard?event=${eventId}`,
    );
    expect(
      (await memberSnapshot.json()).detail.deliveries[0].recipient,
    ).toBeNull();
    await expect(member.locator(".delivery")).toContainText(
      "To: Invoice closed",
    );
    await member.getByText("Event type and IDs").click();
    await expect(member.locator(".event-technical")).toContainText(id);
    expect(payloadReads).toBe(0);
    const disclosure = member.getByText("Event payload", { exact: true });
    // Make the session eligible for renewal. Even a late payload response
    // must be incapable of changing the browser's shared session cookie.
    const eligible = await db.query(
      `UPDATE session SET "expiresAt"=now()+interval '1 hour' WHERE "userId"=$1`,
      [user.id],
    );
    expect(eligible.rowCount).toBe(1);
    const responseReceived = member.waitForResponse(
      `${origin}${root}/events/${eventId}/payload`,
    );
    await disclosure.click();
    expect(await (await responseReceived).headerValue("set-cookie")).toBeNull();
    const content = member
      .locator("pre")
      .filter({ hasText: "Historical invoice" });
    await expect(content).toBeVisible();
    await member.waitForResponse(`${origin}${root}/dashboard?event=${eventId}`);
    expect(payloadReads).toBe(1);
    await disclosure.click();
    await expect(content).toHaveCount(0);
    await disclosure.click();
    await expect(content).toBeVisible();
    expect(payloadReads).toBe(2);
    await expect(
      member.getByRole("button", { name: "Replay delivery" }),
    ).toHaveCount(0);
    expect(
      (
        await member.request.post(`${origin}${root}/deliveries/${id}/replay`, {
          headers,
          data: { afterAttempt: 2 },
        })
      ).status(),
    ).toBe(404);
    await select.selectOption(other);
    await expect(content).toHaveCount(0);
    await member.getByRole("button", { name: "Inbox", exact: true }).click();
    await expect(
      member.getByText("No deliveries match these filters."),
    ).toBeVisible();
    await expect(member.getByText(/Invoice closed/)).toHaveCount(0);

    await page.goto(origin);
    await page.getByRole("button", { name: "Inbox", exact: true }).click();
    await page
      .getByRole("combobox", { name: "Status", exact: true })
      .selectOption("");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    // Saturate only the first cursor request; its retry must keep the same cursor.
    const cursorRequests: { url: string; at: number }[] = [];
    await page.route("**/deliveries?after=*", async (route) => {
      cursorRequests.push({ url: route.request().url(), at: Date.now() });
      if (cursorRequests.length === 1)
        await route.fulfill({
          status: 429,
          headers: { "Retry-After": "2" },
          json: { error: "delivery_search_busy" },
        });
      else await route.continue();
    });
    await page.getByRole("button", { name: "Older deliveries" }).click();
    await expect(page.getByText(/Search is busy/)).toBeVisible();
    const failed = page.getByRole("button", {
      name: /Invoice closed.*HTTP 410/,
    });
    await expect(failed).toBeVisible();
    expect(cursorRequests[1].url).toBe(cursorRequests[0].url);
    expect(cursorRequests[1].at - cursorRequests[0].at).toBeGreaterThanOrEqual(
      1950,
    );
    await page
      .getByRole("combobox", { name: "Status", exact: true })
      .selectOption("dead_letter");
    const eventType = page.getByRole("textbox", {
      name: "Event type",
      exact: true,
    });
    await eventType.fill("invoice.closed");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await expect(page.getByText("Page 1", { exact: true })).toBeVisible();
    await expect(failed).toBeVisible();
    await page.screenshot({
      path: test.info().outputPath("inbox-desktop.png"),
    });
    await page.setViewportSize({ width: 375, height: 812 });
    await page.getByText("Filter by ID or time").click();
    await expect(page.getByLabel("Created before (local)")).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(375);
    await page.screenshot({
      path: test.info().outputPath("inbox-mobile.png"),
      fullPage: true,
    });
    await page.getByLabel("Delivery ID", { exact: true }).fill(id);
    const since = page.getByLabel("Created from (local)");
    const until = page.getByLabel("Created before (local)");
    await since.fill("2030-01-01T12:00");
    await until.fill("2000-01-01T12:00");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await expect(
      page.getByRole("region", { name: "Delivery search" }).getByRole("alert"),
    ).toContainText("later than the start");
    await since.fill("2000-01-01T12:00");
    await until.fill("2099-01-01T12:00");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await failed.click();
    await page.getByText("Event type and IDs").click();
    await expect(page.locator(".event-technical > p code")).toHaveText(
      eventId!,
    );
    const delivery = page.locator(".delivery");
    await expect(delivery).toHaveCount(1);
    const deliveryId = page
      .locator(".event-technical")
      .getByText(id, { exact: true });
    await expect(deliveryId).toBeVisible();
    await expect(delivery).toContainText("Controlled receiver");
    // Model a cutover while the owner is inspecting the historical failure.
    await db.query(
      `WITH next AS (
      INSERT INTO destination_revisions(organization_id,endpoint_id,revision,url)
      SELECT organization_id,endpoint_id,2,'https://fixture.invalid/new' FROM deliveries WHERE id=$1
      RETURNING endpoint_id)
      UPDATE endpoints SET current_revision=2 FROM next WHERE endpoints.id=next.endpoint_id`,
      [id],
    );
    await expect(delivery).toContainText("previous destination");
    const replay = delivery.getByRole("button", { name: "Replay delivery" });
    page.once("dialog", async (dialog) => {
      await dialog.dismiss();
    });
    await replay.click();
    expect(
      (
        await db.query("SELECT 1 FROM delivery_replays WHERE delivery_id=$1", [
          id,
        ])
      ).rowCount,
    ).toBe(0);
    page.once("dialog", async (dialog) => {
      await dialog.accept();
    });
    const replayed = page.waitForResponse((r) =>
      r.url().endsWith(`/deliveries/${id}/replay`),
    );
    await delivery.getByRole("button", { name: "Replay delivery" }).click();
    expect((await replayed).status()).toBe(202);
    await send();
    await expect(delivery.locator(".attempts b")).toHaveText([
      "HTTP 503",
      "HTTP 410",
      "HTTP 200",
    ]);
    await expect(deliveryId).toBeVisible();
    await page.getByRole("button", { name: "Back to results" }).click();
    await expect(
      page.getByText("No deliveries match these filters."),
    ).toBeVisible();
    await expect(eventType).toHaveValue("invoice.closed");
    const cleared = page.waitForRequest((r) => {
      const url = new URL(r.url());
      return url.pathname.endsWith("/deliveries") && !url.search;
    });
    await page.getByRole("button", { name: "Clear filters" }).click();
    await cleared;
    await expect(eventType).toHaveValue("");
  } finally {
    try {
      await Promise.all([peer.close(), page.close()]);
    } finally {
      await Promise.all([close(server), close(receiver)]);
      await db.end();
      try {
        if (created) await admin.query("DROP SCHEMA " + schema + " CASCADE");
      } finally {
        await admin.end();
      }
    }
  }
});
