import { createApp } from "./app.ts";
import { createPool } from "../../../packages/database/src/pool.ts";

const database = createPool("api");
let draining = false;
const app = createApp(
  database,
  process.env.BETTER_AUTH_URL ?? "http://127.0.0.1:3000",
  process.env.BETTER_AUTH_SECRET ?? "",
  {
    allowSignup: process.env.EVENTRELAY_ALLOW_SIGNUP === "true",
    isDraining: () => draining,
  },
);

const server = app.listen(
  3000,
  process.env.EVENTRELAY_COMPOSE === "1" ? "0.0.0.0" : "127.0.0.1",
  () => {
    console.log("EventRelay API listening on http://127.0.0.1:3000");
  },
);

function shutdown() {
  if (draining) return;
  draining = true;
  // Includes waiting for PostgreSQL clients. Leave headroom before Compose
  // sends SIGKILL; an unfinished publish may already have committed.
  const deadline = setTimeout(() => {
    console.warn("API shutdown deadline reached");
    process.exit(1);
  }, 8000);
  deadline.unref();
  server.close(async () => {
    try {
      await database.end();
      process.exit(0);
    } catch {
      console.error("API database shutdown failed");
      process.exit(1);
    }
  });
  console.log("API draining active requests");
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
