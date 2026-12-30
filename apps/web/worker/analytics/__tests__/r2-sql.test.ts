import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { R2SQLAPI } from "../r2-sql";

// workerd provides a real `caches.default` that persists across tests and
// would poison fetcher call expectations; remove it for this suite.
beforeEach(() => {
  Object.defineProperty(globalThis, "caches", { value: {}, writable: true, configurable: true });
});

function successResponse(rows: unknown[]) {
  return new Response(JSON.stringify({ success: true, result: { rows } }), { status: 200 });
}

function createR2SqlApi(
  rows: unknown[],
  options: {
    account?: string;
    bucket?: string;
    token?: string;
    table?: string;
    importTable?: string;
    fetcher?: ReturnType<typeof vi.fn>;
  } = {},
) {
  const fetcher = options.fetcher ?? vi.fn().mockResolvedValue(successResponse(rows));
  const api = new R2SQLAPI(
    options.account ?? "account",
    options.bucket ?? "bucket",
    options.token ?? "token",
    options.table ?? "analytics.events",
    fetcher as typeof fetch,
    options.importTable,
  );
  const bodyOf = (index = 0) =>
    JSON.parse(String((fetcher.mock.calls[index][1] as RequestInit).body));
  const queryOf = (index = 0): string => bodyOf(index).query as string;
  return { api, fetcher, bodyOf, queryOf };
}

