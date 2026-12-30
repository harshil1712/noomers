import { afterEach, beforeAll, describe, expect, test, vi } from "vite-plus/test";
import { hashApiKey } from "../worker/api-keys/repository";
import { R2SQLAPI } from "../worker/analytics/r2-sql";
import { handleStatsQuery, queryMethodNotAllowed } from "../worker/routes/stats-query";

// Harness shim: keeps the { request, context } call shape while the Hono
// handler takes (request, env, sessionAnalytics) directly.
async function action(args: {
  request: Request;
  context: {
    cloudflare: { env: Env };
    sessionAnalytics: () => import("../worker/analytics/r2-sql").R2SQLAPI;
  };
}) {
  return handleStatsQuery(args.request, args.context.cloudflare.env, args.context.sessionAnalytics);
}

function loader() {
  return queryMethodNotAllowed();
}

const VALID_KEY = `nmr_${"a".repeat(43)}`;
// Storage identity returned by the site registry — Basin queries must use it
// while the API echoes the public domain.
const SITE_KEY = "site-key-0000-0000-0000-0000000000a1";
let validKeyHash = "";

beforeAll(async () => {
  validKeyHash = await hashApiKey(VALID_KEY);
});

function request(body: unknown, token = VALID_KEY) {
  return new Request("https://analytics.example/api/v1/query", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function context(
  overrides: Record<string, unknown> = {},
  site: { domain: string; timezone: string } | null = {
    domain: "example.com",
    timezone: "Etc/UTC",
  },
) {
  const apiKeyStatement = {
    bindArgs: [] as unknown[],
    bind(...args: unknown[]) {
      this.bindArgs = args;
      return this;
    },
    // .get() reads array rows via raw() — [id, scope, ownerId] order.
    raw: vi.fn(async () =>
      apiKeyStatement.bindArgs[0] === validKeyHash ? [["key-1", "stats", "owner-1"]] : [],
    ),
    // touch() UPDATE on a successful auth.
    run: vi.fn().mockResolvedValue({}),
  };
  const siteStatement = {
    bind: vi.fn().mockReturnThis(),
    first: vi.fn().mockResolvedValue(
      site && {
        ...site,
        site_key: SITE_KEY,
        tracker_id: "tracker-1",
        tracker_script_configuration: "{}",
        collection_filters: '{"allowedHostnames":[],"blockedReferrerHosts":[]}',
      },
    ),
    all: vi.fn().mockResolvedValue({ results: (overrides.goalRows as unknown[]) ?? [] }),
  };
  const sessions =
    "sessionAnalytics" in overrides
      ? overrides.sessionAnalytics
      : {
          getSessionMetrics: vi.fn().mockResolvedValue({
            views: 0,
            visitors: 0,
            visits: 0,
            bounces: 0,
            events: 0,
            averageVisitDuration: null,
          }),
          getSessionBreakdown: vi.fn().mockResolvedValue({ rows: [] }),
          getBasicMetrics: vi.fn().mockResolvedValue({ rows: [] }),
        };
  delete overrides.sessionAnalytics;
  return {
    sessionAnalytics: () => sessions,
    cloudflare: {
      env: {
        DB: {
          // api_keys SQL gets the hash-aware fake; site/goal lookups use siteStatement.
          prepare: vi.fn((sql: string) =>
            sql.includes('"api_keys"') ? apiKeyStatement : siteStatement,
          ),
        },
        RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: true }) },
      },
    },
    ...overrides,
  };
}

