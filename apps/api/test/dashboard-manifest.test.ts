import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import request from "supertest";
import { expect, it, vi } from "vitest";
import { createApp } from "../src/app.ts";

const hash = createHash("sha256").update("/* startup */").digest("base64");
const page = { scripts: [hash], styles: [], attributes: [] };
const valid = { "index.html": page };

it.each([
  { name: "truncated JSON", manifest: '{"index.html":', corrupt: true },
  {
    name: "invalid hash after a valid page",
    manifest: JSON.stringify({
      ...valid,
      "404.html": { ...page, scripts: ["invalid"] },
    }),
    corrupt: true,
  },
  { name: "absent manifest", manifest: undefined, corrupt: false },
  { name: "valid export", manifest: JSON.stringify(valid), corrupt: false },
])(
  "serves the API and the expected dashboard policy with $name",
  async ({ manifest, corrupt }) => {
    const dashboard = await mkdtemp(join(tmpdir(), "eventrelay-csp-"));
    const pool = new Pool();
    try {
      const html = "<script>/* startup */</script>";
      await writeFile(join(dashboard, "index.html"), html);
      if (manifest !== undefined)
        await writeFile(join(dashboard, ".csp-hashes.json"), manifest);
      const logger = { warn: vi.fn(), error: vi.fn() };
      const app = createApp(
        pool,
        "http://127.0.0.1:3000",
        randomBytes(32).toString("hex"),
        { dashboard, logger },
      );
      const health = await request(app)
        .get("/health")
        .expect(200, { status: "ok" });
      const home = await request(app).get("/").expect(200, html);
      const policy = home.get("Content-Security-Policy");
      if (!corrupt && manifest !== undefined) {
        expect(policy).toContain(`script-src 'self' 'sha256-${hash}'`);
      } else {
        expect(policy).toBe(health.get("Content-Security-Policy"));
        expect(policy).toContain("default-src 'none'");
        expect(policy).not.toContain("script-src");
      }
      expect(logger.warn.mock.calls).toEqual(
        corrupt ? [[{ event: "dashboard_csp_manifest_invalid" }]] : [],
      );
    } finally {
      await pool.end();
      await rm(dashboard, { recursive: true, force: true });
    }
  },
);
