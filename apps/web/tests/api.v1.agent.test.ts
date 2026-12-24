/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, SELF } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, test, vi } from "vite-plus/test";
import type { DurableEvent } from "../worker/analytics/collect";
import type { R2SQLAPI } from "../worker/analytics/r2-sql";
import { handleEventProps, handleFunnel } from "../worker/routes/stats-query";
import { SavedFunnelsRepository } from "../worker/saved-funnels/repository";
import { createApp } from "../worker/app";
import { migrate, seedApiKey, seedSite, seedUser } from "./helpers";

const ORIGIN = "https://worker.test";
let ownerId = "";
let siteKey = "";
let statsKey = "";
let foreignStatsKey = "";

function api(path: string, token: string | null, init?: RequestInit) {
  const headers = new Headers(init?.headers);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (init?.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  return SELF.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers }));
}

function durableEvent(overrides: Partial<DurableEvent> = {}): DurableEvent {
  return {
    schema_version: 2,
    event_id: crypto.randomUUID(),
    received_at: new Date().toISOString(),
    site_id: siteKey,
    event_type: "pageview",
    event_name: "$pageview",
    event_properties: "{}",
    url: `https://agent.example/`,
    hostname: "agent.example",
    pathname: "/",
    referrer: "https://google.com/",
    interactive: false,
    revenue_amount: "",
    revenue_currency: "",
    engagement_time: 0,
    scroll_depth: 0,
    country: "US",
    region: "",
    city: "",
    browser: "Safari",
    browser_version: "17",
    operating_system: "macOS",
    operating_system_version: "14",
    device_type: "desktop",
    device_model: "",
    utm_source: "",
    utm_medium: "",
    utm_campaign: "",
    utm_term: "",
    utm_content: "",
    visitor_id: "v1",
    ...overrides,
  };
}

