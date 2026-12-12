import { createPool } from "./pool.ts";
import {
  reactivateWorkerLogin,
  retireWorkerLogin,
} from "./provision-worker.ts";

// Use a separate entry point: an older provisioner would ignore arguments
// and rotate the password instead of retiring the login.
const args = process.argv.slice(2);
if (args.length !== 1 || !["retire", "reactivate"].includes(args[0]))
  throw new Error("Expected exactly one action: retire or reactivate");

const pool = createPool();
try {
  if (args[0] === "retire") {
    await retireWorkerLogin(pool);
    console.log(
      "Worker login disabled, password cleared and no worker sessions found.",
    );
  } else {
    await reactivateWorkerLogin(pool);
    console.log("Registered worker login reactivated.");
  }
} finally {
  await pool.end();
}
