import { expect, test } from "@playwright/test";

test("unknown routes keep the security policy and offer keyboard recovery", async ({
  page,
  request,
}) => {
  for (const path of ["/v1/unknown", "/api/unknown", "/api/auth/unknown"]) {
    const response = await request.get(path);
    expect(response.status()).toBe(404);
    expect(response.headers()).toMatchObject({
      "content-type": expect.stringContaining("application/json"),
      "cache-control": "no-store",
      "x-frame-options": "DENY",
    });
  }
  const response = await page.goto("/missing/dashboard");
  expect(response!.status()).toBe(404);
  expect(await response!.allHeaders()).toMatchObject({
    "content-type": expect.stringContaining("text/html"),
    "content-security-policy": expect.stringContaining(
      "frame-ancestors 'none'",
    ),
    "cache-control": "no-store",
  });
  await expect(
    page.getByRole("heading", { name: "Page not found" }),
  ).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("link", { name: "Return to EventRelay" }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("Email", { exact: true })).toBeVisible();
});

test("the exported dashboard enforces CSP while API and static responses carry browser protections", async ({
  page,
  request,
}) => {
  const document = await page.goto("/");
  const policy = (await document!.allHeaders())["content-security-policy"];
  expect(policy).toContain("script-src 'self' 'sha256-");
  expect(policy).not.toMatch(/'unsafe-(?:inline|eval)'/);
  await expect(page.getByLabel("Email", { exact: true })).toBeVisible();
  // An inert, unlisted inline script should produce an enforced violation.
  const denied = await page.evaluate(
    () =>
      new Promise<string>((resolve) => {
        window.addEventListener("securitypolicyviolation", (e) => {
          if (
            e.blockedURI === "inline" &&
            e.effectiveDirective === "script-src-elem"
          )
            resolve(e.disposition);
        });
        const script = window.document.createElement("script");
        script.textContent = "/* unlisted CSP test marker */";
        window.document.head.append(script);
      }),
  );
  expect(denied).toBe("enforce");
  const asset = await page.locator("script[src]").first().getAttribute("src");
  for (const url of [
    "/",
    "/404.html",
    asset!,
    "/api/auth/get-session",
    "/v1/organizations",
  ]) {
    const res = await request.get(url);
    expect(res.status()).toBe(url === "/v1/organizations" ? 401 : 200);
    expect(res.headers()).toMatchObject({
      "content-security-policy": expect.stringContaining(
        "frame-ancestors 'none'",
      ),
      "x-frame-options": "DENY",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    });
  }
});
