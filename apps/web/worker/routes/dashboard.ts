import { z } from "zod";
import { Hono } from "hono";
import { authorizeDashboard, getSessionUser, type SessionUser } from "../authz";
import { sessionAnalyticsFactory } from "../lib/context";
import { getFiltersFromSearchParams, paramsFromUrl } from "../lib/utils";
import {
  funnelSteps,
  getTimeBuckets,
  parseDateRange,
  PROP_KEY_RE,
  resolveTimeDimension,
  StatsAPIError,
  stepList,
} from "../analytics/stats-api";
import type {
  R2SQLAPI,
  R2StatsFilter,
  SessionDimension,
  SessionMetricsRow,
} from "../analytics/r2-sql";
import { normalizeFilters } from "../analytics/r2-sql";
import { AI_ASSISTANT_NAMES } from "../analytics/ai-assistants";
import { SitesRepository, type SiteIdentityMode } from "../sites/repository";
import { hasCollectionFilters } from "../../src/lib/collection-filters";
import { GoalsRepository } from "../goals/repository";
import { createDashboardSite, updateDashboardSite, deleteDashboardSite } from "./dashboard-sites";
import { readJsonBody } from "../lib/json-body";
import { MAX_SAVED_FUNNELS_PER_SITE, SavedFunnelsRepository } from "../saved-funnels/repository";
import { listApiKeys, createApiKey, revokeApiKey } from "./dashboard-api-keys";
import { listConnectedApps, oauthDecision, oauthRequest, revokeConnectedApp } from "../oauth";

const PAGE_SIZE = 10;

/** [dimension, visitors, secondary metric] tuples. */
export type CountRow =
  | [string | [string, string], number, number]
  | [string | [string, string], number];

export type Analytics = () => R2SQLAPI;

export type Ctx = {
  env: Env;
  sessionAnalytics: Analytics;
  user: SessionUser;
  siteIdentityMode?: SiteIdentityMode;
};

async function resolveSiteContext(
  c: Ctx,
  site: string,
): Promise<{ domain: string; timezone: string; siteKey: string; createdAt: number } | Response> {
  const auth = authorizeDashboard(c.user);
  if (!auth.ok) return Response.json({ error: auth.message }, { status: auth.status });
  let record;
  try {
    record = await new SitesRepository(c.env.DB).get(site, auth.user.id);
  } catch {
    return Response.json({ error: "Site registry unavailable" }, { status: 503 });
  }
  if (!record) {
    return Response.json({ error: "Site not found" }, { status: 404 });
  }
  return {
    domain: record.domain,
    timezone: record.timezone || "Etc/UTC",
    siteKey: record.siteKey,
    createdAt: record.createdAt,
  };
}

function dateRange(interval: string, tz: string): { startDate: Date; endDate: Date } | null {
  try {
    const { start, end } = parseDateRange(interval, tz);
    // Stable bounds let repeat dashboard queries reuse the Basin result cache.
    const cutoff = new Date(end);
    cutoff.setUTCSeconds(0, 0);
    if (interval === "24h") start.setUTCSeconds(0, 0);
    // During the first minute of a calendar period, keep the range nonempty.
    return { startDate: start, endDate: cutoff > start ? cutoff : end };
  } catch (e) {
    if (e instanceof StatsAPIError) return null;
    throw e;
  }
}

function searchParams(request: Request): URLSearchParams {
  return new URL(request.url).searchParams;
}

