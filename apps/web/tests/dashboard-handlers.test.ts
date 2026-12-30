/// <reference types="@cloudflare/vitest-plugin/types" />
import { beforeAll, describe, expect, test, vi } from "vite-plus/test";
import {
  cardBreakdown,
  funnel,
  goals,
  mutateGoal,
  propKeys,
  props,
  stats,
  timeseries,
} from "../worker/routes/dashboard";
import type { R2SQLAPI } from "../worker/analytics/r2-sql";
import { migrate, seedGoal, seedSite, seedUser } from "./helpers";
import type { SessionUser } from "../worker/authz";

/** Stub analytics accessor — handlers take it as an injected seam. */
const USER: SessionUser = { id: "user-1", emailVerified: true };

beforeAll(async () => {
  await migrate();
  await seedUser({ id: USER.id });
});

/** D1 stub resolving `sites.get(domain)` with site_key === domain. */
function siteDbStub(record: unknown = "row", createdAt = 0) {
  return {
    prepare: () => ({
      bind: (domain: string) => ({
        first: async () =>
          record === "row"
            ? {
                domain,
                site_key: domain,
                tracker_id: "tracker",
                timezone: "Etc/UTC",
                created_at: createdAt,
                tracker_script_configuration: "{}",
                custom_properties: "[]",
                collection_filters: '{"allowedHostnames":[],"blockedReferrerHosts":[]}',
              }
            : record,
      }),
    }),
  } as unknown as D1Database;
}

function ctx(
  analytics: Partial<R2SQLAPI>,
  opts: { db?: D1Database; user?: SessionUser; env?: Partial<Env> } = {},
) {
  return {
    env: { DB: opts.db ?? siteDbStub(), ...opts.env } as unknown as Env,
    sessionAnalytics: () => analytics as R2SQLAPI,
    user: opts.user ?? USER,
  };
}

const url = (path: string) => new Request(`http://x/api/dashboard/${path}`);

