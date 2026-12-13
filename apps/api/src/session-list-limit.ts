import { createAuthMiddleware, getSessionFromCtx } from "better-auth/api";

// Session discovery must stay available to other accounts behind the same
// proxy. Match the single-process auth limiter's budget and idle cooldown.
export function sessionListLimit() {
  const accounts = new Map<string, { count: number; until: number }>();
  return createAuthMiddleware(async (ctx) => {
    if (ctx.path !== "/list-sessions") return;
    // Better Auth reuses this verified session in its freshness check.
    const session = await getSessionFromCtx(ctx, { disableRefresh: true });
    if (!session) throw ctx.error("UNAUTHORIZED");
    const id = session.user.id;
    const { window, max } = ctx.context.rateLimit;
    const now = Date.now();
    const prior = accounts.get(id);
    if (prior && prior.until > now && prior.count >= max) {
      throw ctx.error(
        "TOO_MANY_REQUESTS",
        { code: "SESSION_LIST_LIMIT", message: "Try listing sessions later." },
        { "X-Retry-After": String(Math.ceil((prior.until - now) / 1000)) },
      );
    }
    // Entries are ordered by last admission. Bound memory even under churn.
    accounts.delete(id);
    for (const [key, entry] of accounts) {
      if (entry.until > now && accounts.size < 100_000) break;
      accounts.delete(key);
    }
    accounts.set(id, {
      count: prior && prior.until > now ? prior.count + 1 : 1,
      until: now + window * 1000,
    });
  });
}