describe("Plausible-compatible Stats API", () => {
  afterEach(() => vi.useRealTimers());

  test("rejects GET and invalid API keys", async () => {
    expect(loader().status).toBe(405);
    const response = await action({
      request: request({ site_id: "example.com" }, "wrong"),
      context: context(),
    } as never);

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "Invalid API key" });
  });

  test("returns aggregate Basin metrics in Plausible format", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-02T12:00:00.000Z"));
    const getBasicMetrics = vi.fn().mockResolvedValue({
      rows: [{ visitors: 12, views: 20, events: 24 }],
    });
    const appContext = context({
      sessionAnalytics: { getBasicMetrics },
    });
    const response = await action({
      request: request({
        site_id: "example.com",
        metrics: ["visitors", "pageviews", "events"],
        date_range: "7d",
      }),
      context: appContext,
    } as never);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      results: [{ dimensions: [], metrics: [12, 20, 24] }],
      meta: {},
      query: {
        site_id: "example.com",
        metrics: ["visitors", "pageviews", "events"],
        date_range: ["2026-07-27T00:00:00+00:00", "2026-08-02T12:00:00+00:00"],
        filters: [],
        dimensions: [],
        order_by: [["visitors", "desc"]],
        include: {},
        pagination: { limit: 10_000, offset: 0 },
      },
    });
    expect(getBasicMetrics).toHaveBeenCalledOnce();
  });

  test("queries Basin SQL by site_key while echoing the domain site_id", async () => {
    const getSessionMetrics = vi.fn().mockResolvedValue({
      views: 1,
      visitors: 1,
      visits: 1,
      bounces: 0,
      events: 1,
      averageVisitDuration: null,
    });
    const response = await action({
      request: request({
        site_id: "example.com",
        metrics: ["visitors", "visits"],
        date_range: ["2026-08-01", "2026-08-02"],
      }),
      context: context({ sessionAnalytics: { getSessionMetrics } }),
    } as never);

    expect(response.status).toBe(200);
    expect(getSessionMetrics).toHaveBeenCalledWith(
      SITE_KEY,
      expect.any(Date),
      expect.any(Date),
      [],
    );
    const body = (await response.json()) as { query: { site_id: string } };
    expect(body.query.site_id).toBe("example.com");
  });

  test("targets the configured Basin table via R2SQLAPI", async () => {
    const fetcher = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          result: { rows: [{ visitors: 3 }] },
        }),
      ),
    );
    const { R2SQLAPI } = await import("../worker/analytics/r2-sql");
    const api = new R2SQLAPI("acct", "bucket", "token", "noomers.events", fetcher as typeof fetch);
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-02T12:00:00.000Z"));
    const response = await action({
      request: request({
        site_id: "example.com",
        metrics: ["visitors"],
        date_range: "7d",
      }),
      context: context({ sessionAnalytics: api }),
    } as never);

    expect(response.status).toBe(200);
    expect(fetcher).toHaveBeenCalledOnce();
    const url = fetcher.mock.calls[0][0] as string;
    expect(url).toContain("/basin-sql/query/");
    const body = JSON.parse(fetcher.mock.calls[0][1].body as string);
    expect(body.query).toContain("FROM noomers.events");
  });

  test("rejects sites outside the registry", async () => {
    const response = await action({
      request: request({
        site_id: "unknown.example",
        metrics: ["visitors"],
        date_range: "day",
      }),
      context: context({}, null),
    } as never);

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Site not found" });
  });

  test("uses the site's timezone for day boundaries and buckets", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-02T02:00:00.000Z"));
    const getSessionBreakdown = vi.fn().mockResolvedValue({ rows: [] });
    const getBasicMetrics = vi.fn().mockResolvedValue({ rows: [] });
    const response = await action({
      request: request({
        site_id: "example.com",
        metrics: ["visitors"],
        date_range: "day",
        dimensions: ["time:day"],
      }),
      context: context(
        { sessionAnalytics: { getSessionBreakdown, getBasicMetrics } },
        { domain: "example.com", timezone: "America/Los_Angeles" },
      ),
    } as never);

    expect(response.status).toBe(200);
    const body = (await response.json()) as { query: { date_range: string[] } };
    expect(body.query.date_range[0]).toBe("2026-08-01T00:00:00-07:00");
  });

  test("uses R2 exclusively when exact session metrics are requested", async () => {
    const getSessionMetrics = vi.fn().mockResolvedValue({
      visitors: 8,
      visits: 10,
      views: 18,
      events: 21,
      bounces: 4,
      averageVisitDuration: 42,
    });
    const appContext = context({ sessionAnalytics: { getSessionMetrics } });
    const response = await action({
      request: request({
        site_id: "example.com",
        metrics: [
          "visitors",
          "visits",
          "pageviews",
          "views_per_visit",
          "bounce_rate",
          "visit_duration",
          "events",
        ],
        date_range: ["2026-08-01", "2026-08-02"],
      }),
      context: appContext,
    } as never);

    expect(response.status).toBe(200);
    const body = (await response.json()) as { results: { metrics: unknown[] }[] };
    expect(body.results[0].metrics).toEqual([8, 10, 18, 1.8, 40, 42, 21]);
    expect(getSessionMetrics).toHaveBeenCalledOnce();
  });

  test("uses R2 sessionization for dimension breakdowns", async () => {
    const getSessionBreakdown = vi.fn().mockResolvedValue({
      rows: [
        {
          dimension: "/pricing",
          visitors: 4,
          visits: 5,
          views: 8,
          events: 10,
          bounces: 2,
          averageVisitDuration: 35.5,
        },
      ],
    });
    const appContext = context({ sessionAnalytics: { getSessionBreakdown } });
    const response = await action({
      request: request({
        site_id: "example.com",
        metrics: ["visitors", "visits", "pageviews", "bounce_rate"],
        date_range: ["2026-08-01", "2026-08-02"],
        dimensions: ["event:page"],
      }),
      context: appContext,
    } as never);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      results: [{ dimensions: ["/pricing"], metrics: [4, 5, 8, 40] }],
    });
    expect(getSessionBreakdown).toHaveBeenCalledWith(
      SITE_KEY,
      new Date("2026-08-01T00:00:00.000Z"),
      new Date("2026-08-03T00:00:00.000Z"),
      [],
      "event:page",
      undefined,
      expect.objectContaining({
        orderBy: [{ field: "visitors", direction: "desc" }],
        pagination: { limit: 10_000, offset: 0 },
        count: undefined,
      }),
    );
  });

  test("server-side pages and counts R2 session breakdowns", async () => {
    const getSessionBreakdown = vi.fn().mockResolvedValue({
      rows: [
        {
          dimension: "/two",
          visitors: 5,
          visits: 8,
          views: 8,
          events: 9,
          bounces: 1,
          averageVisitDuration: 10,
        },
      ],
      totalRows: 3,
    });
    const response = await action({
      request: request({
        site_id: "example.com",
        metrics: ["visitors", "visits"],
        date_range: "24h",
        dimensions: ["event:page"],
        order_by: [["visitors", "desc"]],
        include: { total_rows: true },
        pagination: { limit: 1, offset: 1 },
      }),
      context: context({ sessionAnalytics: { getSessionBreakdown } }),
    } as never);

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      results: unknown[];
      meta: unknown;
    };
    expect(body.results).toEqual([{ dimensions: ["/two"], metrics: [5, 8] }]);
    expect(body.meta).toEqual({ total_rows: 3 });
    expect(getSessionBreakdown).toHaveBeenCalledWith(
      SITE_KEY,
      expect.any(Date),
      expect.any(Date),
      [],
      "event:page",
      undefined,
      expect.objectContaining({
        orderBy: [{ field: "visitors", direction: "desc" }],
        pagination: { limit: 1, offset: 1 },
        count: true,
      }),
    );
  });

  test("supports multi-value filter operators", async () => {
    const getBasicMetrics = vi.fn().mockResolvedValue({
      rows: [{ dimension: "/pricing", visitors: 5, views: 8, events: 9 }],
    });
    const response = await action({
      request: request({
        site_id: "example.com",
        metrics: ["visitors"],
        date_range: "7d",
        dimensions: ["event:page"],
        filters: [
          ["is_not", "event:hostname", ["internal.example", "preview.example"]],
          ["contains", "event:page", ["pricing", "plans"]],
          ["contains_not", "event:page", ["internal"]],
        ],
      }),
      context: context({ sessionAnalytics: { getBasicMetrics } }),
    } as never);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      results: [{ dimensions: ["/pricing"], metrics: [5] }],
    });
    expect(getBasicMetrics).toHaveBeenCalledWith(
      SITE_KEY,
      expect.any(Date),
      expect.any(Date),
      [
        { operator: "is_not", field: "host", values: ["internal.example", "preview.example"] },
        { operator: "contains", field: "path", values: ["pricing", "plans"] },
        { operator: "contains_not", field: "path", values: ["internal"] },
      ],
      "event:page",
      undefined,
      expect.anything(),
    );
  });

  test("passes DST-aware site-timezone buckets to R2", async () => {
    const getSessionBreakdown = vi.fn().mockResolvedValue({ rows: [] });
    const getBasicMetrics = vi.fn().mockResolvedValue({ rows: [] });
    const response = await action({
      request: request({
        site_id: "example.com",
        metrics: ["visits"],
        date_range: ["2026-03-08", "2026-03-08"],
        dimensions: ["time:day"],
      }),
      context: context(
        { sessionAnalytics: { getSessionBreakdown, getBasicMetrics } },
        { domain: "example.com", timezone: "America/Los_Angeles" },
      ),
    } as never);

    expect(response.status).toBe(200);
    const buckets = getSessionBreakdown.mock.calls[0][5];
    expect(buckets).toEqual([
      {
        label: "2026-03-08",
        start: new Date("2026-03-08T08:00:00.000Z"),
        end: new Date("2026-03-09T07:00:00.000Z"),
      },
    ]);
  });

  test("supports a filtered, ordered, paginated dimension breakdown", async () => {
    const getBasicMetrics = vi.fn().mockResolvedValue({
      rows: [{ dimension: "/two", visitors: 5, views: 8, events: 9 }],
      totalRows: 2,
    });
    const response = await action({
      request: request({
        site_id: "example.com",
        metrics: ["visitors", "pageviews"],
        date_range: "24h",
        dimensions: ["event:page"],
        filters: [["is", "event:hostname", ["example.com"]]],
        order_by: [["visitors", "desc"]],
        include: { total_rows: true },
        pagination: { limit: 1, offset: 0 },
      }),
      context: context({ sessionAnalytics: { getBasicMetrics } }),
    } as never);

    expect(response.status).toBe(200);
    const body = (await response.json()) as { results: unknown[]; meta: unknown };
    expect(body.results).toEqual([{ dimensions: ["/two"], metrics: [5, 8] }]);
    expect(body.meta).toEqual({ total_rows: 2 });
    expect(getBasicMetrics).toHaveBeenCalledWith(
      SITE_KEY,
      expect.any(Date),
      expect.any(Date),
      [{ operator: "is", field: "host", values: ["example.com"] }],
      "event:page",
      undefined,
      expect.objectContaining({
        orderBy: [{ field: "visitors", direction: "desc" }],
        pagination: { limit: 1, offset: 0 },
        count: true,
      }),
    );
  });

  test("returns hourly time series with complete time labels", async () => {
    const getBasicMetrics = vi.fn().mockResolvedValue({
      rows: [
        { dimension: "2026-08-01 10:00:00", visitors: 1, views: 1, events: 1 },
        { dimension: "2026-08-01 11:00:00", visitors: 2, views: 3, events: 4 },
      ],
    });
    const response = await action({
      request: request({
        site_id: "example.com",
        metrics: ["visitors", "pageviews"],
        date_range: ["2026-08-01T10:15:00Z", "2026-08-01T12:05:00Z"],
        dimensions: ["time:hour"],
        include: { time_labels: true },
      }),
      context: context({ sessionAnalytics: { getBasicMetrics } }),
    } as never);

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      results: unknown[];
      meta: { time_labels: string[] };
      query: { order_by: unknown[] };
    };
    expect(body.results).toEqual([
      { dimensions: ["2026-08-01 10:00:00"], metrics: [1, 1] },
      { dimensions: ["2026-08-01 11:00:00"], metrics: [2, 3] },
    ]);
    expect(body.meta.time_labels).toEqual([
      "2026-08-01 10:00:00",
      "2026-08-01 11:00:00",
      "2026-08-01 12:00:00",
    ]);
    expect(body.query.order_by).toEqual([["time:hour", "asc"]]);
    expect(getBasicMetrics).toHaveBeenCalledWith(
      SITE_KEY,
      expect.any(Date),
      expect.any(Date),
      [],
      "time:hour",
      expect.any(Array),
      expect.objectContaining({
        orderBy: [{ field: "dimension", direction: "asc" }],
      }),
    );
  });

  test("resolves automatic time dimensions to weekly buckets", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-02T12:00:00.000Z"));
    const getBasicMetrics = vi.fn().mockResolvedValue({ rows: [] });
    const response = await action({
      request: request({
        site_id: "example.com",
        metrics: ["visitors"],
        date_range: "91d",
        dimensions: ["time"],
      }),
      context: context({ sessionAnalytics: { getBasicMetrics } }),
    } as never);

    const body = (await response.json()) as {
      query: { dimensions: string[]; order_by: unknown[] };
    };
    expect(body.query.dimensions).toEqual(["time:week"]);
    expect(body.query.order_by).toEqual([["time:week", "asc"]]);
    expect(getBasicMetrics.mock.calls[0][4]).toBe("time:week");
  });

  test("normalizes month-based date presets", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-02T12:00:00.000Z"));
    const response = await action({
      request: request({
        site_id: "example.com",
        metrics: ["visitors"],
        date_range: "6mo",
      }),
      context: context(),
    } as never);

    const body = (await response.json()) as {
      query: { date_range: string[] };
    };
    expect(body.query.date_range).toEqual([
      "2026-02-01T00:00:00+00:00",
      "2026-08-02T12:00:00+00:00",
    ]);
  });

  test("normalizes exact timestamp boundaries in the reporting timezone", async () => {
    const response = await action({
      request: request({
        site_id: "example.com",
        metrics: ["visitors"],
        date_range: ["2026-08-01T10:15:00.250Z", "2026-08-01T12:05:00.750Z"],
      }),
      context: context({}, { domain: "example.com", timezone: "America/Los_Angeles" }),
    } as never);

    const body = (await response.json()) as { query: { date_range: string[] } };
    expect(body.query.date_range).toEqual([
      "2026-08-01T03:15:00.250-07:00",
      "2026-08-01T05:05:00.750-07:00",
    ]);
  });

  test("uses R2 aggregates for basic metrics when available", async () => {
    const getBasicMetrics = vi.fn().mockResolvedValue({
      rows: [
        {
          visitors: 7,
          views: 11,
          events: 13,
        },
      ],
    });
    const appContext = context({ sessionAnalytics: { getBasicMetrics } });
    const response = await action({
      request: request({
        site_id: "example.com",
        metrics: ["visitors", "pageviews", "events"],
        date_range: "7d",
      }),
      context: appContext,
    } as never);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      results: [{ dimensions: [], metrics: [7, 11, 13] }],
    });
    expect(getBasicMetrics).toHaveBeenCalledOnce();
  });

  test("applies client-side offset to scalar R2 aggregates without a dimension", async () => {
    const getBasicMetrics = vi.fn().mockResolvedValue({
      rows: [{ visitors: 5, views: 8, events: 9 }],
    });
    const response = await action({
      request: request({
        site_id: "example.com",
        metrics: ["visitors"],
        date_range: "7d",
        order_by: [["visitors", "desc"]],
        pagination: { limit: 1, offset: 1 },
      }),
      context: context({ sessionAnalytics: { getBasicMetrics } }),
    } as never);

    expect(response.status).toBe(200);
    const body = (await response.json()) as { results: unknown[] };
    expect(body.results).toEqual([]);
    expect(getBasicMetrics).toHaveBeenCalledWith(
      SITE_KEY,
      expect.any(Date),
      expect.any(Date),
      [],
      undefined,
      undefined,
      expect.objectContaining({
        pagination: { limit: 1, offset: 1 },
      }),
    );
  });

  test("returns no-import metadata and echoes independent pagination", async () => {
    const response = await action({
      request: request({
        site_id: "example.com",
        metrics: ["visitors"],
        date_range: "7d",
        include: { imports: true },
        pagination: { limit: 10_000, offset: 25_000 },
      }),
      context: context(),
    } as never);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      meta: { imports_included: false },
      query: { pagination: { limit: 10_000, offset: 25_000 } },
    });
  });

  test.each([
    [
      "root",
      { unexpected: true },
      'Unknown key "unexpected". Allowed: site_id, metrics, date_range, dimensions, filters, order_by, include, pagination',
    ],
    ["include", { include: { unexpected: true } }, "include contains unknown keys"],
    ["pagination", { pagination: { unexpected: 1 } }, "pagination contains unknown keys"],
    ["metrics", { metrics: ["visitors", "visitors"] }, "metrics must be unique"],
    ["dimensions", { dimensions: ["event:page", "event:page"] }, "dimensions must be unique"],
  ])("rejects invalid %s fields", async (_name, override, error) => {
    const response = await action({
      request: request({
        site_id: "example.com",
        metrics: ["visitors"],
        date_range: "7d",
        ...override,
      }),
      context: context(),
    } as never);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error });
  });

  test("rejects hostname-only breakdowns for session metrics", async () => {
    const response = await action({
      request: request({
        site_id: "example.com",
        metrics: ["visits"],
        date_range: "7d",
        dimensions: ["event:hostname"],
      }),
      context: context({ sessionAnalytics: {} }),
    } as never);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "event:hostname requires event:page when querying session metrics",
    });
  });

  test("rejects malformed filters", async () => {
    const response = await action({
      request: request({
        site_id: "example.com",
        metrics: ["visitors"],
        date_range: "7d",
        filters: [["matches", "event:page", [".*"]]],
      }),
      context: context(),
    } as never);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: 'Unsupported filter operator "matches". Supported: is, is_not, contains, contains_not',
    });
  });

  test("requires R2 SQL for session dimension queries", async () => {
    const response = await action({
      request: request({
        site_id: "example.com",
        metrics: ["bounce_rate"],
        date_range: "7d",
        dimensions: ["event:page"],
      }),
      context: context({ sessionAnalytics: null }),
    } as never);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Basin SQL is not configured",
    });
  });

  test("returns malformed optional values as validation errors", async () => {
    const response = await action({
      request: request({
        site_id: "example.com",
        metrics: ["visitors"],
        date_range: "7d",
        pagination: null,
      }),
      context: context(),
    } as never);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "pagination must be an object",
    });
  });

  test("requires boolean include options", async () => {
    const response = await action({
      request: request({
        site_id: "example.com",
        metrics: ["visitors"],
        date_range: "7d",
        include: { total_rows: "false" },
      }),
      context: context(),
    } as never);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "include options must be booleans",
    });
  });
});

