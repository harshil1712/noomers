import { Hono } from "hono";
import { requestId } from "hono/request-id";
import { secureHeaders } from "hono/secure-headers";
import { SPA_CSP } from "./security-headers";
import { authRateLimit } from "./middleware/rate-limit";
import { publicConfigRoutes } from "./routes/public-config";
import { handleCollect, handleCache } from "./routes/collect";
import { handleHealth, handleReady } from "./routes/health";
import { handleRealtimeRoute } from "./routes/realtime";
import { handleTrackerScript } from "./routes/scripts";
import { handleFavicon } from "./routes/favicon";
import { sitesApi } from "./routes/v1-sites";
import {
  handleAuthorizationServerFetch,
  handleAuthorizeRedirect,
  handleProtectedResourceMetadata,
} from "./oauth";
import {
  getMethodNotAllowed,
  handleEventProps,
  handleFunnel,
  handleStatsQuery,
  handleV1Realtime,
  queryMethodNotAllowed,
} from "./routes/stats-query";
import { sessionAnalyticsFactory } from "./lib/context";
import * as dashboard from "./routes/dashboard";
import type { SiteIdentityMode } from "./sites/repository";
import type { CollectionGate } from "./analytics/collect";
import type { DashboardOptions } from "../src/config";

// Security headers + SPA CSP apply only to the auth/app surface. Analytics
// endpoints (/collect, /api/v1, tracker scripts, cache, favicon,
// realtime) own their headers — tracker scripts must stay loadable
// cross-origin and collect carries its own CORS contract.
const SECURED_PREFIXES = ["/api/auth/", "/api/public-config"];

type AppOptions = {
  additionalRoutes?: Hono<{ Bindings: Env }>;
  siteIdentityMode?: SiteIdentityMode;
  collectionGate?: CollectionGate;
  dashboard?: DashboardOptions;
};