/** Shared body for the breakdown cards. */
async function breakdown(
  c: Ctx,
  request: Request,
  dimension: SessionDimension,
  metric: "visitors" | "visits" | "views" | "events",
  transform?: (rows: CountRow[]) => CountRow[],
  extraParams?: Record<string, string>,
  extraFilters?: R2StatsFilter[],
) {
  const { interval = "7d", site, page = 1 } = paramsFromUrl(request.url);
  const url = new URL(request.url);
  if (extraParams) {
    for (const [k, v] of Object.entries(extraParams)) url.searchParams.set(k, v);
  }
  const siteCtx = await resolveSiteContext(c, site);
  if (siteCtx instanceof Response) return siteCtx;
  const { timezone: tz, siteKey } = siteCtx;
  const urlFilters = getFiltersFromSearchParams(url.searchParams);
  const filters = extraFilters ? [...normalizeFilters(urlFilters), ...extraFilters] : urlFilters;
  const range = dateRange(interval, tz);
  if (!range) return Response.json({ error: "Unsupported interval" }, { status: 400 });
  const { startDate, endDate } = range;
  const analytics = c.sessionAnalytics();

  const isVisit = dimension.startsWith("visit:");
  const options = {
    orderBy: [
      {
        field: metric === "views" ? ("pageviews" as const) : metric,
        direction: "desc" as const,
      },
    ],
    pagination: { limit: PAGE_SIZE + 1, offset: (Number(page) - 1) * PAGE_SIZE },
  };

  const rows = isVisit
    ? (
        await analytics.getSessionBreakdown(
          siteKey,
          startDate,
          endDate,
          filters,
          dimension,
          undefined,
          options,
        )
      ).rows
    : (
        await analytics.getBasicMetrics(
          siteKey,
          startDate,
          endDate,
          filters,
          dimension,
          undefined,
          options,
        )
      ).rows.map((row): SessionMetricsRow => ({
        ...row,
        dimension: row.dimension ?? "",
        visits: 0,
        bounces: 0,
        averageVisitDuration: null,
      }));

  const countRows = rows
    .slice(0, PAGE_SIZE)
    .map((row): CountRow =>
      metric === "events"
        ? [row.dimension, row.events]
        : [row.dimension, row.visitors, metric === "visits" ? row.visits : row.views],
    );
  return Response.json({
    countsByProperty: transform ? transform(countRows) : countRows,
    page: Number(page),
    hasNextPage: rows.length > PAGE_SIZE,
  });
}

const regionNames = new Intl.DisplayNames(["en"], { type: "region" });
function toCountryRows(rows: CountRow[]): CountRow[] {
  return rows.map((row) => {
    const code = Array.isArray(row[0]) ? row[0][0] : row[0];
    let name = "(unknown)";
    try {
      name = regionNames.of(code) || "(unknown)";
    } catch {
      // keep "(unknown)"
    }
    return [[code, name], ...row.slice(1)] as CountRow;
  });
}

/** GET /api/dashboard/sites — registered site domains (+ timezone details). */
export async function listSites(c: Ctx) {
  const { sites } = await new SitesRepository(c.env.DB).list({
    ownerId: c.user.id,
    limit: 100,
  });
  return Response.json({
    sites: sites.map(({ domain }) => domain),
    details: sites.map(({ domain, timezone, trackerId, collectionFilters }) => {
      const filtered = hasCollectionFilters(collectionFilters);
      const tracked = c.siteIdentityMode === "tracker_id";
      if (filtered && tracked) {
        return { domain, timezone, collectionFilters, snippetSiteId: trackerId };
      }
      if (filtered) return { domain, timezone, collectionFilters };
      if (tracked) return { domain, timezone, snippetSiteId: trackerId };
      return { domain, timezone };
    }),
  });
}