describe("specific validation errors", () => {
  const METRICS_LIST =
    "visitors, visits, pageviews, views_per_visit, bounce_rate, visit_duration, events, conversion_rate, total_revenue, average_revenue";
  const DIMENSIONS_LIST =
    "event:page, event:hostname, event:name, time, time:hour, time:day, time:week, time:month, visit:entry_page, visit:exit_page, visit:source, visit:referrer, visit:utm_source, visit:utm_medium, visit:utm_campaign, visit:utm_term, visit:utm_content, visit:country, visit:region_name, visit:city_name, visit:browser, visit:browser_version, visit:os, visit:os_version, visit:device, event:goal, event:props:<key>";
  const FILTER_DIMENSIONS_LIST =
    "event:page, event:hostname, event:name, visit:source, visit:referrer, visit:utm_source, visit:utm_medium, visit:utm_campaign, visit:utm_term, visit:utm_content, visit:country, visit:browser, visit:browser_version, visit:device, event:goal";
  const valid = { site_id: "example.com", metrics: ["visitors"], date_range: "7d" };
  const post = (body: unknown) => action({ request: request(body), context: context() } as never);

  test.each([
    [
      "an unknown root key",
      { ...valid, bogus: 1 },
      'Unknown key "bogus". Allowed: site_id, metrics, date_range, dimensions, filters, order_by, include, pagination',
    ],
    [
      "non-array metrics",
      { ...valid, metrics: "visitors" },
      `metrics must be a non-empty array. Supported: ${METRICS_LIST}`,
    ],
    [
      "empty metrics",
      { ...valid, metrics: [] },
      `metrics must be a non-empty array. Supported: ${METRICS_LIST}`,
    ],
    [
      "an unsupported metric",
      { ...valid, metrics: ["clicks"] },
      `Unsupported metric "clicks". Supported: ${METRICS_LIST}`,
    ],
    [
      "non-array dimensions",
      { ...valid, dimensions: "event:page" },
      `dimensions must be an array. Supported: ${DIMENSIONS_LIST}`,
    ],
    [
      "an unsupported dimension",
      { ...valid, dimensions: ["visit:region"] },
      `Unsupported dimension "visit:region". Supported: ${DIMENSIONS_LIST}`,
    ],
    [
      "two dimensions",
      { ...valid, dimensions: ["event:page", "time:day"] },
      "At most one dimension can be queried at a time (got 2)",
    ],
    ["non-array filters", { ...valid, filters: "x" }, "filters must be an array"],
    [
      "a malformed filter tuple",
      { ...valid, filters: [["is", "event:page"]] },
      "Each filter must be a [operator, dimension, values] tuple",
    ],
    [
      "an unsupported filter operator",
      { ...valid, filters: [["matches", "event:page", [".*"]]] },
      'Unsupported filter operator "matches". Supported: is, is_not, contains, contains_not',
    ],
    [
      "an unsupported filter dimension",
      { ...valid, filters: [["is", "visit:os", ["x"]]] },
      `Unsupported filter dimension "visit:os". Supported: ${FILTER_DIMENSIONS_LIST}`,
    ],
    [
      "a non-is operator on event:goal",
      { ...valid, filters: [["contains", "event:goal", ["x"]]] },
      'Unsupported filter operator "contains" for event:goal. Supported: is',
    ],
    [
      "empty filter values",
      { ...valid, filters: [["is", "event:page", []]] },
      "Filter values must be a non-empty array of at most 100 strings",
    ],
    [
      "an unsupported date_range",
      { ...valid, date_range: "fortnight" },
      'Unsupported date_range "fortnight". Supported: day, 24h, 7d, 28d, 30d, 91d, month, 6mo, 12mo, year, all, or [start, end]',
    ],
    ["non-array order_by", { ...valid, order_by: "visitors" }, "order_by must be an array"],
    [
      "multiple order_by clauses",
      {
        ...valid,
        order_by: [
          ["visitors", "asc"],
          ["pageviews", "desc"],
        ],
      },
      "At most one order_by clause is supported",
    ],
    [
      "a malformed order_by entry",
      { ...valid, order_by: [["visitors"]] },
      "Each order_by entry must be a [field, direction] tuple",
    ],
    [
      "an unknown order_by field",
      { ...valid, order_by: [["clicks", "asc"]] },
      'Unknown order_by field "clicks". Allowed: visitors',
    ],
    [
      "an unsupported order_by direction",
      { ...valid, order_by: [["visitors", "up"]] },
      'Unsupported order_by direction "up". Supported: asc, desc',
    ],
  ])("rejects %s with a specific error", async (_name, body, error) => {
    const response = await post(body);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error });
  });

  test("truncates an echoed offending value at 100 characters", async () => {
    const response = await post({ ...valid, ["x".repeat(150)]: 1 });
    expect(response.status).toBe(400);
    const body = await response.json<{ error: string }>();
    expect(body.error).toBe(
      `Unknown key "${"x".repeat(100)}". Allowed: site_id, metrics, date_range, dimensions, filters, order_by, include, pagination`,
    );
  });
});

