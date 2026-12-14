import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test("a late size rejection restores an editable draft without clearing the other organization's retry", async ({
  page,
}) => {
  const [a, b] = [randomUUID(), randomUUID()];
  const keys: string[] = [];
  await page.route("**/v1/organizations", (r) =>
    r.fulfill({
      headers: { "X-EventRelay-User-ID": "owner" },
      json: [
        { id: a, name: "First", role: "owner" },
        { id: b, name: "Second", role: "owner" },
      ],
    }),
  );
  await page.route("**/dashboard*", (r) =>
    r.fulfill({
      json: {
        viewerId: "owner",
        viewerRole: "owner",
        events: [],
        endpoints: [],
        detail: null,
      },
    }),
  );
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**/${a}/events`, async (r) => {
    await gate;
    await r.fulfill({ status: 413, json: { error: "invalid_request" } });
  });
  await page.route(`**/${b}/events`, (r) => {
    keys.push(r.request().headers()["idempotency-key"]);
    return keys.length === 1
      ? r.abort("failed")
      : r.fulfill({ status: 200, json: { id: randomUUID() } });
  });
  const open = async () => {
    await page.getByRole("button", { name: "Events", exact: true }).click();
    await page.getByText("Send event", { exact: true }).click();
  };
  const type = page.getByLabel("Event type", { exact: true });
  const publish = page.getByRole("button", { name: "Publish event" });
  const org = page.getByRole("combobox", { name: "Organization" });
  await page.goto("/");
  await open();
  await type.fill("first.event");
  await page.getByRole("button", { name: "Edit JSON" }).click();
  await page
    .getByLabel("Event data (JSON)")
    .fill(JSON.stringify({ note: "x".repeat(64000) }));
  const rejected = page.waitForResponse(
    (r) => r.url().endsWith(`/${a}/events`) && r.status() === 413,
  );
  await publish.click();
  try {
    await org.selectOption(b);
    await open();
    await type.fill("second.event");
    await publish.click();
    await expect(
      page.getByRole("button", { name: "Retry submission" }),
    ).toBeVisible();
  } finally {
    release();
  }
  await rejected;
  await org.selectOption(a);
  await open();
  await expect(type).toHaveValue("first.event");
  await expect(page.locator(".event-compose").getByRole("alert")).toContainText(
    "64 KiB",
  );
  await expect(page.getByLabel("Event data (JSON)")).toBeEditable();
  await org.selectOption(b);
  await open();
  await page.getByRole("button", { name: "Retry submission" }).click();
  await expect(page.getByText(/Event accepted:/)).toBeVisible();
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
});

test("checks UTF-8 bytes and preserves ambiguous retries on a proxy size refusal", async ({
  page,
}) => {
  const keys: string[] = [];
  await page.route("**/v1/organizations", (r) =>
    r.fulfill({
      headers: { "X-EventRelay-User-ID": "owner" },
      json: [{ id: "orders", name: "Orders", role: "owner" }],
    }),
  );
  await page.route("**/orders/dashboard*", (r) =>
    r.fulfill({
      json: {
        viewerId: "owner",
        viewerRole: "owner",
        events: [],
        detail: null,
        endpoints: [],
      },
    }),
  );
  await page.route("**/orders/events", (r) => {
    keys.push(r.request().headers()["idempotency-key"]);
    if (keys.length === 2) return r.abort();
    return r.fulfill({
      status: 413,
      contentType: "text/html",
      body: "Too large",
    });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Events", exact: true }).click();
  await page.getByText("Send event", { exact: true }).click();
  await page.getByLabel("Event type", { exact: true }).fill("orders");
  await page.getByRole("button", { name: "Edit JSON" }).click();
  const data = page.getByLabel("Event data (JSON)");
  const publish = page.getByRole("button", { name: "Publish event" });
  await data.fill(JSON.stringify({ value: "é".repeat(33000) }));
  await publish.click();
  await expect(page.getByText(/Event not sent/)).toBeVisible();
  expect(keys).toHaveLength(0);
  await data.fill("{}");
  await publish.click();
  await expect(page.getByText(/too large for the proxy/)).toBeVisible();
  await expect(data).toBeEditable();
  await publish.click();
  await page.getByRole("button", { name: "Retry submission" }).click();
  await expect(page.getByText(/proxy refused/)).toBeVisible();
  await expect(data).not.toBeEditable();
  expect(keys[1]).toBe(keys[2]);
  const discard = page.getByRole("button", { name: "Discard retry and edit" });
  page.once("dialog", (d) => d.dismiss());
  await discard.click();
  await expect(data).not.toBeEditable();
  page.once("dialog", (d) => d.accept());
  await discard.click();
  await expect(data).toBeEditable();
  expect(keys).toHaveLength(3);
});
test("an unconfirmed submission is not restored for another owner of the same workspace", async ({
  page,
}) => {
  const org = randomUUID();
  let viewer: string | null = randomUUID();
  await page.route("**/v1/organizations", (route) =>
    route.fulfill(
      viewer
        ? {
            headers: { "X-EventRelay-User-ID": viewer },
            json: [{ id: org, name: "Orders", role: "owner" }],
          }
        : { status: 401, json: { error: "session_required" } },
    ),
  );
  await page.route(`**/${org}/dashboard*`, (route) =>
    route.fulfill(
      viewer
        ? {
            json: {
              viewerId: viewer,
              viewerRole: "owner",
              events: [],
              endpoints: [],
              detail: null,
            },
          }
        : { status: 401, json: { error: "session_required" } },
    ),
  );
  await page.route(`**/${org}/events`, (route) => route.abort("failed"));
  await page.route("**/api/auth/sign-in/email", (route) => {
    viewer = randomUUID();
    return route.fulfill({ json: {} });
  });
  const openForm = async () => {
    await page.getByRole("button", { name: "Events", exact: true }).click();
    await page.getByText("Send event", { exact: true }).click();
  };
  await page.goto("/");
  await openForm();
  await page.getByLabel("Event type", { exact: true }).fill("private.draft");
  await page.getByRole("button", { name: "Publish event" }).click();
  await expect(
    page.getByRole("button", { name: "Retry submission" }),
  ).toBeVisible();
  viewer = null;
  await page.getByLabel("Email", { exact: true }).fill("second@example.test");
  await page.getByLabel("Password", { exact: true }).fill(randomUUID());
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await openForm();
  await expect(page.getByLabel("Event type", { exact: true })).toHaveValue("");
  await expect(
    page.getByRole("button", { name: "Retry submission" }),
  ).toHaveCount(0);
});

test("a double click, lost response and retry keep one submission; Send another starts a new one", async ({
  page,
}) => {
  const org = randomUUID();
  await page.route("**/v1/organizations", (r) =>
    r.fulfill({
      headers: { "X-EventRelay-User-ID": "owner" },
      json: [{ id: org, name: "Orders", role: "owner" }],
    }),
  );
  await page.route(`**/${org}/dashboard*`, (r) =>
    r.fulfill({
      json: {
        viewerId: "owner",
        viewerRole: "owner",
        events: [],
        endpoints: [],
        detail: null,
      },
    }),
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
      data: { id: 42, code: "00042", paid: false },
    });
    if (keys.length === 1) {
      await gate;
      return route.abort("failed");
    }
    if (keys.length === 2 || keys.length === 3)
      return route.fulfill({
        status: keys.length === 2 ? 401 : 404,
        json: { error: keys.length === 2 ? "session_required" : "not_found" },
      });
    return route.fulfill({
      status: keys.length === 4 ? 200 : 202,
      json: { id: randomUUID() },
    });
  });
  await page.goto("/");
  const events = page.getByRole("button", { name: "Events", exact: true });
  await events.click();
  await page.getByText("Send event", { exact: true }).click();
  await page
    .getByLabel("Choose event type")
    .selectOption({ label: "Order created" });
  await expect(page.getByLabel("Event type", { exact: true })).toHaveValue(
    "Order created",
  );
  await expect(page.locator(".recipient-preview")).toHaveText(
    "No enabled endpoints matched at last refresh. EventRelay checks subscriptions again when you publish.",
  );
  await page.getByLabel("Field name 1").fill("id");
  await page.getByLabel("Value 1").fill("42");
  await page.getByLabel("Type 1", { exact: true }).selectOption("number");
  const add = page.getByRole("button", { name: "Add field" });
  await add.click();
  await page.getByLabel("Field name 2").fill("id");
  await page.getByLabel("Value 2").fill("00042");
  await page.getByRole("button", { name: "Publish event" }).click();
  await expect(page.locator(".event-compose").getByRole("alert")).toContainText(
    "used twice",
  );
  expect(keys).toHaveLength(0);
  await page.getByLabel("Field name 2").fill("code");
  await add.click();
  await page.getByLabel("Field name 3").fill("paid");
  await page.getByLabel("Type 3", { exact: true }).selectOption("boolean");
  await page.getByLabel("Value 3").selectOption("false");
  await page.getByRole("button", { name: "Edit JSON" }).click();
  await page.getByRole("button", { name: "Use fields" }).click();
  await expect(page.getByLabel("Value 2")).toHaveValue("00042");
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
  for (const reason of ["session required", "not found"]) {
    await page.getByRole("button", { name: "Retry submission" }).click();
    await expect(
      page.locator(".event-compose").getByRole("alert"),
    ).toContainText(
      `Retry refused: ${reason}. The original submission is still unconfirmed`,
    );
  }
  await page.getByRole("button", { name: "Retry submission" }).click();
  await page.getByRole("button", { name: "Send another" }).click();
  await page.getByRole("button", { name: "Publish event" }).click();
  await expect(page.getByText(/Event accepted:/)).toBeVisible();
  expect(keys).toHaveLength(5);
  expect(keys[0]).toMatch(/^[\da-f-]{36}$/);
  expect(keys.slice(0, 4)).toEqual(Array(4).fill(keys[0]));
  expect(keys[4]).not.toBe(keys[0]);
});
