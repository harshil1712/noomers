import {
  collectRequestHandler,
  handleCacheHeaders,
  type CollectionGate,
} from "../analytics/collect";
import type { SiteIdentityMode } from "../sites/repository";
import type { Context } from "hono";

export type CacheLoaderBody = {
  ht: number;
};

/**
 * Request-level collector entry — usable outside Hono and readable cross-origin.
 * A client disconnect must not cancel ingest: the whole handler is registered
 * with waitUntil synchronously on entry — the inner awaits happen after registration.
 */
export function handleCollectRequest(
  request: Request,
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
  {
    siteIdentityMode,
    collectionGate,
  }: { siteIdentityMode: SiteIdentityMode; collectionGate?: CollectionGate },
) {
  const response = collectRequestHandler(
    request,
    env,
    request.cf as Record<string, string>,
    siteIdentityMode,
    collectionGate,
  ).then((response) => {
    response.headers.set("Access-Control-Allow-Origin", "*");
    return response;
  });
  ctx.waitUntil(response.catch(() => {}));
  return response;
}

/** Native tracker endpoint — own CORS/status behavior lives in collect.ts. */
export function handleCollect(
  c: Context<{ Bindings: Env; Variables: { siteIdentityMode: SiteIdentityMode } }>,
  collectionGate?: CollectionGate,
) {
  return handleCollectRequest(c.req.raw, c.env, c.executionCtx, {
    siteIdentityMode: c.get("siteIdentityMode"),
    collectionGate,
  });
}

/**
 * /cache — evaluates If-Modified-Since to report hits within the current
 * session, based on the cookieless tracking logic.
 */
export function handleCache(c: Context<{ Bindings: Env }>) {
  const ifModifiedSince = c.req.header("if-modified-since") ?? null;
  const { hits, nextLastModifiedDate } = handleCacheHeaders(ifModifiedSince);
  const payload = { ht: hits } satisfies CacheLoaderBody;
  return new Response(JSON.stringify(payload), {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Content-Type": "application/json",
      "Last-Modified": nextLastModifiedDate.toUTCString(),
      Expires: "Mon, 01 Jan 1990 00:00:00 GMT",
      "Cache-Control": "no-cache",
      Pragma: "no-cache",
      Tk: "N", // not tracking
    },
  });
}
