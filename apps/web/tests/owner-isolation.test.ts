/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, test } from "vite-plus/test";
import {
  migrate,
  seedCustomProperty,
  seedGoal,
  seedSite,
  signIn,
  signUp,
  userIdForEmail,
  verifyLatest,
} from "./helpers";
import { ApiKeysRepository, type ApiKeyScope } from "../worker/api-keys/repository";
import { R2SQLAPI } from "../worker/analytics/r2-sql";
import { handleStatsQuery } from "../worker/routes/stats-query";
import { stats as dashboardStats } from "../worker/routes/dashboard";
import { deleteSite } from "../worker/sites/service";
import { createSiteEventsStub } from "../worker/__testutils__/site-events";
import type { DurableEvent } from "../worker/analytics/collect";

const ORIGIN = "https://worker.test";

type UserAccount = { id: string; cookie: string };

let alice: UserAccount;
let bob: UserAccount;
let aliceSites: string[];
let bobSite = "";
let orphanSite = "";
let aliceSiteKey = "";
let aliceGoalId = "";
let aliceSitesKey = "";
let aliceStatsKey = "";
let bobSitesKey = "";
let bobStatsKey = "";

async function createUserAccount(email: string): Promise<UserAccount> {
  await signUp(email);
  await verifyLatest(email);
  const id = await userIdForEmail(email);
  const signedIn = await signIn(email);
  expect(signedIn.status).toBe(200);
  return { id, cookie: signedIn.headers.get("set-cookie") ?? "" };
}

async function createKey(ownerId: string, scope: ApiKeyScope, name: string) {
  return new ApiKeysRepository(env.DB).create({ name, scope, createdBy: ownerId });
}

