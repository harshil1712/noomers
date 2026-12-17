import { Hono } from "hono";
import { signupOpen } from "../signup";
import { defaultDashboard, type DashboardOptions } from "../../src/config";

/** Unauthenticated feature flags for the SPA — mirrors the auth.ts gate: the
 * "Continue with Google" button and the Turnstile widget render only when the
 * server is configured for them. `dashboard` reports the deployment's
 * capability flags verbatim; it is UI-level only, never an authorization. */
export function publicConfigRoutes(dashboard: DashboardOptions = defaultDashboard) {
  const routes = new Hono<{ Bindings: Env }>();

  routes.get("/api/public-config", async (c) =>
    c.json({
      googleEnabled: Boolean(c.env.GOOGLE_CLIENT_ID?.trim() && c.env.GOOGLE_CLIENT_SECRET?.trim()),
      turnstileSiteKey: c.env.TURNSTILE_SITE_KEY ?? "",
      signupEnabled: await signupOpen(c.env),
      dashboard,
    }),
  );

  return routes;
}
