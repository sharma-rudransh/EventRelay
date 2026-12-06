import { createAuthEndpoint, signOut } from "better-auth/api";
import { deleteSessionCookie } from "better-auth/cookies";
import type { Logger } from "pino";

// EventRelay uses password sessions only. Keep sign-out inside Better Auth's
// router (origin checks, signed cookies and cookie scope), but require the
// store operation to succeed before asking the browser to forget the session.
export function revocableSignOut(logger: Pick<Logger, "error">) {
  return {
    id: "eventrelay-sign-out",
    endpoints: {
      signOut: createAuthEndpoint(
        signOut.path,
        signOut.options,
        async (ctx) => {
          const token = await ctx.getSignedCookie(
            ctx.context.authCookies.sessionToken.name,
            ctx.context.secret,
          );
          ctx.setHeader("Cache-Control", "no-store");
          if (token) {
            try {
              await ctx.context.internalAdapter.deleteSession(token);
            } catch {
              logger.error({ event: "session_deletion_failed" });
              throw ctx.error(
                "SERVICE_UNAVAILABLE",
                {
                  code: "SIGN_OUT_UNAVAILABLE",
                  message: "Could not confirm sign-out. Please try again.",
                },
                { "Retry-After": "1", "Cache-Control": "no-store" },
              );
            }
          }
          deleteSessionCookie(ctx);
          return ctx.json({ success: true });
        },
      ),
    },
  };
}
