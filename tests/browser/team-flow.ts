import { expect, test, type Page } from "@playwright/test";

// Reuse the two real accounts from the tenant-isolation scenario so a complete
// browser run stays within the normal signup limit.
export async function checkTeamFlow(
  owner: Page,
  member: Page,
  path: string,
  memberId: string,
) {
  const button = (page: Page, name: string) =>
    page.getByRole("button", { name, exact: true });
  await member.goto("/");
  await expect(member.getByLabel("Your account ID")).toHaveValue(memberId);
  await member
    .context()
    .grantPermissions(["clipboard-read", "clipboard-write"]);
  await button(member, "Copy ID").click();
  await expect(member.getByText("Account ID copied.")).toBeVisible();
  const copied = await member.evaluate(() => navigator.clipboard.readText());
  expect(copied).toBe(memberId);
  await owner.goto("/");
  await button(owner, "Team").click();
  const roster = owner.getByRole("region", { name: "Team roster" });
  const row = roster.getByRole("listitem").filter({ hasText: memberId });
  const confirm = button(owner, "Confirm removal");
  await roster.getByRole("button", { name: /^Remove / }).click();
  await confirm.click();
  await expect(
    roster.getByText("The last owner cannot be removed."),
  ).toBeVisible();
  const add = async () => {
    await owner.getByLabel("Teammate’s account ID").fill(copied);
    await button(owner, "Add member").click();
    await expect(row).toBeVisible();
  };
  await add();
  await button(member, "Check for workspace access").click();
  await button(member, "Team").click();
  await expect(member.getByLabel("Your account ID")).toHaveValue(copied);
  await expect(member.getByRole("region", { name: "Team roster" })).toHaveCount(
    0,
  );
  const picker = member.getByRole("combobox", {
    name: "Organization",
    exact: true,
  });
  const original = await picker.inputValue();
  await picker.click();
  await member
    .getByRole("option", { name: /Create or join organization/ })
    .click();
  const orgDialog = member.getByRole("dialog");
  await orgDialog.getByLabel("Organization name").fill("Separate workspace");
  await button(member, "Create organization").click();
  await expect(member.locator(".org-name")).toHaveText("Separate workspace");
  const id = await picker.inputValue();
  expect(id).not.toBe(original);
  await expect(button(member, "API keys")).toBeVisible();
  await picker.selectOption(original);
  await expect(button(member, "API keys")).toHaveCount(0);
  await expect(picker).toHaveValue(original);
  await owner.screenshot({ path: test.info().outputPath("team-desktop.png") });
  await owner.setViewportSize({ width: 375, height: 812 });
  await row.getByRole("button").click();
  await owner.screenshot({
    path: test.info().outputPath("team-mobile.png"),
    fullPage: true,
  });
  expect(
    await owner.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);

  // A separate owner tab removes and intentionally re-grants the membership
  // while the original tab is still showing its confirmation.
  const fresh = await owner.context().newPage();
  try {
    await fresh.goto("/");
    await button(fresh, "Team").click();
    await fresh
      .getByRole("listitem")
      .filter({ hasText: memberId })
      .getByRole("button")
      .click();
    await button(fresh, "Confirm removal").click();
    await expect(fresh.getByText(/Member removed\./)).toBeVisible();
    await fresh.getByLabel("Teammate’s account ID").fill(copied);
    await button(fresh, "Add member").click();
    await expect(fresh.getByText("Member added.")).toBeVisible();
  } finally {
    await fresh.close();
  }
  const stale = owner.waitForResponse(
    (r) =>
      r.request().method() === "DELETE" && r.url().endsWith("/" + memberId),
  );
  await confirm.click();
  expect((await stale).status()).toBe(412);
  await expect(roster.getByText(/The roster changed/)).toBeVisible();
  await expect(row).toBeVisible();
  await expect(confirm).toHaveCount(0);
  expect((await member.request.get(path + "/dashboard")).status()).toBe(200);
  await row.getByRole("button").click();
  await confirm.click();
  await expect(roster.getByText(/Member removed\./)).toBeVisible();
  expect((await member.request.get(path + "/dashboard")).status()).toBe(404);
  await expect(member.locator(".org-name")).toHaveText("Separate workspace");
  expect(
    (await member.request.get(`/v1/organizations/${id}/dashboard`)).status(),
  ).toBe(200);
  await owner.setViewportSize({ width: 1440, height: 900 });
  await member.setViewportSize({ width: 390, height: 844 });
  await button(member, "Menu").click();
  await picker.selectOption("add");
  await button(member, "Join").click();
  await expect(orgDialog.getByLabel("Your account ID")).toHaveValue(memberId);
  await button(member, "Check for access").click();
  await expect(orgDialog.getByText(/No new access yet/)).toBeVisible();
  await add();
  await button(member, "Check for access").click();
  await expect(orgDialog).toHaveCount(0);
  await expect(member.locator(".mobile-org")).toHaveText("Private workspace");
  await button(member, "Menu").click();
  await expect(picker).toHaveValue(original);
  await expect(button(member, "API keys")).toHaveCount(0);
  return id as string;
}
