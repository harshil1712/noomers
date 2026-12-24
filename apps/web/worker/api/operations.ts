import { z } from "zod";
import {
  SitesRepository,
  siteResponse,
  type Site,
  type SiteIdentityMode,
  type TrackerScriptConfiguration,
} from "../sites/repository";
import { validateTeamId } from "../sites/team";
import { GoalsRepository, type Goal, type GoalType } from "../goals/repository";
import { SavedFunnelsRepository } from "../saved-funnels/repository";
import { trackerSnippet } from "../../src/lib/tracker-snippet";
import { BasinNotConfiguredError } from "../lib/context";
import {
  echoValue,
  executeStatsQuery,
  funnelSteps,
  parseDateRange,
  parseStatsFilters,
  PROP_KEY_RE,
  StatsAPIError,
  toR2Filters,
} from "../analytics/stats-api";
import type { R2SQLAPI } from "../analytics/r2-sql";

export interface OperationContext {
  env: Env;
  ownerId: string;
  analytics?: () => R2SQLAPI;
  siteIdentityMode?: SiteIdentityMode;
  origin: string;
}

export class OperationError extends Error {
  constructor(
    public readonly status: 400 | 404 | 409 | 503,
    message: string,
  ) {
    super(message);
    this.name = "OperationError";
  }
}

function snippet(ctx: OperationContext, site: Site): string {
  return trackerSnippet(
    ctx.siteIdentityMode === "tracker_id" ? site.trackerId : site.domain,
    ctx.origin,
  );
}

function resolveAnalytics(ctx: OperationContext): R2SQLAPI {
  let sessions: R2SQLAPI | undefined;
  try {
    sessions = ctx.analytics?.();
  } catch (error) {
    if (error instanceof BasinNotConfiguredError) {
      throw new OperationError(503, "Basin SQL is not configured");
    }
    throw error;
  }
  if (!sessions) throw new OperationError(503, "Basin SQL is not configured");
  return sessions;
}

async function requireSite(ctx: OperationContext, siteId: string): Promise<Site> {
  const site = siteId ? await new SitesRepository(ctx.env.DB).get(siteId, ctx.ownerId) : null;
  if (!site) throw new OperationError(404, "Site not found");
  return site;
}

export async function listSites(
  ctx: OperationContext,
  input: {
    team_id?: string | null;
    after?: string | null;
    before?: string | null;
    limit?: number;
  } = {},
) {
  try {
    validateTeamId(input.team_id ?? null);
    const result = await new SitesRepository(ctx.env.DB).list({
      ownerId: ctx.ownerId,
      after: input.after || undefined,
      before: input.before || undefined,
      limit: input.limit,
    });
    return {
      sites: result.sites.map(({ domain, timezone }) => ({ domain, timezone })),
      meta: {
        after: result.after,
        before: result.before,
        limit: result.limit,
      },
    };
  } catch (error) {
    if (error instanceof OperationError) throw error;
    throw new OperationError(400, error instanceof Error ? error.message : "Invalid request");
  }
}

export async function createSite(
  ctx: OperationContext,
  input: {
    domain?: string;
    timezone?: string;
    team_id?: string;
    tracker_script_configuration?: Partial<TrackerScriptConfiguration>;
  },
) {
  try {
    validateTeamId(input.team_id);
    const site = await new SitesRepository(ctx.env.DB, ctx.siteIdentityMode ?? "domain").create({
      domain: input.domain || "",
      ownerId: ctx.ownerId,
      timezone: input.timezone,
      trackerScriptConfiguration: input.tracker_script_configuration,
    });
    return { ...siteResponse(site), tracker_snippet: snippet(ctx, site) };
  } catch (error) {
    if (error instanceof OperationError) throw error;
    throw new OperationError(400, error instanceof Error ? error.message : "Invalid request");
  }
}

export async function getSite(ctx: OperationContext, siteId: string) {
  const site = await new SitesRepository(ctx.env.DB).get(siteId, ctx.ownerId);
  if (!site) throw new OperationError(404, "Site not found");
  return { ...siteResponse(site), tracker_snippet: snippet(ctx, site) };
}

export function goalResponse(goal: Goal) {
  const isEvent = goal.type === "event";
  return {
    id: goal.id,
    goal_type: isEvent ? ("event" as const) : ("page" as const),
    display_name: goal.name,
    event_name: isEvent ? goal.value : null,
    page_path: isEvent ? null : goal.value,
    custom_props: goal.customProps,
    currency: goal.currency,
  };
}