describe("visit:entry_page / visit:exit_page", () => {
  const visitQuery = (extra: Record<string, unknown> = {}) => ({
    site_id: "example.com",
    metrics: ["visitors", "bounce_rate"],
    dimensions: ["visit:entry_page"],
    date_range: ["2026-08-01", "2026-08-02"],
    ...extra,
  });

  test("entry page with session metrics goes through session SQL", async () => {
    const sessions = {
      getSessionMetrics: vi.fn(),
      getSessionBreakdown: vi.fn().mockResolvedValue({
        rows: [{ dimension: "/a", visitors: 3, bounces: 1, visits: 3 }],
      }),
      getBasicMetrics: vi.fn(),
    };
    const res = await action({
      request: request(visitQuery()),
      context: context({ sessionAnalytics: sessions }),
    } as never);
    expect(res.status).toBe(200);
    expect(sessions.getSessionBreakdown).toHaveBeenCalledWith(
      SITE_KEY,
      expect.any(Date),
      expect.any(Date),
      [],
      "visit:entry_page",
      undefined,
      expect.any(Object),
    );
  });

  test("visitors-only still uses the session path", async () => {
    const sessions = {
      getSessionMetrics: vi.fn(),
      getSessionBreakdown: vi.fn().mockResolvedValue({ rows: [] }),
      getBasicMetrics: vi.fn(),
    };
    const res = await action({
      request: request(visitQuery({ metrics: ["visitors"] })),
      context: context({ sessionAnalytics: sessions }),
    } as never);
    expect(res.status).toBe(200);
    expect(sessions.getSessionBreakdown).toHaveBeenCalled();
    expect(sessions.getBasicMetrics).not.toHaveBeenCalled();
  });

  test("events metric with a visit dimension → 400", async () => {
    const res = await action({
      request: request(visitQuery({ metrics: ["visitors", "events"] })),
      context: context(),
    } as never);
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: expect.stringContaining("events is not supported with visit:entry_page"),
    });
  });

  test.each(["visit:region", "visit:city", "visit:channel", "visit:country_name"])(
    "unsupported visit dimension %s → 400",
    async (dimension) => {
      const res = await action({
        request: request(visitQuery({ dimensions: [dimension] })),
        context: context(),
      } as never);
      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toMatchObject({
        error: expect.stringContaining(`Unsupported dimension "${dimension}"`),
      });
    },
  );

  test("event:name with session metrics → 400", async () => {
    const res = await action({
      request: request(visitQuery({ dimensions: ["event:name"], metrics: ["visitors", "visits"] })),
      context: context(),
    } as never);
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: "event:name does not support session metrics",
    });
  });

  test("order_by + pagination on visit:exit_page", async () => {
    const sessions = {
      getSessionMetrics: vi.fn(),
      getSessionBreakdown: vi.fn().mockResolvedValue({ rows: [] }),
      getBasicMetrics: vi.fn(),
    };
    const res = await action({
      request: request(
        visitQuery({
          dimensions: ["visit:exit_page"],
          metrics: ["visitors"],
          order_by: [["visitors", "desc"]],
          pagination: { limit: 10, offset: 5 },
        }),
      ),
      context: context({ sessionAnalytics: sessions }),
    } as never);
    expect(res.status).toBe(200);
    expect(sessions.getSessionBreakdown).toHaveBeenCalledWith(
      SITE_KEY,
      expect.any(Date),
      expect.any(Date),
      [],
      "visit:exit_page",
      undefined,
      expect.objectContaining({
        orderBy: [{ field: "visitors", direction: "desc" }],
        pagination: { limit: 10, offset: 5 },
      }),
    );
  });
});

