import { createPool } from "../../../packages/database/src/pool.ts";
import { createAuth } from "./app.ts";

// Run only in a one-off API container. No HTTP listener, cookies or session.
const pool = createPool("api", { singleSession: true });
async function bootstrap() {
  // Every checkout, including Better Auth's signup transaction, must use
  // this same physical session. pool.end() releases the session lock.
  await pool.query("SELECT pg_advisory_lock(hashtext('eventrelay.bootstrap'))");
  const users = await pool.query('SELECT 1 FROM "user" LIMIT 1');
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
  const saved = await pool.query('SELECT 1 FROM "user" WHERE id = $1', [
    user.id,
  ]);
  if (!saved.rowCount) throw Error("Account not created");
  console.log("created");
}

try {
  await bootstrap();
} catch {
  console.error("First account setup failed.");
  process.exitCode = 1;
} finally {
  await pool.end();
}
