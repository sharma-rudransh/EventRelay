import { Pool } from "pg";

// PostgreSQL enforces these on each backend, independently of pool checkout.
// Keep worker database waits short relative to the 30-second delivery lease.
const timeouts = {
  api: {
    statement_timeout: 3000,
    lock_timeout: 750,
    idle_in_transaction_session_timeout: 5000,
  },
  worker: {
    statement_timeout: 5000,
    lock_timeout: 1500,
    idle_in_transaction_session_timeout: 10000,
  },
};

export function createPool(
  service?: keyof typeof timeouts,
  { singleSession = false } = {},
): Pool {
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
  let connected = false;
  const pool = new Pool({
    max: singleSession ? 1 : 5,
    // A replacement connection cannot inherit a session advisory lock.
    // Reject it before pg hands it to the caller, including an auth adapter.
    ...(singleSession && {
      idleTimeoutMillis: 0,
      onConnect() {
        if (connected) throw Error("Lost the original PostgreSQL session");
        connected = true;
      },
    }),
    connectionTimeoutMillis: 5000,
    ...(service && timeouts[service]),
  });
  if (service) {
    // A backend terminated between statements emits an asynchronous client
    // error. pg-pool handles returned clients, but not checked-out ones.
    const lost = () => console.warn("Active PostgreSQL connection lost");
    pool.on("acquire", (client) => client.on("error", lost));
    pool.on("release", (_error, client) => client.off("error", lost));
  }
  // pg removes disconnected idle clients and emits an error outside any query.
  pool.on("error", () => console.warn("Idle PostgreSQL connection lost"));
  return pool;
}