describe("visit dimensions", () => {
  const visitQuery = (extra: Record<string, unknown> = {}) => ({
    site_id: "example.com",
    metrics: ["visitors", "bounce_rate"],
    dimensions: ["visit:source"],
    date_range: ["2026-08-01", "2026-08-02"],
    ...extra,
  });
  const sessions = (rows: unknown[] = []) => ({
    getSessionMetrics: vi.fn(),
    getSessionBreakdown: vi.fn().mockResolvedValue({ rows }),
    getBasicMetrics: vi.fn(),
  });

  test.each([
    ["visit:entry_page", "visit:entry_page"],
    ["visit:exit_page", "visit:exit_page"],
    ["visit:source", "visit:source"],
    ["visit:referrer", "visit:referrer"],
    ["visit:utm_source", "visit:utm_source"],
    ["visit:utm_medium", "visit:utm_medium"],
    ["visit:utm_campaign", "visit:utm_campaign"],
    ["visit:utm_term", "visit:utm_term"],
    ["visit:utm_content", "visit:utm_content"],
    ["visit:country", "visit:country"],
    ["visit:region_name", "visit:region"],
    ["visit:city_name", "visit:city"],
    ["visit:browser", "visit:browser"],
    ["visit:browser_version", "visit:browser_version"],
    ["visit:os", "visit:os"],
    ["visit:os_version", "visit:os_version"],
    ["visit:device", "visit:device_type"],
  ] as const)("%s queries session breakdown as %s", async (publicDimension, internalDimension) => {
    const api = sessions();
    const res = await action({
      request: request(visitQuery({ dimensions: [publicDimension] })),
      context: context({ sessionAnalytics: api }),
    } as never);
    expect(res.status).toBe(200);
    expect(api.getSessionBreakdown).toHaveBeenCalledWith(
      SITE_KEY,
      expect.any(Date),
      expect.any(Date),
      [],
      internalDimension,
      undefined,
      expect.any(Object),
    );
    const body = await res.json();
    expect(body.query.dimensions).toEqual([publicDimension]);
  });

  test.each([
    ["visit:source", "Direct / None"],
    ["visit:referrer", "Direct / None"],
    ["visit:utm_source", "(not set)"],
    ["visit:browser", "(not set)"],
    ["visit:os", "(not set)"],
    ["visit:device", "(not set)"],
    ["visit:country", ""],
  ] as const)("%s maps an empty value to %s", async (dimension, label) => {
    const api = sessions([{ dimension: "", visitors: 1, bounces: 0, visits: 1 }]);
    const res = await action({
      request: request(visitQuery({ dimensions: [dimension] })),
      context: context({ sessionAnalytics: api }),
    } as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.results[0].dimensions).toEqual([label]);
  });

  test.each([
    ["desktop", "Desktop"],
    ["mobile", "Mobile"],
    ["tablet", "Tablet"],
    ["console", "Console"],
  ] as const)("visit:device maps %s to %s", async (value, label) => {
    const api = sessions([{ dimension: value, visitors: 1, bounces: 0, visits: 1 }]);
    const res = await action({
      request: request(visitQuery({ dimensions: ["visit:device"] })),
      context: context({ sessionAnalytics: api }),
    } as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.results[0].dimensions).toEqual([label]);
  });

  test("events metric with a visit dimension → 400", async () => {
    const res = await action({
      request: request(visitQuery({ dimensions: ["visit:os"], metrics: ["visitors", "events"] })),
      context: context(),
    } as never);
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: expect.stringContaining("events is not supported with visit:os"),
    });
  });

  test("visit dimension in filters → 400", async () => {
    const res = await action({
      request: request(visitQuery({ filters: [["is", "visit:os", ["macOS"]]] })),
      context: context(),
    } as never);
    expect(res.status).toBe(400);
  });

  test("order_by on a visit dimension echoes the public name", async () => {
    const api = sessions();
    const res = await action({
      request: request(
        visitQuery({
          dimensions: ["visit:os"],
          order_by: [["visit:os", "asc"]],
        }),
      ),
      context: context({ sessionAnalytics: api }),
    } as never);
    expect(res.status).toBe(200);
    expect(api.getSessionBreakdown).toHaveBeenCalledWith(
      SITE_KEY,
      expect.any(Date),
      expect.any(Date),
      [],
      "visit:os",
      undefined,
      expect.objectContaining({ orderBy: [{ field: "dimension", direction: "asc" }] }),
    );
    const body = await res.json();
    expect(body.query.order_by).toEqual([["visit:os", "asc"]]);
  });
});

