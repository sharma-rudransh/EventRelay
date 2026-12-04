import { createApp } from "./app.ts";
import { createPool } from "../../../packages/database/src/pool.ts";

const app = createApp(
  createPool(),
  process.env.BETTER_AUTH_URL ?? "http://127.0.0.1:3000",
  process.env.BETTER_AUTH_SECRET ?? "",
  { allowSignup: process.env.EVENTRELAY_ALLOW_SIGNUP === "true" },
);

app.listen(
  3000,
  process.env.EVENTRELAY_COMPOSE === "1" ? "0.0.0.0" : "127.0.0.1",
  () => {
    console.log("EventRelay API listening on http://127.0.0.1:3000");
  },
);