describe("R2SQLAPI", () => {
  test("builds a 30-minute session query and maps summary metrics", async () => {
    const { api, fetcher, bodyOf } = createR2SqlApi(
      [
        {
          views: "12",
          events: "16",
          visitors: 5,
          visits: "7",
          bounces: "2",
          average_visit_duration: "64.5",
        },
      ],
      { account: "account/id", bucket: "events bucket", token: "secret-token" },
    );

    const metrics = await api.getSessionMetrics(
      "example\\'s site",
      new Date("2026-08-01T00:00:00.000Z"),
      new Date("2026-08-01T12:00:00.000Z"),
      { path: "/pricing" },
    );

    expect(metrics).toEqual({
      views: 12,
      events: 16,
      visitors: 5,
      visits: 7,
      bounces: 2,
      averageVisitDuration: 64.5,
    });
    expect(fetcher).toHaveBeenCalledWith(
      "https://api.sql.cloudflarestorage.com/api/v1/accounts/account%2Fid/basin-sql/query/events%20bucket",
      expect.objectContaining({
        method: "POST",
        headers: {
          Authorization: "Bearer secret-token",
          "Content-Type": "application/json",
        },
      }),
    );
    const requestBody = bodyOf();
    expect(requestBody.warehouse).toBe("account/id_events bucket");
    const query = requestBody.query as string;
    expect(query).toContain("FROM analytics.events");
    expect(query).toContain("site_id = 'example\\\\''s site'");
    expect(query).toContain("received_at >= '2026-08-01T00:00:00.000Z'");
    expect(query).toContain("CASE WHEN pathname = '/pricing'");
    expect(query).toContain("THEN 1 ELSE 0 END AS matches_filter");
    expect(query).toContain("received_at < '2026-08-02T00:00:00.000Z'");
    expect(query).toContain("LAG(event_ts) OVER");
    expect(query).toContain(">= 1800");
    expect(query).toContain("interactive_events <= 1");
    expect(query).toContain("pageviews > 0");
    expect(query).toContain("matching_events > 0");
  });

  test("calls the injected fetcher with the global receiver, not the R2SQLAPI instance", async () => {
    const fetcher = vi.fn(function (_url: string | Request | URL, _init?: RequestInit) {
      return Promise.resolve(successResponse([]));
    });
    const { api, bodyOf } = createR2SqlApi([], { fetcher });

    await api.query("SELECT 1");

    expect(fetcher.mock.contexts[0]).not.toBeInstanceOf(R2SQLAPI);
    expect(fetcher).toHaveBeenCalledWith(
      "https://api.sql.cloudflarestorage.com/api/v1/accounts/account/basin-sql/query/bucket",
      expect.objectContaining({
        method: "POST",
        headers: {
          Authorization: "Bearer token",
          "Content-Type": "application/json",
        },
      }),
    );
    const requestBody = bodyOf();
    expect(requestBody).toEqual({
      warehouse: "account_bucket",
      query: "SELECT 1",
    });
  });

  test("returns zeroes when the query has no rows", async () => {
    const { api } = createR2SqlApi([]);

    await expect(
      api.getSessionMetrics(
        "example.com",
        new Date("2026-08-01T00:00:00.000Z"),
        new Date("2026-08-02T00:00:00.000Z"),
      ),
    ).resolves.toEqual({
      views: 0,
      events: 0,
      visitors: 0,
      visits: 0,
      bounces: 0,
      averageVisitDuration: null,
    });
  });

  test("builds session-aware dimension breakdowns", async () => {
    const { api, queryOf } = createR2SqlApi([
      {
        dimension: "/pricing",
        views: "8",
        events: "10",
        visitors: "4",
        visits: "5",
        bounces: "2",
        average_visit_duration: "35.5",
      },
    ]);

    await expect(
      api.getSessionBreakdown(
        "example.com",
        new Date("2026-08-01T00:00:00.000Z"),
        new Date("2026-08-02T00:00:00.000Z"),
        { host: "example.com" },
        "event:page",
      ),
    ).resolves.toEqual({
      rows: [
        {
          dimension: "/pricing",
          views: 8,
          events: 10,
          visitors: 4,
          visits: 5,
          bounces: 2,
          averageVisitDuration: 35.5,
        },
      ],
    });

    const query = queryOf();
    expect(query).toContain("hostname = 'example.com'");
    expect(query).toContain("pathname AS dimension");
    expect(query).toContain(
      "FIRST_VALUE(dimension_value ORDER BY event_ts, event_id) FILTER (WHERE event_type = 'pageview') AS entry_page",
    );
    expect(query).not.toContain("MIN_BY");
    expect(query).toContain("SELECT visitor_id, session_number, entry_page AS dimension");
    expect(query).toContain("sessions.interactive_events <= 1");
    expect(query).toContain("LEFT JOIN session_metrics");
    expect(query).toContain("LIMIT 10001");
  });

  test("builds lightweight aggregate queries for basic metrics", async () => {
    const { api, queryOf } = createR2SqlApi([
      { dimension: "/pricing", visitors: "4", views: "8", events: "10" },
    ]);

    await expect(
      api.getBasicMetrics(
        "example.com",
        new Date("2026-08-01T10:15:00.250Z"),
        new Date("2026-08-01T12:05:00.750Z"),
        { host: "example.com" },
        "event:page",
      ),
    ).resolves.toEqual({
      rows: [
        {
          dimension: "/pricing",
          visitors: 4,
          views: 8,
          events: 10,
        },
      ],
    });

    const query = queryOf();
    expect(query).toContain("received_at >= '2026-08-01T10:15:00.250Z'");
    expect(query).toContain("received_at < '2026-08-01T12:05:00.750Z'");
    expect(query).toContain("hostname = 'example.com'");
    expect(query).toContain("pathname AS dimension");
    expect(query).toContain("event_type <> 'engagement'");
  });

  test("selects every filterable column so basic metrics can be filtered", async () => {
    const { api, queryOf } = createR2SqlApi([]);
    await api.getBasicMetrics(
      "example.com",
      new Date("2026-08-01T00:00:00.000Z"),
      new Date("2026-08-02T00:00:00.000Z"),
      { country: "US", utmSource: "newsletter" },
      "event:name",
    );
    const query = queryOf();
    const cte = query.slice(0, query.indexOf("events AS (\n                SELECT"));
    expect(cte).toContain("country");
    expect(cte).toContain("utm_source");
    expect(query).toContain("country = 'US' AND utm_source = 'newsletter'");
  });

  test("matches source filters against the visit's landing page", async () => {
    const { api, queryOf } = createR2SqlApi([]);
    await api.getBasicMetrics(
      "example.com",
      new Date("2026-08-01T10:00:00.000Z"),
      new Date("2026-08-02T00:00:00.000Z"),
      { utmCampaign: "launch", country: "US" },
      "event:name",
    );
    const query = queryOf().replace(/\s+/g, " ");
    expect(query).toContain(
      "FIRST_VALUE(utm_campaign) OVER ( PARTITION BY visitor_id, visit_number ORDER BY CASE WHEN event_type = 'pageview' THEN 0 WHEN event_type = 'engagement' THEN 2 ELSE 1 END, received_at, event_id ) END AS utm_campaign",
    );
    expect(query.match(/FIRST_VALUE/g)).toHaveLength(1);
    // Visits already in progress keep their landing page, but only the range is counted.
    expect(query).toContain("received_at >= '2026-08-01T00:00:00.000Z'");
    expect(query).toContain("event_ts >= TRY_CAST('2026-08-01T10:00:00.000Z' AS TIMESTAMP)");
  });

  test("skips visit reconstruction when no source filter is set", async () => {
    const { api, queryOf } = createR2SqlApi([]);
    await api.getBasicMetrics(
      "example.com",
      new Date("2026-08-01T10:00:00.000Z"),
      new Date("2026-08-02T00:00:00.000Z"),
      { path: "/pricing" },
      "event:name",
    );
    expect(queryOf()).not.toContain("visit_number");
    expect(queryOf()).not.toContain("2026-08-01T00:00:00.000Z");
  });

  test("lists the property keys of the filtered events", async () => {
    const { api, queryOf } = createR2SqlApi([
      { event_properties: '{"plan":"pro","seats":3}' },
      { event_properties: '{"billing":"annual","plan":"free"}' },
    ]);
    await expect(
      api.getEventPropertyKeys(
        "example.com",
        new Date("2026-08-01T10:00:00.000Z"),
        new Date("2026-08-02T00:00:00.000Z"),
        { name: "it's", utmSource: "newsletter" },
      ),
    ).resolves.toEqual(["billing", "plan", "seats"]);
    expect(queryOf()).toContain("received_at >= '2026-08-01T00:00:00.000Z'");
    expect(queryOf()).toContain("received_at >= '2026-08-01T10:00:00.000Z'");
    expect(queryOf()).toContain("event_name = 'it''s'");
    expect(queryOf()).toContain("LIMIT 1000");
  });

  test("renders Stats API filter operators", async () => {
    const { api, queryOf } = createR2SqlApi([]);

    await api.getBasicMetrics(
      "example.com",
      new Date("2026-08-01T00:00:00.000Z"),
      new Date("2026-08-02T00:00:00.000Z"),
      [
        { field: "host", operator: "is_not", values: ["internal.example", "preview.example"] },
        { field: "path", operator: "contains", values: ["pricing", "plans"] },
        { field: "path", operator: "contains_not", values: ["internal"] },
      ],
      "event:page",
    );

    const query = queryOf();
    expect(query).toContain("pathname AS dimension");
    expect(query).toContain("hostname NOT IN ('internal.example', 'preview.example')");
    expect(query).toContain("strpos(pathname, 'pricing') > 0 OR strpos(pathname, 'plans') > 0");
    expect(query).toContain("strpos(pathname, 'internal') = 0");
  });

  test("uses visit start for session time buckets", async () => {
    const { api, queryOf } = createR2SqlApi([]);

    await api.getSessionBreakdown(
      "example.com",
      new Date("2026-08-01T00:00:00.000Z"),
      new Date("2026-08-02T00:00:00.000Z"),
      {},
      "time:hour",
    );
    const query = queryOf();
    expect(query).toContain("date_trunc('hour', event_ts) AS dimension");
    expect(query).toContain("date_trunc('hour', visit_start) AS dimension");
  });

  test("uses explicit UTC boundaries for reporting-timezone buckets", async () => {
    const { api, queryOf } = createR2SqlApi([]);

    await api.getSessionBreakdown(
      "example.com",
      new Date("2026-03-08T08:00:00.000Z"),
      new Date("2026-03-09T07:00:00.000Z"),
      {},
      "time:day",
      [
        {
          label: "2026-03-08",
          start: new Date("2026-03-08T08:00:00.000Z"),
          end: new Date("2026-03-09T07:00:00.000Z"),
        },
      ],
    );
    const query = queryOf();
    expect(query).toContain("WHEN event_ts >= TRY_CAST('2026-03-08T08:00:00.000Z' AS TIMESTAMP)");
    expect(query).toContain("event_ts < TRY_CAST('2026-03-09T07:00:00.000Z' AS TIMESTAMP)");
    expect(query).toContain("THEN '2026-03-08'");
    expect(query).toContain("WHEN visit_start >= TRY_CAST");
  });

  test("renders server-side bounded pagination and count for basic metrics", async () => {
    const { api, queryOf } = createR2SqlApi([
      { dimension: "/two", visitors: "5", views: "8", events: "9", total_rows: "3" },
    ]);

    const result = await api.getBasicMetrics(
      "example.com",
      new Date("2026-08-01T00:00:00.000Z"),
      new Date("2026-08-02T00:00:00.000Z"),
      {},
      "event:page",
      undefined,
      {
        orderBy: [{ field: "visitors", direction: "desc" }],
        pagination: { limit: 1, offset: 1 },
        count: true,
      },
    );

    expect(result).toEqual({
      rows: [{ dimension: "/two", visitors: 5, views: 8, events: 9 }],
      totalRows: 3,
    });
    const query = queryOf();
    expect(query).toContain("ROW_NUMBER() OVER (ORDER BY visitors DESC, dimension ASC) AS row_num");
    expect(query).toContain("COUNT(*) OVER () AS total_rows");
    expect(query).toContain("WHERE row_num > 1");
    expect(query).toContain("AND row_num <= 2");
    expect(query).toContain("SELECT dimension, visitors, views, events, total_rows");
    expect(query).not.toContain("LIMIT 10001");
  });

  test("renders server-side pagination with derived session metric ordering", async () => {
    const { api, queryOf } = createR2SqlApi([
      {
        dimension: "/pricing",
        views: "8",
        events: "10",
        visitors: "4",
        visits: "5",
        bounces: "2",
        average_visit_duration: "35.5",
      },
    ]);

    const result = await api.getSessionBreakdown(
      "example.com",
      new Date("2026-08-01T00:00:00.000Z"),
      new Date("2026-08-02T00:00:00.000Z"),
      {},
      "event:page",
      undefined,
      {
        orderBy: [{ field: "bounce_rate", direction: "desc" }],
        pagination: { limit: 5, offset: 0 },
        count: true,
      },
    );

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].dimension).toBe("/pricing");
    const query = queryOf();
    expect(query).toContain(
      "ORDER BY CASE WHEN visits > 0 THEN bounces / visits * 100 ELSE 0 END DESC, dimension ASC",
    );
    expect(query).toContain("COUNT(*) OVER () AS total_rows");
    expect(query).toContain("WHERE row_num > 0");
    expect(query).toContain("AND row_num <= 5");
    expect(query).not.toContain("LIMIT 10001");
  });

  test("renders dimension ordering for paginated time breakdowns", async () => {
    const { api, queryOf } = createR2SqlApi([]);

    await api.getSessionBreakdown(
      "example.com",
      new Date("2026-08-01T00:00:00.000Z"),
      new Date("2026-08-02T00:00:00.000Z"),
      {},
      "time:day",
      undefined,
      { orderBy: [{ field: "dimension", direction: "asc" }], pagination: { limit: 10, offset: 0 } },
    );
    const query = queryOf();
    expect(query).toContain("ROW_NUMBER() OVER (ORDER BY dimension ASC) AS row_num");
    expect(query).toContain("WHERE row_num > 0");
    expect(query).toContain("AND row_num <= 10");
  });

  test("counts an empty deep page with a fallback count query", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(successResponse([]))
      .mockResolvedValueOnce(successResponse([{ total: "3" }]));
    const { api, queryOf } = createR2SqlApi([], { fetcher });

    const result = await api.getSessionBreakdown(
      "example.com",
      new Date("2026-08-01T00:00:00.000Z"),
      new Date("2026-08-02T00:00:00.000Z"),
      {},
      "event:page",
      undefined,
      {
        orderBy: [{ field: "visitors", direction: "desc" }],
        pagination: { limit: 5, offset: 100 },
        count: true,
      },
    );

    expect(result).toEqual({ rows: [], totalRows: 3 });
    expect(fetcher).toHaveBeenCalledTimes(2);
    const countQuery = queryOf(1);
    expect(countQuery).toContain("SELECT COUNT(*) AS total FROM grouped");
    expect(countQuery).not.toContain("OFFSET");
  });

  test("counts an empty deep page for basic metrics with a fallback query", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(successResponse([]))
      .mockResolvedValueOnce(successResponse([{ total: "7" }]));
    const { api, queryOf } = createR2SqlApi([], { fetcher });

    const result = await api.getBasicMetrics(
      "example.com",
      new Date("2026-08-01T00:00:00.000Z"),
      new Date("2026-08-02T00:00:00.000Z"),
      {},
      "event:page",
      undefined,
      {
        orderBy: [{ field: "visitors", direction: "desc" }],
        pagination: { limit: 5, offset: 50 },
        count: true,
      },
    );

    expect(result).toEqual({ rows: [], totalRows: 7 });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  test("rejects unsupported order fields for basic metrics", async () => {
    const { api } = createR2SqlApi([]);

    await expect(
      api.getBasicMetrics(
        "example.com",
        new Date("2026-08-01T00:00:00.000Z"),
        new Date("2026-08-02T00:00:00.000Z"),
        {},
        "event:page",
        undefined,
        { orderBy: [{ field: "visits", direction: "desc" }], pagination: { limit: 1, offset: 0 } },
      ),
    ).rejects.toThrow("Unsupported R2 order field for basic metrics: visits");
  });

  test("surfaces R2 SQL errors", async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response("query rejected", { status: 400 }));
    const { api } = createR2SqlApi([], { fetcher });

    await expect(api.query("SELECT 1")).rejects.toThrow(
      "R2 SQL query failed (400): query rejected",
    );
  });

  test("surfaces successful HTTP responses containing API errors", async () => {
    const fetcher = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          success: false,
          errors: [{ code: 40004, message: "Invalid query" }],
        }),
        { status: 200 },
      ),
    );
    const { api } = createR2SqlApi([], { fetcher });

    await expect(api.query("SELECT 1")).rejects.toThrow("40004: Invalid query");
  });

  test("deduplicates canonical event IDs before session metrics aggregation", async () => {
    const { api, queryOf } = createR2SqlApi([
      {
        views: "1",
        events: "1",
        visitors: "1",
        visits: "1",
        bounces: "0",
        average_visit_duration: "8",
      },
    ]);

    await api.getSessionMetrics(
      "example.com",
      new Date("2026-08-01T00:00:00.000Z"),
      new Date("2026-08-02T00:00:00.000Z"),
    );

    const query = queryOf();
    expect(query).toMatch(/ROW_NUMBER\(\)\s*OVER\s*\(\s*PARTITION BY COALESCE\(event_id, ''\)/);
    expect(query).toContain("(COALESCE(event_id, '') = '' OR duplicate_rank = 1)");
    expect(query.indexOf("(COALESCE(event_id, '') = '' OR duplicate_rank = 1)")).toBeLessThan(
      query.indexOf("sessions AS ("),
    );
    expect(query).toContain("ORDER BY received_at, visitor_id, event_type, event_id");
  });

  test("deduplicates canonical event IDs before basic metrics aggregation", async () => {
    const { api, queryOf } = createR2SqlApi([]);

    await api.getBasicMetrics(
      "example.com",
      new Date("2026-08-01T00:00:00.000Z"),
      new Date("2026-08-02T00:00:00.000Z"),
      {},
      "event:page",
    );

    const query = queryOf();
    expect(query).toMatch(/ROW_NUMBER\(\)\s*OVER\s*\(\s*PARTITION BY COALESCE\(event_id, ''\)/);
    expect(query).toContain("(COALESCE(event_id, '') = '' OR duplicate_rank = 1)");
    expect(query.indexOf("(COALESCE(event_id, '') = '' OR duplicate_rank = 1)")).toBeLessThan(
      query.indexOf("GROUP BY dimension"),
    );
  });

  test("deduplicates canonical event IDs before session breakdown sessionization", async () => {
    const { api, queryOf } = createR2SqlApi([]);

    await api.getSessionBreakdown(
      "example.com",
      new Date("2026-08-01T00:00:00.000Z"),
      new Date("2026-08-02T00:00:00.000Z"),
      {},
      "event:page",
    );

    const query = queryOf();
    expect(query).toMatch(/ROW_NUMBER\(\)\s*OVER\s*\(\s*PARTITION BY COALESCE\(event_id, ''\)/);
    expect(query).toContain("(COALESCE(event_id, '') = '' OR duplicate_rank = 1)");
    const dedupeFilterIndex = query.indexOf("(COALESCE(event_id, '') = '' OR duplicate_rank = 1)");
    expect(dedupeFilterIndex).toBeLessThan(query.indexOf("sessions AS ("));
    expect(dedupeFilterIndex).toBeLessThan(query.indexOf("event_metrics AS ("));
  });

  test("preserves empty and missing event IDs during deduplication", async () => {
    const { api, queryOf } = createR2SqlApi([]);

    await api.getBasicMetrics(
      "example.com",
      new Date("2026-08-01T00:00:00.000Z"),
      new Date("2026-08-02T00:00:00.000Z"),
      {},
      "event:page",
    );

    const query = queryOf();
    expect(query).toContain("COALESCE(event_id, '')");
    expect(query).toContain("= '' OR duplicate_rank = 1)");
    expect(query).not.toContain("PARTITION BY event_id");
  });

  test("applies deduplication in paginated session breakdown count fallback", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(successResponse([]))
      .mockResolvedValueOnce(successResponse([{ total: "0" }]));
    const { api, queryOf } = createR2SqlApi([], { fetcher });

    await api.getSessionBreakdown(
      "example.com",
      new Date("2026-08-01T00:00:00.000Z"),
      new Date("2026-08-02T00:00:00.000Z"),
      {},
      "event:page",
      undefined,
      { pagination: { limit: 5, offset: 10 }, count: true },
    );

    expect(fetcher).toHaveBeenCalledTimes(2);
    const countQuery = queryOf(1);
    expect(countQuery).toMatch(
      /ROW_NUMBER\(\)\s*OVER\s*\(\s*PARTITION BY COALESCE\(event_id, ''\)/,
    );
    expect(countQuery).toContain("(COALESCE(event_id, '') = '' OR duplicate_rank = 1)");
  });

  test("applies deduplication in paginated basic metrics count fallback", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(successResponse([]))
      .mockResolvedValueOnce(successResponse([{ total: "0" }]));
    const { api, queryOf } = createR2SqlApi([], { fetcher });

    await api.getBasicMetrics(
      "example.com",
      new Date("2026-08-01T00:00:00.000Z"),
      new Date("2026-08-02T00:00:00.000Z"),
      {},
      "event:page",
      undefined,
      { pagination: { limit: 5, offset: 10 }, count: true },
    );

    expect(fetcher).toHaveBeenCalledTimes(2);
    const countQuery = queryOf(1);
    expect(countQuery).toMatch(
      /ROW_NUMBER\(\)\s*OVER\s*\(\s*PARTITION BY COALESCE\(event_id, ''\)/,
    );
    expect(countQuery).toContain("(COALESCE(event_id, '') = '' OR duplicate_rank = 1)");
  });

  test("rejects unsafe table names", () => {
    expect(
      () => new R2SQLAPI("account", "bucket", "token", "analytics.events; DROP TABLE events"),
    ).toThrow("namespace.table format");
  });

  test("rejects malformed successful responses", async () => {
    const fetcher = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ success: true }), {
        status: 200,
      }),
    );
    const { api } = createR2SqlApi([], { fetcher });

    await expect(api.query("SELECT 1")).rejects.toThrow("invalid response");
  });
});