describe("event:goal", () => {
  const goalRows = [
    {
      id: "1",
      site_id: "example.com",
      name: "signup",
      type: "event",
      value: "signup",
      custom_props: "{}",
      created_at: "2026-01-01",
    },
    {
      id: "2",
      site_id: "example.com",
      name: "thanks",
      type: "pageview",
      value: "/thanks",
      custom_props: "{}",
      created_at: "2026-01-02",
    },
    {
      id: "3",
      site_id: "example.com",
      name: "zero",
      type: "event",
      value: "zero",
      custom_props: "{}",
      created_at: "2026-01-03",
    },
  ];
  const breakdown = (
    over: Partial<{
      visitors: number;
      goals: { uniques: number; total: number }[];
      anyUniques: number;
    }> = {},
  ) => ({
    getSessionMetrics: vi.fn(),
    getSessionBreakdown: vi.fn(),
    getBasicMetrics: vi.fn(),
    getGoalBreakdown: vi.fn().mockResolvedValue({
      visitors: 100,
      goals: [
        { uniques: 10, total: 15 },
        { uniques: 5, total: 5 },
        { uniques: 0, total: 0 },
      ],
      anyUniques: 12,
      ...over,
    }),
  });
  const goalQuery = (extra: Record<string, unknown> = {}) => ({
    site_id: "example.com",
    metrics: ["visitors", "events", "conversion_rate"],
    dimensions: ["event:goal"],
    date_range: ["2026-08-01", "2026-08-02"],
    ...extra,
  });

  test("dimension returns uniques/total/rate, omits zero goals, rounds", async () => {
    const res = await action({
      request: request(goalQuery({ include: { total_rows: true } })),
      context: context({ sessionAnalytics: breakdown(), goalRows }),
    } as never);
    expect(res.status).toBe(200);
    const body = await res.json<{
      results: { dimensions: string[]; metrics: number[] }[];
      meta: { total_rows: number };
    }>();
    expect(body.results).toEqual([
      { dimensions: ["signup"], metrics: [10, 15, 10] },
      { dimensions: ["thanks"], metrics: [5, 5, 5] },
    ]);
    expect(body.meta.total_rows).toBe(2);
  });

  test("order_by + pagination on event:goal", async () => {
    const res = await action({
      request: request(
        goalQuery({
          metrics: ["visitors"],
          order_by: [["event:goal", "desc"]],
          pagination: { limit: 1, offset: 0 },
        }),
      ),
      context: context({ sessionAnalytics: breakdown(), goalRows }),
    } as never);
    expect(res.status).toBe(200);
    const body = await res.json<{ results: { dimensions: string[] }[] }>();
    expect(body.results).toHaveLength(1);
    expect(body.results[0].dimensions).toEqual(["thanks"]);
  });

  test("disallowed metric → 400", async () => {
    const res = await action({
      request: request(goalQuery({ metrics: ["visitors", "pageviews"] })),
      context: context({ sessionAnalytics: breakdown(), goalRows }),
    } as never);
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: "event:goal supports only visitors, events and conversion_rate",
    });
  });

  test("conversion_rate without goal dimension or filter → 400", async () => {
    const res = await action({
      request: request({
        site_id: "example.com",
        metrics: ["conversion_rate"],
        date_range: ["2026-08-01", "2026-08-02"],
      }),
      context: context({ sessionAnalytics: breakdown(), goalRows }),
    } as never);
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: "conversion_rate requires an event:goal filter or dimension",
    });
  });

  test("goal filter + conversion_rate → aggregate", async () => {
    const res = await action({
      request: request({
        site_id: "example.com",
        metrics: ["conversion_rate"],
        date_range: ["2026-08-01", "2026-08-02"],
        filters: [["is", "event:goal", ["signup", "thanks"]]],
      }),
      context: context({ sessionAnalytics: breakdown(), goalRows }),
    } as never);
    expect(res.status).toBe(200);
    const body = await res.json<{ results: { metrics: number[] }[] }>();
    expect(body.results).toEqual([{ dimensions: [], metrics: [12] }]);
  });

  test("unknown goal name → 400", async () => {
    const res = await action({
      request: request({
        site_id: "example.com",
        metrics: ["conversion_rate"],
        date_range: ["2026-08-01", "2026-08-02"],
        filters: [["is", "event:goal", ["nope"]]],
      }),
      context: context({ sessionAnalytics: breakdown(), goalRows }),
    } as never);
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ error: "Unknown goal: nope" });
  });

  test("contains on event:goal → 400", async () => {
    const res = await action({
      request: request({
        site_id: "example.com",
        metrics: ["conversion_rate"],
        date_range: ["2026-08-01", "2026-08-02"],
        filters: [["contains", "event:goal", ["signup"]]],
      }),
      context: context({ sessionAnalytics: breakdown(), goalRows }),
    } as never);
    expect(res.status).toBe(400);
  });
});

