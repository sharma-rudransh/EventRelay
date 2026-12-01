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
  return new Pool({ max: 5, connectionTimeoutMillis: 5000 });
}
