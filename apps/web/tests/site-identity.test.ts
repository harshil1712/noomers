/// <reference types="@cloudflare/vitest-plugin/types" />
import { applyD1Migrations, createExecutionContext, env } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { R2SQLAPI } from "../worker/analytics/r2-sql";
import { createApp } from "../worker/app";
import { CustomPropertiesRepository } from "../worker/custom-properties/repository";
import { GoalsRepository, MAX_GOALS_PER_SITE } from "../worker/goals/repository";
import { handleStatsQuery } from "../worker/routes/stats-query";
import { SiteLimitError, SitesRepository } from "../worker/sites/repository";
import { deleteSite } from "../worker/sites/service";
import { migrate, seedApiKey, seedUser, userIdForEmail, verifiedSessionCookie } from "./helpers";

const migrations = env.TEST_MIGRATIONS!;
const trackerApp = createApp({ siteIdentityMode: "tracker_id" });
const defaultApp = createApp();
const ns = env.SITE_EVENTS!;

async function seedSiteKeyed(
  domain: string,
  opts: { siteKey: string; trackerId: string; ownerId: string | null; timezone?: string },
) {
  await env.DB.prepare(
    `INSERT INTO sites (domain, site_key, tracker_id, timezone, tracker_script_configuration, owner_id)
     VALUES (?, ?, ?, ?, '{}', ?)`,
  )
    .bind(domain, opts.siteKey, opts.trackerId, opts.timezone ?? "Etc/UTC", opts.ownerId)
    .run();
}

/** Two owners, one shared domain, distinct keys/tracker IDs. Unique per call so
 * every test seeds exactly the state it asserts on. */
async function seedPair() {
  const tag = crypto.randomUUID().slice(0, 8);
  const domain = `shared-${tag}.test`;
  const a = { userId: await seedUser(), siteKey: `key-a-${tag}`, trackerId: `tracker-a-${tag}` };
  const b = { userId: await seedUser(), siteKey: `key-b-${tag}`, trackerId: `tracker-b-${tag}` };
  await seedSiteKeyed(domain, { ...a, ownerId: a.userId });
  await seedSiteKeyed(domain, { ...b, ownerId: b.userId });
  return { domain, a, b };
}

function collectRequest(sid: string, h: string, extraParams = "") {
  return new Request(`https://worker.test/collect?sid=${sid}&p=/t&h=${h}&r=${extraParams}`, {
    headers: {
      "user-agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
        "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      "sec-ch-ua": '"Chromium";v="120"',
      "cf-connecting-ip": `10.0.${Math.floor(Math.random() * 200) + 1}.1`,
    },
  });
}

async function pageviews(siteKey: string) {
  return (await ns.get(ns.idFromName(siteKey)).realtime()).pageviews30m;
}