describe("dashboard handlers (ported loader tests)", () => {
  test("paths → event:page, views, desc, paginated", async () => {
    const getBasicMetrics = vi.fn().mockResolvedValue({
      rows: [
        { dimension: "/example", visitors: 4, views: 10, events: 10 },
        { dimension: "/", visitors: 2, views: 7, events: 7 },
      ],
    });
    const res = await cardBreakdown(
      ctx({ getBasicMetrics }),
      url("paths?site=example.com&interval=7d"),
      "paths",
    );
    expect(getBasicMetrics).toHaveBeenCalledWith(
      "example.com",
      expect.any(Date),
      expect.any(Date),
      {},
      "event:page",
      undefined,
      expect.objectContaining({
        orderBy: [{ field: "pageviews", direction: "desc" }],
        pagination: { limit: 11, offset: 0 },
      }),
    );
    expect(await res.json()).toEqual({
      countsByProperty: [
        ["/example", 4, 10],
        ["/", 2, 7],
      ],
      page: 1,
      hasNextPage: false,
    });
  });

  test.each([10, 11])(
    "uses the extra row only to detect a following page (%i results)",
    async (count) => {
      const rows = Array.from({ length: count }, (_, i) => ({
        dimension: `/page-${i}`,
        visitors: 1,
        views: 2,
        events: 2,
      }));
      const getBasicMetrics = vi.fn().mockResolvedValue({ rows });
      const res = await cardBreakdown(ctx({ getBasicMetrics }), url("paths?site=x"), "paths");
      expect(await res.json()).toEqual({
        countsByProperty: rows.slice(0, 10).map((row) => [row.dimension, 1, 2]),
        page: 1,
        hasNextPage: count > 10,
      });
    },
  );

  test("referrer → visit:referrer via session breakdown", async () => {
    const getSessionBreakdown = vi.fn().mockResolvedValue({
      rows: [{ dimension: "google.com", visitors: 3, visits: 3, views: 9, events: 9 }],
    });
    const res = await cardBreakdown(
      ctx({ getSessionBreakdown }),
      url("referrer?site=x&page=2"),
      "referrer",
    );
    expect(getSessionBreakdown).toHaveBeenCalledWith(
      "x",
      expect.any(Date),
      expect.any(Date),
      {},
      "visit:referrer",
      undefined,
      expect.objectContaining({ pagination: { limit: 11, offset: 10 } }),
    );
    expect(await res.json()).toEqual({
      countsByProperty: [["google.com", 3, 3]],
      page: 2,
      hasNextPage: false,
    });
  });

  test("unknown card → 404", async () => {
    const res = await cardBreakdown(ctx({}), url("nope?site=x"), "nope");
    expect(res.status).toBe(404);
  });

  test("events drops pageview/engagement rows", async () => {
    const getBasicMetrics = vi.fn().mockResolvedValue({
      rows: [
        { dimension: "pageview", visitors: 9, views: 9, events: 9 },
        { dimension: "signup", visitors: 1, views: 1, events: 2 },
        { dimension: "engagement", visitors: 1, views: 1, events: 1 },
      ],
    });
    const res = await cardBreakdown(ctx({ getBasicMetrics }), url("events?site=x"), "events");
    expect(await res.json()).toEqual({
      countsByProperty: [["signup", 2]],
      page: 1,
      hasNextPage: false,
    });
  });

  test.each([
    ["entry-pages", "visit:entry_page"],
    ["exit-pages", "visit:exit_page"],
    ["browser", "visit:browser"],
    ["browserversion", "visit:browser_version"],
    ["device", "visit:device_type"],
    ["utm-source", "visit:utm_source"],
    ["utm-medium", "visit:utm_medium"],
    ["utm-campaign", "visit:utm_campaign"],
    ["utm-term", "visit:utm_term"],
    ["utm-content", "visit:utm_content"],
  ] as const)("%s → %s via session breakdown", async (name, dimension) => {
    const getSessionBreakdown = vi.fn().mockResolvedValue({ rows: [] });
    await cardBreakdown(ctx({ getSessionBreakdown }), url(`${name}?site=x`), name);
    expect(getSessionBreakdown).toHaveBeenCalledWith(
      "x",
      expect.any(Date),
      expect.any(Date),
      {},
      dimension,
      undefined,
      expect.objectContaining({ orderBy: [{ field: "visits", direction: "desc" }] }),
    );
  });

  test("ai-assistants → visit:source restricted to assistant names", async () => {
    const getSessionBreakdown = vi.fn().mockResolvedValue({ rows: [] });
    await cardBreakdown(ctx({ getSessionBreakdown }), url("ai-assistants?site=x"), "ai-assistants");
    expect(getSessionBreakdown).toHaveBeenCalledWith(
      "x",
      expect.any(Date),
      expect.any(Date),
      [
        {
          field: "source",
          operator: "is",
          values: expect.arrayContaining(["ChatGPT", "Claude", "Perplexity"]),
        },
      ],
      "visit:source",
      undefined,
      expect.objectContaining({ orderBy: [{ field: "visits", direction: "desc" }] }),
    );
  });

  test("ai-assistants ANDs the assistant filter with URL filters", async () => {
    const getSessionBreakdown = vi.fn().mockResolvedValue({ rows: [] });
    await cardBreakdown(
      ctx({ getSessionBreakdown }),
      url("ai-assistants?site=x&path=/pricing&source=ChatGPT"),
      "ai-assistants",
    );
    const filters = getSessionBreakdown.mock.calls[0][3];
    expect(filters).toEqual([
      { field: "path", operator: "is", values: ["/pricing"] },
      { field: "source", operator: "is", values: ["ChatGPT"] },
      {
        field: "source",
        operator: "is",
        values: expect.arrayContaining(["ChatGPT", "Claude"]),
      },
    ]);
  });

  test("source search param is read into filters", async () => {
    const getSessionMetrics = vi.fn().mockResolvedValue({
      views: 0,
      visitors: 0,
      visits: 0,
      bounces: 0,
      averageVisitDuration: null,
    });
    await stats(ctx({ getSessionMetrics }), url("stats?site=x&interval=7d&source=ChatGPT"));
    expect(getSessionMetrics.mock.calls[0][3]).toMatchObject({ source: "ChatGPT" });
  });

  test("country maps codes to display names", async () => {
    const getSessionBreakdown = vi.fn().mockResolvedValue({
      rows: [{ dimension: "US", visitors: 1, visits: 1, views: 2, events: 2 }],
    });
    const res = await cardBreakdown(ctx({ getSessionBreakdown }), url("country?site=x"), "country");
    expect(await res.json()).toEqual({
      countsByProperty: [[["US", "United States"], 1, 1]],
      page: 1,
      hasNextPage: false,
    });
  });

  test("props requires event and key", async () => {
    const res = await props(ctx({}), url("props?site=x&key=url"));
    expect(res.status).toBe(400);
  });

  test("props queries event:props:<key> with name filter", async () => {
    const getBasicMetrics = vi.fn().mockResolvedValue({ rows: [] });
    const res = await props(ctx({ getBasicMetrics }), url("props?site=x&event=outbound&key=url"));
    expect(res.status).toBe(200);
    expect(getBasicMetrics).toHaveBeenCalledWith(
      "x",
      expect.any(Date),
      expect.any(Date),
      expect.objectContaining({ name: "outbound" }),
      "event:props:url",
      undefined,
      expect.anything(),
    );
  });

  test("propKeys merges the event into the filters and drops invalid keys", async () => {
    const getEventPropertyKeys = vi.fn().mockResolvedValue(["plan", "bad key!", "amount_cents"]);
    const res = await propKeys(
      ctx({ getEventPropertyKeys }),
      url("prop-keys?site=x&event=signup&country=US"),
    );
    expect(res.status).toBe(200);
    expect(getEventPropertyKeys).toHaveBeenCalledWith("x", expect.any(Date), expect.any(Date), {
      country: "US",
      name: "signup",
    });
    expect(await res.json()).toEqual({ keys: ["plan", "amount_cents"] });
  });

  test("propKeys rejects a blank event without querying", async () => {
    const getEventPropertyKeys = vi.fn();
    const res = await propKeys(ctx({ getEventPropertyKeys }), url("prop-keys?site=x&event=+"));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "event is required" });
    expect(getEventPropertyKeys).not.toHaveBeenCalled();
  });

  test("stats returns metrics plus the previous period", async () => {
    const getSessionMetrics = vi
      .fn()
      .mockResolvedValueOnce({
        views: 10,
        visitors: 5,
        visits: 4,
        bounces: 2,
        averageVisitDuration: 42,
      })
      .mockResolvedValueOnce({
        views: 8,
        visitors: 4,
        visits: 3,
        bounces: 1,
        averageVisitDuration: 30,
      });
    const res = await stats(ctx({ getSessionMetrics }), url("stats?site=x&interval=7d"));
    const body = await res.json();
    expect(body.visitors).toBe(5);
    expect(body.previous).toEqual({
      views: 8,
      visitors: 4,
      visits: 3,
      bounceRate: 1 / 3,
      averageVisitDuration: 30,
      hasSufficientBounceData: true,
    });
  });

  test("stats queries the preceding equal-length window with the same filters", async () => {
    const getSessionMetrics = vi.fn().mockResolvedValue({
      views: 0,
      visitors: 0,
      visits: 0,
      bounces: 0,
      averageVisitDuration: null,
    });
    await stats(
      ctx({ getSessionMetrics }),
      url("stats?site=x&interval=7d&timezone=UTC&referrer=google.com"),
    );
    expect(getSessionMetrics).toHaveBeenCalledTimes(2);
    const [, start1, end1, filters1] = getSessionMetrics.mock.calls[0];
    const [, start2, end2, filters2] = getSessionMetrics.mock.calls[1];
    const span = end1.getTime() - start1.getTime();
    // previous = [start - span, start), half-open
    expect(end2.getTime()).toBe(start1.getTime());
    expect(start1.getTime() - start2.getTime()).toBe(span);
    expect(filters2).toEqual(filters1);
    expect(filters2).toMatchObject({ referrer: "google.com" });
  });

  describe("new-site stats", () => {
    const empty = { views: 0, visitors: 0, visits: 0, bounces: 0, averageVisitDuration: null };

    test("omits previous when the site is younger than the previous window", async () => {
      const getSessionMetrics = vi.fn().mockResolvedValue({
        ...empty,
        views: 3,
        visitors: 2,
        visits: 1,
      });
      // Created 8 days ago: inside the previous window, before the current one.
      const createdAt = Date.now() - 8 * 24 * 3600 * 1000;
      const res = await stats(
        ctx({ getSessionMetrics }, { db: siteDbStub("row", createdAt) }),
        url("stats?site=x&interval=7d"),
      );
      expect(getSessionMetrics).toHaveBeenCalledTimes(1);
      const body = await res.json();
      expect(body).not.toHaveProperty("previous");
      expect(body.awaitingFirstVisit).toBe(false);
    });

    test("keeps previous when imported history may predate the site row", async () => {
      const getSessionMetrics = vi.fn().mockResolvedValue(empty);
      const createdAt = Date.now() - 24 * 3600 * 1000;
      const res = await stats(
        ctx(
          { getSessionMetrics },
          { db: siteDbStub("row", createdAt), env: { R2_SQL_IMPORT_TABLE: "imported" } },
        ),
        url("stats?site=x&interval=7d"),
      );
      expect(getSessionMetrics).toHaveBeenCalledTimes(2);
      expect(await res.json()).toHaveProperty("previous");
    });

    test.each([
      {
        name: "true for a site created in range with zero visits",
        createdAt: Date.now() - 1000,
        metrics: { ...empty },
        query: "",
        expected: true,
      },
      {
        name: "false once the site has visits",
        createdAt: Date.now() - 1000,
        metrics: { ...empty, visits: 3, visitors: 2, views: 5 },
        query: "",
        expected: false,
      },
      {
        name: "false while a filter is applied",
        createdAt: Date.now() - 1000,
        metrics: { ...empty },
        query: "&referrer=google.com",
        expected: false,
      },
      {
        name: "false for an older quiet site",
        createdAt: 0,
        metrics: { ...empty },
        query: "",
        expected: false,
      },
    ])("awaitingFirstVisit: $name", async ({ createdAt, metrics, query, expected }) => {
      const getSessionMetrics = vi.fn().mockResolvedValue(metrics);
      const res = await stats(
        ctx({ getSessionMetrics }, { db: siteDbStub("row", createdAt) }),
        url(`stats?site=x&interval=7d${query}`),
      );
      expect((await res.json()).awaitingFirstVisit).toBe(expected);
    });
  });

  test("timeseries picks hour/day buckets by interval", async () => {
    const getSessionBreakdown = vi.fn().mockResolvedValue({
      rows: [
        {
          dimension: new Date().toISOString().slice(0, 10),
          visitors: 1,
          visits: 1,
          views: 2,
          events: 2,
          bounces: 0,
        },
      ],
    });
    const res = await timeseries(
      ctx({ getSessionBreakdown }),
      url("timeseries?site=x&interval=7d"),
    );
    expect(getSessionBreakdown).toHaveBeenCalledWith(
      "x",
      expect.any(Date),
      expect.any(Date),
      {},
      "time:day",
      expect.any(Array),
    );
    const body = await res.json<{ chartData: { views: number }[] }>();
    expect(body.chartData.some((r) => r.views === 2)).toBe(true);
  });

  test("goals returns goals with conversions", async () => {
    await migrate();
    const domain = `g${crypto.randomUUID().slice(0, 8)}.dev`;
    const siteKey = await seedSite(domain, { ownerId: USER.id });
    await seedGoal(domain, { name: "signup", type: "event", value: "signup" });
    const getGoalBreakdown = vi.fn().mockResolvedValue({
      visitors: 10,
      goals: [{ uniques: 4, total: 7 }],
      anyUniques: 4,
    });
    const res = await goals(
      {
        env: { DB: (await import("cloudflare:test")).env.DB } as unknown as Env,
        sessionAnalytics: () => ({ getGoalBreakdown }) as unknown as R2SQLAPI,
        user: USER,
      },
      url(`goals?site=${domain}&interval=7d`),
    );
    expect(res.status).toBe(200);
    expect(getGoalBreakdown).toHaveBeenCalledWith(siteKey, expect.any(Date), expect.any(Date), {}, [
      expect.objectContaining({ name: "signup", type: "event", value: "signup" }),
    ]);
    const body = await res.json<{
      goals: {
        name: string;
        conversions: number;
        totalConversions: number;
        conversionRate: number;
      }[];
    }>();
    expect(body.goals[0].name).toBe("signup");
    expect(body.goals[0].conversions).toBe(4);
    expect(body.goals[0].totalConversions).toBe(7);
    expect(body.goals[0].conversionRate).toBe(40);
  });

  test("stats, timeseries and cards query Basin SQL by site_key when D1 is bound", async () => {
    await migrate();
    const domain = `k${crypto.randomUUID().slice(0, 8)}.dev`;
    const siteKey = await seedSite(domain, { ownerId: USER.id });
    const env = { DB: (await import("cloudflare:test")).env.DB } as unknown as Env;
    const c = (analytics: Partial<R2SQLAPI>) => ({
      env,
      sessionAnalytics: () => analytics as R2SQLAPI,
      user: USER,
    });
    const getSessionMetrics = vi.fn().mockResolvedValue({
      views: 0,
      visitors: 0,
      visits: 0,
      bounces: 0,
      averageVisitDuration: null,
    });
    await stats(c({ getSessionMetrics }), url(`stats?site=${domain}&interval=7d`));
    expect(getSessionMetrics).toHaveBeenCalledWith(siteKey, expect.any(Date), expect.any(Date), {});
    const getSessionBreakdown = vi.fn().mockResolvedValue({ rows: [] });
    await timeseries(c({ getSessionBreakdown }), url(`timeseries?site=${domain}&interval=7d`));
    expect(getSessionBreakdown).toHaveBeenCalledWith(
      siteKey,
      expect.any(Date),
      expect.any(Date),
      {},
      "time:day",
      expect.any(Array),
    );
    const getBasicMetrics = vi.fn().mockResolvedValue({ rows: [] });
    await cardBreakdown(c({ getBasicMetrics }), url(`paths?site=${domain}&interval=7d`), "paths");
    expect(getBasicMetrics).toHaveBeenCalledWith(
      siteKey,
      expect.any(Date),
      expect.any(Date),
      {},
      "event:page",
      undefined,
      expect.anything(),
    );
  });

  const goalCtx = async () => {
    const env = { DB: (await import("cloudflare:test")).env.DB } as unknown as Env;
    return { env, sessionAnalytics: () => ({}) as unknown as R2SQLAPI, user: USER };
  };
  const postGoal = (body: Record<string, string>) =>
    new Request("http://x/api/dashboard/goals", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  test("mutateGoal create/delete round trip", async () => {
    await migrate();
    const domain = `g${crypto.randomUUID().slice(0, 8)}.dev`;
    await seedSite(domain, { ownerId: USER.id });
    const c = await goalCtx();
    const created = await mutateGoal(
      c,
      postGoal({ site: domain, intent: "create", type: "event", value: "purchase" }),
    );
    expect(created.status).toBe(200);
    const getGoalBreakdown = vi
      .fn()
      .mockResolvedValue({ visitors: 0, goals: [{ uniques: 0, total: 0 }], anyUniques: 0 });
    const listGoals = async () => {
      const list = await goals(
        {
          env: c.env,
          sessionAnalytics: () => ({ getGoalBreakdown }) as unknown as R2SQLAPI,
          user: USER,
        },
        url(`goals?site=${domain}&interval=7d`),
      );
      return list.json<{ goals: { id: string; name: string }[] }>();
    };
    const before = await listGoals();
    expect(before.goals.map((g) => g.name)).toContain("purchase");
    const id = before.goals.find((g) => g.name === "purchase")!.id;
    const deleted = await mutateGoal(c, postGoal({ site: domain, intent: "delete", id }));
    expect(deleted.status).toBe(200);
    const after = await listGoals();
    expect(after.goals.map((g) => g.name)).not.toContain("purchase");
  });

  test("mutateGoal derives the pageview goal name", async () => {
    await migrate();
    const domain = `g${crypto.randomUUID().slice(0, 8)}.dev`;
    await seedSite(domain, { ownerId: USER.id });
    const c = await goalCtx();
    const res = await mutateGoal(
      c,
      postGoal({ site: domain, intent: "create", type: "pageview", value: "/pricing" }),
    );
    expect(res.status).toBe(200);
    const getGoalBreakdown = vi
      .fn()
      .mockResolvedValue({ visitors: 0, goals: [{ uniques: 0, total: 0 }], anyUniques: 0 });
    const list = await goals(
      {
        env: c.env,
        sessionAnalytics: () => ({ getGoalBreakdown }) as unknown as R2SQLAPI,
        user: USER,
      },
      url(`goals?site=${domain}&interval=7d`),
    );
    const body = await list.json<{ goals: { name: string }[] }>();
    expect(body.goals.map((g) => g.name)).toContain("Visit /pricing");
  });

  test("mutateGoal keeps the full value of a long page path", async () => {
    await migrate();
    const domain = `g${crypto.randomUUID().slice(0, 8)}.dev`;
    await seedSite(domain, { ownerId: USER.id });
    const c = await goalCtx();
    const path = `/${"p".repeat(99)}`;
    const res = await mutateGoal(
      c,
      postGoal({ site: domain, intent: "create", type: "pageview", value: path }),
    );
    expect(res.status).toBe(200);
    const getGoalBreakdown = vi
      .fn()
      .mockResolvedValue({ visitors: 0, goals: [{ uniques: 0, total: 0 }], anyUniques: 0 });
    const list = await goals(
      {
        env: c.env,
        sessionAnalytics: () => ({ getGoalBreakdown }) as unknown as R2SQLAPI,
        user: USER,
      },
      url(`goals?site=${domain}&interval=7d`),
    );
    const body = await list.json<{ goals: { value: string; name: string }[] }>();
    expect(body.goals).toHaveLength(1);
    expect(body.goals[0].value).toBe(path);
    expect(body.goals[0].name.length).toBeLessThanOrEqual(80);
  });

  test.each([
    ["invalid type", { intent: "create", type: "scroll", value: "x" }],
    ["blank value", { intent: "create", type: "event", value: "   " }],
    ["bad currency", { intent: "create", type: "event", value: "purchase", currency: "XXQ" }],
    ["unknown key", { intent: "create", type: "event", value: "x", extra: "y" }],
  ])("mutateGoal rejects %s with 400", async (_name, fields) => {
    await migrate();
    const domain = `g${crypto.randomUUID().slice(0, 8)}.dev`;
    await seedSite(domain, { ownerId: USER.id });
    const c = await goalCtx();
    const res = await mutateGoal(
      c,
      postGoal({ site: domain, ...(fields as Record<string, string>) }),
    );
    expect(res.status).toBe(400);
  });

  test("mutateGoal rejects a duplicate goal", async () => {
    await migrate();
    const domain = `g${crypto.randomUUID().slice(0, 8)}.dev`;
    await seedSite(domain, { ownerId: USER.id });
    const c = await goalCtx();
    const first = await mutateGoal(
      c,
      postGoal({ site: domain, intent: "create", type: "event", value: "signup" }),
    );
    expect(first.status).toBe(200);
    const dupe = await mutateGoal(
      c,
      postGoal({ site: domain, intent: "create", type: "event", value: "signup" }),
    );
    expect(dupe.status).toBe(400);
    expect((await dupe.json<{ error: string }>()).error).toBe("That goal already exists.");
  });

  test("mutateGoal 404s for a site owned by someone else", async () => {
    await migrate();
    const domain = `g${crypto.randomUUID().slice(0, 8)}.dev`;
    const otherId = `other-${crypto.randomUUID().slice(0, 8)}`;
    await seedUser({ id: otherId });
    await seedSite(domain, { ownerId: otherId });
    const c = await goalCtx();
    const res = await mutateGoal(
      c,
      postGoal({ site: domain, intent: "create", type: "event", value: "signup" }),
    );
    expect(res.status).toBe(404);
  });
});

