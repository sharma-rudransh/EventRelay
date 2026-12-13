import { createPool } from "../../../packages/database/src/pool.ts";
import { createAuth } from "./app.ts";

// Run only in a one-off API container. No HTTP listener, cookies or session.
const pool = createPool("api");
async function bootstrap() {
  const client = await pool.connect();
  try {
    // Serialize setup containers even when started from different checkouts.
    // Keep the session lock until Better Auth commits on its own connection.
    await client.query(
      "SELECT pg_advisory_lock(hashtext('eventrelay.bootstrap'))",
    );
    const users = await client.query('SELECT 1 FROM "user" LIMIT 1');
    if (process.argv[2] === "--check") {
      console.log(users.rowCount ? "existing" : "empty");
      return;
    }
    if (users.rowCount) throw Error("Account already exists");
    let input = "";
    for await (const chunk of process.stdin) {
      input += chunk;
      if (input.length > 1024) throw Error("Invalid input");
    }
    const { email, password } = JSON.parse(input);
    const auth = createAuth(
      pool,
      process.env.BETTER_AUTH_URL ?? "",
      process.env.BETTER_AUTH_SECRET ?? "",
      "bootstrap",
    );
    const { user } = await auth.api.signUpEmail({
      body: { email, password, name: "First account" },
    });
    // With auto sign-in disabled a duplicate can return a synthetic user.
    const saved = await client.query('SELECT 1 FROM "user" WHERE id = $1', [
      user.id,
    ]);
    if (!saved.rowCount) throw Error("Account not created");
    console.log("created");
  } finally {
    client.release(true);
  }
}

try {
  await bootstrap();
} catch {
  console.error("First account setup failed.");
  process.exitCode = 1;
} finally {
  await pool.end();
}
