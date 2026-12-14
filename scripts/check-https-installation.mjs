import assert from "node:assert/strict";
import {
  createHash,
  randomBytes,
  randomUUID,
  X509Certificate,
} from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import { chromium, expect } from "@playwright/test";
import { fixtureCertificate } from "../tests/fixtures/tls-certificate.ts";

const host = "relay.example.test";

// Loopback-only stand-in for the operator's TLS terminator. The upstream
// address never comes from the request. Preserve Host, Origin and cookies.
function proxyRequest(port) {
  return (req, res) => {
    if (
      req.headers.host !== `${host}:${req.socket.localPort}` ||
      !req.url.startsWith("/")
    ) {
      res.writeHead(400).end();
      return;
    }
    const upstream = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method: req.method,
        path: req.url,
        headers: { ...req.headers, "x-forwarded-proto": "https" },
      },
      (reply) => {
        res.writeHead(reply.statusCode, reply.headers);
        reply.on("error", () => res.destroy());
        reply.pipe(res);
      },
    );
    upstream.on("error", () => {
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
    });
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  };
}

export async function checkHttpsInstallation(env, compose) {
  const tls = await fixtureCertificate(host);
  const proxy = https.createServer(tls, proxyRequest(env.API_PORT));
  let browser;
  try {
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const port = proxy.address().port;
    const origin = `https://${host}:${port}`;
    const settings = { BETTER_AUTH_URL: origin };
    compose(
      ["up", "--wait", "--wait-timeout", "120", "api", "worker"],
      false,
      settings,
    );
    for (const [service, internal, external] of [
      ["api", "3000", env.API_PORT],
      ["db", "5432", env.PGPORT],
    ]) {
      assert.equal(
        compose(["port", service, internal], true),
        `127.0.0.1:${external}`,
      );
    }

    // Validate both the certificate and its hostname without installing a CA.
    const ready = await new Promise((resolve, reject) => {
      https
        .get(
          {
            hostname: "127.0.0.1",
            port,
            servername: host,
            ca: tls.cert,
            path: "/ready",
            headers: { host: new URL(origin).host },
            signal: AbortSignal.timeout(5000),
          },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          },
        )
        .on("error", reject);
    });
    assert.equal(ready, 200);
    const pin = createHash("sha256")
      .update(
        new X509Certificate(tls.cert).publicKey.export({
          type: "spki",
          format: "der",
        }),
      )
      .digest("base64");
    browser = await chromium.launch({
      channel: process.env.PLAYWRIGHT_CHANNEL || undefined,
      args: [
        `--host-resolver-rules=MAP ${host} 127.0.0.1`,
        `--ignore-certificate-errors-spki-list=${pin}`,
        "--no-proxy-server",
      ],
    });
    const email = `${randomUUID()}@example.test`,
      password = randomBytes(32).toString("hex");
    const signup = await browser.newPage();
    signup.setDefaultTimeout(15000);
    await signup.goto(origin);
    await signup.getByRole("button", { name: "Create an account" }).click();
    await signup.getByLabel("Your name", { exact: true }).fill("HTTPS owner");
    await signup.getByLabel("Email", { exact: true }).fill(email);
    await signup.getByLabel("Password", { exact: true }).fill(password);
    await signup
      .getByRole("button", { name: "Create account", exact: true })
      .click();
    await signup.getByLabel("Organization name").fill("HTTPS workspace");
    await signup.getByRole("button", { name: "Create organization" }).click();
    await expect(
      signup.getByRole("heading", { name: "Waiting for the first event" }),
    ).toBeVisible();
    await signup.close();

    compose(
      ["up", "--no-deps", "--wait", "--wait-timeout", "60", "api"],
      false,
      { ...settings, EVENTRELAY_ALLOW_SIGNUP: "false" },
    );
    const page = await browser.newPage();
    page.setDefaultTimeout(15000);
    await page.goto(origin);
    await expect(
      page.getByText("New account registration is closed.", { exact: false }),
    ).toBeVisible();
    await page.getByLabel("Email", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Waiting for the first event" }),
    ).toBeVisible();
    const session = (await page.context().cookies(origin)).find((c) =>
      c.name.endsWith("session_token"),
    );
    assert.ok(
      session?.secure && session.httpOnly && session.domain === host,
      "Expected a secure HTTP-only session on the HTTPS hostname",
    );

    // The fresh API has counted one successful sign-in. Pass through distinct
    // client-supplied forwarding claims; the socket peer's bucket must still win.
    const statuses = await page.evaluate(async (email) => {
      const statuses = [];
      for (let i = 1; i <= 5; i++) {
        const peer = `192.0.2.${i}`;
        const r = await fetch("/api/auth/sign-in/email", {
          method: "POST",
          signal: AbortSignal.timeout(5000),
          headers: {
            "Content-Type": "application/json",
            "X-Forwarded-For": peer,
            Forwarded: `for=${peer}`,
            "x-eventrelay-socket-ip": peer,
          },
          body: JSON.stringify({ email, password: "incorrect-test-password" }),
        });
        statuses.push(r.status);
      }
      return statuses;
    }, email);
    assert.deepEqual(statuses, [401, 401, 401, 401, 429]);

    await page
      .getByRole("button", { name: "Manage endpoints", exact: true })
      .click();
    await page
      .getByRole("textbox", { name: "Event type", exact: true })
      .fill("https.check");
    await page.getByRole("button", { name: "Add endpoint" }).click();
    await expect(
      page.getByRole("button", { name: "Pause Https check" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Events", exact: true }).click();
    await page.getByText("Send event", { exact: true }).click();
    await page.getByLabel("Event type", { exact: true }).fill("https.check");
    const [response] = await Promise.all([
      page.waitForResponse(
        (r) =>
          r.url().startsWith(origin + "/v1/organizations/") &&
          r.url().endsWith("/events") &&
          r.request().method() === "POST",
      ),
      page.getByRole("button", { name: "Publish event" }).click(),
    ]);
    assert.equal(response.status(), 202);
    const { id } = await response.json();
    assert.match(id, /^[0-9a-f-]{36}$/);
    await page
      .getByRole("button", { name: "Inspect event", exact: true })
      .click();
    await page.getByText("Event type and IDs", { exact: true }).click();
    await expect(
      page.locator(".event-technical").getByText(id, { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("listitem").filter({ hasText: "Attempt 1" }),
    ).toContainText("HTTP 200", { timeout: 20000 });
    console.log(
      "HTTPS readiness, secure owner sign-in and shared proxy sign-in limit verified. Publish HTTP 202; receiver HTTP 200.",
    );
  } finally {
    try {
      await browser?.close();
    } finally {
      proxy.closeAllConnections();
      if (proxy.listening) await new Promise((resolve) => proxy.close(resolve));
    }
  }
}