beforeAll(async () => {
  await migrate();
  ownerId = await seedUser();
  siteKey = await seedSite("agent.example", { ownerId });
  statsKey = await seedApiKey("stats", ownerId);
  foreignStatsKey = await seedApiKey("sites", await seedUser());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("authentication and owner isolation", () => {
  test.each([
    ["GET", "/api/v1/realtime?site_id=agent.example"],
    ["GET", "/api/v1/event-props?site_id=agent.example&event_name=buy"],
    ["POST", "/api/v1/funnel"],
    ["GET", "/api/v1/sites/funnels?site_id=agent.example"],
  ])("%s %s rejects an unauthenticated request", async (method, path) => {
    const res = await api(path, null, { method, body: method === "POST" ? "{}" : undefined });
    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({ error: "Invalid API key" });
  });

  test.each([
    ["GET", "/api/v1/realtime?site_id=agent.example"],
    ["GET", "/api/v1/event-props?site_id=agent.example&event_name=buy"],
    ["POST", "/api/v1/funnel"],
    ["GET", "/api/v1/sites/funnels?site_id=agent.example"],
  ])("%s %s rejects a foreign-owned site", async (method, path) => {
    const body =
      method === "POST"
        ? JSON.stringify({ site_id: "agent.example", steps: ["/a", "/b"] })
        : undefined;
    const res = await api(path, foreignStatsKey, { method, body });
    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({ error: "Site not found" });
  });

  test.each([
    ["GET", "/api/v1/realtime?site_id=agent.example"],
    ["GET", "/api/v1/sites/funnels?site_id=agent.example"],
  ])("%s %s accepts a read-only key", async (method, path) => {
    const res = await api(path, statsKey, { method });
    expect(res.status).toBe(200);
  });
});

describe("GET /api/v1/realtime", () => {
  test("empty site reports no activity", async () => {
    const res = await api("/api/v1/realtime?site_id=agent.example", statsKey);
    expect(res.status).toBe(200);
    const body = await res.json<Record<string, unknown>>();
    expect(body).toEqual({
      site_id: "agent.example",
      receiving_events: false,
      current_visitors: 0,
      visitors_30m: 0,
      pageviews_30m: 0,
      pageviews_per_minute: Array.from({ length: 30 }, () => 0),
      top_pages: [],
      top_referrers: [],
      top_countries: [],
      recent_events: [],
    });
  });

  test("reports recorded pageviews and events", async () => {
    const key = `rt-${crypto.randomUUID().slice(0, 8)}.example`;
    const recordedSiteKey = await seedSite(key, { ownerId });
    const stub = env.SITE_EVENTS.get(env.SITE_EVENTS.idFromName(recordedSiteKey));
    await stub.record(
      durableEvent({
        site_id: recordedSiteKey,
        hostname: key,
        pathname: "/pricing",
        url: `https://${key}/pricing`,
      }),
    );
    await stub.record(
      durableEvent({
        site_id: recordedSiteKey,
        hostname: key,
        event_type: "custom",
        event_name: "signup",
        pathname: "",
        url: "",
      }),
    );

    const res = await api(`/api/v1/realtime?site_id=${key}`, statsKey);
    expect(res.status).toBe(200);
    const body = await res.json<{
      site_id: string;
      receiving_events: boolean;
      current_visitors: number;
      visitors_30m: number;
      pageviews_30m: number;
      pageviews_per_minute: number[];
      top_pages: { pathname: string; views: number }[];
      top_referrers: { referrer: string; views: number }[];
      top_countries: { country: string; views: number }[];
      recent_events: { name: string; pathname: string; received_at: string }[];
    }>();
    expect(body.site_id).toBe(key);
    expect(body.receiving_events).toBe(true);
    expect(body.current_visitors).toBe(1);
    expect(body.visitors_30m).toBe(1);
    expect(body.pageviews_30m).toBe(1);
    expect(body.pageviews_per_minute).toHaveLength(30);
    expect(body.pageviews_per_minute.reduce((a, b) => a + b, 0)).toBe(1);
    expect(body.top_pages).toEqual([{ pathname: "/pricing", views: 1 }]);
    expect(body.top_referrers).toEqual([{ referrer: "google.com", views: 1 }]);
    expect(body.top_countries).toEqual([{ country: "US", views: 1 }]);
    // recent_events only reports non-pageview activity.
    expect(body.recent_events).toHaveLength(1);
    expect(body.recent_events[0].name).toBe("signup");
    expect(body.recent_events[0].pathname).toBe("");
    expect(new Date(body.recent_events[0].received_at).toISOString()).toBe(
      body.recent_events[0].received_at,
    );
  });

  test("custom-event-only site still reports receiving_events", async () => {
    const key = `rt-ev-${crypto.randomUUID().slice(0, 8)}.example`;
    const recordedSiteKey = await seedSite(key, { ownerId });
    const stub = env.SITE_EVENTS.get(env.SITE_EVENTS.idFromName(recordedSiteKey));
    await stub.record(
      durableEvent({
        site_id: recordedSiteKey,
        hostname: key,
        event_type: "custom",
        event_name: "signup",
        pathname: "",
        url: "",
        referrer: "",
      }),
    );

    const res = await api(`/api/v1/realtime?site_id=${key}`, statsKey);
    expect(res.status).toBe(200);
    const body = await res.json<{
      receiving_events: boolean;
      pageviews_30m: number;
      recent_events: { name: string }[];
    }>();
    expect(body.receiving_events).toBe(true);
    expect(body.pageviews_30m).toBe(0);
    expect(body.recent_events).toHaveLength(1);
  });

  test("missing SITE_EVENTS binding → 503", async () => {
    const res = await createApp().request(
      `${ORIGIN}/api/v1/realtime?site_id=agent.example`,
      { headers: { Authorization: `Bearer ${statsKey}` } },
      { ...env, SITE_EVENTS: undefined as never },
    );
    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toEqual({ error: "Realtime unavailable" });
  });

  test("non-GET → 405", async () => {
    const res = await api("/api/v1/realtime?site_id=agent.example", statsKey, { method: "POST" });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET");
  });
});

describe("POST /api/v1/funnel", () => {
  const valid = { site_id: "agent.example", steps: ["/", "signup"], date_range: "7d" };

  test.each([
    ["one step", { ...valid, steps: ["/"] }],
    ["nine steps", { ...valid, steps: ["1", "2", "3", "4", "5", "6", "7", "8", "9"] }],
    ["duplicate steps", { ...valid, steps: ["/a", " /a "] }],
    ["non-string step", { ...valid, steps: ["/a", 5] }],
    ["unknown root key", { ...valid, bogus: 1 }],
    ["event:goal filter", { ...valid, filters: [["is", "event:goal", ["x"]]] }],
    ["invalid date_range", { ...valid, date_range: "eons" }],
    ["missing site_id", { steps: ["/", "x"] }],
    ["non-object body", "not-an-object"],
  ])("rejects %s", async (_label, body) => {
    const res = await api("/api/v1/funnel", statsKey, {
      method: "POST",
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(400);
  });

  test("oversized body → 413", async () => {
    const res = await api("/api/v1/funnel", statsKey, {
      method: "POST",
      body: JSON.stringify({ ...valid, pad: "x".repeat(64 * 1024) }),
    });
    expect(res.status).toBe(413);
  });

  test("missing Basin config → 503", async () => {
    const res = await api("/api/v1/funnel", statsKey, {
      method: "POST",
      body: JSON.stringify(valid),
    });
    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toEqual({ error: "Basin SQL is not configured" });

    const queryRes = await api("/api/v1/query", statsKey, {
      method: "POST",
      body: JSON.stringify({ site_id: "agent.example", metrics: ["visitors"], date_range: "7d" }),
    });
    expect(queryRes.status).toBe(503);
    await expect(queryRes.json()).resolves.toEqual({ error: "Basin SQL is not configured" });

    const nullBody = await api("/api/v1/query", statsKey, { method: "POST", body: "null" });
    expect(nullBody.status).toBe(400);
  });

  test("non-POST → 405", async () => {
    const res = await api("/api/v1/funnel", statsKey);
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("POST");
  });

  test("maps steps, filters, and range into getFunnel", async () => {
    const getFunnel = vi.fn().mockResolvedValue([4, 1]);
    const req = new Request(`${ORIGIN}/api/v1/funnel`, {
      method: "POST",
      headers: { Authorization: `Bearer ${statsKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        site_id: "agent.example",
        steps: ["/", " signup "],
        date_range: "7d",
        filters: [["is", "visit:utm_source", ["(not set)"]]],
      }),
    });
    const res = await handleFunnel(req, env, () => ({ getFunnel }) as unknown as R2SQLAPI);
    expect(res.status).toBe(200);
    const body = await res.json<{
      site_id: string;
      date_range: [string, string];
      steps: { step: string; visitors: number }[];
    }>();
    expect(body.site_id).toBe("agent.example");
    expect(body.steps).toEqual([
      { step: "/", visitors: 4 },
      { step: "signup", visitors: 1 },
    ]);
    const [calledKey, start, end, filters, steps] = getFunnel.mock.calls[0];
    expect(calledKey).toBe(siteKey);
    expect(start).toBeInstanceOf(Date);
    expect(end).toBeInstanceOf(Date);
    expect(filters).toEqual([{ field: "utmSource", operator: "is", values: [""] }]);
    expect(steps).toEqual([
      { type: "pageview", value: "/" },
      { type: "event", value: "signup" },
    ]);
    expect(body.date_range[0]).toContain("T");
  });
});

describe("GET /api/v1/event-props", () => {
  test.each([
    ["missing event_name", "/api/v1/event-props?site_id=agent.example"],
    ["blank event_name", "/api/v1/event-props?site_id=agent.example&event_name=%20"],
    [
      "invalid date_range",
      "/api/v1/event-props?site_id=agent.example&event_name=buy&date_range=eons",
    ],
  ])("%s → 400", async (_label, path) => {
    const res = await api(path, statsKey);
    expect(res.status).toBe(400);
  });

  test("missing site_id → 404", async () => {
    const res = await api("/api/v1/event-props?event_name=buy", statsKey);
    expect(res.status).toBe(404);
  });

  test("missing Basin config → 503", async () => {
    const res = await api("/api/v1/event-props?site_id=agent.example&event_name=buy", statsKey);
    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toEqual({ error: "Basin SQL is not configured" });
  });

  test("non-GET → 405", async () => {
    const res = await api("/api/v1/event-props?site_id=agent.example&event_name=buy", statsKey, {
      method: "POST",
    });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET");
  });

  test("filters returned keys by PROP_KEY_RE and passes site key + event name", async () => {
    const getEventPropertyKeys = vi
      .fn()
      .mockResolvedValue(["plan", "a-b_1.x", "bad key", "", "k".repeat(65), "k".repeat(64)]);
    const req = new Request(
      `${ORIGIN}/api/v1/event-props?site_id=agent.example&event_name=buy&date_range=30d`,
      { headers: { Authorization: `Bearer ${statsKey}` } },
    );
    const res = await handleEventProps(
      req,
      env,
      () => ({ getEventPropertyKeys }) as unknown as R2SQLAPI,
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      properties: ["plan", "a-b_1.x", "k".repeat(64)],
    });
    const [calledKey, start, end, selector] = getEventPropertyKeys.mock.calls[0];
    expect(calledKey).toBe(siteKey);
    expect(selector).toEqual({ name: "buy" });
    // 30d preset spans roughly 30 days.
    const span = (end as Date).getTime() - (start as Date).getTime();
    expect(span).toBeGreaterThan(28 * 24 * 3600_000);
    expect(span).toBeLessThan(32 * 24 * 3600_000);
  });

  test("defaults to the 7d range", async () => {
    const getEventPropertyKeys = vi.fn().mockResolvedValue([]);
    const req = new Request(`${ORIGIN}/api/v1/event-props?site_id=agent.example&event_name=buy`, {
      headers: { Authorization: `Bearer ${statsKey}` },
    });
    const res = await handleEventProps(
      req,
      env,
      () => ({ getEventPropertyKeys }) as unknown as R2SQLAPI,
    );
    expect(res.status).toBe(200);
    const [, start, end] = getEventPropertyKeys.mock.calls[0];
    const span = (end as Date).getTime() - (start as Date).getTime();
    expect(span).toBeLessThan(9 * 24 * 3600_000);
  });
});

describe("GET /api/v1/sites/funnels", () => {
  test("lists saved funnels for the site", async () => {
    const funnels = new SavedFunnelsRepository(env.DB);
    await funnels.create(siteKey, "checkout", ["/cart", "/pay"]);

    const res = await api("/api/v1/sites/funnels?site_id=agent.example", statsKey);
    expect(res.status).toBe(200);
    const body = await res.json<{ funnels: { name: string; steps: string[] }[] }>();
    expect(body.funnels).toContainEqual({ name: "checkout", steps: ["/cart", "/pay"] });
  });

  test("missing site_id → 404 and foreign site → 404", async () => {
    const missing = await api("/api/v1/sites/funnels", statsKey);
    expect(missing.status).toBe(404);
    const foreign = await api("/api/v1/sites/funnels?site_id=agent.example", foreignStatsKey);
    expect(foreign.status).toBe(404);
  });

  test("does not collide with /api/v1/sites/:site_id", async () => {
    const res = await api("/api/v1/sites/funnels", statsKey);
    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({ error: "Site not found" });
  });

  test("non-GET → 405", async () => {
    const res = await api("/api/v1/sites/funnels?site_id=agent.example", statsKey, {
      method: "POST",
    });
    expect(res.status).toBe(405);
  });
});