/** GET /api/dashboard/stats */
export async function stats(c: Ctx, request: Request) {
  const { interval, site } = paramsFromUrl(request.url);
  const siteCtx = await resolveSiteContext(c, site);
  if (siteCtx instanceof Response) return siteCtx;
  const { timezone: tz, siteKey, createdAt } = siteCtx;
  const filters = getFiltersFromSearchParams(searchParams(request));
  const range = dateRange(interval, tz);
  if (!range) return Response.json({ error: "Unsupported interval" }, { status: 400 });
  const { startDate, endDate } = range;
  const analytics = c.sessionAnalytics();
  const toStatsMetrics = (m: Awaited<ReturnType<typeof analytics.getSessionMetrics>>) => ({
    views: m.views,
    visitors: m.visitors,
    visits: m.visits,
    bounceRate: m.visits > 0 ? m.bounces / m.visits : undefined,
    averageVisitDuration: m.averageVisitDuration,
    hasSufficientBounceData: true,
  });
  const span = endDate.getTime() - startDate.getTime();
  const prevStart = new Date(startDate.getTime() - span);
  // A site younger than its previous window has nothing to compare against;
  // imported history can still predate the site row.
  const comparable = createdAt <= prevStart.getTime() || Boolean(c.env.R2_SQL_IMPORT_TABLE);
  const [m, prev] = await Promise.all([
    analytics.getSessionMetrics(siteKey, startDate, endDate, filters),
    comparable ? analytics.getSessionMetrics(siteKey, prevStart, startDate, filters) : undefined,
  ]);
  return Response.json({
    ...toStatsMetrics(m),
    previous: prev && toStatsMetrics(prev),
    awaitingFirstVisit:
      Object.keys(filters).length === 0 && m.visits === 0 && createdAt >= startDate.getTime(),
  });
}

/** GET /api/dashboard/timeseries */
export async function timeseries(c: Ctx, request: Request) {
  const { interval, site } = paramsFromUrl(request.url);
  const siteCtx = await resolveSiteContext(c, site);
  if (siteCtx instanceof Response) return siteCtx;
  const { timezone: tz, siteKey } = siteCtx;
  const filters = getFiltersFromSearchParams(searchParams(request));
  const range = dateRange(interval, tz);
  if (!range) return Response.json({ error: "Unsupported interval" }, { status: 400 });
  const { startDate, endDate } = range;
  const dimension = resolveTimeDimension("time", startDate, endDate);
  const buckets = getTimeBuckets(dimension, startDate, endDate, tz);
  const { rows } = await c
    .sessionAnalytics()
    .getSessionBreakdown(siteKey, startDate, endDate, filters, dimension, buckets);
  const byLabel = new Map(rows.map((row) => [row.dimension, row]));
  return Response.json({
    chartData: buckets.map((bucket) => {
      const row = byLabel.get(bucket.label);
      return {
        date: bucket.start.toISOString(),
        views: row?.views ?? 0,
        visitors: row?.visitors ?? 0,
        bounceRate: Math.floor((row && row.visits > 0 ? row.bounces / row.visits : 0) * 100),
      };
    }),
  });
}

/** GET /api/dashboard/goals */
export async function goals(c: Ctx, request: Request) {
  const { interval, site } = paramsFromUrl(request.url);
  const siteCtx = await resolveSiteContext(c, site);
  if (siteCtx instanceof Response) return siteCtx;
  const { timezone: tz, siteKey } = siteCtx;
  const filters = getFiltersFromSearchParams(searchParams(request));
  const range = dateRange(interval, tz);
  if (!range) return Response.json({ error: "Unsupported interval" }, { status: 400 });
  const { startDate, endDate } = range;
  const repository = new GoalsRepository(c.env.DB, c.user.id);
  const goalList = await repository.list(siteCtx.domain);
  const analytics = c.sessionAnalytics();
  const result = await analytics.getGoalBreakdown(siteKey, startDate, endDate, filters, goalList);
  return Response.json({
    goals: goalList.map((goal, index) => ({
      ...goal,
      conversions: result.goals[index]?.uniques ?? 0,
      totalConversions: result.goals[index]?.total ?? 0,
      currency: goal.currency,
      totalRevenue: result.goals[index]?.revenue?.total ?? null,
      averageRevenue: (() => {
        const rev = result.goals[index]?.revenue;
        return rev && rev.count > 0 ? rev.total / rev.count : null;
      })(),
      conversionRate:
        result.visitors > 0 ? (result.goals[index].uniques / result.visitors) * 100 : 0,
    })),
  });
}

