import type { CollectionFilters } from "./collection-filters";
export type CountRow =
  | [string | [string, string], number, number]
  | [string | [string, string], number];

export interface BreakdownResponse {
  hasNextPage: boolean;
  countsByProperty: CountRow[];
  page: number;
}

export interface StatsMetrics {
  views?: number;
  visitors?: number;
  visits?: number;
  bounceRate?: number;
  averageVisitDuration?: number | null;
  hasSufficientBounceData?: boolean;
}

export interface StatsResponse extends StatsMetrics {
  previous?: StatsMetrics;
}

export interface TimeseriesResponse {
  chartData: { date: string; views: number; visitors: number; bounceRate: number }[];
}

export interface RealtimeStats {
  currentVisitors: number;
  visitors30m: number;
  pageviews30m: number;
  pageviewsPerMinute: number[];
  topPages: { pathname: string; views: number }[];
  topReferrers: { referrer: string; views: number }[];
  topCountries: { country: string; views: number }[];
  recentEvents: { name: string; pathname: string; receivedAt: number }[];
}

export interface Goal {
  id: string;
  site_id: string;
  name: string;
  type: string;
  value: string;
  conversions: number;
  totalConversions: number;
  conversionRate: number;
  currency: string | null;
  totalRevenue: number | null;
  averageRevenue: number | null;
}

export interface ApiKey {
  id: string;
  name: string;
  scope: "stats" | "sites";
  prefix: string;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

export interface OAuthConsentRequest {
  handle: string;
  client_name: string;
  client_domain: string | null;
  redirect_host: string;
  redirect_is_loopback: boolean;
}

export interface ConnectedApp {
  id: string;
  client_name: string;
  client_domain: string | null;
  access: "read" | "write";
  created_at: number;
  expires_at: number | null;
}

export class DashboardApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "DashboardApiError";
  }
}

type DashboardMutationBody =
  | { domain: string; timezone?: string }
  | { timezone: string }
  | { collectionFilters: CollectionFilters }
  | { name: string; scope: ApiKey["scope"] }
  | { intent: string; site: string; [field: string]: string | string[] }
  | { handle: string; decision: "approve" | "deny"; write: boolean };

async function request<T>(path: string, method: string, body?: DashboardMutationBody): Promise<T> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const res = await fetch(path, init);
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new DashboardApiError(data.error || `${path} failed: ${res.status}`, res.status);
  }
  return res.json() as Promise<T>;
}

function post<T>(path: string, body: DashboardMutationBody) {
  return request<T>(path, "POST", body);
}

async function get<T>(
  path: string,
  params: Record<string, string | number | undefined>,
  signal?: AbortSignal,
): Promise<T> {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") query.set(key, String(value));
  }
  const res = await fetch(`${path}?${query.toString()}`, { signal });
  if (!res.ok) throw new DashboardApiError(`${path} failed: ${res.status}`, res.status);
  return res.json() as Promise<T>;
}

export interface DashboardQuery {
  site: string;
  interval: string;
  filters: Record<string, string>;
  nonce?: number;
  page?: number;
}

const DASH = "/api/dashboard";

function params(q: DashboardQuery, extra?: Record<string, string>) {
  return {
    site: q.site,
    interval: q.interval,
    page: q.page,
    ...q.filters,
    ...extra,
  };
}

