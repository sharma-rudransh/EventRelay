import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test("a double click, lost response and retry keep one submission; Send another starts a new one", async ({
  page,
}) => {
  const org = randomUUID();
  await page.route("**/v1/organizations", (r) =>
    r.fulfill({ json: [{ id: org, name: "Orders", role: "owner" }] }),
  );
  await page.route(`**/${org}/dashboard*`, (r) =>
    r.fulfill({ json: { events: [], endpoints: [], detail: null } }),
  );
  const keys: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  await page.route(`**/${org}/events`, async (route) => {
    const req = route.request();
    keys.push(req.headers()["idempotency-key"]);
    expect(req.headers().authorization).toBeUndefined();
    expect(req.postDataJSON()).toEqual({
      type: "order.created",
      data: { id: 42 },
    });
    if (keys.length === 1) {
      await gate;
      return route.abort("failed");
    }
    return route.fulfill({
      status: keys.length === 2 ? 200 : 202,
      json: { id: randomUUID() },
    });
  });
  await page.goto("/");
  const events = page.getByRole("button", { name: "Events", exact: true });
  await events.click();
  await page.getByText("Send event", { exact: true }).click();
  await page.getByLabel("Event type", { exact: true }).fill("order.created");
  await page.getByLabel("Event data (JSON)").fill('{"id":42}');
  try {
    await page
      .getByRole("button", { name: "Publish event", exact: true })
      .dblclick();
    await expect(
      page.getByRole("button", { name: "Publishing…" }),
    ).toBeDisabled();
    expect(keys).toHaveLength(1);
  } finally {
    release();
  }
  await expect(page.locator(".event-compose").getByRole("alert")).toContainText(
    "No confirmation",
  );
  await page.getByRole("button", { name: "Overview", exact: true }).click();
  await events.click();
  await page.getByRole("button", { name: "Retry submission" }).click();
  await page.getByRole("button", { name: "Send another" }).click();
  await page.getByRole("button", { name: "Publish event" }).click();
  await expect(page.getByText(/Event accepted:/)).toBeVisible();
  expect(keys).toHaveLength(3);
  expect(keys[0]).toMatch(/^[\da-f-]{36}$/);
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).not.toBe(keys[0]);
});