/** POST /api/dashboard/goals — create/delete a goal. */
const goalMutation = z.discriminatedUnion("intent", [
  z
    .object({
      intent: z.literal("create"),
      site: z.string().min(1),
      type: z.enum(["event", "pageview"]),
      value: z.string().min(1),
      currency: z.string().optional(),
    })
    .strict(),
  z
    .object({
      intent: z.literal("delete"),
      site: z.string().min(1),
      id: z.string().min(1),
    })
    .strict(),
]);

function badRequest(message: string) {
  return Response.json({ error: message }, { status: 400 });
}

export async function mutateGoal(c: Ctx, request: Request) {
  const body = await readJsonBody(request, goalMutation);
  if (body instanceof Response) return body;
  const siteCtx = await resolveSiteContext(c, body.site);
  if (siteCtx instanceof Response) return siteCtx;
  const repository = new GoalsRepository(c.env.DB, c.user.id);
  if (body.intent === "create") {
    const value = body.value.trim();
    const name = body.type === "event" ? value : `Visit ${value}`.slice(0, 80);
    const existing = await repository.list(siteCtx.domain);
    if (
      existing.some(
        (goal) =>
          goal.type === body.type &&
          goal.value === value &&
          Object.keys(goal.customProps).length === 0,
      )
    ) {
      return badRequest("That goal already exists.");
    }
    try {
      const goal = await repository.create({
        siteId: siteCtx.domain,
        name,
        type: body.type,
        value,
        currency: body.currency,
      });
      if (!goal) return Response.json({ error: "Site not found" }, { status: 404 });
    } catch (error) {
      return badRequest(error instanceof Error ? error.message : "Invalid request");
    }
  } else {
    const deleted = await repository.delete(siteCtx.domain, body.id);
    if (!deleted) return Response.json({ error: "Goal not found" }, { status: 404 });
  }
  return Response.json({ ok: true });
}

/** GET /api/dashboard/props?event=<name>&key=<prop> */
export async function props(c: Ctx, request: Request) {
  const u = searchParams(request);
  const eventName = u.get("event") || "";
  const key = u.get("key") || "";
  if (!eventName || !PROP_KEY_RE.test(key)) {
    return Response.json({ error: "event and key are required" }, { status: 400 });
  }
  return breakdown(c, request, `event:props:${key}` as SessionDimension, "events", undefined, {
    name: eventName,
  });
}

/** GET /api/dashboard/prop-keys?event=<name> — custom property keys sent with an event. */
export async function propKeys(c: Ctx, request: Request) {
  const { interval = "7d", site } = paramsFromUrl(request.url);
  const event = searchParams(request).get("event")?.trim() ?? "";
  if (!event) return Response.json({ error: "event is required" }, { status: 400 });
  const siteCtx = await resolveSiteContext(c, site);
  if (siteCtx instanceof Response) return siteCtx;
  const range = dateRange(interval, siteCtx.timezone);
  if (!range) return Response.json({ error: "Unsupported interval" }, { status: 400 });
  const keys = await c
    .sessionAnalytics()
    .getEventPropertyKeys(siteCtx.siteKey, range.startDate, range.endDate, {
      ...getFiltersFromSearchParams(searchParams(request)),
      name: event,
    });
  return Response.json({ keys: keys.filter((key) => PROP_KEY_RE.test(key)) });
}

/** GET /api/dashboard/funnel?steps=["/","signup"] */
export async function funnel(c: Ctx, request: Request) {
  const { interval = "7d", site, steps: rawSteps = "" } = paramsFromUrl(request.url);
  let steps: string[];
  try {
    steps = funnelSteps.parse(JSON.parse(rawSteps));
  } catch {
    return Response.json(
      { error: "steps must be 2 to 8 different pages or events" },
      { status: 400 },
    );
  }
  const siteCtx = await resolveSiteContext(c, site);
  if (siteCtx instanceof Response) return siteCtx;
  const range = dateRange(interval, siteCtx.timezone);
  if (!range) return Response.json({ error: "Unsupported interval" }, { status: 400 });
  const results = await c.sessionAnalytics().getFunnel(
    siteCtx.siteKey,
    range.startDate,
    range.endDate,
    getFiltersFromSearchParams(searchParams(request)),
    steps.map((value) => ({ type: value.startsWith("/") ? "pageview" : "event", value })),
  );
  return Response.json({ steps: results.map((visitors, i) => ({ step: steps[i], visitors })) });
}

