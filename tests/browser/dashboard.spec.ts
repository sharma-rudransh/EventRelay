import { randomUUID } from "node:crypto";
import { checkTeamFlow } from "./team-flow.ts";
import {
  test,
  expect,
  type APIRequestContext,
  type Page,
} from "@playwright/test";
declare global {
  interface Window {
    recordPolicyViolation(directive: string): Promise<void>;
  }
}
const headers = { "X-EventRelay-Request": "1" };
const password = () => randomUUID() + randomUUID();
test("a lost endpoint creation response reuses its request ID after reload", async ({
  page,
}) => {
  const ids: string[] = [];
  await page.route("**/v1/organizations", (r) =>
    r.fulfill({
      headers: { "X-EventRelay-User-ID": "owner" },
      json: [{ id: "shop", name: "Shop", role: "owner" }],
    }),
  );
  await page.route("**/shop/dashboard*", (r) =>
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
  await page.route("**/shop/endpoints", (r) => {
    ids.push(r.request().headers()["idempotency-key"]);
    expect(r.request().postDataJSON()).toEqual({
      type: "invoices",
      setup: "https",
    });
    return ids.length === 1
      ? r.abort()
      : r.fulfill({ json: { id: randomUUID() } });
  });
  await page.goto("/");
  for (let i = 0; i < 2; i++) {
    await page.getByRole("button", { name: "Endpoints", exact: true }).click();
    await page
      .getByRole("textbox", { name: "Event type", exact: true })
      .fill("invoices");
    await page
      .getByRole("combobox", { name: "Receiver" })
      .selectOption("https");
    await page
      .getByRole("button", { name: "Add endpoint", exact: true })
      .click();
    if (!i) {
      await expect(page.getByText(/Creation unconfirmed/)).toBeVisible();
      await page.reload();
    }
  }
  await expect(
    page.getByRole("textbox", { name: "Event type", exact: true }),
  ).toHaveValue("");
  expect(ids[0]).toBeTruthy();
  expect(ids).toEqual([ids[0], ids[0]]);
});
test("an open subscription form does not silently follow a receiver cutover", async ({
  page,
}) => {
  let revision = 2;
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
        endpoints: [
          {
            id: "orders",
            type: "orders",
            enabled: false,
            revision,
            recipient: "example.test",
            verifiedDestination: true,
          },
        ],
      },
    }),
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Endpoints", exact: true }).click();
  const manage = page.getByRole("button", { name: "Manage endpoint orders" });
  await manage.click();
  await page.getByLabel("Additional event type").fill("payments");
  revision = 3;
  await expect(page.getByText(/Destination changed/)).toBeVisible();
  const subscribe = page.getByRole("button", {
    name: "Subscribe",
    exact: true,
  });
  await expect(subscribe).toBeDisabled();
  await manage.click();
  await manage.click();
  await expect(subscribe).toBeEnabled();
  await expect(page.getByLabel("Additional event type")).toHaveValue("");
});
for (const populated of [false, true])
  test(`expired receipt returns to the original endpoint with ${populated ? "populated" : "empty"} history`, async ({
    page,
  }) => {
    const id = randomUUID(),
      event = randomUUID(),
      root = "/v1/organizations/demo";
    await page.route("**/v1/organizations", (r) =>
      r.fulfill({
        headers: { "X-EventRelay-User-ID": "viewer" },
        json: [{ id: "demo", name: "Demo", role: "owner" }],
      }),
    );
    const complete = Promise.withResolvers<void>();
    const events = populated
      ? [
          {
            id: randomUUID(),
            type: "latest",
            created_at: new Date().toISOString(),
            active: 0,
            total: 0,
            dead: 0,
            delivered: 0,
          },
        ]
      : [];
    await page.route(`**${root}/dashboard*`, async (r) => {
      if (r.request().url().includes(event)) await complete.promise;
      await r.fulfill({
        json: {
          viewerId: "viewer",
          viewerRole: "owner",
          events,
          endpoints: [],
          detail: null,
        },
      });
    });
    await page.route(`**${root}/endpoints?retired=true`, (r) =>
      r.fulfill({
        json: {
          items: [
            { id, types: ["invoice"], retiredAt: new Date().toISOString() },
          ],
        },
      }),
    );
    await page.route(`**${root}/endpoints/${id}`, (r) =>
      r.fulfill({
        json: {
          id,
          receipt: { inFlight: [], canceled: [{ id: randomUUID(), event }] },
        },
      }),
    );
    await page.goto("/");
    const click = async (name: RegExp) =>
      page.getByRole("button", { name }).click();
    await click(/^Endpoints$/);
    await click(/View retired endpoints/);
    await click(/^invoice/);
    await page.getByText("Canceled deliveries", { exact: false }).click();
    await click(/Inspect delivery/);
    await expect(page.getByText("Loading event…")).toBeVisible();
    complete.resolve();
    await expect(page.getByText(/Event unavailable/)).toBeVisible();
    await click(/Back to retirement receipt/);
    await expect(
      page.getByRole("region", { name: "Retirement receipt" }),
    ).toContainText("1 canceled");
  });