describe("timeseries", () => {
  test("returns chronological, zero-filled buckets", async () => {
    const getSessionBreakdown = vi.fn().mockResolvedValue({
      rows: [
        {
          dimension: new Date().toISOString().slice(0, 10),
          visitors: 2,
          visits: 2,
          views: 5,
          events: 5,
          bounces: 0,
        },
      ],
    });
    const res = await timeseries(
      ctx({ getSessionBreakdown }),
      url("timeseries?site=x&interval=30d"),
    );
    const body = await res.json();
    expect(body.chartData.length).toBeGreaterThan(25);
    const dates = body.chartData.map((r) => r.date);
    expect([...dates].sort()).toEqual(dates);
    const withViews = body.chartData.filter((r) => r.views > 0);
    expect(withViews).toHaveLength(1);
    expect(withViews[0].visitors).toBe(2);
    expect(body.chartData.every((r) => "date" in r && "bounceRate" in r)).toBe(true);
    // buckets are the 6th arg
    expect(getSessionBreakdown.mock.calls[0][5]).toBeInstanceOf(Array);
    expect(getSessionBreakdown.mock.calls[0][4]).toBe("time:day");
  });

  test("12mo uses MONTH buckets; day uses hourly", async () => {
    const getSessionBreakdown = vi.fn().mockResolvedValue({ rows: [] });
    const res = await timeseries(
      ctx({ getSessionBreakdown }),
      url("timeseries?site=x&interval=12mo"),
    );
    expect(res.status).toBe(200);
    expect(getSessionBreakdown.mock.calls[0][4]).toBe("time:month");
    getSessionBreakdown.mockClear();
    const day = await timeseries(
      ctx({ getSessionBreakdown }),
      url("timeseries?site=x&interval=day"),
    );
    expect(day.status).toBe(200);
    expect(getSessionBreakdown.mock.calls[0][4]).toBe("time:hour");
    const six = await timeseries(
      ctx({ getSessionBreakdown }),
      url("timeseries?site=x&interval=6mo"),
    );
    expect(six.status).toBe(200);
    const month = await timeseries(
      ctx({ getSessionBreakdown }),
      url("timeseries?site=x&interval=month"),
    );
    expect(month.status).toBe(200);
  });

  test("unsupported interval → 400 on every range route", async () => {
    const res = await timeseries(ctx({}), url("timeseries?site=x&interval=bogus"));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Unsupported interval" });
    const st = await stats(ctx({}), url("stats?site=x&interval=bogus"));
    expect(st.status).toBe(400);
    const bd = await cardBreakdown(ctx({}), url("paths?site=x&interval=bogus"), "paths");
    expect(bd.status).toBe(400);
    const gl = await goals(ctx({}), url("goals?site=x&interval=bogus"));
    expect(gl.status).toBe(400);
  });
});