/** GET /api/dashboard/funnels?site= — saved funnels for the site. */
export async function savedFunnelList(c: Ctx, request: Request) {
  const { site } = paramsFromUrl(request.url);
  const siteCtx = await resolveSiteContext(c, site);
  if (siteCtx instanceof Response) return siteCtx;
  const funnels = await new SavedFunnelsRepository(c.env.DB).list(siteCtx.siteKey);
  return Response.json({ funnels });
}

/** POST /api/dashboard/funnels — save/delete a named funnel. */
const savedFunnelMutation = z.discriminatedUnion("intent", [
  z
    .object({
      intent: z.literal("create"),
      site: z.string().min(1),
      name: z.string().trim().min(1).max(80, "Funnel names can be at most 80 characters."),
      steps: stepList(256),
    })
    .strict(),
  z
    .object({
      intent: z.literal("delete"),
      site: z.string().min(1),
      name: z.string().trim().min(1),
    })
    .strict(),
]);

export async function mutateSavedFunnel(c: Ctx, request: Request) {
  const body = await readJsonBody(request, savedFunnelMutation);
  if (body instanceof Response) return body;
  const siteCtx = await resolveSiteContext(c, body.site);
  if (siteCtx instanceof Response) return siteCtx;
  const repository = new SavedFunnelsRepository(c.env.DB);
  if (body.intent === "create") {
    const result = await repository.create(siteCtx.siteKey, body.name, body.steps);
    if (result === "duplicate") return badRequest("You already have a funnel with that name.");
    if (result === "limit") {
      return badRequest(`A site can have at most ${MAX_SAVED_FUNNELS_PER_SITE} saved funnels.`);
    }
  } else {
    const deleted = await repository.delete(siteCtx.siteKey, body.name);
    if (!deleted) return Response.json({ error: "Funnel not found" }, { status: 404 });
  }
  return Response.json({ ok: true });
}

/** Card endpoints — URL segment → breakdown dimension/metric/transform. */
interface BreakdownCard {
  dimension: SessionDimension;
  metric: "visitors" | "visits" | "views" | "events";
  map?: (rows: CountRow[]) => CountRow[];
  extraFilters?: R2StatsFilter[];
}
const BREAKDOWNS = {
  paths: { dimension: "event:page", metric: "views" },
  "entry-pages": { dimension: "visit:entry_page", metric: "visits" },
  "exit-pages": { dimension: "visit:exit_page", metric: "visits" },
  referrer: { dimension: "visit:referrer", metric: "visits" },
  "ai-assistants": {
    dimension: "visit:source",
    metric: "visits",
    extraFilters: [{ field: "source", operator: "is", values: AI_ASSISTANT_NAMES }],
  },
  events: {
    dimension: "event:name",
    metric: "events",
    map: (rows) => rows.filter((row) => row[0] !== "pageview" && row[0] !== "engagement"),
  },
  browser: { dimension: "visit:browser", metric: "visits" },
  browserversion: { dimension: "visit:browser_version", metric: "visits" },
  country: { dimension: "visit:country", metric: "visits", map: toCountryRows },
  device: { dimension: "visit:device_type", metric: "visits" },
  "utm-source": { dimension: "visit:utm_source", metric: "visits" },
  "utm-medium": { dimension: "visit:utm_medium", metric: "visits" },
  "utm-campaign": { dimension: "visit:utm_campaign", metric: "visits" },
  "utm-term": { dimension: "visit:utm_term", metric: "visits" },
  "utm-content": { dimension: "visit:utm_content", metric: "visits" },
} satisfies Record<string, BreakdownCard>;