test("an account without a workspace can retry sign-out after a failure", async ({
  page,
}) => {
  let attempts = 0;
  await page.route("**/v1/organizations", (r) =>
    r.fulfill(
      attempts === 2
        ? { status: 401, json: {} }
        : { headers: { "X-EventRelay-User-ID": "new-user" }, json: [] },
    ),
  );
  await page.route("**/api/auth/sign-out", (r) =>
    r.fulfill(
      ++attempts === 1
        ? { status: 503, json: {} }
        : { json: { success: true } },
    ),
  );
  await page.goto("/");
  const logout = page.getByRole("button", { name: "Sign out" });
  await logout.click();
  await expect(page.getByText(/Could not confirm sign-out/)).toBeVisible();
  await logout.click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
});
test("closed registration is visible above the sign-in form on a phone", async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 667 });
  await page.route("**/api/registration", (route) =>
    route.fulfill({ json: { open: false } }),
  );
  await page.goto("/");
  const notice = page.getByText("New account registration is closed.");
  await expect(notice).toBeInViewport();
  await expect(
    page.getByRole("button", { name: "Create an account" }),
  ).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Sign in" })).toBeInViewport();
  await page.keyboard.press("Tab");
  await expect(page.getByLabel("Email", { exact: true })).toBeFocused();
});
async function account(
  client: APIRequestContext,
  credentials = { email: randomUUID() + "@example.test", password: password() },
) {
  const r = await client.post("/api/auth/sign-up/email", {
    data: {
      name: "Tester",
      ...credentials,
    },
  });
  expect(r.status()).toBe(200);
  return (await r.json()).user.id as string;
}