export function createApp(options: AppOptions = {}) {
  const siteIdentityMode = options.siteIdentityMode ?? "domain";
  const app = new Hono<{
    Bindings: Env;
    Variables: { siteIdentityMode: SiteIdentityMode };
  }>();

  // Trusted deployment knob only — never request input. Routed sub-apps read
  // it from the shared context as `siteIdentityMode`.
  app.use("*", async (c, next) => {
    c.set("siteIdentityMode", siteIdentityMode);
    await next();
  });

  // Request id first — the error handler and every route can read it.
  // limitLength: 0 forces generation — a client-supplied id is never trusted.
  // The header is re-applied after next() because handlers returning a raw
  // Response replace the context headers the middleware sets up front.
  app.use("*", async (c, next) => {
    await requestId({ limitLength: 0 })(c, next);
    const id = c.get("requestId");
    if (id) c.header("X-Request-Id", id);
    if (
      c.req.path.startsWith("/api/dashboard/") ||
      c.req.path.startsWith("/api/v1/") ||
      c.req.path === "/mcp" ||
      c.req.path === "/oauth/authorize" ||
      c.req.path === "/oauth/token"
    ) {
      c.header("Cache-Control", "no-store");
    }
  });
  app.use("*", async (c, next) => {
    if (!SECURED_PREFIXES.some((p) => c.req.path.startsWith(p))) return next();
    return secureHeaders({
      xFrameOptions: "DENY",
      referrerPolicy: "strict-origin-when-cross-origin",
      strictTransportSecurity: "max-age=31536000; includeSubDomains",
      permissionsPolicy: { camera: false, microphone: false, geolocation: false },
      crossOriginOpenerPolicy: false,
      crossOriginResourcePolicy: false,
    })(c, async () => {
      await next();
      c.header("Content-Security-Policy", SPA_CSP);
    });
  });

  app.onError((err, c) => {
    // Log the real failure for operators — never echo internals to clients.
    console.error(
      JSON.stringify({
        level: "error",
        requestId: c.get("requestId"),
        path: c.req.path,
        method: c.req.method,
        message: err.message,
      }),
    );
    return c.json({ error: "Something went wrong. Please try again." }, 500);
  });

  // --- Analytics collection & compat endpoints -------------------------------
  app.get("/api/health", handleHealth);
  app.get("/api/health/ready", authRateLimit, handleReady);
  app.get("/realtime/:siteId", handleRealtimeRoute);

  // The collector answers GET/POST plus the tracker CORS preflight itself;
  // other methods are a 405 inside the handler.
  app.all("/collect", (c) => handleCollect(c, options.collectionGate));

  // --- Stats API (single /api/v1 prefix) ---------------------------------------
  app.post("/api/v1/query", (c) =>
    handleStatsQuery(
      c.req.raw,
      c.env,
      sessionAnalyticsFactory(c.env, (p) => c.executionCtx.waitUntil(p)),
    ),
  );
  app.all("/api/v1/query", queryMethodNotAllowed);
  app.post("/api/v1/funnel", (c) =>
    handleFunnel(
      c.req.raw,
      c.env,
      sessionAnalyticsFactory(c.env, (p) => c.executionCtx.waitUntil(p)),
    ),
  );
  app.all("/api/v1/funnel", queryMethodNotAllowed);
  app.get("/api/v1/event-props", (c) =>
    handleEventProps(
      c.req.raw,
      c.env,
      sessionAnalyticsFactory(c.env, (p) => c.executionCtx.waitUntil(p)),
    ),
  );
  app.all("/api/v1/event-props", getMethodNotAllowed);
  app.get("/api/v1/realtime", (c) => handleV1Realtime(c.req.raw, c.env));
  app.all("/api/v1/realtime", getMethodNotAllowed);

  // --- Plausible Sites API (v1) ----------------------------------------------
  app.route("/", sitesApi);

  // --- MCP + OAuth -------------------------------------------------------------
  // Loaded on first use: the MCP library is a large part of Worker startup,
  // and every other route (including /collect) would pay for it.
  app.all("/mcp", async (c) => {
    const { handleMcp } = await import("./routes/mcp");
    return handleMcp(
      c.req.raw,
      c.env,
      c.executionCtx as ExecutionContext,
      sessionAnalyticsFactory(c.env, (p) => c.executionCtx.waitUntil(p)),
      c.get("siteIdentityMode"),
    );
  });

  // OAuth 2.0 authorization server for MCP web assistants (requires OAUTH_KV).
  app.get("/oauth/authorize", (c) => handleAuthorizeRedirect(c.req.raw, c.env));
  app.use("/oauth/token", async (c, next) => {
    if (c.req.method === "POST") return authRateLimit(c, next);
    await next();
  });
  app.on(["POST", "OPTIONS"], "/oauth/token", async (c) => {
    if (!c.env.OAUTH_KV) return c.json({ error: "not found" }, 404);
    return handleAuthorizationServerFetch(c.req.raw, c.env, c.executionCtx as ExecutionContext);
  });
  app.all("/oauth/*", (c) => c.json({ error: "not found" }, 404));

  app.on(["GET", "HEAD", "OPTIONS"], "/.well-known/oauth-authorization-server", async (c, next) => {
    if (!c.env.OAUTH_KV) return next();
    return handleAuthorizationServerFetch(c.req.raw, c.env, c.executionCtx as ExecutionContext);
  });
  app.on(
    ["GET", "HEAD", "OPTIONS"],
    "/.well-known/oauth-protected-resource/mcp",
    async (c, next) => {
      if (!c.env.OAUTH_KV) return next();
      return handleProtectedResourceMetadata(c.req.raw, c.env, c.executionCtx as ExecutionContext);
    },
  );

  // --- Tracker scripts --------------------------------------------------------
  app.get("/:script{[^/]+\\.js$}", (c) =>
    handleTrackerScript(c.req.raw, c.env, c.req.param("script")),
  );

  // --- Misc ----------------------------------------------------------------------
  app.get("/favicon", (c) => handleFavicon(c.req.raw, (p) => c.executionCtx.waitUntil(p)));
  app.options(
    "/cache",
    () =>
      new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, If-Modified-Since",
          "Access-Control-Max-Age": "86400",
        },
      }),
  );
  app.get("/cache", handleCache);

  // --- Dashboard app surface ----------------------------------------------------
  app.route("/", publicConfigRoutes(options.dashboard));

  // Better Auth handler — catches all /api/auth/* requests (sign-in, sign-up,
  // email verification, reset, OAuth callbacks).
  // Mutations are IP-rate-limited (brute-force surface).
  app.use("/api/auth/*", async (c, next) => {
    if (c.req.method === "POST") return authRateLimit(c, next);
    await next();
  });
  app.on(["GET", "POST"], "/api/auth/*", async (c) => {
    // Loaded on first use, like /mcp: collection and /api/v1 never need it.
    const { createAuth } = await import("./auth");
    const res = await createAuth(c.env).handler(c.req.raw);
    // Copy before mutation — the handler's response headers are immutable.
    return new Response(res.body, res);
  });

  // Dashboard data API — verified, unsuspended session required.
  app.route("/", dashboard.dashboardApi);

  // Core routes take precedence; extensions must run before the API and asset fallbacks.
  if (options.additionalRoutes) app.route("/", options.additionalRoutes);

  app.all("/api/*", (c) => c.json({ error: "not found" }, 404));
  // Unmatched /.well-known/* paths return JSON 404, never the SPA.
  app.all("/.well-known/*", (c) => c.json({ error: "not found" }, 404));

  // Fallback: anything worker-routed but unmatched (e.g. a /*.js slip through
  // runWorkerFirst, or a static file) goes to assets — the SPA/asset layer,
  // not a worker 404.
  app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

  return app;
}
