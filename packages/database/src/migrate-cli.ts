import { migrate } from "./migrate.ts";
import { createPool } from "./pool.ts";

const pool = createPool();
try {
  const applied = await migrate(pool);
  console.log(
    applied.length
      ? `Applied: ${applied.join(", ")}`
      : "Database is up to date.",
  );
} finally {
  await pool.end();
}