export const dashboardApi = {
  sites: () =>
    get<{
      sites: string[];
      details: {
        domain: string;
        timezone: string;
        snippetSiteId?: string;
        collectionFilters?: CollectionFilters;
      }[];
    }>(`${DASH}/sites`, {}),
  createSite: (domain: string, timezone?: string) =>
    post<{ domain: string; timezone: string; trackerId: string; snippetSiteId?: string }>(
      `${DASH}/sites`,
      timezone ? { domain, timezone } : { domain },
    ),
  updateSite: (domain: string, timezone: string) =>
    request<{ domain: string; timezone: string }>(
      `${DASH}/sites/${encodeURIComponent(domain)}`,
      "PATCH",
      { timezone },
    ),
  updateSiteFilters: (domain: string, collectionFilters: CollectionFilters) =>
    request<{ domain: string; collectionFilters: CollectionFilters }>(
      `${DASH}/sites/${encodeURIComponent(domain)}`,
      "PATCH",
      { collectionFilters },
    ),
  deleteSite: (domain: string) =>
    request<{ deleted: boolean }>(`${DASH}/sites/${encodeURIComponent(domain)}`, "DELETE"),
  stats: (q: DashboardQuery, signal?: AbortSignal) =>
    get<StatsResponse>(`${DASH}/stats`, params(q), signal),
  timeseries: (q: DashboardQuery, signal?: AbortSignal) =>
    get<TimeseriesResponse>(`${DASH}/timeseries`, params(q), signal),
  goals: (q: DashboardQuery, signal?: AbortSignal) =>
    get<{ goals: Goal[] }>(`${DASH}/goals`, params(q), signal),
  createGoal: (
    site: string,
    goal: { type: "event" | "pageview"; value: string; currency?: string },
  ) => {
    const body = { intent: "create", site, type: goal.type, value: goal.value };
    return post<{ ok: boolean }>(
      `${DASH}/goals`,
      goal.currency ? { ...body, currency: goal.currency } : body,
    );
  },
  deleteGoal: (site: string, id: string) =>
    post<{ ok: boolean }>(`${DASH}/goals`, { intent: "delete", site, id }),
  props: (q: DashboardQuery, event: string, key: string, signal?: AbortSignal) =>
    get<BreakdownResponse>(`${DASH}/props`, params(q, { event, key }), signal),
  propKeys: (q: DashboardQuery, event: string, signal?: AbortSignal) =>
    get<{ keys: string[] }>(`${DASH}/prop-keys`, params(q, { event }), signal),
  breakdown: (card: BreakdownCard, q: DashboardQuery, signal?: AbortSignal) =>
    get<BreakdownResponse>(`${DASH}/${card}`, params(q), signal),
  savedFunnels: (site: string, signal?: AbortSignal) =>
    get<{ funnels: { name: string; steps: string[] }[] }>(`${DASH}/funnels`, { site }, signal),
  saveFunnel: (site: string, name: string, steps: string[]) =>
    post<{ ok: boolean }>(`${DASH}/funnels`, { intent: "create", site, name, steps }),
  deleteFunnel: (site: string, name: string) =>
    post<{ ok: boolean }>(`${DASH}/funnels`, { intent: "delete", site, name }),
  funnel: (q: DashboardQuery, steps: string[], signal?: AbortSignal) =>
    get<{ steps: { step: string; visitors: number }[] }>(
      `${DASH}/funnel`,
      params(q, { steps: JSON.stringify(steps) }),
      signal,
    ),
  apiKeys: () => get<{ api_keys: ApiKey[] }>(`${DASH}/api-keys`, {}),
  createApiKey: (name: string, scope: ApiKey["scope"]) =>
    post<ApiKey & { key: string }>(`${DASH}/api-keys`, { name, scope }),
  revokeApiKey: (id: string) =>
    request<{ revoked: boolean }>(`${DASH}/api-keys/${encodeURIComponent(id)}`, "DELETE"),
  oauthRequest: async (rawRequest: string) => {
    // The consent page needs the server's exact AuthorizationError/CimdFetchError
    // message — surface `{ error }` like `request()` does, unlike `get()`.
    const res = await fetch(
      `${DASH}/oauth/request?${new URLSearchParams({ request: rawRequest })}`,
    );
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      throw new DashboardApiError(
        data.error || `/api/dashboard/oauth/request failed: ${res.status}`,
        res.status,
      );
    }
    return res.json() as Promise<OAuthConsentRequest & { redirect_to?: string }>;
  },
  oauthDecision: (body: { handle: string; decision: "approve" | "deny"; write: boolean }) =>
    post<{ redirect_to: string }>(`${DASH}/oauth/decision`, body),
  connectedApps: () => get<{ connected_apps: ConnectedApp[] }>(`${DASH}/connected-apps`, {}),
  revokeConnectedApp: (id: string) =>
    request<{ revoked: boolean }>(`${DASH}/connected-apps/${encodeURIComponent(id)}`, "DELETE"),
};

export type BreakdownCard =
  | "paths"
  | "entry-pages"
  | "exit-pages"
  | "referrer"
  | "events"
  | "browser"
  | "browserversion"
  | "country"
  | "device"
  | "utm-source"
  | "utm-medium"
  | "utm-campaign"
  | "utm-term"
  | "utm-content";
