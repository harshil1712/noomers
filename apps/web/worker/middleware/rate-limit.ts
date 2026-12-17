import { createMiddleware } from "hono/factory";
import type { SiteIdentityMode } from "../sites/repository";

/**
 * Per-IP throttle on auth mutations — Better Auth credential endpoints are
 * the brute-force surface — and on the public readiness probe. Keyed by
 * cf-connecting-ip; "unknown" bucket for local/test requests without the header.
 */
export const authRateLimit = createMiddleware<{
  Bindings: Env;
  Variables: { siteIdentityMode: SiteIdentityMode };
}>(async (c, next) => {
  const key = c.req.header("cf-connecting-ip") ?? "unknown";
  const { success } = await c.env.RATE_LIMITER.limit({ key });
  if (!success) return c.json({ error: "too many requests" }, 429);
  await next();
});