describe("0010 site_key isolation upgrade", () => {
  beforeAll(async () => {
    // Seed on the pre-0010 schema, then apply the full set including 0010.
    await applyD1Migrations(
      env.DB,
      migrations.filter((m) => m.name < "0010"),
    );
    await seedUser({ id: "mig-owner" });
    await env.DB.batch([
      // Legacy row: site_key defaults to domain via the 0007 trigger.
      env.DB.prepare(
        "INSERT INTO sites (domain, tracker_id, owner_id) VALUES ('legacy.dev', 't-legacy', 'mig-owner')",
      ),
      env.DB.prepare(
        `INSERT INTO sites (domain, site_key, tracker_id, owner_id, created_at, updated_at)
         VALUES ('uuid.dev', 'uuid-key-1', 't-uuid', 'mig-owner', '2024-01-02 03:04:05', '2024-02-03 04:05:06')`,
      ),
      env.DB.prepare("INSERT INTO sites (domain, tracker_id) VALUES ('orphan.dev', 't-orphan')"),
      env.DB.prepare(
        "INSERT INTO goals (id, site_id, name, type, value) VALUES ('g-legacy', 'legacy.dev', 'g', 'event', 'v')",
      ),
      env.DB.prepare(
        "INSERT INTO goals (id, site_id, name, type, value) VALUES ('g-uuid', 'uuid.dev', 'g', 'event', 'v')",
      ),
      env.DB.prepare(
        `INSERT INTO custom_properties (site_id, property, created_at) VALUES
         ('legacy.dev', 'author', '2024-03-04 05:06:07'),
         ('orphan.dev', 'title', '2024-03-04 05:06:07'),
         ('uuid.dev', 'os', '2024-03-04 05:06:07')`,
      ),
      env.DB.prepare("INSERT INTO site_tombstones (domain) VALUES ('gone.dev')"),
    ]);
    await migrate();
  });

  it("keeps keys, ownership, and timestamps, and rekeys goals and properties", async () => {
    const sites = await env.DB.prepare(
      "SELECT domain, site_key, owner_id, created_at, updated_at FROM sites ORDER BY domain",
    ).all<{
      domain: string;
      site_key: string;
      owner_id: string | null;
      created_at: string;
      updated_at: string;
    }>();
    expect(sites.results).toEqual([
      expect.objectContaining({
        domain: "legacy.dev",
        site_key: "legacy.dev",
        owner_id: "mig-owner",
      }),
      expect.objectContaining({ domain: "orphan.dev", site_key: "orphan.dev", owner_id: null }),
      {
        domain: "uuid.dev",
        site_key: "uuid-key-1",
        owner_id: "mig-owner",
        created_at: "2024-01-02 03:04:05",
        updated_at: "2024-02-03 04:05:06",
      },
    ]);

    const goals = await env.DB.prepare("SELECT id, site_id FROM goals ORDER BY id").all<{
      id: string;
      site_id: string;
    }>();
    expect(goals.results).toEqual([
      { id: "g-legacy", site_id: "legacy.dev" },
      { id: "g-uuid", site_id: "uuid-key-1" },
    ]);

    const props = await env.DB.prepare(
      "SELECT site_id, property, created_at FROM custom_properties ORDER BY property",
    ).all<{ site_id: string; property: string; created_at: string }>();
    expect(props.results).toEqual([
      { site_id: "legacy.dev", property: "author", created_at: "2024-03-04 05:06:07" },
      { site_id: "uuid-key-1", property: "os", created_at: "2024-03-04 05:06:07" },
      { site_id: "orphan.dev", property: "title", created_at: "2024-03-04 05:06:07" },
    ]);

    const tombstones = await env.DB.prepare(
      "SELECT domain, site_key FROM site_tombstones WHERE domain = 'gone.dev'",
    ).all<{ domain: string; site_key: string }>();
    expect(tombstones.results).toEqual([{ domain: "gone.dev", site_key: "gone.dev" }]);

    const violations = await env.DB.prepare("PRAGMA foreign_key_check").all();
    expect(violations.results).toEqual([]);
  });

  it("keeps the legacy default-key triggers working", async () => {
    const domain = `trigger-${crypto.randomUUID().slice(0, 8)}.dev`;
    await env.DB.prepare("INSERT INTO sites (domain, tracker_id) VALUES (?, 't-1')")
      .bind(domain)
      .run();
    const row = await env.DB.prepare("SELECT site_key FROM sites WHERE domain = ?")
      .bind(domain)
      .first<{ site_key: string }>();
    expect(row?.site_key).toBe(domain);

    const dead = `dead-${domain}`;
    await env.DB.prepare("INSERT INTO site_tombstones (domain) VALUES (?)").bind(dead).run();
    const tombstone = await env.DB.prepare("SELECT site_key FROM site_tombstones WHERE domain = ?")
      .bind(dead)
      .first<{ site_key: string }>();
    expect(tombstone?.site_key).toBe(dead);
  });
});

