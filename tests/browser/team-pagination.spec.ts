import { test, expect } from "@playwright/test";

test("a roster change between pages restarts the listing; a busy removal keeps its reviewed version", async ({
  page,
}) => {
  const root = "/v1/organizations/example";
  const version = ["old", "new"];
  let current = 0;
  const attempted: string[] = [];
  await page.route("**/v1/organizations", (r) =>
    r.fulfill({
      headers: { "X-EventRelay-User-ID": "owner" },
      json: [{ id: "example", name: "Example", role: "owner" }],
    }),
  );
  await page.route(`**${root}/dashboard`, (r) =>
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
  await page.route(
    (url) =>
      url.pathname === `${root}/members` ||
      url.pathname.startsWith(`${root}/members/`),
    (r) => {
      if (r.request().method() === "DELETE") {
        attempted.push(r.request().headers()["x-eventrelay-roster-version"]);
        return r.fulfill({
          status: 429,
          headers: { "Retry-After": "1" },
          json: { error: "admission_busy" },
        });
      }
      const next =
        new URL(r.request().url()).searchParams.get("after") === "member-a";
      return r.fulfill({
        json: {
          items: [
            {
              userId: next ? "member-b" : "member-a",
              name: next ? "Second teammate" : "First teammate",
              role: "member",
            },
          ],
          version: version[current],
          nextAfter: next ? null : "member-a",
        },
      });
    },
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Team", exact: true }).click();
  const advance = page.getByRole("button", { name: "Next page" });
  await advance.click();
  await expect(page.getByText("Second teammate")).toBeVisible();
  await page.getByRole("button", { name: "First page" }).click();
  await expect(page.getByText("First teammate")).toBeVisible();
  current++;
  await advance.click();
  await expect(
    page.getByText(/Membership changed between pages/),
  ).toBeVisible();
  await page.getByRole("button", { name: "Remove First teammate" }).click();
  const confirm = page.getByRole("button", { name: "Confirm removal" });
  await confirm.click();
  await expect(page.getByText(/No change was made/)).toBeVisible();
  await expect(page.getByText("First teammate")).toBeVisible();
  await expect(confirm).toBeDisabled();
  expect(attempted).toEqual(["new"]);
  await confirm.click();
  await expect.poll(() => attempted.slice()).toEqual(["new", "new"]);
});
