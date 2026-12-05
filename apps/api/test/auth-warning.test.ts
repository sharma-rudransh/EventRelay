import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

it("keeps the weak-secret warning and auth request failures safe in production", async () => {
  // Better Auth reads NODE_ENV on import and skips its quality check in tests.
  const { stdout, stderr } = await promisify(execFile)(
    process.execPath,
    [fileURLToPath(new URL("./fixtures/auth-startup.mjs", import.meta.url))],
    {
      env: {
        ...process.env,
        NODE_ENV: "production",
        TEST: "false",
        BETTER_AUTH_SECRETS: "",
      },
      timeout: 45000,
    },
  );
  expect(stderr).toBe("");
  const records = stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  const failure = {
    level: 50,
    time: expect.any(Number),
    event: "api_request_error",
    requestId: expect.any(String),
    method: "POST",
    route: "/api/auth/*splat",
    code: "internal_error",
  };
  const warning = {
    level: 40,
    time: expect.any(Number),
    event: "weak_auth_secret",
    msg: "Use a randomly generated authentication secret.",
  };
  // Weak single secret, random single secret, then weak active version.
  expect(records).toEqual([warning, failure, failure, warning, failure]);
}, 50000);
