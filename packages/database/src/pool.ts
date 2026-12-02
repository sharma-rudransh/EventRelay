import { Pool } from "pg";

export function createPool(): Pool {
  for (const key of [
    "PGHOST",
    "PGPORT",
    "PGDATABASE",
    "PGUSER",
    "PGPASSWORD",
  ]) {
    if (!process.env[key])
      throw new Error(`Set ${key} before connecting to PostgreSQL`);
  }
  const pool = new Pool({ max: 5, connectionTimeoutMillis: 5000 });
  // pg removes disconnected idle clients and emits an error outside any query.
  pool.on("error", () => console.warn("Idle PostgreSQL connection lost"));
  return pool;
}
