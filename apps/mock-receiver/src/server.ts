import { signingKey } from "../../../packages/webhooks/signatures.ts";
import { createReceiver } from "./app.ts";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const key = signingKey();
const dir =
  process.env.EVENTRELAY_COMPOSE === "1"
    ? "/var/lib/eventrelay-receiver"
    : "tmp/receiver";
mkdirSync(dir, { recursive: true, mode: 0o700 });
const db = new DatabaseSync(join(dir, "receipts.sqlite"), { timeout: 250 });
createReceiver(key, db).listen(
  4000,
  process.env.EVENTRELAY_COMPOSE === "1" ? "0.0.0.0" : "127.0.0.1",
  () => {
    console.log("EventRelay mock receiver listening on http://127.0.0.1:4000");
  },
);
