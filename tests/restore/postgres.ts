import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";

// Never accept an existing database URL, container name or volume. pg_dump
// and pg_restore run with the same PostgreSQL major version as the server.
export async function withCluster<T>(
  run: (db: Pool, container: string) => Promise<T>,
) {
  const password = randomBytes(32).toString("hex");
  const container = execFileSync(
    "docker",
    [
      "run",
      "--rm",
      "-d",
      "--pull=never",
      "-p",
      "127.0.0.1::5432",
      "-e",
      "POSTGRES_PASSWORD",
      "postgres:18",
    ],
    {
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, POSTGRES_PASSWORD: password },
    },
  ).trim();
  assert.match(container, /^[a-f0-9]{64}$/);
  console.log(`Disposable restore drill container: ${container}`);
  try {
    const binding = execFileSync("docker", ["port", container, "5432/tcp"], {
      encoding: "utf8",
    }).trim();
    const port = /^127\.0\.0\.1:(\d+)$/.exec(binding)?.[1];
    assert.ok(port);
    const db = new Pool({
      host: "127.0.0.1",
      port: Number(port),
      database: "postgres",
      user: "postgres",
      password,
      ssl: false,
      max: 5,
      connectionTimeoutMillis: 2000,
      statement_timeout: 10_000,
    });
    try {
      const deadline = Date.now() + 45_000;
      for (;;) {
        try {
          await db.query("SELECT 1");
          break;
        } catch (error) {
          if (Date.now() >= deadline) throw error;
          await delay(250);
        }
      }
      return await run(db, container);
    } finally {
      await db.end();
    }
  } finally {
    execFileSync("docker", ["rm", "--force", "--volumes", container], {
      timeout: 30_000,
    });
  }
}