describe("revenue metrics", () => {
  const revGoalRows = [
    {
      id: "1",
      site_id: "example.com",
      name: "buy",
      type: "event",
      value: "buy",
      custom_props: "{}",
      currency: "USD",
      created_at: "2026-01-01",
    },
    {
      id: "2",
      site_id: "example.com",
      name: "free",
      type: "event",
      value: "free",
      custom_props: "{}",
      currency: null,
      created_at: "2026-01-02",
    },
    {
      id: "3",
      site_id: "example.com",
      name: "eur",
      type: "event",
      value: "eur",
      custom_props: "{}",
      currency: "EUR",
      created_at: "2026-01-03",
    },
  ];
  const revBreakdown = (over: Record<string, unknown> = {}) => ({
    getSessionMetrics: vi.fn(),
    getSessionBreakdown: vi.fn(),
    getBasicMetrics: vi.fn().mockResolvedValue({ rows: [{ visitors: 10, views: 10, events: 10 }] }),
    getGoalBreakdown: vi.fn().mockResolvedValue({
      visitors: 10,
      goals: [
        { uniques: 4, total: 6, revenue: { total: 123.456, count: 3 } },
        { uniques: 2, total: 2, revenue: null },
        { uniques: 1, total: 1, revenue: { total: 50, count: 1 } },
      ],
      anyUniques: 5,
      anyRevenue: { total: 173.456, count: 4 },
      ...over,
    }),
  });
  const base = (extra: Record<string, unknown> = {}) => ({
    site_id: "example.com",
    metrics: ["visitors"],
    date_range: ["2026-08-01", "2026-08-02"],
    ...extra,
  });

  test("event:goal rows carry per-goal revenue objects, null for non-revenue", async () => {
    const res = await action({
      request: request(
        base({ metrics: ["visitors", "total_revenue"], dimensions: ["event:goal"] }),
      ),
      context: context({ sessionAnalytics: revBreakdown(), goalRows: revGoalRows }),
    } as never);
    expect(res.status).toBe(200);
    const body = await res.json<{ results: { dimensions: string[]; metrics: unknown[] }[] }>();
    const rows = Object.fromEntries(body.results.map((r) => [r.dimensions[0], r.metrics]));
    expect(rows.buy[1]).toEqual({
      value: 123.46,
      currency: "USD",
      short: expect.any(String),
      long: "$123.46",
    });
    expect(rows.free[1]).toBeNull();
    expect(rows.eur[1]).toEqual(expect.objectContaining({ currency: "EUR", value: 50 }));
  });

  test("single-currency goal filter → aggregate object", async () => {
    const res = await action({
      request: request(
        base({ metrics: ["total_revenue"], filters: [["is", "event:goal", ["buy"]]] }),
      ),
      context: context({
        sessionAnalytics: revBreakdown({
          anyRevenue: { total: 123.456, count: 3 },
          goals: [{ uniques: 4, total: 6, revenue: { total: 123.456, count: 3 } }],
        }),
        goalRows: revGoalRows,
      }),
    } as never);
    expect(res.status).toBe(200);
    const body = await res.json<{ results: { metrics: unknown[] }[] }>();
    expect(body.results[0].metrics[0]).toEqual(
      expect.objectContaining({ value: 123.46, currency: "USD" }),
    );
  });

  test("multiple currencies → null + no_single_revenue_currency", async () => {
    const res = await action({
      request: request(
        base({
          metrics: ["total_revenue", "average_revenue"],
          filters: [["is", "event:goal", ["buy", "eur"]]],
        }),
      ),
      context: context({ sessionAnalytics: revBreakdown(), goalRows: revGoalRows }),
    } as never);
    expect(res.status).toBe(200);
    const body = await res.json<{
      results: { metrics: unknown[] }[];
      meta: { metric_warnings: Record<string, { code: string }> };
    }>();
    expect(body.results[0].metrics).toEqual([null, null]);
    expect(body.meta.metric_warnings.total_revenue.code).toBe("no_single_revenue_currency");
    expect(body.meta.metric_warnings.average_revenue.code).toBe("no_single_revenue_currency");
  });

  test("no revenue goals → no_revenue_goals_matching", async () => {
    const res = await action({
      request: request(
        base({ metrics: ["total_revenue"], filters: [["is", "event:goal", ["free"]]] }),
      ),
      context: context({ sessionAnalytics: revBreakdown(), goalRows: revGoalRows }),
    } as never);
    expect(res.status).toBe(200);
    const body = await res.json<{
      results: { metrics: unknown[] }[];
      meta: { metric_warnings: Record<string, { code: string }> };
    }>();
    expect(body.results[0].metrics).toEqual([null]);
    expect(body.meta.metric_warnings.total_revenue.code).toBe("no_revenue_goals_matching");
  });

  test("no dimension + visitors & total_revenue → null + warning, no goal query", async () => {
    const sessions = revBreakdown();
    const res = await action({
      request: request(base({ metrics: ["visitors", "total_revenue"] })),
      context: context({ sessionAnalytics: sessions, goalRows: [revGoalRows[0]] }),
    } as never);
    expect(res.status).toBe(200);
    const body = await res.json<{
      results: { metrics: unknown[] }[];
      meta: { metric_warnings: Record<string, { code: string }> };
    }>();
    expect(body.results[0].metrics).toEqual([10, null]);
    expect(body.meta.metric_warnings.total_revenue.code).toBe("no_revenue_goals_matching");
    expect(sessions.getGoalBreakdown).not.toHaveBeenCalled();
  });

  test("revenue with event:page dimension → 400", async () => {
    const res = await action({
      request: request(base({ metrics: ["total_revenue"], dimensions: ["event:page"] })),
      context: context({ sessionAnalytics: revBreakdown(), goalRows: revGoalRows }),
    } as never);
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: "total_revenue require no dimension or the event:goal dimension",
    });
  });

  test("order_by total_revenue sorts by value", async () => {
    const res = await action({
      request: request(
        base({
          metrics: ["visitors", "total_revenue"],
          dimensions: ["event:goal"],
          order_by: [["total_revenue", "desc"]],
        }),
      ),
      context: context({ sessionAnalytics: revBreakdown(), goalRows: revGoalRows }),
    } as never);
    expect(res.status).toBe(200);
    const body = await res.json<{ results: { dimensions: string[] }[] }>();
    expect(body.results.map((r) => r.dimensions[0])).toEqual(["buy", "eur", "free"]);
  });

  test("average_revenue with zero count → value 0", async () => {
    const res = await action({
      request: request(
        base({ metrics: ["average_revenue"], filters: [["is", "event:goal", ["buy"]]] }),
      ),
      context: context({
        sessionAnalytics: revBreakdown({ anyRevenue: { total: 0, count: 0 } }),
        goalRows: [revGoalRows[0]],
      }),
    } as never);
    expect(res.status).toBe(200);
    const body = await res.json<{ results: { metrics: { value: number }[] }[] }>();
    expect(body.results[0].metrics[0].value).toBe(0);
  });
});