function api(path: string, token: string, method = "GET", body?: unknown) {
  return SELF.fetch(`${ORIGIN}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function dash(path: string, account: UserAccount, method = "GET", body?: BodyInit) {
  return SELF.fetch(`${ORIGIN}${path}`, {
    method,
    headers: { Cookie: account.cookie },
    ...(body === undefined ? {} : { body }),
  });
}

function durableEvent(siteId: string): DurableEvent {
  return {
    event_id: crypto.randomUUID(),
    received_at: new Date().toISOString(),
    site_id: siteId,
    visitor_id: "visitor",
    event_type: "pageview",
    event_name: "pageview",
    pathname: "/",
    referrer: "",
    hostname: "tracked.test",
    event_properties: "",
    browser: "Chrome",
    browser_version: "1",
    operating_system: "macOS",
    operating_system_version: "14",
    device_type: "desktop",
    device_model: "",
    country: "US",
    region: "",
    city: "",
    utm_source: "",
    utm_medium: "",
    utm_campaign: "",
    utm_term: "",
    utm_content: "",
    interactive: true,
    engagement_time: 0,
    scroll_depth: 0,
    revenue_amount: "",
    revenue_currency: "",
  };
}

function form(fields: Record<string, string>): FormData {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) body.set(key, value);
  return body;
}

async function tableCounts(domain: string) {
  const site = await env.DB.prepare("SELECT COUNT(*) AS n FROM sites WHERE domain = ?")
    .bind(domain)
    .first<{ n: number }>();
  // goals/custom_properties store the opaque site_key, not the domain; after
  // deletion the key survives only on the tombstone row.
  const key = await env.DB.prepare(
    `SELECT COALESCE(
              (SELECT site_key FROM sites WHERE domain = ?),
              (SELECT site_key FROM site_tombstones WHERE domain = ? AND site_key IS NOT NULL)
            ) AS site_key`,
  )
    .bind(domain, domain)
    .first<{ site_key: string | null }>();
  const goals = await env.DB.prepare("SELECT COUNT(*) AS n FROM goals WHERE site_id = ?")
    .bind(key?.site_key ?? domain)
    .first<{ n: number }>();
  const props = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM custom_properties WHERE site_id = ?",
  )
    .bind(key?.site_key ?? domain)
    .first<{ n: number }>();
  const tombstones = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM site_tombstones WHERE domain = ?",
  )
    .bind(domain)
    .first<{ n: number }>();
  return {
    sites: site?.n ?? 0,
    goals: goals?.n ?? 0,
    props: props?.n ?? 0,
    tombstones: tombstones?.n ?? 0,
  };
}

beforeAll(async () => {
  await migrate();
  const suffix = crypto.randomUUID().slice(0, 8);
  alice = await createUserAccount(`alice-${suffix}@t.dev`);
  bob = await createUserAccount(`bob-${suffix}@t.dev`);

  orphanSite = `0-${suffix}.test`;
  aliceSites = [`1-${suffix}.test`, `3-${suffix}.test`, `5-${suffix}.test`];
  const bobSites = [`2-${suffix}.test`, `4-${suffix}.test`];
  bobSite = bobSites[0];
  await seedSite(orphanSite);
  aliceSiteKey = await seedSite(aliceSites[0], { ownerId: alice.id, timezone: "Europe/Berlin" });
  for (const domain of aliceSites.slice(1)) await seedSite(domain, { ownerId: alice.id });
  await seedSite(bobSites[0], { ownerId: bob.id });
  await seedSite(bobSites[1], { ownerId: bob.id });

  aliceGoalId = await seedGoal(aliceSites[0], {
    name: "Signup",
    type: "event",
    value: "Signup",
  });
  await seedCustomProperty(aliceSites[0], "author");
  await seedGoal(bobSite, { name: "Bob goal", type: "event", value: "Bob" });
  await seedCustomProperty(bobSite, "bob-prop");

  aliceSitesKey = (await createKey(alice.id, "sites", "alice-sites")).key;
  aliceStatsKey = (await createKey(alice.id, "stats", "alice-stats")).key;
  bobSitesKey = (await createKey(bob.id, "sites", "bob-sites")).key;
  bobStatsKey = (await createKey(bob.id, "stats", "bob-stats")).key;
});

describe("owner isolation", () => {
  test("dashboard and Sites API list only owned sites through before/after pagination", async () => {
    const dashboardList = await dash("/api/dashboard/sites", alice);
    expect(dashboardList.status).toBe(200);
    expect(dashboardList.headers.get("cache-control")).toBe("no-store");
    const dashboardBody = await dashboardList.json<{ sites: string[] }>();
    expect(dashboardBody.sites).toEqual(expect.arrayContaining(aliceSites));
    expect(dashboardBody.sites).not.toContain(bobSite);
    expect(dashboardBody.sites).not.toContain(orphanSite);

    const first = await api("/api/v1/sites?limit=2", aliceSitesKey);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("no-store");
    const firstBody = await first.json<{
      sites: { domain: string }[];
      meta: { after: string | null };
    }>();
    expect(firstBody.sites.map((site) => site.domain)).toEqual(aliceSites.slice(0, 2));
    expect(firstBody.meta.after).toBe(aliceSites[1]);

    const forward = await api(
      `/api/v1/sites?limit=2&after=${encodeURIComponent(aliceSites[1])}`,
      aliceSitesKey,
    );
    const forwardBody = await forward.json<{ sites: { domain: string }[] }>();
    expect(forwardBody.sites.map((site) => site.domain)).toEqual([aliceSites[2]]);

    const backward = await api(
      `/api/v1/sites?limit=2&before=${encodeURIComponent(aliceSites[2])}`,
      aliceSitesKey,
    );
    const backwardBody = await backward.json<{ sites: { domain: string }[] }>();
    expect(backwardBody.sites.map((site) => site.domain)).toEqual(aliceSites.slice(0, 2));
    for (const body of [firstBody, forwardBody, backwardBody]) {
      expect(body.sites.some((site) => site.domain === bobSite)).toBe(false);
      expect(body.sites.some((site) => site.domain === orphanSite)).toBe(false);
    }
  });

  test("site reads, creates, and updates are owner-scoped without exposing owner fields", async () => {
    expect((await api(`/api/v1/sites/${aliceSites[0]}`, bobSitesKey)).status).toBe(404);
    const deniedUpdate = await api(`/api/v1/sites/${aliceSites[0]}`, bobSitesKey, "PUT", {
      timezone: "America/New_York",
    });
    expect(deniedUpdate.status).toBe(404);
    expect(
      (
        await env.DB.prepare("SELECT timezone FROM sites WHERE domain = ?")
          .bind(aliceSites[0])
          .first<{ timezone: string }>()
      )?.timezone,
    ).toBe("Europe/Berlin");
    const deniedDashboardUpdate = await SELF.fetch(
      `${ORIGIN}/api/dashboard/sites/${aliceSites[0]}`,
      {
        method: "PATCH",
        headers: { Cookie: bob.cookie, "content-type": "application/json" },
        body: JSON.stringify({ timezone: "UTC" }),
      },
    );
    expect(deniedDashboardUpdate.status).toBe(404);

    const suffix = crypto.randomUUID().slice(0, 8);
    const apiDomain = `api-${suffix}.test`;
    const createdByApi = await api("/api/v1/sites", aliceSitesKey, "POST", {
      domain: apiDomain,
      timezone: "Etc/UTC",
    });
    expect(createdByApi.status).toBe(200);
    expect(await createdByApi.json<Record<string, unknown>>()).not.toHaveProperty("owner_id");
    expect(
      (
        await env.DB.prepare("SELECT owner_id FROM sites WHERE domain = ?")
          .bind(apiDomain)
          .first<{ owner_id: string }>()
      )?.owner_id,
    ).toBe(alice.id);

    const dashboardDomain = `dash-${suffix}.test`;
    const jsonDashboard = await SELF.fetch(`${ORIGIN}/api/dashboard/sites`, {
      method: "POST",
      headers: { Cookie: alice.cookie, "content-type": "application/json" },
      body: JSON.stringify({ domain: dashboardDomain }),
    });
    expect(jsonDashboard.status).toBe(201);
    expect(await jsonDashboard.json<Record<string, unknown>>()).not.toHaveProperty("ownerId");
    expect(
      (
        await env.DB.prepare("SELECT owner_id FROM sites WHERE domain = ?")
          .bind(dashboardDomain)
          .first<{ owner_id: string }>()
      )?.owner_id,
    ).toBe(alice.id);

    const updated = await api(`/api/v1/sites/${apiDomain.toUpperCase()}`, aliceSitesKey, "PUT", {
      timezone: "America/New_York",
    });
    expect(updated.status).toBe(200);
    expect((await updated.json<{ domain: string; timezone: string }>()).timezone).toBe(
      "America/New_York",
    );
  });

  test("goal and custom-property reads and mutations are owner-scoped, including mixed-case domains", async () => {
    const mixed = aliceSites[0].toUpperCase();
    expect((await api(`/api/v1/sites/goals?site_id=${aliceSites[0]}`, bobSitesKey)).status).toBe(
      404,
    );
    expect(
      (
        await api("/api/v1/sites/goals", bobSitesKey, "PUT", {
          site_id: aliceSites[0],
          goal_type: "event",
          event_name: "stolen",
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await api(`/api/v1/sites/goals/${aliceGoalId}`, bobSitesKey, "DELETE", {
          site_id: aliceSites[0],
        })
      ).status,
    ).toBe(404);
    const deniedDashboardGoal = await dash(
      "/api/dashboard/goals",
      bob,
      "POST",
      JSON.stringify({ site: aliceSites[0], intent: "delete", id: aliceGoalId }),
    );
    expect(deniedDashboardGoal.status).toBe(404);

    const ownedGoals = await api(`/api/v1/sites/goals?site_id=${mixed}`, aliceSitesKey);
    expect(ownedGoals.status).toBe(200);
    expect(
      (await ownedGoals.json<{ goals: { id: string }[] }>().then((body) => body.goals)).map(
        (goal) => goal.id,
      ),
    ).toContain(aliceGoalId);

    expect(
      (await api(`/api/v1/sites/custom-props?site_id=${aliceSites[0]}`, bobSitesKey)).status,
    ).toBe(404);
    const deniedPropCreate = await SELF.fetch(`${ORIGIN}/api/v1/sites/custom-props`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${bobSitesKey}` },
      body: form({ site_id: aliceSites[0], property: "stolen" }),
    });
    expect(deniedPropCreate.status).toBe(404);
    const ownedProps = await api(`/api/v1/sites/custom-props?site_id=${mixed}`, aliceSitesKey);
    expect(ownedProps.status).toBe(200);
    expect(await ownedProps.json<{ custom_properties: { property: string }[] }>()).toEqual({
      custom_properties: [{ property: "author" }],
    });
    expect(await tableCounts(aliceSites[0])).toMatchObject({ sites: 1, goals: 1, props: 1 });

    const createdGoal = await api("/api/v1/sites/goals", aliceSitesKey, "PUT", {
      site_id: mixed,
      goal_type: "event",
      event_name: "Owned mutation",
    });
    expect(createdGoal.status).toBe(200);
    const createdGoalBody = await createdGoal.json<{ id: string }>();
    expect(
      (
        await api(`/api/v1/sites/goals/${createdGoalBody.id}`, aliceSitesKey, "DELETE", {
          site_id: mixed,
        })
      ).status,
    ).toBe(200);

    const ownedPropCreate = await SELF.fetch(`${ORIGIN}/api/v1/sites/custom-props`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${aliceSitesKey}` },
      body: form({ site_id: mixed, property: "owned-prop" }),
    });
    expect(ownedPropCreate.status).toBe(200);
    const ownedPropDelete = await SELF.fetch(`${ORIGIN}/api/v1/sites/custom-props/owned-prop`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${aliceSitesKey}` },
      body: form({ site_id: mixed }),
    });
    expect(ownedPropDelete.status).toBe(200);
    expect(await ownedPropDelete.json<{ deleted: boolean }>()).toEqual({ deleted: true });
    expect(await tableCounts(aliceSites[0])).toMatchObject({ sites: 1, goals: 1, props: 1 });
    expect((await api(`/api/v1/sites/goals?site_id=${orphanSite}`, aliceSitesKey)).status).toBe(
      404,
    );
  });

  test("foreign dashboard mutations and cross-site goal deletes leave Alice's data untouched", async () => {
    const foreignCreate = await dash(
      "/api/dashboard/goals",
      bob,
      "POST",
      JSON.stringify({ site: aliceSites[0], intent: "create", type: "event", value: "x" }),
    );
    expect(foreignCreate.status).toBe(404);
    const foreignPropDelete = await SELF.fetch(`${ORIGIN}/api/v1/sites/custom-props/author`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${bobSitesKey}` },
      body: form({ site_id: aliceSites[0] }),
    });
    expect(foreignPropDelete.status).toBe(404);

    // A goal ID from Alice's site addressed against Bob's own site is a miss,
    // not a cross-owner delete — identical to a missing ID on both APIs.
    expect(
      (
        await api(`/api/v1/sites/goals/${aliceGoalId}`, bobSitesKey, "DELETE", {
          site_id: bobSite,
        })
      ).status,
    ).toBe(404);
    const foreignGoalDelete = await dash(
      "/api/dashboard/goals",
      bob,
      "POST",
      JSON.stringify({ site: bobSite, intent: "delete", id: aliceGoalId }),
    );
    expect(foreignGoalDelete.status).toBe(404);

    const goals = await api(`/api/v1/sites/goals?site_id=${aliceSites[0]}`, aliceSitesKey);
    expect(
      (await goals.json<{ goals: { id: string }[] }>()).goals.map((goal) => goal.id),
    ).toContain(aliceGoalId);
    expect(
      await api(`/api/v1/sites/custom-props?site_id=${aliceSites[0]}`, aliceSitesKey).then((res) =>
        res.json(),
      ),
    ).toEqual({ custom_properties: [{ property: "author" }] });
    expect(await tableCounts(aliceSites[0])).toMatchObject({ sites: 1, goals: 1, props: 1 });
    expect(await tableCounts(bobSite)).toMatchObject({ sites: 1, goals: 1, props: 1 });
  });

  test("NULL-owner sites are unreachable on every management surface", async () => {
    const before = await tableCounts(orphanSite);
    expect(before).toMatchObject({ sites: 1 });
    expect((await api(`/api/v1/sites/${orphanSite}`, aliceSitesKey)).status).toBe(404);
    expect(
      (await api(`/api/v1/sites/${orphanSite}`, aliceSitesKey, "PUT", { timezone: "UTC" })).status,
    ).toBe(404);
    expect((await api(`/api/v1/sites/${orphanSite}`, aliceSitesKey, "DELETE")).status).toBe(404);
    const patch = await SELF.fetch(`${ORIGIN}/api/dashboard/sites/${orphanSite}`, {
      method: "PATCH",
      headers: { Cookie: alice.cookie, "content-type": "application/json" },
      body: JSON.stringify({ timezone: "UTC" }),
    });
    expect(patch.status).toBe(404);
    expect((await dash(`/api/dashboard/sites/${orphanSite}`, alice, "DELETE")).status).toBe(404);
    expect(
      (await api(`/api/v1/sites/custom-props?site_id=${orphanSite}`, aliceSitesKey)).status,
    ).toBe(404);
    expect(await tableCounts(orphanSite)).toEqual(before);
  });

  test("key scopes are enforced across owners", async () => {
    const list = await api("/api/v1/sites", aliceStatsKey);
    expect(list.status).toBe(200);
    const listBody = await list.json<{ sites: { domain: string }[] }>();
    const listedDomains = listBody.sites.map((site) => site.domain);
    expect(listedDomains).toEqual(expect.arrayContaining(aliceSites));
    expect(listedDomains).not.toContain(bobSite);
    const refusedWrite = await api("/api/v1/sites", aliceStatsKey, "POST", {
      domain: "refused.example",
    });
    expect(refusedWrite.status).toBe(401);
    await expect(refusedWrite.json()).resolves.toEqual({
      error: "This API key is read-only. Use a full-access key from Settings → Integrations.",
    });
    expect(
      (
        await api("/api/v1/query", bobSitesKey, "POST", {
          site_id: aliceSites[0],
          metrics: ["visitors"],
          date_range: ["2026-08-01", "2026-08-02"],
        })
      ).status,
    ).toBe(404);
  });

  test("key lists and revocation are owner-scoped; foreign revoke leaves the key usable", async () => {
    const target = await createKey(alice.id, "sites", "revocation-target");
    const bobList = await dash("/api/dashboard/api-keys", bob);
    expect(bobList.status).toBe(200);
    expect(
      (await bobList.json<{ api_keys: { id: string }[] }>().then((body) => body.api_keys)).some(
        (key) => key.id === target.apiKey.id,
      ),
    ).toBe(false);

    const foreignRevoke = await dash(`/api/dashboard/api-keys/${target.apiKey.id}`, bob, "DELETE");
    expect(foreignRevoke.status).toBe(404);
    expect((await api("/api/v1/sites", target.key)).status).toBe(200);

    const ownRevoke = await dash(`/api/dashboard/api-keys/${target.apiKey.id}`, alice, "DELETE");
    expect(ownRevoke.status).toBe(200);
    expect((await api("/api/v1/sites", target.key)).status).toBe(401);
  });

  test("Stats API and every dashboard analytics surface return 404 before analytics for foreign or NULL-owner sites", async () => {
    const queryBody = {
      site_id: aliceSites[0],
      metrics: ["visitors"],
      date_range: ["2026-08-01", "2026-08-02"],
    };
    const foreignQuery = await api("/api/v1/query", bobStatsKey, "POST", queryBody);
    expect(foreignQuery.status).toBe(404);
    const orphanQuery = await api("/api/v1/query", aliceStatsKey, "POST", {
      ...queryBody,
      site_id: orphanSite,
    });
    expect(orphanQuery.status).toBe(404);

    const surfaces = [
      `/api/dashboard/stats?site=${aliceSites[0]}&interval=7d`,
      `/api/dashboard/timeseries?site=${aliceSites[0]}&interval=7d`,
      `/api/dashboard/paths?site=${aliceSites[0]}&interval=7d`,
      `/api/dashboard/props?site=${aliceSites[0]}&interval=7d&event=Signup&key=author`,
      `/api/dashboard/prop-keys?site=${aliceSites[0]}&interval=7d&event=Signup`,
      `/api/dashboard/funnel?site=${aliceSites[0]}&interval=7d&steps=${encodeURIComponent(JSON.stringify(["/", "signup"]))}`,
      `/api/dashboard/goals?site=${aliceSites[0]}&interval=7d`,
    ];
    for (const surface of surfaces) {
      const response = await dash(surface, bob);
      expect(response.status, surface).toBe(404);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    expect(foreignQuery.headers.get("cache-control")).toBe("no-store");
  });

  test("warm Basin caches are not reached before ownership authorization", async () => {
    let basinFetches = 0;
    const fetcher: typeof fetch = async () => {
      basinFetches++;
      return new Response(
        JSON.stringify({
          success: true,
          result: {
            rows: [
              {
                views: 2,
                events: 2,
                visitors: 1,
                visits: 1,
                bounces: 0,
                average_visit_duration: 10,
              },
            ],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const pending: Promise<unknown>[] = [];
    const r2 = new R2SQLAPI(
      "account",
      "bucket",
      "token",
      "noomers.events",
      fetcher,
      undefined,
      (promise) => pending.push(promise),
    );
    let dashboardAccessorCalls = 0;
    const dashboardAnalytics = () => {
      dashboardAccessorCalls++;
      return r2;
    };
    const ctx = (account: UserAccount) => ({
      env: env,
      sessionAnalytics: dashboardAnalytics,
      user: { id: account.id, emailVerified: true },
    });
    const statsUrl = () =>
      new Request(`${ORIGIN}/api/dashboard/stats?site=${aliceSites[0]}&interval=7d`);

    expect((await dashboardStats(ctx(alice), statsUrl())).status).toBe(200);
    await Promise.all(pending);
    const warmFetches = basinFetches;
    expect((await dashboardStats(ctx(alice), statsUrl())).status).toBe(200);
    expect(basinFetches).toBe(warmFetches);
    const accessorCallsBeforeDenial = dashboardAccessorCalls;
    const denied = await dashboardStats(ctx(bob), statsUrl());
    expect(denied.status).toBe(404);
    expect(dashboardAccessorCalls).toBe(accessorCallsBeforeDenial);
    expect(basinFetches).toBe(warmFetches);

    let queryAccessorCalls = 0;
    const queryAnalytics = () => {
      queryAccessorCalls++;
      return r2;
    };
    const statsRequest = (token: string) =>
      new Request(`${ORIGIN}/api/v1/query`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          site_id: aliceSites[0],
          metrics: ["visitors"],
          date_range: ["2026-08-01", "2026-08-02"],
        }),
      });
    expect((await handleStatsQuery(statsRequest(aliceStatsKey), env, queryAnalytics)).status).toBe(
      200,
    );
    await Promise.all(pending);
    const queryFetches = basinFetches;
    expect((await handleStatsQuery(statsRequest(aliceStatsKey), env, queryAnalytics)).status).toBe(
      200,
    );
    // A full-access (sites) key also satisfies the stats scope for its owner.
    expect((await handleStatsQuery(statsRequest(aliceSitesKey), env, queryAnalytics)).status).toBe(
      200,
    );
    expect(basinFetches).toBe(queryFetches);
    const queryAccessorCallsBeforeDenial = queryAccessorCalls;
    expect((await handleStatsQuery(statsRequest(bobStatsKey), env, queryAnalytics)).status).toBe(
      404,
    );
    expect(queryAccessorCalls).toBe(queryAccessorCallsBeforeDenial);
    expect(basinFetches).toBe(queryFetches);
  });

  test("denied deletes leave the site, goals, properties, tombstones, DO data and socket untouched", async () => {
    const ns = env.SITE_EVENTS!;
    const stub = ns.get(ns.idFromName(aliceSiteKey));
    await stub.record(durableEvent(aliceSiteKey));
    const before = await tableCounts(aliceSites[0]);
    expect(before).toMatchObject({ sites: 1, goals: 1, props: 1, tombstones: 0 });

    const upgrade = await stub.fetch(
      new Request("https://durable-object/", { headers: { Upgrade: "websocket" } }),
    );
    expect(upgrade.status).toBe(101);
    const socket = upgrade.webSocket!;
    socket.accept();
    let closed = false;
    socket.addEventListener("close", () => {
      closed = true;
    });

    expect((await api(`/api/v1/sites/${aliceSites[0]}`, bobSitesKey, "DELETE")).status).toBe(404);
    expect((await dash(`/api/dashboard/sites/${aliceSites[0]}`, bob, "DELETE")).status).toBe(404);
    const deniedUpgrade = await SELF.fetch(`${ORIGIN}/realtime/${aliceSites[0]}`, {
      headers: { Origin: ORIGIN, Cookie: bob.cookie, Upgrade: "websocket" },
    });
    expect(deniedUpgrade.status).toBe(404);
    expect(await tableCounts(aliceSites[0])).toEqual(before);
    expect((await stub.realtime()).pageviews30m).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(closed).toBe(false);
    socket.close();
  });

  test("allowed delete purges only the owned realtime object and blocks collection for that site", async () => {
    const suffix = crypto.randomUUID().slice(0, 8);
    const aliceDomain = `delete-alice-${suffix}.test`;
    const bobDomain = `delete-bob-${suffix}.test`;
    const aliceKey = await seedSite(aliceDomain, { ownerId: alice.id });
    const bobKey = await seedSite(bobDomain, { ownerId: bob.id });
    const ns = env.SITE_EVENTS!;
    await ns.get(ns.idFromName(aliceKey)).record(durableEvent(aliceKey));
    await ns.get(ns.idFromName(bobKey)).record(durableEvent(bobKey));

    const upgrade = await SELF.fetch(`${ORIGIN}/realtime/${aliceDomain}`, {
      headers: { Origin: ORIGIN, Cookie: alice.cookie, Upgrade: "websocket" },
    });
    expect(upgrade.status).toBe(101);
    const socket = upgrade.webSocket!;
    socket.accept();
    const closed = new Promise<number>((resolve) => {
      socket.addEventListener("close", (event) => resolve(event.code), { once: true });
    });

    const deleted = await api(`/api/v1/sites/${aliceDomain}`, aliceSitesKey, "DELETE");
    expect(deleted.status).toBe(200);
    expect(await closed).toBe(1000);
    const reconnect = await SELF.fetch(`${ORIGIN}/realtime/${aliceDomain}`, {
      headers: { Origin: ORIGIN, Cookie: alice.cookie, Upgrade: "websocket" },
    });
    expect(reconnect.status).toBe(404);
    expect((await ns.get(ns.idFromName(aliceKey)).realtime()).pageviews30m).toBe(0);
    expect((await ns.get(ns.idFromName(bobKey)).realtime()).pageviews30m).toBe(1);

    const aliceCollect = await SELF.fetch(
      `${ORIGIN}/collect?sid=${aliceDomain}&h=${aliceDomain}&p=/&ht=1`,
      {
        headers: {
          "user-agent": "Mozilla/5.0 AppleWebKit/537.36 Chrome/120 Safari/537.36",
          "sec-ch-ua": '"Chromium";v="120"',
          origin: `https://${aliceDomain}`,
        },
      },
    );
    expect(aliceCollect.status).toBe(410);
    const bobCollect = await SELF.fetch(
      `${ORIGIN}/collect?sid=${bobDomain}&h=${bobDomain}&p=/&ht=1`,
      {
        headers: {
          "user-agent": "Mozilla/5.0 AppleWebKit/537.36 Chrome/120 Safari/537.36",
          "sec-ch-ua": '"Chromium";v="120"',
          origin: `https://${bobDomain}`,
        },
      },
    );
    expect(bobCollect.status).toBe(200);
    const orphanCollect = await SELF.fetch(
      `${ORIGIN}/collect?sid=${orphanSite}&h=${orphanSite}&p=/&ht=1`,
      {
        headers: {
          "user-agent": "Mozilla/5.0 AppleWebKit/537.36 Chrome/120 Safari/537.36",
          "sec-ch-ua": '"Chromium";v="120"',
          origin: `https://${orphanSite}`,
        },
      },
    );
    expect(orphanCollect.status).toBe(200);
  });

  test("signing out ends realtime access and the lease sweep closes the socket with 4001", async () => {
    const suffix = crypto.randomUUID().slice(0, 8);
    const account = await createUserAccount(`realtime-${suffix}@t.dev`);
    const domain = `rt-${suffix}.test`;
    const siteKey = await seedSite(domain, { ownerId: account.id });

    const upgrade = await SELF.fetch(`${ORIGIN}/realtime/${domain}`, {
      headers: { Origin: ORIGIN, Cookie: account.cookie, Upgrade: "websocket" },
    });
    expect(upgrade.status).toBe(101);
    const socket = upgrade.webSocket!;
    socket.accept();
    const snapshot = new Promise<string>((resolve) => {
      socket.addEventListener("message", (event) => resolve(String(event.data)), { once: true });
    });
    await snapshot;
    const closed = new Promise<number>((resolve) => {
      socket.addEventListener("close", (event) => resolve(event.code), { once: true });
    });

    const signOut = await SELF.fetch(`${ORIGIN}/api/auth/sign-out`, {
      method: "POST",
      headers: {
        Cookie: account.cookie,
        // Cookie-authenticated POSTs must come from the trusted BETTER_AUTH_URL origin.
        Origin: "http://localhost:8787",
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(signOut.status).toBe(200);

    const stub = env.SITE_EVENTS!.get(env.SITE_EVENTS!.idFromName(siteKey));
    await runInDurableObject(stub, (_instance, state) => {
      state.getWebSockets()[0].serializeAttachment({ exp: Date.now() - 1 });
    });
    await runDurableObjectAlarm(stub);
    expect(await closed).toBe(4001);

    const reconnect = await SELF.fetch(`${ORIGIN}/realtime/${domain}`, {
      headers: { Origin: ORIGIN, Cookie: account.cookie, Upgrade: "websocket" },
    });
    expect(reconnect.status).toBe(401);
    expect((await dash("/api/dashboard/sites", account)).status).toBe(401);
  });

  test("deleteSite retries a purge failure once inline and reports failure after both attempts", async () => {
    const suffix = crypto.randomUUID().slice(0, 8);
    const firstDomain = `purge-retry-${suffix}.test`;
    await seedSite(firstDomain, { ownerId: alice.id });
    const { stub, namespace } = createSiteEventsStub();
    stub.purge.mockRejectedValueOnce(new Error("transient")).mockResolvedValueOnce(undefined);
    const retryEnv = { ...env, SITE_EVENTS: namespace };
    const retried = await deleteSite(retryEnv, firstDomain, alice.id);
    expect(retried).toMatchObject({ deleted: true, purgeFailed: false });
    expect(stub.purge).toHaveBeenCalledTimes(2);

    const secondDomain = `purge-fail-${suffix}.test`;
    await seedSite(secondDomain, { ownerId: alice.id });
    stub.purge.mockReset().mockRejectedValue(new Error("still down"));
    const failed = await deleteSite(retryEnv, secondDomain, alice.id);
    expect(failed).toMatchObject({ deleted: true, purgeFailed: true });
    expect(stub.purge).toHaveBeenCalledTimes(2);
  });

  test("saved funnels are owner-scoped: foreign list/create/delete 404 and same-name deletes stay local", async () => {
    const funnelBody = (site: string, intent: string, extra: object = {}) =>
      JSON.stringify({ intent, site, name: "shared-name", steps: ["/", "signup"], ...extra });
    const postFunnels = (account: UserAccount, body: string) =>
      SELF.fetch(`${ORIGIN}/api/dashboard/funnels`, {
        method: "POST",
        headers: { Cookie: account.cookie, "content-type": "application/json" },
        body,
      });

    const aliceCreate = await postFunnels(alice, funnelBody(aliceSites[0], "create"));
    expect(aliceCreate.status).toBe(200);

    expect((await dash(`/api/dashboard/funnels?site=${aliceSites[0]}`, bob)).status).toBe(404);
    expect((await postFunnels(bob, funnelBody(aliceSites[0], "create"))).status).toBe(404);
    expect(
      (
        await postFunnels(
          bob,
          JSON.stringify({ intent: "delete", site: aliceSites[0], name: "shared-name" }),
        )
      ).status,
    ).toBe(404);

    // Bob can save and delete the same funnel name on his own site without touching Alice's.
    const bobCreate = await postFunnels(bob, funnelBody(bobSite, "create"));
    expect(bobCreate.status).toBe(200);
    const bobDelete = await postFunnels(
      bob,
      JSON.stringify({ intent: "delete", site: bobSite, name: "shared-name" }),
    );
    expect(bobDelete.status).toBe(200);

    const aliceList = await dash(`/api/dashboard/funnels?site=${aliceSites[0]}`, alice);
    expect(await aliceList.json()).toEqual({
      funnels: [{ name: "shared-name", steps: ["/", "signup"] }],
    });
  });
});