export function cardBreakdown(c: Ctx, r: Request, card: string) {
  if (!Object.hasOwn(BREAKDOWNS, card)) {
    return Response.json({ error: "Not found" }, { status: 404 });
  }
  const b: BreakdownCard = BREAKDOWNS[card as keyof typeof BREAKDOWNS];
  return breakdown(c, r, b.dimension, b.metric, b.map, undefined, b.extraFilters);
}

/**
 * `/api/dashboard/*` sub-router — verified-session gate first, then the
 * per-card handlers with a shared Ctx (env + analytics seam).
 */
export const dashboardApi = new Hono<{
  Bindings: Env;
  Variables: { ctx: Ctx; siteIdentityMode: SiteIdentityMode };
}>()
  .use("/api/dashboard/*", async (c, next) => {
    const user = await getSessionUser(c.req.raw, c.env);
    const auth = authorizeDashboard(user);
    if (!auth.ok) return c.json({ error: auth.message }, auth.status);
    c.set("ctx", {
      env: c.env,
      sessionAnalytics: sessionAnalyticsFactory(c.env, (p) => c.executionCtx.waitUntil(p)),
      user: auth.user,
      siteIdentityMode: c.get("siteIdentityMode") ?? "domain",
    });
    await next();
  })
  .get("/api/dashboard/sites", (c) => listSites(c.get("ctx")))
  .post("/api/dashboard/sites", (c) => createDashboardSite(c.get("ctx"), c.req.raw))
  .patch("/api/dashboard/sites/:domain", (c) =>
    updateDashboardSite(c.get("ctx"), c.req.raw, c.req.param("domain")),
  )
  .delete("/api/dashboard/sites/:domain", (c) =>
    deleteDashboardSite(c.get("ctx"), c.req.param("domain")),
  )
  .get("/api/dashboard/stats", (c) => stats(c.get("ctx"), c.req.raw))
  .get("/api/dashboard/timeseries", (c) => timeseries(c.get("ctx"), c.req.raw))
  .get("/api/dashboard/goals", (c) => goals(c.get("ctx"), c.req.raw))
  .post("/api/dashboard/goals", (c) => mutateGoal(c.get("ctx"), c.req.raw))
  .get("/api/dashboard/props", (c) => props(c.get("ctx"), c.req.raw))
  .get("/api/dashboard/prop-keys", (c) => propKeys(c.get("ctx"), c.req.raw))
  .get("/api/dashboard/funnel", (c) => funnel(c.get("ctx"), c.req.raw))
  .get("/api/dashboard/funnels", (c) => savedFunnelList(c.get("ctx"), c.req.raw))
  .post("/api/dashboard/funnels", (c) => mutateSavedFunnel(c.get("ctx"), c.req.raw))
  .get("/api/dashboard/api-keys", (c) => listApiKeys(c.get("ctx")))
  .post("/api/dashboard/api-keys", (c) => createApiKey(c.get("ctx"), c.req.raw))
  .delete("/api/dashboard/api-keys/:id", (c) => revokeApiKey(c.get("ctx"), c.req.param("id")))
  // MCP web-assistant OAuth consent + connected-app management.
  .get("/api/dashboard/oauth/request", (c) => oauthRequest(c.get("ctx"), c.req.raw))
  .post("/api/dashboard/oauth/decision", (c) => oauthDecision(c.get("ctx"), c.req.raw))
  .get("/api/dashboard/connected-apps", (c) => listConnectedApps(c.get("ctx")))
  .delete("/api/dashboard/connected-apps/:id", (c) =>
    revokeConnectedApp(c.get("ctx"), c.req.param("id")),
  )
  // Single dynamic card route — after the explicit routes above.
  .get("/api/dashboard/:card", (c) => cardBreakdown(c.get("ctx"), c.req.raw, c.req.param("card")));
