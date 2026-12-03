import { migrate } from "./migrate.ts";
import { createPool } from "./pool.ts";
import { provisionMonitor } from "./provision-monitor.ts";

const pool = createPool();
try {
  const applied = await migrate(pool);
  if (process.argv.includes("--provision-monitor"))
    await provisionMonitor(pool);
  console.log(
    applied.length
      ? `Applied: ${applied.join(", ")}`
      : "Database is up to date.",
  );
} finally {
  await pool.end();
}
