import { randomUUID } from "node:crypto";
import express from "express";
import { Pool } from "pg";
import request from "supertest";
import { expect, it, vi } from "vitest";
import * as tenancy from "../../../packages/database/src/tenancy.ts";
import { tenantRoutes } from "../src/tenants.ts";

it("only serializes public key metadata even if the repository row gains private fields", async () => {
  const db = new Pool();
  const org = randomUUID();
  const user = randomUUID();
  const after = randomUUID();
  const row = {
    id: randomUUID(),
    name: "order service",
    scope: "events:publish" as const,
    createdAt: new Date(),
    revokedAt: null,
    token_hash: Buffer.alloc(32),
    token: "synthetic-private-field",
  };
  const list = vi.spyOn(tenancy, "listKeyMetadata").mockResolvedValue([row]);
  try {
    const app = express().use(
      "/v1",
      tenantRoutes(db, async () => user),
    );
    await request(app)
      .get(`/v1/organizations/${org}/keys`)
      .query({ after })
      .expect("Cache-Control", "no-store")
      .expect(200, [
        {
          id: row.id,
          name: row.name,
          scope: row.scope,
          createdAt: row.createdAt.toISOString(),
          revokedAt: null,
        },
      ]);
    expect(list).toHaveBeenCalledWith(db, org, user, after);
  } finally {
    list.mockRestore();
    await db.end();
  }
});