describe("visit filters → generated Basin SQL", () => {
  // A real R2SQLAPI with a stubbed fetcher, so the assertions run against the
  // actual SQL sent to Basin.
  async function runQuery(body: Record<string, unknown>) {
    const fetcher = vi.fn(
      async () => new Response(JSON.stringify({ success: true, result: { rows: [] } })),
    );
    const api = new R2SQLAPI("acct", "bucket", "token", "noomers.events", fetcher as never);
    const response = await action({
      request: request(body),
      context: context({ sessionAnalytics: api }),
    } as never);
    const sql = fetcher.mock.calls.length
      ? (JSON.parse(fetcher.mock.calls[0][1].body as string).query as string)
      : "";
    return { response, sql };
  }

  const ROW_LEVEL: Record<string, string> = {
    "visit:country": "country",
    "visit:browser": "browser",
    "visit:browser_version": "browser_version",
    "visit:device": "device_type",
  };
  const VISIT_SOURCE: Record<string, string> = {
    "visit:utm_source": "utm_source",
    "visit:utm_medium": "utm_medium",
    "visit:utm_campaign": "utm_campaign",
    "visit:utm_term": "utm_term",
    "visit:utm_content": "utm_content",
  };
  // Filters that normalize stored values instead of comparing a bare column.
  const REFERRER_SQL =
    "regexp_replace(regexp_replace(referrer, '^(https?://)?(www[.])?', ''), '/+$', '')";
  const LANDING_PAGE_FIELDS = ["visit:source", "visit:referrer", ...Object.keys(VISIT_SOURCE)];

  test.each([...Object.entries(ROW_LEVEL), ...Object.entries(VISIT_SOURCE)])(
    "%s filters all four operators on %s",
    async (dimension, column) => {
      const value = dimension === "visit:device" ? "mobile" : "value-1";
      const base = { site_id: "example.com", metrics: ["visitors"], date_range: "7d" };

      const single = await runQuery({ ...base, filters: [["is", dimension, [value]]] });
      expect(single.response.status).toBe(200);
      expect(single.sql).toContain(`${column} = '${value}'`);

      const multi = await runQuery({ ...base, filters: [["is", dimension, [value, "other"]]] });
      expect(multi.sql).toContain(`${column} IN ('${value}', 'other')`);

      const negated = await runQuery({ ...base, filters: [["is_not", dimension, [value]]] });
      expect(negated.sql).toContain(`${column} <> '${value}'`);

      const contains = await runQuery({ ...base, filters: [["contains", dimension, ["sub"]]] });
      expect(contains.sql).toContain(`strpos(${column}, 'sub') > 0`);

      const containsNot = await runQuery({
        ...base,
        filters: [["contains_not", dimension, ["sub"]]],
      });
      expect(containsNot.sql).toContain(`strpos(${column}, 'sub') = 0`);
    },
  );

  test("source, referrer and utm_* filters go through the visit-source CTE; row-level filters do not", async () => {
    const base = { site_id: "example.com", metrics: ["visitors"], date_range: "7d" };
    for (const dimension of LANDING_PAGE_FIELDS) {
      const { sql } = await runQuery({ ...base, filters: [["is", dimension, ["x"]]] });
      expect(sql).toContain("visit_gaps");
      expect(sql).toContain("FIRST_VALUE");
    }
    for (const dimension of Object.keys(ROW_LEVEL)) {
      const { sql } = await runQuery({ ...base, filters: [["is", dimension, ["x"]]] });
      expect(sql).not.toContain("visit_gaps");
    }
  });

  test("visit:referrer filters compare the normalized referrer expression", async () => {
    const base = { site_id: "example.com", metrics: ["visitors"], date_range: "7d" };
    for (const [operator, predicate] of [
      ["is", `${REFERRER_SQL} = 'google.com'`],
      ["is_not", `${REFERRER_SQL} <> 'google.com'`],
      ["contains", `strpos(${REFERRER_SQL}, 'google.com') > 0`],
      ["contains_not", `strpos(${REFERRER_SQL}, 'google.com') = 0`],
    ] as const) {
      const { response, sql } = await runQuery({
        ...base,
        filters: [[operator, "visit:referrer", ["google.com"]]],
      });
      expect(response.status).toBe(200);
      expect(sql).toContain(predicate);
    }
  });

  test("full-URL and bare-host referrer filters generate the same predicate", async () => {
    const base = { site_id: "example.com", metrics: ["visitors"], date_range: "7d" };
    for (const value of ["https://www.google.com/", "google.com"]) {
      const { sql } = await runQuery({
        ...base,
        filters: [["is", "visit:referrer", [value]]],
      });
      expect(sql).toContain(`${REFERRER_SQL} = 'google.com'`);
      expect(sql).not.toContain("'https://www.google.com/'");
    }
    const { sql } = await runQuery({
      ...base,
      filters: [["is", "visit:referrer", ["https://t.co/abc"]]],
    });
    expect(sql).toContain(`${REFERRER_SQL} = 't.co/abc'`);
  });

  test("a referrer contains value that strips to empty keeps the raw value", async () => {
    const { sql } = await runQuery({
      site_id: "example.com",
      metrics: ["visitors"],
      date_range: "7d",
      filters: [["contains", "visit:referrer", ["https://"]]],
    });
    expect(sql).toContain(`strpos(${REFERRER_SQL}, 'https://') > 0`);
  });

  test.each([
    ["is", "END = 'value-1'"],
    ["is_not", "END <> 'value-1'"],
    ["contains", "END, 'value-1') > 0"],
    ["contains_not", "END, 'value-1') = 0"],
  ] as const)("visit:source filter %s folds the source CASE expression", async (op, tail) => {
    const { response, sql } = await runQuery({
      site_id: "example.com",
      metrics: ["visitors"],
      date_range: "7d",
      filters: [[op, "visit:source", ["value-1"]]],
    });
    expect(response.status).toBe(200);
    expect(sql).toContain("CASE lower(CASE WHEN utm_source <> '' THEN utm_source");
    expect(sql).toContain(tail);
  });

  test("visit:source is/is_not resolve assistant aliases to names", async () => {
    const base = { site_id: "example.com", metrics: ["visitors"], date_range: "7d" };
    const { sql } = await runQuery({
      ...base,
      filters: [["is", "visit:source", ["chatgpt.com"]]],
    });
    expect(sql).toContain("END = 'ChatGPT'");
    const multi = await runQuery({
      ...base,
      filters: [["is_not", "visit:source", ["chatgpt.com", "other.example"]]],
    });
    expect(multi.sql).toContain("NOT IN ('ChatGPT', 'other.example')");
  });

  test("visit:source filter lands on the visit's first pageview via FIRST_VALUE", async () => {
    const { sql } = await runQuery({
      site_id: "example.com",
      metrics: ["visitors"],
      date_range: "7d",
      filters: [["is", "visit:source", ["ChatGPT"]]],
    });
    expect(sql).toContain("visit_gaps");
    expect(sql).toContain("FIRST_VALUE(utm_source)");
    expect(sql).toContain("FIRST_VALUE(referrer)");
  });

  test("filter values are escaped in the generated SQL", async () => {
    const { sql } = await runQuery({
      site_id: "example.com",
      metrics: ["visitors"],
      date_range: "7d",
      filters: [
        ["is", "visit:referrer", ["O'Reilly"]],
        ["contains", "visit:utm_campaign", ["back\\slash"]],
      ],
    });
    expect(sql).toContain(`${REFERRER_SQL} = 'O''Reilly'`);
    expect(sql).toContain("strpos(utm_campaign, 'back\\\\slash') > 0");
  });

  test.each([
    [["is", "visit:referrer", ["Direct / None"]], `${REFERRER_SQL} = ''`],
    [["is_not", "visit:referrer", ["Direct / None"]], `${REFERRER_SQL} <> ''`],
    [["is", "visit:source", ["Direct / None"]], "END = ''"],
    [["is_not", "visit:source", ["Direct / None"]], "END <> ''"],
    [["is", "visit:utm_source", ["(not set)"]], "utm_source = ''"],
    [["is", "visit:browser", ["(not set)"]], "browser = ''"],
    [["is", "visit:browser_version", ["(not set)"]], "browser_version = ''"],
    [["is", "visit:device", ["Desktop", "(not set)"]], "device_type IN ('desktop', '')"],
    [["contains", "visit:device", ["Mob"]], "strpos(device_type, 'mob') > 0"],
    [["is", "visit:country", ["US"]], "country = 'US'"],
  ])("label values normalize in SQL: %j → %s", async (filter, predicate) => {
    const { response, sql } = await runQuery({
      site_id: "example.com",
      metrics: ["visitors"],
      date_range: "7d",
      filters: [filter],
    });
    expect(response.status).toBe(200);
    expect(sql).toContain(predicate);
    // The normalized echo returns exactly what the caller sent.
    const body = await response.json<{ query: { filters: unknown[] } }>();
    expect(body.query.filters).toEqual([filter]);
  });

  test.each(["visit:os", "visit:entry_page"])(
    "%s stays unsupported as a filter",
    async (dimension) => {
      const { response } = await runQuery({
        site_id: "example.com",
        metrics: ["visitors"],
        date_range: "7d",
        filters: [["is", dimension, ["x"]]],
      });
      expect(response.status).toBe(400);
      const body = await response.json<{ error: string }>();
      expect(body.error).toContain(`Unsupported filter dimension "${dimension}". Supported: `);
      for (const supported of [
        "event:page",
        "event:hostname",
        "event:name",
        "visit:source",
        "visit:referrer",
        "visit:utm_source",
        "visit:utm_medium",
        "visit:utm_campaign",
        "visit:utm_term",
        "visit:utm_content",
        "visit:country",
        "visit:browser",
        "visit:browser_version",
        "visit:device",
        "event:goal",
      ]) {
        expect(body.error).toContain(supported);
      }
    },
  );
});