describe("query cache", () => {
  function mockCache() {
    const stored: { response: Response | null } = { response: null };
    const cache = {
      match: vi.fn(async () => undefined),
      put: vi.fn(async (_key: Request, res: Response) => {
        stored.response = res;
      }),
    };
    vi.stubGlobal("caches", { default: cache });
    return { cache, stored };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("uses 24h TTL when the range ended over 10 minutes ago", async () => {
    const { stored } = mockCache();
    const { api } = createR2SqlApi([{ n: 1 }], { account: "acct", table: "noomers.events" });
    await api.query("SELECT 1", Date.now() - 60 * 60 * 1000);
    expect(stored.response?.headers.get("cache-control")).toBe("public, max-age=86400");
  });

  test("uses 60s TTL when the range is near-current", async () => {
    const { stored } = mockCache();
    const { api } = createR2SqlApi([{ n: 1 }], { account: "acct", table: "noomers.events" });
    await api.query("SELECT 1", Date.now());
    expect(stored.response?.headers.get("cache-control")).toBe("public, max-age=60");
  });

  test("does not cache errors", async () => {
    const { cache } = mockCache();
    const fetcher = vi.fn(async () => new Response("boom", { status: 500 }));
    const { api } = createR2SqlApi([], { account: "acct", table: "noomers.events", fetcher });
    await expect(api.query("SELECT 1")).rejects.toThrow();
    expect(cache.put).not.toHaveBeenCalled();
  });
});

describe("entry/exit page dimensions", () => {
  const captured = async (dimension: Parameters<R2SQLAPI["getSessionBreakdown"]>[4]) => {
    const { api, queryOf } = createR2SqlApi([], { account: "acct", table: "noomers.events" });
    await api.getSessionBreakdown(
      "example.com",
      new Date("2026-08-01T00:00:00.000Z"),
      new Date("2026-08-02T00:00:00.000Z"),
      {},
      dimension,
    );
    return queryOf();
  };

  test("entry page uses the first pageview, deterministic on event_id", async () => {
    const query = await captured("visit:entry_page");
    expect(query).toContain(
      "FIRST_VALUE(dimension_value ORDER BY event_ts, event_id) FILTER (WHERE event_type = 'pageview') AS entry_page",
    );
    expect(query).not.toContain("AS exit_page");
    expect(query).toContain("SELECT visitor_id, session_number, entry_page AS dimension");
  });

  test("exit page adds the DESC aggregate and selects exit_page", async () => {
    const query = await captured("visit:exit_page");
    expect(query).toContain(
      "FIRST_VALUE(dimension_value ORDER BY event_ts DESC, event_id DESC) FILTER (WHERE event_type = 'pageview') AS exit_page",
    );
    expect(query).toContain("SELECT visitor_id, session_number, exit_page AS dimension");
  });

  test.each([
    ["visit:os", "operating_system"],
    ["visit:os_version", "operating_system_version"],
    ["visit:region", "region"],
    ["visit:city", "city"],
  ] as const)("%s selects %s from the session's first pageview", async (dimension, column) => {
    const query = await captured(dimension);
    expect(query).toContain(`${column} AS dimension_value`);
    expect(query).toContain(
      "FIRST_VALUE(dimension_value ORDER BY event_ts, event_id) FILTER (WHERE event_type = 'pageview') AS entry_page",
    );
    expect(query).toContain("SELECT visitor_id, session_number, entry_page AS dimension");
  });

  test("non-exit dimension contains no exit_page", async () => {
    const query = await captured("visit:country");
    expect(query).not.toContain("exit_page");
  });

  test("event:name throws for session metrics", async () => {
    const { api } = createR2SqlApi([], { account: "acct", table: "noomers.events" });
    await expect(
      api.getSessionBreakdown(
        "example.com",
        new Date("2026-08-01T00:00:00.000Z"),
        new Date("2026-08-02T00:00:00.000Z"),
        {},
        "event:name",
      ),
    ).rejects.toThrow("event:name does not support session metrics");
  });
});

describe("source and referrer expressions", () => {
  const REFERRER_SQL =
    "regexp_replace(regexp_replace(referrer, '^(https?://)?(www[.])?', ''), '/+$', '')";

  const breakdownQuery = async (
    dimension: Parameters<R2SQLAPI["getSessionBreakdown"]>[4],
    filters: Parameters<R2SQLAPI["getSessionBreakdown"]>[3] = {},
  ) => {
    const { api, queryOf } = createR2SqlApi([]);
    await api.getSessionBreakdown(
      "example.com",
      new Date("2026-08-01T00:00:00.000Z"),
      new Date("2026-08-02T00:00:00.000Z"),
      filters,
      dimension,
    );
    return queryOf().replace(/\s+/g, " ");
  };

  test("visit:referrer groups on the normalized referrer", async () => {
    const query = await breakdownQuery("visit:referrer");
    expect(query).toContain(`${REFERRER_SQL} AS dimension_value`);
  });

  test("visit:source folds referrer hosts and utm tags onto assistant names", async () => {
    const query = await breakdownQuery("visit:source");
    expect(query).toContain(
      "CASE lower(CASE WHEN utm_source <> '' THEN utm_source WHEN referrer <> '' THEN split_part(regexp_replace(referrer, '^([a-z][a-z0-9+.-]*://)?(www[.])?', ''), '/', 1) ELSE '' END)",
    );
    expect(query).toContain("WHEN 'chatgpt.com' THEN 'ChatGPT'");
    expect(query).toContain("WHEN 'com.openai.chatgpt' THEN 'ChatGPT'");
    expect(query).toContain("AS dimension_value");
  });

  test("funnel with a source filter rewrites both columns on the landing page", async () => {
    const { api, queryOf } = createR2SqlApi([]);
    await api.getFunnel(
      "example.com",
      new Date("2026-08-01T10:00:00.000Z"),
      new Date("2026-08-02T00:00:00.000Z"),
      [{ field: "source", operator: "is", values: ["chatgpt.com"] }],
      [
        { type: "pageview", value: "/" },
        { type: "event", value: "signup" },
      ],
    );
    const query = queryOf().replace(/\s+/g, " ");
    expect(query).toContain("visit_gaps");
    expect(query).toContain("FIRST_VALUE(utm_source)");
    expect(query).toContain("FIRST_VALUE(referrer)");
    expect(query).toContain("WHEN 'chatgpt.com' THEN 'ChatGPT'");
    expect(query).toContain("END = 'ChatGPT'");
  });
});

describe("getFunnel", () => {
  test("chains ordered steps per visitor and maps counts", async () => {
    const { api, queryOf } = createR2SqlApi([{ v_0: "10", v_1: 3 }]);
    const result = await api.getFunnel(
      "example.com",
      new Date("2026-08-01T10:00:00.000Z"),
      new Date("2026-08-02T00:00:00.000Z"),
      { utmSource: "newsletter" },
      [
        { type: "pageview", value: "/" },
        { type: "event", value: "it's" },
      ],
    );
    expect(result).toEqual([10, 3]);
    const query = queryOf().replace(/\s+/g, " ");
    // The filter applies to the event that enters the funnel, not to later steps.
    expect(query).toContain(
      "MIN(CASE WHEN event_type = 'pageview' AND pathname = '/' AND utm_source = 'newsletter' THEN event_ts END) OVER (PARTITION BY visitor_id) AS ts_0 FROM events",
    );
    expect(query).toContain(
      "event_name = 'it''s' AND event_ts >= ts_0 THEN event_ts END) OVER (PARTITION BY visitor_id) AS ts_1 FROM reached_0",
    );
    expect(query.match(/utm_source = 'newsletter'/g)).toHaveLength(1);
    // Earlier events only identify the visit's source; the funnel starts at the range.
    expect(query).toContain("received_at >= '2026-08-01T00:00:00.000Z'");
    expect(query).toContain("received_at >= '2026-08-01T10:00:00.000Z' ),");
    expect(query).toContain("AND visitor_id <> '' AND event_type <> 'engagement'");
    expect(query).toContain("duplicate_rank = 1");
  });

  test("counts one pageview for only one of two consecutive page steps", async () => {
    const { api, queryOf } = createR2SqlApi([]);
    await api.getFunnel("example.com", new Date(0), new Date(1), {}, [
      { type: "pageview", value: "/docs/*" },
      { type: "pageview", value: "/docs/api" },
      { type: "event", value: "signup" },
    ]);
    const query = queryOf().replace(/\s+/g, " ");
    expect(query).toContain("strpos(pathname, '/docs/') = 1 AND TRUE");
    expect(query).toContain("pathname = '/docs/api' AND event_ts > ts_0");
    expect(query).toContain("event_name = 'signup' AND event_ts >= ts_1");
  });

  test("returns zeros when no rows match", async () => {
    const { api } = createR2SqlApi([]);
    await expect(
      api.getFunnel("example.com", new Date(0), new Date(1), {}, [
        { type: "pageview", value: "/" },
        { type: "event", value: "signup" },
      ]),
    ).resolves.toEqual([0, 0]);
  });
});

describe("getGoalBreakdown", () => {
  const captured = async (
    goals: Array<{
      type: "event" | "pageview";
      value: string;
      customProps: Record<string, string>;
    }>,
  ) => {
    const { api, queryOf } = createR2SqlApi(
      [{ visitors: 9, u_0: 3, t_0: 5, u_1: 2, t_1: 2, any_uniques: 4 }],
      { account: "acct", table: "noomers.events" },
    );
    const result = await api.getGoalBreakdown(
      "example.com",
      new Date("2026-08-01T00:00:00.000Z"),
      new Date("2026-08-02T00:00:00.000Z"),
      {},
      goals,
    );
    return {
      result,
      query: queryOf(),
    };
  };

  test("one query with per-goal u_i/t_i columns and any_uniques", async () => {
    const { result, query } = await captured([
      { type: "event", value: "signup", customProps: {} },
      { type: "pageview", value: "/thanks", customProps: {} },
    ]);
    expect(query).toContain("COUNT(DISTINCT visitor_id) AS visitors");
    expect(query).toMatch(/visitor_id <> ''\s+AND event_type <> 'engagement'/);
    expect(query).toContain(
      "COUNT(DISTINCT CASE WHEN (event_type <> 'engagement' AND event_name = 'signup') THEN visitor_id END) AS u_0",
    );
    expect(query).toContain(
      "SUM(CASE WHEN (event_type <> 'engagement' AND event_name = 'signup') THEN 1 ELSE 0 END) AS t_0",
    );
    expect(query).toContain(
      "COUNT(DISTINCT CASE WHEN (event_type = 'pageview' AND pathname = '/thanks') THEN visitor_id END) AS u_1",
    );
    expect(query).toContain(
      "COUNT(DISTINCT CASE WHEN (event_type <> 'engagement' AND event_name = 'signup') OR (event_type = 'pageview' AND pathname = '/thanks') THEN visitor_id END) AS any_uniques",
    );
    expect(result).toEqual({
      visitors: 9,
      goals: [
        { uniques: 3, total: 5, revenue: null },
        { uniques: 2, total: 2, revenue: null },
      ],
      anyUniques: 4,
      anyRevenue: null,
    });
  });

  test("page goals ending in * match by prefix; event goals stay literal", async () => {
    const { query } = await captured([
      { type: "pageview", value: "/it's/*", customProps: {} },
      { type: "event", value: "click*", customProps: {} },
    ]);
    expect(query).toContain("event_type = 'pageview' AND strpos(pathname, '/it''s/') = 1");
    expect(query).toContain("event_name = 'click*'");
  });

  test("custom props predicate escapes values", async () => {
    const { query } = await captured([
      { type: "event", value: "plan", customProps: { tier: "pro's" } },
    ]);
    expect(query).toContain("json_as_text(event_properties, 'tier') = 'pro''s'");
  });

  test("bad prop key throws", async () => {
    const { api } = createR2SqlApi([], { account: "a", bucket: "b", token: "t", table: "n.e" });
    await expect(
      api.getGoalBreakdown("s", new Date(), new Date(), {}, [
        { type: "event", value: "x", customProps: { "bad key!": "1" } },
      ]),
    ).rejects.toThrow("Invalid goal property key");
  });

  test("empty goals selects no per-goal columns", async () => {
    const { query, result } = await captured([]);
    expect(query).not.toContain(" u_0");
    expect(query).not.toContain("any_uniques");
    expect(result.goals).toEqual([]);
  });
});

describe("getGoalBreakdown revenue", () => {
  const captured = async (
    goals: Array<{
      type: "event" | "pageview";
      value: string;
      customProps: Record<string, string>;
      currency?: string | null;
    }>,
  ) => {
    const { api, queryOf } = createR2SqlApi(
      [
        {
          visitors: 9,
          u_0: 3,
          t_0: 5,
          r_0: 42.5,
          rc_0: 2,
          u_1: 1,
          t_1: 1,
          any_uniques: 4,
          any_rev_total: 42.5,
          any_rev_count: 2,
        },
      ],
      { account: "acct", table: "noomers.events" },
    );
    const result = await api.getGoalBreakdown(
      "example.com",
      new Date("2026-08-01T00:00:00.000Z"),
      new Date("2026-08-02T00:00:00.000Z"),
      {},
      goals,
    );
    return {
      result,
      query: queryOf(),
    };
  };

  test("revenue goals get r_i/rc_i columns with currency equality and TRY_CAST", async () => {
    const { result, query } = await captured([
      { type: "event", value: "buy", customProps: {}, currency: "USD" },
      { type: "event", value: "free", customProps: {} },
    ]);
    expect(query).toContain(
      "SUM(CASE WHEN (event_type <> 'engagement' AND event_name = 'buy') AND revenue_currency = 'USD' AND TRY_CAST(revenue_amount AS DOUBLE) IS NOT NULL THEN TRY_CAST(revenue_amount AS DOUBLE) ELSE 0 END) AS r_0",
    );
    expect(query).toContain("AS rc_0");
    expect(query).not.toContain("r_1");
    expect(query).toContain("revenue_amount, revenue_currency");
    expect(query).toContain("AS any_rev_total");
    expect(result.goals[0].revenue).toEqual({ total: 42.5, count: 2 });
    expect(result.goals[1].revenue).toBeNull();
    expect(result.anyRevenue).toEqual({ total: 42.5, count: 2 });
  });

  test("no revenue goals → no revenue columns or CTE fields", async () => {
    const { result, query } = await captured([{ type: "event", value: "x", customProps: {} }]);
    expect(query).not.toContain("revenue_");
    expect(result.goals[0].revenue).toBeNull();
    expect(result.anyRevenue).toBeNull();
  });
});

describe("ORDER BY without pagination", () => {
  test("getSessionBreakdown applies orderBy without pagination", async () => {
    const { api, queryOf } = createR2SqlApi([]);
    await api.getSessionBreakdown(
      "example.com",
      new Date("2026-08-01T00:00:00.000Z"),
      new Date("2026-08-02T00:00:00.000Z"),
      {},
      "event:page",
      undefined,
      { orderBy: [{ field: "visitors", direction: "desc" }] },
    );
    expect(queryOf()).toContain("ORDER BY visitors DESC, dimension ASC LIMIT 10001");
  });

  test("getBasicMetrics applies orderBy without pagination", async () => {
    const { api, queryOf } = createR2SqlApi([]);
    await api.getBasicMetrics(
      "example.com",
      new Date("2026-08-01T00:00:00.000Z"),
      new Date("2026-08-02T00:00:00.000Z"),
      {},
      "event:page",
      undefined,
      { orderBy: [{ field: "pageviews", direction: "desc" }] },
    );
    expect(queryOf()).toContain("ORDER BY views DESC, dimension ASC LIMIT 10001");
  });
});

describe("engagement events do not count as visitors", () => {
  test("event-based visitors in time breakdowns exclude engagement events", async () => {
    const { api, queryOf } = createR2SqlApi([]);
    await api.getSessionBreakdown(
      "example.com",
      new Date("2026-11-14T23:00:00.000Z"),
      new Date("2026-11-15T23:00:00.000Z"),
      {},
      "time:day",
      [
        {
          label: "2026-11-15",
          start: new Date("2026-11-14T23:00:00.000Z"),
          end: new Date("2026-11-15T23:00:00.000Z"),
        },
      ],
    );
    const query = queryOf();
    expect(query).toContain(
      "COUNT(DISTINCT CASE WHEN visitor_id <> '' AND event_type <> 'engagement' THEN visitor_id END) AS visitors",
    );
    expect(query).toContain("event_metrics.visitors");
  });
});

describe("query retries transient server errors", () => {
  const api = (fetcher: ReturnType<typeof vi.fn>) => createR2SqlApi([], { fetcher }).api;

  test("retries once after a 500 and returns rows", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(new Response("oops", { status: 500 }))
      .mockResolvedValueOnce(successResponse([{ n: 1 }]));
    await expect(api(fetcher).query("SELECT 1")).resolves.toEqual([{ n: 1 }]);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  test("throws after a second 500", async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response("oops", { status: 500 }));
    await expect(api(fetcher).query("SELECT 1")).rejects.toThrow("R2 SQL query failed (500): oops");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  test("does not retry a 400", async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response("bad", { status: 400 }));
    await expect(api(fetcher).query("SELECT 1")).rejects.toThrow("R2 SQL query failed (400): bad");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe("Basin SQL tenant-filter invariants", () => {
  // A hostile site_id must survive quoting in every generated query — never
  // bare — and must be applied once per physical table scan.
  const HOSTILE_SITE = "x'y";
  const start = new Date("2026-08-01T00:00:00.000Z");
  const end = new Date("2026-08-02T00:00:00.000Z");
  async function generatedQueries(importTable?: string): Promise<string[]> {
    const queries: string[] = [];
    const fetcher = vi.fn(async (_url: unknown, init?: RequestInit) => {
      queries.push(JSON.parse(String(init?.body)).query as string);
      return successResponse([]);
    });
    const { api } = createR2SqlApi([], { account: "acct", importTable, fetcher });
    await api.getSessionMetrics(HOSTILE_SITE, start, end);
    await api.getBasicMetrics(HOSTILE_SITE, start, end);
    await api.getBasicMetrics(HOSTILE_SITE, start, end, {}, "event:page");
    await api.getBasicMetrics(HOSTILE_SITE, start, end, {}, "event:page", undefined, {
      orderBy: [{ field: "visitors", direction: "desc" }],
      pagination: { limit: 5, offset: 0 },
    });
    await api.getGoalBreakdown(HOSTILE_SITE, start, end, {}, [
      { type: "event", value: "signup", customProps: {} },
    ]);
    await api.getFunnel(HOSTILE_SITE, start, end, {}, [
      { type: "pageview", value: "/" },
      { type: "event", value: "signup" },
    ]);
    await api.getEventPropertyKeys(HOSTILE_SITE, start, end, { name: "signup" });
    await api.getSessionMetrics(HOSTILE_SITE, start, end, { utmSource: "newsletter" });
    await api.getSessionBreakdown(HOSTILE_SITE, start, end, {}, "event:page");
    await api.getSessionBreakdown(HOSTILE_SITE, start, end, {}, "event:page", undefined, {
      orderBy: [{ field: "visitors", direction: "desc" }],
      pagination: { limit: 5, offset: 0 },
    });
    return queries;
  }

  test("the escaped site_id predicate appears exactly once per table scan", async () => {
    const single = await generatedQueries();
    expect(single.length).toBeGreaterThan(0);
    for (const query of single) {
      expect(query.match(/site_id = 'x''y'/g) ?? [], query).toHaveLength(1);
      expect(query).not.toContain("x'y");
    }

    const withImport = await generatedQueries("analytics.imports");
    for (const query of withImport) {
      expect(query.match(/site_id = 'x''y'/g) ?? [], query).toHaveLength(2);
      expect(query).toContain("FROM analytics.events");
      expect(query).toContain("FROM analytics.imports");
      expect(query).toContain("UNION ALL");
      expect(query).not.toContain("x'y");
    }
  });
});

describe("scan metrics logging", () => {
  test("logs scan metrics on uncached queries without leaking query, site, or rows", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            result: {
              rows: [{ pathname: "/secret-row-path" }],
              metrics: { bytes_scanned: 123456, files_scanned: 4, r2_requests_count: 7 },
            },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(successResponse([{ pathname: "/no-metrics" }]));
    const { api } = createR2SqlApi([], { fetcher });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      await api.query("SELECT pathname FROM analytics.events WHERE site_id = 'secret-site-id'");
      expect(logSpy).toHaveBeenCalledOnce();
      expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toEqual({
        message: "basin_sql_scan",
        bytes_scanned: 123456,
        files_scanned: 4,
        r2_requests_count: 7,
      });

      await api.query("SELECT 1");
      expect(logSpy).toHaveBeenCalledOnce();
    } finally {
      logSpy.mockRestore();
    }
  });
});