export async function listGoals(
  ctx: OperationContext,
  input: {
    site_id: string;
    after?: string | null;
    before?: string | null;
    limit?: number;
  },
) {
  const site = await requireSite(ctx, input.site_id || "");
  const limit = input.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new OperationError(400, "limit must be between 1 and 100.");
  }
  const goals = await new GoalsRepository(ctx.env.DB, ctx.ownerId).list(site.domain);
  const { after, before } = input;
  if (after && before) {
    throw new OperationError(400, "Use either after or before, not both.");
  }
  let start = after ? goals.findIndex((goal) => goal.id === after) + 1 : 0;
  if (before) {
    const index = goals.findIndex((goal) => goal.id === before);
    start = Math.max(0, (index < 0 ? goals.length : index) - limit);
  }
  const page = goals.slice(start, start + limit);
  return {
    goals: page.map(goalResponse),
    meta: {
      after: start + page.length < goals.length ? page.at(-1)?.id || null : null,
      before: start > 0 ? page[0]?.id || null : null,
      limit,
    },
  };
}

export async function createGoal(
  ctx: OperationContext,
  input: {
    site_id?: string;
    goal_type?: string;
    event_name?: string;
    page_path?: string;
    display_name?: string;
    custom_props?: Record<string, string>;
    currency?: unknown;
  },
) {
  const site = await requireSite(ctx, input.site_id || "");
  const canonicalSiteId = site.domain;
  const type: GoalType = input.goal_type === "page" ? "pageview" : "event";
  if (input.goal_type !== "event" && input.goal_type !== "page") {
    throw new OperationError(400, "goal_type must be event or page.");
  }
  const value = type === "event" ? input.event_name : input.page_path;
  if (!value) {
    throw new OperationError(
      400,
      type === "event" ? "event_name is required." : "page_path is required.",
    );
  }
  let requestedCurrency: string | undefined;
  if (type === "event" && input.currency != null) {
    const parsed = z.string().safeParse(input.currency);
    const currency = parsed.success ? parsed.data.toUpperCase() : "";
    if (!Intl.supportedValuesOf("currency").includes(currency)) {
      throw new OperationError(400, "Invalid goal currency.");
    }
    requestedCurrency = currency;
  }
  const repository = new GoalsRepository(ctx.env.DB, ctx.ownerId);
  const customProps = input.custom_props || {};
  const existing = (await repository.list(canonicalSiteId)).find(
    (goal) =>
      goal.type === type &&
      goal.value === value.trim() &&
      JSON.stringify(goal.customProps) ===
        JSON.stringify(
          Object.fromEntries(Object.entries(customProps).sort(([a], [b]) => a.localeCompare(b))),
        ),
  );
  if (existing) {
    if (
      type === "event" &&
      requestedCurrency !== undefined &&
      existing.currency !== requestedCurrency
    ) {
      throw new OperationError(
        409,
        existing.currency
          ? `Goal already exists with currency ${existing.currency}. Delete the goal and create it again to change its currency.`
          : "Goal already exists with no currency. Delete the goal and create it again to change its currency.",
      );
    }
    return { domain: canonicalSiteId, ...goalResponse(existing) };
  }
  let goal;
  try {
    goal = await repository.create({
      siteId: canonicalSiteId,
      type,
      value,
      name:
        input.display_name?.trim() || (type === "event" ? value.trim() : `Visit ${value.trim()}`),
      customProps,
      currency: requestedCurrency,
    });
  } catch (error) {
    throw new OperationError(400, error instanceof Error ? error.message : "Invalid request");
  }
  if (!goal) throw new OperationError(404, "Site not found");
  return { domain: canonicalSiteId, ...goalResponse(goal) };
}

export interface StatsQueryInput {
  site_id?: unknown;
  metrics?: readonly string[];
  date_range?: string | readonly string[];
  dimensions?: readonly string[];
  filters?: readonly (readonly [string, string, readonly string[]])[];
  order_by?: readonly (readonly [string, string])[];
  include?: { imports?: boolean; time_labels?: boolean; total_rows?: boolean };
  pagination?: { limit?: number; offset?: number };
}

export async function runStatsQuery(ctx: OperationContext, input: StatsQueryInput) {
  if (input === null || Array.isArray(input) || !(input instanceof Object)) {
    throw new OperationError(400, "Request body must be an object");
  }
  const parsedId = z.string().min(1).safeParse(input.site_id);
  if (!parsedId.success) {
    throw new OperationError(400, "site_id is required");
  }
  const site = await new SitesRepository(ctx.env.DB).get(parsedId.data, ctx.ownerId);
  if (!site) throw new OperationError(404, "Site not found");
  let sessions: R2SQLAPI | undefined;
  let basinMissing = false;
  try {
    sessions = ctx.analytics?.();
  } catch (error) {
    if (error instanceof BasinNotConfiguredError) {
      basinMissing = true;
    } else {
      throw error;
    }
  }
  const goals = await new GoalsRepository(ctx.env.DB, ctx.ownerId).list(site.domain);
  try {
    return await executeStatsQuery(
      sessions,
      { ...input, site_id: site.domain },
      site.timezone,
      goals,
      site.siteKey,
    );
  } catch (error) {
    if (error instanceof StatsAPIError) {
      if (basinMissing && error.message === "Basin SQL is not configured") {
        throw new OperationError(503, error.message);
      }
      throw new OperationError(400, error.message);
    }
    throw error;
  }
}

