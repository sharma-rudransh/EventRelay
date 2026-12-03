import type { Pool } from "pg";

// Use the API's own pool so an exhausted pool cannot report ready. Share one
// outstanding probe, even if its HTTP deadline expires before pg gets a slot.
export function readinessProbe(db: Pool) {
  const budgetMs = 1000;
  const query = { text: "SELECT 1", query_timeout: budgetMs };
  let pending: Promise<boolean> | undefined;
  return () => {
    if (!pending) {
      let timer: NodeJS.Timeout;
      const deadline = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), budgetMs);
      });
      const probe = db
        .query(query)
        .then(
          () => true,
          () => false,
        )
        .finally(() => {
          clearTimeout(timer);
          pending = undefined;
        });
      pending = Promise.race([probe, deadline]);
    }
    return pending;
  };
}