describe("tracker_id site identity mode", () => {
  beforeAll(async () => {
    await migrate();
  });

  it("resolves collection status by public tracker id, never domain or fallback", async () => {
    const { domain, a } = await seedPair();
    const tracker = new SitesRepository(env.DB, "tracker_id");
    await expect(tracker.collectionStatus(a.trackerId)).resolves.toEqual({
      status: "active",
      siteKey: a.siteKey,
      domain,
      ownerId: a.userId,
      collectionFilters: { allowedHostnames: [], blockedReferrerHosts: [] },
    });
    await expect(tracker.collectionStatus(domain)).resolves.toEqual({ status: "unknown" });
    await expect(tracker.collectionStatus("no-such-tracker")).resolves.toEqual({
      status: "unknown",
    });
    // Padded or oversized tracker input is rejected, not trimmed into a match.
    await expect(tracker.collectionStatus(` ${a.trackerId}`)).resolves.toEqual({
      status: "unknown",
    });
    await expect(tracker.collectionStatus(`${a.trackerId} `)).resolves.toEqual({
      status: "unknown",
    });
    await expect(tracker.collectionStatus("x".repeat(65))).resolves.toEqual({
      status: "unknown",
    });
    // Domain mode on an ambiguous domain fails closed.
    await expect(new SitesRepository(env.DB).collectionStatus(domain)).resolves.toEqual({
      status: "unknown",
    });
  });

  it("lets two dashboard owners register the same domain in tracker mode only", async () => {
    const domain = `dash-${crypto.randomUUID().slice(0, 8)}.test`;
    const post = (cookie: string) =>
      trackerApp.request(
        "https://worker.test/api/dashboard/sites",
        {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ domain }),
        },
        env,
      );

    const cookieA = await verifiedSessionCookie(`own-a-${crypto.randomUUID()}@t.dev`);
    const first = await post(cookieA);
    expect(first.status).toBe(201);
    const firstBody = await first.json<{ trackerId: string; snippetSiteId?: string }>();
    expect(firstBody.snippetSiteId).toBe(firstBody.trackerId);

    const cookieB = await verifiedSessionCookie(`own-b-${crypto.randomUUID()}@t.dev`);
    const second = await post(cookieB);
    expect(second.status).toBe(201);
    const secondBody = await second.json<{ trackerId: string; snippetSiteId?: string }>();
    expect(secondBody.trackerId).not.toBe(firstBody.trackerId);
    expect(secondBody.snippetSiteId).toBe(secondBody.trackerId);

    // Same owner cannot duplicate, in either mode.
    expect((await post(cookieA)).status).toBe(400);
    const third = await verifiedSessionCookie(`own-c-${crypto.randomUUID()}@t.dev`);
    const defaultPost = await defaultApp.request(
      "https://worker.test/api/dashboard/sites",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: third },
        body: JSON.stringify({ domain }),
      },
      env,
    );
    expect(defaultPost.status).toBe(400);
    await expect(defaultPost.json()).resolves.toMatchObject({
      error: "This domain is already registered.",
    });

    // The list exposes the tracker id only in tracker mode.
    const list = await trackerApp.request(
      "https://worker.test/api/dashboard/sites",
      { headers: { cookie: cookieA } },
      env,
    );
    const listBody = await list.json<{
      details: { domain: string; snippetSiteId?: string }[];
    }>();
    expect(listBody.details.find((d) => d.domain === domain)?.snippetSiteId).toBe(
      firstBody.trackerId,
    );
    const defaultList = await defaultApp.request(
      "https://worker.test/api/dashboard/sites",
      { headers: { cookie: cookieA } },
      env,
    );
    const defaultBody = await defaultList.json<{ details: Record<string, unknown>[] }>();
    expect(defaultBody.details.every((d) => !("snippetSiteId" in d))).toBe(true);
  });

  it("two owners of the same domain have separate goals and saved funnels", async () => {
    const domain = `funnel-${crypto.randomUUID().slice(0, 8)}.test`;
    const emailA = `funnel-a-${crypto.randomUUID()}@t.dev`;
    const emailB = `funnel-b-${crypto.randomUUID()}@t.dev`;
    const cookieA = await verifiedSessionCookie(emailA);
    const cookieB = await verifiedSessionCookie(emailB);
    const postSite = (cookie: string) =>
      trackerApp.request(
        "https://worker.test/api/dashboard/sites",
        {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ domain }),
        },
        env,
      );
    expect((await postSite(cookieA)).status).toBe(201);
    expect((await postSite(cookieB)).status).toBe(201);
    const postDashboard = (path: string, cookie: string, body: object) =>
      trackerApp.request(
        `https://worker.test${path}`,
        {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify(body),
        },
        env,
      );
    const getFunnels = (cookie: string) =>
      trackerApp.request(
        `https://worker.test/api/dashboard/funnels?site=${domain}`,
        { headers: { cookie } },
        env,
      );

    expect(
      (
        await postDashboard("/api/dashboard/goals", cookieA, {
          intent: "create",
          site: domain,
          type: "event",
          value: "signup",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await postDashboard("/api/dashboard/funnels", cookieA, {
          intent: "create",
          site: domain,
          name: "Signup",
          steps: ["/", "signup"],
        })
      ).status,
    ).toBe(200);

    const userA = await userIdForEmail(emailA);
    const userB = await userIdForEmail(emailB);
    const siteKeys = await env.DB.prepare(
      "SELECT owner_id, site_key FROM sites WHERE domain = ? ORDER BY owner_id",
    )
      .bind(domain)
      .all<{ owner_id: string; site_key: string }>();
    const keyA = siteKeys.results.find((row) => row.owner_id === userA)?.site_key ?? "";
    const keyB = siteKeys.results.find((row) => row.owner_id === userB)?.site_key ?? "";
    expect(keyA).toBeTruthy();
    expect(keyB).toBeTruthy();
    expect(keyA).not.toBe(keyB);

    const bobFunnels = await getFunnels(cookieB);
    expect(bobFunnels.status).toBe(200);
    const bobBody = await bobFunnels.clone().json<{ funnels: { name: string }[] }>();
    const bobText = await bobFunnels.text();
    expect(bobBody).toEqual({ funnels: [] });
    expect(bobText).not.toContain(keyA);
    expect(bobText).not.toContain(keyB);

    const goalsA = new GoalsRepository(env.DB, userA);
    const goalsB = new GoalsRepository(env.DB, userB);
    const aliceGoals = await goalsA.list(domain);
    expect(aliceGoals).toHaveLength(1);
    expect(await goalsB.list(domain)).toEqual([]);

    expect(
      (
        await postDashboard("/api/dashboard/funnels", cookieB, {
          intent: "delete",
          site: domain,
          name: "Signup",
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await postDashboard("/api/dashboard/goals", cookieB, {
          intent: "delete",
          site: domain,
          id: aliceGoals[0].id,
        })
      ).status,
    ).toBe(404);
    expect(await goalsA.list(domain)).toHaveLength(1);

    expect(
      (
        await postDashboard("/api/dashboard/funnels", cookieB, {
          intent: "create",
          site: domain,
          name: "Signup",
          steps: ["/start", "checkout"],
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await postDashboard("/api/dashboard/funnels", cookieB, {
          intent: "delete",
          site: domain,
          name: "Signup",
        })
      ).status,
    ).toBe(200);

    const aliceFunnels = await getFunnels(cookieA);
    expect(aliceFunnels.status).toBe(200);
    const aliceBody = await aliceFunnels.clone().json<{
      funnels: { name: string; steps: string[] }[];
    }>();
    const aliceText = await aliceFunnels.text();
    expect(aliceBody).toEqual({
      funnels: [{ name: "Signup", steps: ["/", "signup"] }],
    });
    expect(aliceText).not.toContain(keyA);
    expect(aliceText).not.toContain(keyB);
  });

  it("denies same-owner duplicates but allows a different owner in tracker_id mode", async () => {
    const { domain, a } = await seedPair();
    const tracker = new SitesRepository(env.DB, "tracker_id");
    await expect(tracker.create({ domain, ownerId: a.userId })).rejects.toThrow(
      "This domain is already registered.",
    );
    const third = await seedUser();
    const created = await tracker.create({ domain, ownerId: third });
    expect(created.domain).toBe(domain);
    // Re-registration by an already-tombstoned owner stays blocked.
    await expect(tracker.delete(domain, third)).resolves.toBe(created.siteKey);
    await expect(tracker.create({ domain, ownerId: third })).rejects.toThrow(
      "A deleted domain cannot be registered again.",
    );
  });

  it("enforces maxOwnedSites atomically under concurrent creates", async () => {
    const ownerId = await seedUser();
    const repo = new SitesRepository(env.DB);
    const results = await Promise.allSettled([
      repo.create({ domain: "cap-1.test", ownerId, maxOwnedSites: 1 }),
      repo.create({ domain: "cap-2.test", ownerId, maxOwnedSites: 1 }),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(SiteLimitError);
    for (const bad of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(
        repo.create({ domain: `bad-${Math.abs(bad)}.test`, ownerId, maxOwnedSites: bad }),
      ).rejects.toThrow("maxOwnedSites");
    }
  });

  it("records only to the tracker-matched site stream and DO", async () => {
    const { domain, a, b } = await seedPair();
    const send = vi.fn().mockResolvedValue(undefined);
    const streamEnv = { ...env, EVENT_STREAM: { send } };
    const ctx = createExecutionContext();
    const ok = await trackerApp.fetch(collectRequest(a.trackerId, `sub.${domain}`), streamEnv, ctx);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("x-noomers-dropped")).toBeNull();
    expect(send).toHaveBeenCalledOnce();
    // The canonical event carries the opaque storage key, never the tracker id.
    expect(send.mock.calls[0][0]).toEqual([
      expect.objectContaining({ site_id: a.siteKey, hostname: `sub.${domain}` }),
    ]);
    expect(await pageviews(a.siteKey)).toBe(1);
    expect(await pageviews(b.siteKey)).toBe(0);

    const custom = await trackerApp.fetch(
      collectRequest(a.trackerId, `sub.${domain}`, "&en=test_click"),
      streamEnv,
      ctx,
    );
    expect(custom.status).toBe(200);
    const realtimeA = await ns.get(ns.idFromName(a.siteKey)).realtime();
    const realtimeB = await ns.get(ns.idFromName(b.siteKey)).realtime();
    expect(realtimeA.recentEvents).toEqual([
      expect.objectContaining({ name: "test_click", pathname: "/t" }),
    ]);
    expect(realtimeB.recentEvents).toEqual([]);

    const byDomain = await trackerApp.fetch(collectRequest(domain, domain), env, ctx);
    expect(byDomain.status).toBe(404);

    const unknown = await trackerApp.fetch(
      collectRequest("no-such-tracker", domain),
      env,
      createExecutionContext(),
    );
    expect(unknown.status).toBe(404);

    const foreign = await trackerApp.fetch(
      collectRequest(a.trackerId, "evil.example"),
      env,
      createExecutionContext(),
    );
    expect(foreign.status).toBe(200);
    expect(foreign.headers.get("x-noomers-dropped")).toBe("foreign_host");
    expect(await pageviews(a.siteKey)).toBe(1);
  });

  it("returns 410 for a deleted tracker and keeps the sibling's data, stream and DO", async () => {
    const { domain, a, b } = await seedPair();
    const tracker = new SitesRepository(env.DB, "tracker_id");
    const ctx = createExecutionContext();
    for (const site of [a, b]) {
      const res = await trackerApp.fetch(collectRequest(site.trackerId, domain), env, ctx);
      expect(res.status).toBe(200);
    }
    await env.DB.prepare(
      "INSERT INTO goals (id, site_id, name, type, value) VALUES (?, ?, 'g', 'event', 'v'), (?, ?, 'g', 'event', 'v')",
    )
      .bind(`g-${a.siteKey}`, a.siteKey, `g-${b.siteKey}`, b.siteKey)
      .run();
    await env.DB.prepare(
      "INSERT INTO custom_properties (site_id, property) VALUES (?, 'pa'), (?, 'pb')",
    )
      .bind(a.siteKey, b.siteKey)
      .run();

    // Deleting A's site purges only A's realtime object.
    const deleted = await deleteSite(env, domain, a.userId);
    expect(deleted).toMatchObject({ deleted: true, siteKey: a.siteKey, purgeFailed: false });
    expect(await pageviews(a.siteKey)).toBe(0);
    expect(await pageviews(b.siteKey)).toBe(1);

    const tombstones = await env.DB.prepare(
      "SELECT domain, site_key, tracker_id, owner_id FROM site_tombstones WHERE domain = ? AND owner_id = ?",
    )
      .bind(domain, a.userId)
      .all<{ domain: string; site_key: string; tracker_id: string; owner_id: string }>();
    expect(tombstones.results).toEqual([
      {
        domain,
        site_key: a.siteKey,
        tracker_id: a.trackerId,
        owner_id: a.userId,
      },
    ]);

    // B's site, goals, properties, tracker identity and erasure key survive.
    await expect(tracker.collectionStatus(b.trackerId)).resolves.toEqual({
      status: "active",
      siteKey: b.siteKey,
      domain,
      ownerId: b.userId,
      collectionFilters: { allowedHostnames: [], blockedReferrerHosts: [] },
    });
    const counts = (key: string) =>
      env.DB.prepare(
        `SELECT (SELECT COUNT(*) FROM goals WHERE site_id = ?) AS goals,
                (SELECT COUNT(*) FROM custom_properties WHERE site_id = ?) AS props`,
      )
        .bind(key, key)
        .first<{ goals: number; props: number }>();
    // A's rows were deleted with its site; B's survive untouched.
    expect(await counts(a.siteKey)).toEqual({ goals: 0, props: 0 });
    expect(await counts(b.siteKey)).toEqual({ goals: 1, props: 1 });

    const gone = await trackerApp.fetch(
      collectRequest(a.trackerId, domain),
      env,
      createExecutionContext(),
    );
    expect(gone.status).toBe(410);
    // B keeps collecting on its tracker after A's deletion.
    const surviving = await trackerApp.fetch(
      collectRequest(b.trackerId, domain),
      env,
      createExecutionContext(),
    );
    expect(surviving.status).toBe(200);
    expect(await pageviews(b.siteKey)).toBe(2);

    // Deleting B leaves both erasure rows; a third owner can register.
    expect(await deleteSite(env, domain, b.userId)).toMatchObject({
      deleted: true,
      siteKey: b.siteKey,
      purgeFailed: false,
    });
    const all = await env.DB.prepare(
      "SELECT owner_id FROM site_tombstones WHERE domain = ? ORDER BY owner_id",
    )
      .bind(domain)
      .all<{ owner_id: string }>();
    expect(all.results.map((r) => r.owner_id)).toEqual([a.userId, b.userId].sort());
    const third = await seedUser();
    await expect(tracker.create({ domain, ownerId: third })).resolves.toMatchObject({ domain });
  });

  it("keeps goal and property reads, limits and deletes scoped per owner under a shared domain", async () => {
    const { domain, a, b } = await seedPair();
    const goalsA = new GoalsRepository(env.DB, a.userId);
    const goalsB = new GoalsRepository(env.DB, b.userId);
    const name = "shared-goal";
    const goalA = await goalsA.create({ siteId: domain, name, type: "event", value: "v" });
    const goalB = await goalsB.create({ siteId: domain, name, type: "event", value: "v" });
    expect(goalA?.id).toBeTruthy();
    expect(goalB?.id).toBeTruthy();
    expect(goalA?.id).not.toBe(goalB?.id);

    // Each owner's limit is counted against their own site_key only.
    for (let i = 0; i < MAX_GOALS_PER_SITE - 1; i++) {
      await env.DB.prepare(
        "INSERT INTO goals (id, site_id, name, type, value) VALUES (?, ?, ?, 'event', 'v')",
      )
        .bind(`fill-${i}-${a.siteKey}`, a.siteKey, `fill-${i}`)
        .run();
    }
    await expect(
      goalsA.create({ siteId: domain, name: "over", type: "event", value: "v" }),
    ).rejects.toThrow(`at most ${MAX_GOALS_PER_SITE} goals`);
    await expect(
      goalsB.create({ siteId: domain, name: "still-room", type: "event", value: "v" }),
    ).resolves.toBeTruthy();

    // Lists are scoped by the owner's site_key; deletes never cross owners.
    expect((await goalsB.list(domain)).map((g) => g.siteId)).toEqual([domain, domain]);
    expect(await goalsA.delete(domain, goalB!.id)).toBe(false);
    expect(await goalsB.delete(domain, goalB!.id)).toBe(true);
    expect((await goalsB.list(domain)).map((g) => g.name)).toEqual(["still-room"]);

    // Public goal JSON never carries storage keys.
    const key = await seedApiKey("sites", b.userId);
    const res = await trackerApp.request(
      `https://worker.test/api/v1/sites/goals?site_id=${domain}`,
      { headers: { Authorization: `Bearer ${key}` } },
      env,
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(a.siteKey);
    expect(text).not.toContain(b.siteKey);
  });

  it("scopes v1 site creation to the API-key owner in tracker mode only", async () => {
    const domain = `v1-${crypto.randomUUID().slice(0, 8)}.test`;
    const keyA = await seedApiKey("sites");
    const keyB = await seedApiKey("sites");
    const keyC = await seedApiKey("sites");
    const post = (key: string, app: typeof trackerApp) =>
      app.request(
        "https://worker.test/api/v1/sites",
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${key}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ domain }),
        },
        env,
      );

    // Two different API-key owners can each register the same domain in
    // tracker-ID mode; each gets a distinct tracker identity back.
    const first = await post(keyA, trackerApp);
    expect(first.status).toBe(200);
    const firstId = (await first.json<{ tracker_script_configuration: { id: string } }>())
      .tracker_script_configuration.id;
    expect(firstId).toBeTruthy();
    const second = await post(keyB, trackerApp);
    expect(second.status).toBe(200);
    const secondId = (await second.json<{ tracker_script_configuration: { id: string } }>())
      .tracker_script_configuration.id;
    expect(secondId).toBeTruthy();
    expect(secondId).not.toBe(firstId);

    // Domain mode keeps global uniqueness: a third owner is a duplicate.
    const third = await post(keyC, defaultApp);
    expect(third.status).toBe(400);
  });

  it("keeps custom properties isolated per owner under a shared domain", async () => {
    const { domain, a, b } = await seedPair();
    const propsA = new CustomPropertiesRepository(env.DB, a.userId);
    const propsB = new CustomPropertiesRepository(env.DB, b.userId);
    await expect(propsA.create(domain, "pa")).resolves.toBe(true);
    await expect(propsB.create(domain, "pb")).resolves.toBe(true);

    await expect(propsA.list(domain)).resolves.toEqual(["pa"]);
    await expect(propsB.list(domain)).resolves.toEqual(["pb"]);

    // A cannot see or delete B's property.
    await expect(propsA.delete(domain, "pb")).resolves.toBe(false);
    await expect(propsB.list(domain)).resolves.toEqual(["pb"]);
    await expect(propsB.delete(domain, "pb")).resolves.toBe(true);
    await expect(propsB.list(domain)).resolves.toEqual([]);
  });

  it("serves stats for the surviving owner after a same-domain deletion", async () => {
    const { domain, a, b } = await seedPair();
    expect(await deleteSite(env, domain, a.userId)).toMatchObject({ deleted: true });

    const queries: string[] = [];
    const fetcher: typeof fetch = async (_input, init) => {
      queries.push(String(JSON.parse(String(init?.body ?? "{}")).query ?? ""));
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
      (p) => pending.push(p),
    );
    const statsKey = await seedApiKey("stats", b.userId);
    const request = new Request("https://worker.test/api/v1/query", {
      method: "POST",
      headers: { Authorization: `Bearer ${statsKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        site_id: domain,
        metrics: ["visitors"],
        date_range: ["2026-08-01", "2026-08-02"],
      }),
    });
    const response = await handleStatsQuery(request, env, () => r2);
    expect(response.status).toBe(200);
    await Promise.all(pending);
    // The surviving owner's storage key scopes the scan; the response echoes
    // the public domain.
    expect(queries).not.toHaveLength(0);
    for (const query of queries) {
      expect(query).toContain(b.siteKey);
      expect(query).not.toContain(a.siteKey);
    }
    await expect(response.json()).resolves.toMatchObject({
      query: { site_id: domain },
    });
  });
});

describe("optional collection gate", () => {
  beforeAll(async () => {
    await migrate();
  });

  it("receives the resolved key and owner; denies and allows per site", async () => {
    const { domain, a, b } = await seedPair();
    const gate = vi.fn(
      async ({ siteKey }: { siteKey: string; ownerId: string | null }) => siteKey === b.siteKey,
    );
    const gated = createApp({ siteIdentityMode: "tracker_id", collectionGate: gate });
    const send = vi.fn().mockResolvedValue(undefined);
    const streamEnv = { ...env, EVENT_STREAM: { send } };
    const ctx = createExecutionContext();

    const denied = await gated.fetch(collectRequest(a.trackerId, domain), streamEnv, ctx);
    // A gate denial is a silent drop, indistinguishable from a filtered visit.
    expect(denied.status).toBe(200);
    expect(denied.headers.get("x-noomers-dropped")).toBe("filtered");
    expect(gate).toHaveBeenCalledWith({
      siteKey: a.siteKey,
      ownerId: a.userId,
      eventType: "pageview",
      onIngestFailure: expect.any(Function),
    });
    expect(send).not.toHaveBeenCalled();
    expect(await pageviews(a.siteKey)).toBe(0);

    const allowed = await gated.fetch(collectRequest(b.trackerId, domain), streamEnv, ctx);
    expect(allowed.status).toBe(200);
    expect(gate).toHaveBeenCalledWith({
      siteKey: b.siteKey,
      ownerId: b.userId,
      eventType: "pageview",
      onIngestFailure: expect.any(Function),
    });
    expect(send).toHaveBeenCalledOnce();
    expect(await pageviews(b.siteKey)).toBe(1);
  });

  it("fails closed with 503 and no writes when the gate throws", async () => {
    const { domain, a } = await seedPair();
    const gate = vi.fn(async () => {
      throw new Error("gate down");
    });
    const gated = createApp({ siteIdentityMode: "tracker_id", collectionGate: gate });
    const send = vi.fn().mockResolvedValue(undefined);
    const streamEnv = { ...env, EVENT_STREAM: { send } };
    const res = await gated.fetch(
      collectRequest(a.trackerId, domain),
      streamEnv,
      createExecutionContext(),
    );
    expect(res.status).toBe(503);
    expect(send).not.toHaveBeenCalled();
    expect(await pageviews(a.siteKey)).toBe(0);
  });

  it("never calls the gate for unknown, deleted, or preflight requests", async () => {
    const { domain, a } = await seedPair();
    const gate = vi.fn(async () => false);
    const gated = createApp({ siteIdentityMode: "tracker_id", collectionGate: gate });
    const send = vi.fn().mockResolvedValue(undefined);
    const streamEnv = { ...env, EVENT_STREAM: { send } };
    const ctx = createExecutionContext();

    const unknown = await gated.fetch(collectRequest("no-such-tracker", domain), streamEnv, ctx);
    expect(unknown.status).toBe(404);

    const deletedId = `gone-${crypto.randomUUID().slice(0, 8)}`;
    await env.DB.prepare("INSERT INTO site_tombstones (domain, tracker_id) VALUES (?, ?)")
      .bind(deletedId, deletedId)
      .run();
    const deleted = await gated.fetch(collectRequest(deletedId, domain), streamEnv, ctx);
    expect(deleted.status).toBe(410);

    const preflight = await gated.fetch(
      new Request(`https://worker.test/collect?sid=${a.trackerId}`, { method: "OPTIONS" }),
      streamEnv,
      ctx,
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-methods")).toContain("OPTIONS");

    expect(gate).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("lets the deployment decide whether an unowned site collects", async () => {
    const tag = crypto.randomUUID().slice(0, 8);
    const domain = `orphan-${tag}.test`;
    const trackerId = `orphan-${tag}`;
    const siteKey = `key-${tag}`;
    await seedSiteKeyed(domain, { trackerId, siteKey, ownerId: null });
    const gate = vi.fn(async ({ ownerId }: { ownerId: string | null }) => ownerId !== null);
    const gated = createApp({ siteIdentityMode: "tracker_id", collectionGate: gate });
    const send = vi.fn().mockResolvedValue(undefined);
    const bindings = { ...env, EVENT_STREAM: { send } };
    const denied = await gated.fetch(
      collectRequest(trackerId, domain),
      bindings,
      createExecutionContext(),
    );
    expect(denied.headers.get("x-noomers-dropped")).toBe("filtered");
    expect(gate).toHaveBeenCalledWith({
      siteKey,
      ownerId: null,
      eventType: "pageview",
      onIngestFailure: expect.any(Function),
    });
    expect(send).not.toHaveBeenCalled();
    expect(await pageviews(siteKey)).toBe(0);
    const normal = await defaultApp.fetch(
      collectRequest(domain, domain),
      bindings,
      createExecutionContext(),
    );
    expect(normal.status).toBe(200);
    expect(send).toHaveBeenCalledOnce();
    expect(await pageviews(siteKey)).toBe(1);
  });
});