async function checkStaleTab(
  page: Page,
  root: string,
  first: string,
  second: string,
  credentials: { email: string; password: string },
) {
  const session = page.context().request;
  // Exercise the server precondition even if the old tabs missed broadcasts.
  await page.context().addInitScript(() => {
    Object.defineProperty(window, "BroadcastChannel", { value: undefined });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Events", exact: true }).click();
  await page.getByText("Send event", { exact: true }).click();
  await page.getByLabel("Event type", { exact: true }).fill("stale.draft");
  // Original request never reaches the API, but the sender cannot know that.
  await page.route(`**${root}/events`, (r) => r.abort("failed"), { times: 1 });
  await page.getByRole("button", { name: "Publish event" }).click();
  const retry = page.getByRole("button", { name: "Retry submission" });
  await expect(retry).toBeVisible();
  // Model a background tab whose dashboard poll misses the brief sign-out.
  const lastSnapshot = await (await session.get(`${root}/dashboard`)).json();
  let resume = false;
  await page.route(`**${root}/dashboard*`, (r) =>
    resume ? r.continue() : r.fulfill({ json: lastSnapshot }),
  );
  const team = await page.context().newPage();
  await team.route(`**${root}/dashboard*`, (r) =>
    resume ? r.continue() : r.fulfill({ json: lastSnapshot }),
  );
  await team.goto("/");
  await team.getByRole("button", { name: "Team", exact: true }).click();
  await team
    .getByRole("listitem")
    .filter({ hasText: second })
    .getByRole("button")
    .click();
  const confirm = team.getByRole("button", { name: "Confirm removal" });
  await expect(confirm).toBeVisible();
  const otherTab = await page.context().newPage();
  await otherTab.goto("/");
  await otherTab.getByRole("button", { name: "Sign out" }).click();
  await otherTab.getByLabel("Email", { exact: true }).fill(credentials.email);
  await otherTab
    .getByLabel("Password", { exact: true })
    .fill(credentials.password);
  await otherTab.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    otherTab.getByRole("button", { name: "Events", exact: true }),
  ).toBeVisible();
  const rejected = team.waitForResponse(
    (r) =>
      r.request().method() === "DELETE" &&
      r.url().endsWith(`/members/${second}`),
  );
  const refreshed = team.waitForResponse(
    (r) => r.url().endsWith("/v1/organizations") && r.status() === 200,
  );
  await confirm.click();
  const refusalResponse = await rejected;
  await team.unroute(`**${root}/dashboard*`);
  expect(
    refusalResponse.request().headers()["x-eventrelay-expected-user"],
  ).toBe(first);
  expect(refusalResponse.status()).toBe(412);
  expect(await refusalResponse.json()).toEqual({
    error: "session_account_mismatch",
  });
  expect(await (await refreshed).headerValue("x-eventrelay-user-id")).toBe(
    second,
  );
  await expect(confirm).toHaveCount(0);
  await team.getByRole("button", { name: "Team", exact: true }).click();
  await expect(team.getByLabel("Your account ID")).toHaveValue(second);
  await team.close();
  const refresh = page.waitForResponse(
    (r) => r.url().endsWith("/v1/organizations") && r.status() === 200,
  );
  const refusal = page.waitForResponse((r) =>
    r.url().endsWith(`${root}/events`),
  );
  await retry.click();
  const result = await refusal;
  resume = true;
  expect(result.request().headers()["x-eventrelay-expected-user"]).toBe(first);
  expect(result.status()).toBe(412);
  expect(await (await refresh).headerValue("x-eventrelay-user-id")).toBe(
    second,
  );
  await expect(retry).toHaveCount(0);
  const snapshot = await session.get(`${root}/dashboard`);
  expect(snapshot.status()).toBe(200);
  expect(
    (await snapshot.json()).events.map((e: { id: string }) => e.id),
  ).toEqual(lastSnapshot.events.map((e: { id: string }) => e.id));
}

async function retireAfterDrain(page: Page) {
  const endpoints = page.getByRole("button", {
    name: "Endpoints",
    exact: true,
  });
  await endpoints.click();
  await page
    .getByRole("button", { name: "Manage endpoint lab.reject" })
    .click();
  await page.getByLabel("Additional event type").fill("order.paid");
  await page.getByRole("button", { name: "Subscribe", exact: true }).click();
  await expect(
    page.getByText("lab.reject, order.paid", { exact: true }),
  ).toBeVisible();
  await page.getByText("Retire this endpoint", { exact: true }).click();
  await page
    .getByRole("button", { name: "Retire endpoint permanently" })
    .click();
  const summary = page.getByText("0 canceled · 0 in flight at retirement", {
    exact: true,
  });
  await expect(summary).toBeVisible();
  await page.reload();
  await endpoints.click();
  await page.getByRole("button", { name: "View retired endpoints" }).click();
  await page.getByRole("button", { name: /lab.reject, order.paid/ }).click();
  await expect(summary).toBeVisible();
}

test("ordinary publishes cannot select lab behavior, and pausing a subscription preserves earlier deliveries", async ({
  page,
}) => {
  const request = page.context().request;
  const credentials = {
    email: randomUUID() + "@example.test",
    password: password(),
  };
  await account(request, credentials);
  const { id: org } = await (
    await request.post("/v1/organizations", {
      headers,
      data: { name: "Publisher workspace" },
    })
  ).json();
  const path = "/v1/organizations/" + org;
  const { id: endpoint } = await (
    await request.post(path + "/endpoints", {
      headers,
      data: { type: "lab.reject" },
    })
  ).json();
  const key = await (
    await request.post(path + "/keys", {
      headers,
      data: { name: "Test publisher", scope: "events:publish" },
    })
  ).json();
  async function publish() {
    const result = await request.post("/v1/events", {
      headers: {
        Authorization: "Bearer " + key.token,
        "Idempotency-Key": randomUUID(),
      },
      data: {
        type: "lab.reject",
        lab: { scenario: "reject", attempt: 1 },
        data: { lab: { scenario: "reject" } },
      },
    });
    expect(result.status()).toBe(202);
    return (await result.json()).id;
  }
  async function deliveries(event: string) {
    const snapshot = await request.get(path + "/dashboard?event=" + event);
    expect(snapshot.status()).toBe(200);
    const { detail } = await snapshot.json();
    expect(detail.lab_scenario).toBeNull();
    return detail.deliveries;
  }
  const first = await publish();
  await expect
    .poll(() => deliveries(first))
    .toMatchObject([
      { state: "delivered", count: 1, attempts: [{ http_status: 200 }] },
    ]);
  expect(
    (
      await request.patch(path + "/endpoints/" + endpoint, {
        headers,
        data: { enabled: false },
      })
    ).status(),
  ).toBe(204);
  expect(await deliveries(await publish())).toEqual([]);
  expect(await deliveries(first)).toMatchObject([
    { state: "delivered", count: 1 },
  ]);

  // A dashboard send after resuming must go through the real worker too.
  expect(
    (
      await request.patch(`${path}/endpoints/${endpoint}`, {
        headers,
        data: { enabled: true },
      })
    ).status(),
  ).toBe(204);
  await page.goto("/");
  await page.getByRole("button", { name: "Events", exact: true }).click();
  await page.getByText("Send event", { exact: true }).click();
  await page.getByLabel("Event type", { exact: true }).fill("lab.reject");
  // The first validation response is lost. The same payload is definitively
  // rejected on retry and must be editable before sending a corrected event.
  const dataField = page.getByLabel("Event data (JSON)");
  await dataField.fill('{"nested":'.repeat(70) + "0" + "}".repeat(70));
  await page.route(
    `**${path}/events`,
    async (route) => {
      expect((await route.fetch()).status()).toBe(400);
      await route.abort("failed");
    },
    { times: 1 },
  );
  await page.getByRole("button", { name: "Publish event" }).click();
  await page.getByRole("button", { name: "Retry submission" }).click();
  await expect(page.locator(".event-compose").getByRole("alert")).toContainText(
    "Edit the payload",
  );
  await expect(dataField).toBeEditable();
  await dataField.fill("{}");
  let committedId = "";
  await page.route(
    `**${path}/events`,
    async (route) => {
      const committed = await route.fetch();
      expect(committed.status()).toBe(202);
      committedId = (await committed.json()).id;
      await route.abort("failed");
    },
    { times: 1 },
  );
  await page.getByRole("button", { name: "Publish event" }).click();
  await expect(
    page.getByRole("button", { name: "Retry submission" }),
  ).toBeVisible();
  // Lose the session after the DB commit, so workspace polling returns us to sign-in.
  await page.context().clearCookies();
  await page.getByLabel("Email", { exact: true }).fill(credentials.email);
  await page.getByLabel("Password", { exact: true }).fill(credentials.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("button", { name: "Events", exact: true }).click();
  await page.getByText("Send event", { exact: true }).click();
  await page.getByRole("button", { name: "Retry submission" }).click();
  await page
    .getByRole("button", { name: "Inspect event", exact: true })
    .click();
  await expect(page.locator(".inspect-title code")).toHaveText(committedId);
  await expect(page.getByText("HTTP 200", { exact: true })).toBeVisible();
  const { events } = await (await request.get(`${path}/dashboard`)).json();
  expect(events).toHaveLength(3);
  await retireAfterDrain(page);
});
test("signed receiver fails, retries successfully, then the console catches up after a disconnect", async ({
  page,
  context,
  playwright,
  baseURL,
}) => {
  const violations: string[] = [];
  await page.exposeFunction("recordPolicyViolation", (directive: string) => {
    violations.push(directive);
  });
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      void window.recordPolicyViolation(event.effectiveDirective);
    });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Create an account" }).click();
  await page.getByLabel("Your name", { exact: true }).fill("Lab owner");
  await page.getByLabel("Email").fill(randomUUID() + "@example.test");
  await page.getByLabel("Password").fill(password());
  await page
    .getByRole("button", { name: "Create account", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Name your organization" }),
  ).toBeVisible();
  await expect(page.getByLabel("Organization name")).toHaveValue("");
  await page.getByLabel("Organization name").fill("Relay operations");
  await page.getByRole("button", { name: "Create organization" }).click();
  await expect(
    page.getByRole("heading", { name: "Waiting for the first event" }),
  ).toBeVisible();
  await expect(page.locator(".metric strong")).toHaveText(["0", "0", "0"]);
  await expect(
    page.getByText("No deliveries yet", { exact: true }),
  ).toBeVisible();
  const latest = page.getByRole("region", { name: "Latest events" });
  await expect(
    latest.getByText("Incoming events will appear here."),
  ).toBeVisible();
  await expect(latest.getByRole("button")).toHaveCount(0);
  await page.screenshot({
    path: test.info().outputPath("overview-empty.png"),
    fullPage: true,
  });
  await page
    .getByRole("button", { name: "Manage endpoints", exact: true })
    .click();
  await page
    .getByRole("textbox", { name: "Event type", exact: true })
    .fill("order.created");
  await page.getByRole("button", { name: "Add endpoint" }).click();
  await page.getByRole("button", { name: "Pause order.created" }).click();
  await page.getByRole("button", { name: "Resume order.created" }).click();
  await page.getByRole("button", { name: "Failure Lab", exact: true }).click();
  await page.getByRole("button", { name: "Run scenario" }).click();
  await expect(
    page.getByRole("listitem").filter({ hasText: "Attempt 1" }),
  ).toContainText("HTTP 503");
  await expect(
    page.getByRole("listitem").filter({ hasText: "Attempt 2" }),
  ).toContainText("HTTP 200");
  for (const [status, color] of [
    [503, "rgb(239, 68, 68)"],
    [200, "rgb(16, 185, 129)"],
  ] as const) {
    const marker = page.getByText(`HTTP ${status}`, { exact: true });
    await expect
      .poll(() =>
        marker.evaluate(
          (el) => getComputedStyle(el, "::before").backgroundColor,
        ),
      )
      .toBe(color);
  }
  await expect(page.getByText("delivered", { exact: true })).toBeVisible();
  const scenario = page.getByRole("combobox", {
    name: "Scenario",
    exact: true,
  });
  await scenario.selectOption("reject");
  await expect(
    page.getByText(/Temporary failure — Matched: HTTP 503/),
  ).toBeVisible();
  await scenario.selectOption("retry_once");
  await page.screenshot({
    path: test.info().outputPath("failure-lab.png"),
    fullPage: true,
  });
  await page.getByRole("button", { name: "Events", exact: true }).click();
  await expect(
    page.getByRole("combobox", { name: "Organization" }),
  ).toHaveCount(0);
  const [{ id: org }] = await (
    await context.request.get("/v1/organizations")
  ).json();
  const path = "/v1/organizations/" + org;
  const publisher = await playwright.request.newContext({
    baseURL,
    storageState: await context.storageState(),
  });
  try {
    const initial = await (await publisher.get(path + "/dashboard")).json();
    const first = initial.detail.id;
    const navigation = await page.evaluate(() => performance.timeOrigin);
    await context.setOffline(true);
    await expect(page.getByRole("status")).toHaveText("Disconnected");
    await expect(page.getByText(first, { exact: true })).toBeVisible();
    const next = await publisher.post(path + "/lab", {
      headers,
      data: {
        endpoint: initial.endpoints[0].id,
        scenario: "reject",
        requestId: randomUUID(),
      },
    });
    expect(next.status()).toBe(202);
    await expect(page.getByRole("button", { name: /lab\.reject/ })).toHaveCount(
      0,
    );
    await context.setOffline(false);
    await expect(page.getByRole("status")).toHaveText("Live");
    await expect(page.getByText(first, { exact: true })).toBeVisible();
    await page.getByRole("button", { name: /lab\.reject/ }).click();
    await expect(page.getByText("HTTP 410", { exact: true })).toBeVisible();
    await expect(
      page.getByText(/Permanent rejection — Matched: HTTP 410/),
    ).toBeVisible();
    await page.getByRole("button", { name: "Replay delivery" }).click();
    await expect(
      page.getByRole("listitem").filter({ hasText: "Attempt 2" }),
    ).toContainText("HTTP 410");
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(navigation);
    await page.getByRole("button", { name: "Overview", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Dead letters need attention" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Inspect event" }).click();
    await expect(
      page.getByText("HTTP 410", { exact: true }).first(),
    ).toBeVisible();
    await page.getByRole("button", { name: "Overview", exact: true }).click();
    for (const width of [1440, 1024, 768, 320, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(
        page.getByRole("heading", { name: "Delivery overview" }),
      ).toBeVisible();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width);
    }
    await page.screenshot({
      path: test.info().outputPath("overview-mobile.png"),
      fullPage: true,
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.screenshot({
      path: test.info().outputPath("overview-desktop.png"),
      fullPage: true,
    });
    const nav = page.getByRole("navigation", { name: "Workspace" });
    const expanded = (await nav.boundingBox())!;
    await page.getByRole("button", { name: "Collapse sidebar" }).press("Enter");
    const toggle = page.getByRole("button", { name: "Expand sidebar" });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect
      .poll(async () => (await nav.boundingBox())!.width)
      .toBeLessThan(expanded.width / 2);
    await nav.getByRole("button", { name: "Events", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Events", exact: true }),
    ).toBeVisible();
    await page.screenshot({
      path: test.info().outputPath("sidebar-compact.png"),
      fullPage: true,
    });
    await toggle.press("Enter");
    await expect(
      page.getByRole("button", { name: "Collapse sidebar" }),
    ).toHaveAttribute("aria-expanded", "true");
    await expect(
      nav.getByRole("button", { name: "Events", exact: true }),
    ).toHaveAttribute("aria-current", "page");
  } finally {
    await publisher.dispose();
  }
  expect(violations).toEqual([]);
});

test("long organization names truncate and switching organizations works in both sidebar widths", async ({
  page,
}) => {
  const client = page.context().request;
  const credentials = {
    email: randomUUID() + "@example.test",
    password: password(),
  };
  await account(client, credentials);
  const names = [
    "Delivery operations and customer integrations across all environments",
    "Billing workspace",
  ];
  for (const name of names) {
    expect(
      (
        await client.post("/v1/organizations", { headers, data: { name } })
      ).status(),
    ).toBe(201);
  }
  await page.context().clearCookies();
  await page.goto("/");
  await page.getByLabel("Email", { exact: true }).fill(credentials.email);
  await page.getByLabel("Password", { exact: true }).fill(credentials.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  const selector = page.getByRole("combobox", { name: "Organization" });
  await expect(selector).toBeVisible();
  let resume!: () => void;
  const pending = new Promise<void>((resolve) => {
    resume = resolve;
  });
  await page.route(
    "**/v1/organizations",
    async (route) => {
      await pending;
      await route.continue();
    },
    { times: 1 },
  );
  try {
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByRole("status")).toHaveText(
      "Connecting to EventRelay…",
    );
    await expect(page.locator(".entry-art, .sidebar")).toHaveCount(0);
  } finally {
    resume();
  }
  await selector.click();
  await page.getByRole("option", { name: names[0] }).click();
  const label = page.locator(".org-name");
  await expect(label).toHaveText(names[0]);
  await expect(label).toHaveCSS("text-overflow", "ellipsis");
  expect(await label.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(
    true,
  );
  const orgCard = page.locator(".org-card");
  const hint = () =>
    orgCard.evaluate((el) => {
      const style = getComputedStyle(el, "::after");
      return style.content !== "none" && style.display !== "none";
    });
  await selector.hover();
  await expect.poll(hint).toBe(false);
  await expect(orgCard).toHaveCSS("border-top-width", "0px");
  await page.keyboard.press("Escape");
  await expect.poll(hint).toBe(false);
  const selected = page.locator('#workspace-nav [aria-current="page"]');
  await selector.click();
  await expect(page.getByRole("option", { name: names[1] })).toBeVisible();
  await expect.poll(hint).toBe(false);
  await expect
    .poll(() =>
      selector.evaluate(
        (el) => getComputedStyle(el, "::picker(select)").opacity,
      ),
    )
    .toBe("1");
  await page
    .locator(".sidebar")
    .screenshot({ path: test.info().outputPath("workspace-picker.png") });
  await page.keyboard.press("Escape");
  await expect(selector).toBeFocused();
  const heading = page.getByRole("heading", { name: "Delivery overview" });
  await heading.hover();
  await selector.hover();
  await expect.poll(hint).toBe(false);
  await heading.hover();
  await expect.poll(hint).toBe(false);
  await expect(selected).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(selected.locator(".nav-icon")).toHaveCSS(
    "background-color",
    "rgba(0, 0, 0, 0)",
  );
  const staysInside = await page
    .getByRole("button", { name: "Collapse sidebar" })
    .evaluate(async (button: HTMLButtonElement) => {
      const sidebar = button.closest("aside")!;
      const mark = sidebar.querySelector(".brand-symbol")!;
      button.click();
      await Promise.resolve();
      mark.getBoundingClientRect();
      const transitions = document.getAnimations();
      transitions.forEach((a) => a.pause());
      try {
        return [0, 40, 80, 120, 155, 190, 250].every((ms) => {
          transitions.forEach((a) => {
            a.currentTime = ms;
          });
          const rail = sidebar.getBoundingClientRect();
          const icon = mark.getBoundingClientRect();
          return icon.left >= rail.left && icon.right <= rail.right;
        });
      } finally {
        transitions.forEach((a) => a.play());
      }
    });
  expect(staysInside).toBe(true);
  await selector.click();
  await page.getByRole("option", { name: names[1] }).click();
  await expect(selector.locator("option:checked")).toHaveText(names[1]);
  await expect(page.locator(".sidebar")).toHaveCSS("width", "52px");
  const centerSpread = await page.locator(".sidebar").evaluate((rail) => {
    const centers = Array.from(
      rail.querySelectorAll(
        ".brand-symbol, .rail-toggle svg, .org-mark, .nav-icon svg",
      ),
      (el) => {
        const rect = el.getBoundingClientRect();
        return rect.x + rect.width / 2;
      },
    );
    return Math.max(...centers) - Math.min(...centers);
  });
  expect(centerSpread).toBeLessThanOrEqual(0.5);
  await expect(page.locator(".org-mark")).toHaveCSS("width", "32px");
  await selector.hover();
  await expect.poll(hint).toBe(true);
  const logout = page.getByRole("button", { name: "Sign out" });
  await logout.hover();
  await expect.poll(hint).toBe(false);
  await expect(logout).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(logout.locator(".nav-icon")).not.toHaveCSS(
    "background-color",
    "rgba(0, 0, 0, 0)",
  );
  await expect(selected).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(selected.locator(".nav-icon")).toHaveCSS(
    "background-color",
    "rgb(2, 132, 199)",
  );
  await page.getByRole("button", { name: "Expand sidebar" }).press("Enter");
  await expect(label).toHaveText(names[1]);
});

test("members can inspect but cannot run owner actions, including a stale tab's publish retry", async ({
  request,
  page,
  browser,
  baseURL,
}) => {
  const owner = await account(request);
  const org = await (
    await request.post("/v1/organizations", {
      headers,
      data: { name: "Private workspace" },
    })
  ).json();
  const path = "/v1/organizations/" + org.id;
  const ep = await (
    await request.post(path + "/endpoints", {
      headers,
      data: { type: "private.event" },
    })
  ).json();
  const peerContext = await browser.newContext({ baseURL });
  const peer = peerContext.request;
  try {
    expect((await peer.get(path + "/dashboard")).status()).toBe(401);
    const credentials = {
      email: randomUUID() + "@example.test",
      password: password(),
    };
    const user = await account(peer, credentials);
    expect((await peer.get(path + "/dashboard")).status()).toBe(404);
    await page.context().addCookies((await request.storageState()).cookies);
    const otherId = await checkTeamFlow(
      page,
      await peerContext.newPage(),
      path,
      user,
    );
    expect((await peer.get(path + "/dashboard")).status()).toBe(200);
    expect(
      (
        await peer.patch(path + "/endpoints/" + ep.id, {
          headers,
          data: { enabled: false },
        })
      ).status(),
    ).toBe(404);
    const body = {
      headers,
      data: {
        endpoint: ep.id,
        scenario: "retry_once",
        requestId: randomUUID(),
      },
    };
    expect((await peer.post(path + "/lab", body)).status()).toBe(404);
    const accepted = await request.post(path + "/lab", body);
    expect(accepted.status()).toBe(202);
    const { id: event } = await accepted.json();
    const foreign = "/v1/organizations/" + otherId;
    expect((await peer.post(foreign + "/lab", body)).status()).toBe(404);
    expect(
      await (await peer.get(foreign + "/dashboard?event=" + event)).json(),
    ).toMatchObject({ detail: null, events: [], endpoints: [] });
    expect((await request.post(path + "/lab", body)).status()).toBe(200);
    await request.patch(path + "/endpoints/" + ep.id, {
      headers,
      data: { enabled: false },
    });
    expect(
      (
        await request.post(path + "/lab", {
          headers,
          data: { ...body.data, requestId: randomUUID() },
        })
      ).status(),
    ).toBe(404);
    await page.context().addCookies((await request.storageState()).cookies);
    await checkStaleTab(page, path, owner, user, credentials);
  } finally {
    await peerContext.close();
  }
});
