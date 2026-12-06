import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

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
        ? { json: { events: [], endpoints: [], detail: null } }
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