const FUNNEL_KEYS = ["site_id", "steps", "date_range", "filters"] as const;

export interface FunnelInput {
  site_id?: unknown;
  steps?: unknown;
  date_range?: unknown;
  filters?: unknown;
}

export async function runFunnel(ctx: OperationContext, input: FunnelInput) {
  if (input === null || Array.isArray(input) || !(input instanceof Object)) {
    throw new OperationError(400, "Request body must be an object");
  }
  const unknownKey = Object.keys(input).find(
    (key) => !(FUNNEL_KEYS as readonly string[]).includes(key),
  );
  if (unknownKey !== undefined) {
    throw new OperationError(
      400,
      `Unknown key "${echoValue(unknownKey)}". Allowed: ${FUNNEL_KEYS.join(", ")}`,
    );
  }
  const parsedId = z.string().min(1).safeParse(input.site_id);
  if (!parsedId.success) {
    throw new OperationError(400, "site_id is required");
  }
  const site = await new SitesRepository(ctx.env.DB).get(parsedId.data, ctx.ownerId);
  if (!site) throw new OperationError(404, "Site not found");
  const parsed = funnelSteps.safeParse(input.steps);
  if (!parsed.success) {
    throw new OperationError(400, "steps must be 2 to 8 different pages or events");
  }
  const steps = parsed.data;
  let range;
  let filters;
  try {
    range = parseDateRange(input.date_range, site.timezone);
    filters = toR2Filters(parseStatsFilters(input.filters ?? [], { allowGoal: false }));
  } catch (error) {
    if (error instanceof StatsAPIError) throw new OperationError(400, error.message);
    throw error;
  }
  const sessions = resolveAnalytics(ctx);
  const results = await sessions.getFunnel(
    site.siteKey,
    range.start,
    range.end,
    filters,
    steps.map((value) => ({
      type: value.startsWith("/") ? ("pageview" as const) : ("event" as const),
      value,
    })),
  );
  return {
    site_id: site.domain,
    date_range: range.normalized,
    steps: results.map((visitors, i) => ({ step: steps[i], visitors })),
  };
}

export async function listEventProps(
  ctx: OperationContext,
  input: { site_id: string; event_name?: string | null; date_range?: string | null },
) {
  const site = await requireSite(ctx, input.site_id || "");
  const eventName = (input.event_name ?? "").trim();
  if (!eventName) throw new OperationError(400, "event_name is required");
  let range;
  try {
    range = parseDateRange(input.date_range || "7d", site.timezone);
  } catch (error) {
    if (error instanceof StatsAPIError) throw new OperationError(400, error.message);
    throw error;
  }
  const sessions = resolveAnalytics(ctx);
  const keys = await sessions.getEventPropertyKeys(site.siteKey, range.start, range.end, {
    name: eventName,
  });
  return { properties: keys.filter((key) => PROP_KEY_RE.test(key)) };
}

export async function getRealtime(ctx: OperationContext, siteId: string) {
  const site = await requireSite(ctx, siteId);
  if (!ctx.env.SITE_EVENTS) throw new OperationError(503, "Realtime unavailable");
  const stats = await ctx.env.SITE_EVENTS.get(
    ctx.env.SITE_EVENTS.idFromName(site.siteKey),
  ).realtime();
  return {
    site_id: site.domain,
    receiving_events: stats.pageviews30m > 0 || stats.recentEvents.length > 0,
    current_visitors: stats.currentVisitors,
    visitors_30m: stats.visitors30m,
    pageviews_30m: stats.pageviews30m,
    pageviews_per_minute: stats.pageviewsPerMinute,
    top_pages: stats.topPages,
    top_referrers: stats.topReferrers,
    top_countries: stats.topCountries,
    recent_events: stats.recentEvents.map(({ name, pathname, receivedAt }) => ({
      name,
      pathname,
      received_at: new Date(receivedAt).toISOString(),
    })),
  };
}

export async function listSavedFunnels(ctx: OperationContext, siteId: string) {
  const site = await requireSite(ctx, siteId);
  return { funnels: await new SavedFunnelsRepository(ctx.env.DB).list(site.siteKey) };
}
