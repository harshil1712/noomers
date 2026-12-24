import { requireAPIKey } from "../api/auth";
import {
  listEventProps,
  getRealtime,
  OperationError,
  runFunnel,
  runStatsQuery,
  type OperationContext,
} from "../api/operations";
import type { R2SQLAPI } from "../analytics/r2-sql";

const BODY_LIMIT = 64 * 1024;

export function queryMethodNotAllowed() {
  return Response.json(
    { error: "Method Not Allowed" },
    { status: 405, headers: { Allow: "POST" } },
  );
}

export function getMethodNotAllowed() {
  return Response.json({ error: "Method Not Allowed" }, { status: 405, headers: { Allow: "GET" } });
}

function tooLarge() {
  return Response.json({ error: "Request body is too large" }, { status: 413 });
}

function context(request: Request, env: Env, ownerId: string, analytics: () => R2SQLAPI) {
  return {
    env,
    ownerId,
    analytics,
    origin: new URL(request.url).origin,
  } satisfies OperationContext;
}

function errorResponse(error: Error, logMessage: string) {
  if (error instanceof OperationError) {
    return Response.json({ error: error.message }, { status: error.status });
  }
  if (error instanceof SyntaxError) {
    return Response.json({ error: error.message || "Invalid JSON body" }, { status: 400 });
  }
  console.error(logMessage, error);
  return Response.json({ error: "Query failed" }, { status: 500 });
}

/**
 * POST /api/v1/query — the `analytics` accessor is injected so tests can
 * supply a stub R2SQLAPI without touching Basin env config.
 */
export async function handleStatsQuery(
  request: Request,
  env: Env,
  sessionAnalytics: () => R2SQLAPI,
) {
  if (request.method !== "POST") return queryMethodNotAllowed();
  const contentLength = Number(request.headers.get("Content-Length") || 0);
  if (contentLength > BODY_LIMIT) return tooLarge();
  const auth = await requireAPIKey(request, env, "stats");
  if (auth instanceof Response) return auth;
  try {
    const body = await request.text();
    if (new TextEncoder().encode(body).byteLength > BODY_LIMIT) return tooLarge();
    return Response.json(
      await runStatsQuery(context(request, env, auth.ownerId, sessionAnalytics), JSON.parse(body)),
    );
  } catch (error) {
    return errorResponse(
      error instanceof Error ? error : new Error("invalid body"),
      "Stats API query failed",
    );
  }
}

/** POST /api/v1/funnel — ordered funnel over Basin sessions. */
export async function handleFunnel(request: Request, env: Env, sessionAnalytics: () => R2SQLAPI) {
  if (request.method !== "POST") return queryMethodNotAllowed();
  const contentLength = Number(request.headers.get("Content-Length") || 0);
  if (contentLength > BODY_LIMIT) return tooLarge();
  const auth = await requireAPIKey(request, env, "stats");
  if (auth instanceof Response) return auth;
  try {
    const body = await request.text();
    if (new TextEncoder().encode(body).byteLength > BODY_LIMIT) return tooLarge();
    return Response.json(
      await runFunnel(context(request, env, auth.ownerId, sessionAnalytics), JSON.parse(body)),
    );
  } catch (error) {
    return errorResponse(
      error instanceof Error ? error : new Error("invalid body"),
      "Funnel API query failed",
    );
  }
}

/** GET /api/v1/event-props?site_id&event_name[&date_range] — property keys for an event. */
export async function handleEventProps(
  request: Request,
  env: Env,
  sessionAnalytics: () => R2SQLAPI,
) {
  if (request.method !== "GET") return getMethodNotAllowed();
  const auth = await requireAPIKey(request, env, "stats");
  if (auth instanceof Response) return auth;
  try {
    const url = new URL(request.url);
    return Response.json(
      await listEventProps(context(request, env, auth.ownerId, sessionAnalytics), {
        site_id: url.searchParams.get("site_id") || "",
        event_name: url.searchParams.get("event_name"),
        date_range: url.searchParams.get("date_range"),
      }),
    );
  } catch (error) {
    return errorResponse(
      error instanceof Error ? error : new Error("invalid body"),
      "Event props query failed",
    );
  }
}

/** GET /api/v1/realtime?site_id — realtime snapshot from the site's SiteEvents DO. */
export async function handleV1Realtime(request: Request, env: Env) {
  if (request.method !== "GET") return getMethodNotAllowed();
  const auth = await requireAPIKey(request, env, "stats");
  if (auth instanceof Response) return auth;
  try {
    const url = new URL(request.url);
    const ctx: OperationContext = {
      env,
      ownerId: auth.ownerId,
      origin: url.origin,
    };
    return Response.json(await getRealtime(ctx, url.searchParams.get("site_id") || ""));
  } catch (error) {
    return errorResponse(
      error instanceof Error ? error : new Error("invalid body"),
      "Realtime query failed",
    );
  }
}