describe("resolveSiteContext fail-closed", () => {
  test("unknown site → 404", async () => {
    const res = await stats(
      ctx({}, { db: siteDbStub(null) }),
      url("stats?site=gone.example&interval=7d"),
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Site not found" });
  });

  test("D1 error → 503, never falls back to the request site", async () => {
    const broken = {
      prepare: () => {
        throw new Error("D1 unavailable");
      },
    } as unknown as D1Database;
    const getSessionMetrics = vi.fn();
    const res = await stats(
      ctx({ getSessionMetrics }, { db: broken }),
      url("stats?site=x&interval=7d"),
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "Site registry unavailable" });
    expect(getSessionMetrics).not.toHaveBeenCalled();
  });

  test("suspended user → 403", async () => {
    const getSessionMetrics = vi.fn();
    const res = await stats(
      ctx({ getSessionMetrics }, { user: { id: "u-2", emailVerified: true, banned: true } }),
      url("stats?site=x&interval=7d"),
    );
    expect(res.status).toBe(403);
    expect(getSessionMetrics).not.toHaveBeenCalled();
  });
});

describe("funnel", () => {
  const request = (steps: unknown, extra = "") =>
    url(
      `funnel?site=example.com&interval=7d&steps=${encodeURIComponent(JSON.stringify(steps))}${extra}`,
    );

  test("maps pages and events to ordered steps and passes filters", async () => {
    const getFunnel = vi.fn().mockResolvedValue([10, 3]);
    const res = await funnel(ctx({ getFunnel }), request(["/", "signup"], "&utmSource=x"));
    expect(getFunnel).toHaveBeenCalledWith(
      "example.com",
      expect.any(Date),
      expect.any(Date),
      { utmSource: "x" },
      [
        { type: "pageview", value: "/" },
        { type: "event", value: "signup" },
      ],
    );
    expect(await res.json()).toEqual({
      steps: [
        { step: "/", visitors: 10 },
        { step: "signup", visitors: 3 },
      ],
    });
  });

  test.each([
    ["one step", ["/"]],
    ["nine steps", ["1", "2", "3", "4", "5", "6", "7", "8", "9"]],
    ["duplicate steps", ["/", "/"]],
    ["blank step", ["/", " "]],
    ["non-string step", ["/", 1]],
    ["not an array", "signup"],
  ])("rejects %s", async (_name, steps) => {
    const getFunnel = vi.fn();
    const res = await funnel(ctx({ getFunnel }), request(steps));
    expect(res.status).toBe(400);
    expect(getFunnel).not.toHaveBeenCalled();
  });

  test("404s for a site the user does not own", async () => {
    const res = await funnel(ctx({}, { db: siteDbStub(null) }), request(["/", "signup"]));
    expect(res.status).toBe(404);
  });
});
