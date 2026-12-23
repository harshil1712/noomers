/* eslint-disable import/no-unresolved */
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, runInDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { describe, it, expect, vi } from "vite-plus/test";
import { SiteEvents } from "../worker/site-events";

const ns = env.SITE_EVENTS as unknown as DurableObjectNamespace<SiteEvents>;

function stub() {
  return ns.get(ns.idFromName(`site-${crypto.randomUUID()}`));
}

function event(over: Record<string, unknown> = {}) {
  return {
    event_id: crypto.randomUUID(),
    received_at: new Date().toISOString(),
    site_id: "s",
    visitor_id: "v1",
    event_type: "pageview",
    event_name: "pageview",
    pathname: "/a",
    referrer: "",
    hostname: "e2e.test",
    event_properties: "",
    browser: "Chrome",
    browser_version: "1",
    operating_system: "macOS",
    operating_system_version: "14",
    device_type: "desktop",
    device_model: "",
    country: "US",
    region: "CA",
    city: "SF",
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
    ...over,
  } as unknown as Parameters<SiteEvents["record"]>[0];
}

type DO = {
  ctx: DurableObjectState;
  env: { EVENT_STREAM?: { send: (rows: unknown[]) => Promise<unknown> | unknown } };
};

async function run<T>(
  s: ReturnType<typeof stub>,
  fn: (instance: SiteEvents & DO, ctx: DurableObjectState) => Promise<T> | T,
): Promise<T> {
  let out!: T;
  await runInDurableObject(s as unknown as DurableObjectStub, async (instance, ctx) => {
    out = await fn(instance as unknown as SiteEvents & DO, ctx);
  });
  return out;
}

describe("SiteEvents", () => {
  it("alarm prunes rows past the realtime window", async () => {
    const s = stub();
    await s.record(event({ received_at: new Date(Date.now() - 2 * 3600e3).toISOString() }));
    await s.record(event());
    await runDurableObjectAlarm(s as unknown as DurableObjectStub);
    const rows = await run(
      s,
      (instance) => instance.ctx.storage.sql.exec("SELECT seq FROM events").toArray().length,
    );
    expect(rows).toBe(1);
  });

  it("seq keeps increasing after a full prune", async () => {
    const s = stub();
    await s.record(event({ received_at: new Date(Date.now() - 2 * 3600e3).toISOString() }));
    await s.record(event({ received_at: new Date(Date.now() - 2 * 3600e3).toISOString() }));
    await runDurableObjectAlarm(s as unknown as DurableObjectStub);
    const after = await run(
      s,
      (instance) => instance.ctx.storage.sql.exec("SELECT seq FROM events").toArray().length,
    );
    expect(after).toBe(0);
    await s.record(event());
    const lastSeq = await run(s, (instance) => {
      const row = instance.ctx.storage.sql
        .exec("SELECT seq FROM events ORDER BY seq DESC LIMIT 1")
        .toArray()[0] as { seq: number };
      return row.seq;
    });
    expect(lastSeq).toBeGreaterThan(2);
  });

  it("realtime() aggregates last-30m data", async () => {
    const s = stub();
    await s.record(event({ visitor_id: "v1", pathname: "/a", referrer: "https://x.com/r" }));
    await s.record(event({ visitor_id: "v2", pathname: "/b" }));
    await s.record(event({ visitor_id: "v1", event_type: "engagement", engagement_time: 1000 }));
    const rt = await s.realtime();
    expect(rt.currentVisitors).toBe(2);
    expect(rt.pageviews30m).toBe(2);
    expect(rt.pageviewsPerMinute).toHaveLength(30);
    expect(rt.pageviewsPerMinute[29]).toBe(2);
    expect(rt.topPages[0]).toEqual({ pathname: "/a", views: 1 });
    expect(rt.topReferrers[0]).toEqual({ referrer: "x.com", views: 1 });
  });

  it("purge() clears everything and disarms the alarm", async () => {
    const s = stub();
    await s.record(event());
    await s.purge();
    const alarm = await run(s, async (instance) => instance.ctx.storage.getAlarm());
    expect(alarm).toBeNull();
  });

  it("no alarm armed when nothing to do", async () => {
    const s = stub();
    await runDurableObjectAlarm(s as unknown as DurableObjectStub);
    const alarm = await run(s, async (instance) => instance.ctx.storage.getAlarm());
    expect(alarm).toBeNull();
  });
});

describe("SiteEvents recentEvents", () => {
  it("returns custom events newest first, excluding pageviews and engagement", async () => {
    const s = stub();
    await s.record(event({ event_type: "custom", event_name: "signup", pathname: "/pricing" }));
    await s.record(event({ event_type: "pageview", pathname: "/other" }));
    await s.record(event({ event_type: "engagement", event_name: "engagement" }));
    await s.record(event({ event_type: "custom", event_name: "purchase", pathname: "/checkout" }));

    const rt = await s.realtime();
    expect(rt.recentEvents).toHaveLength(2);
    expect(rt.recentEvents[0].name).toBe("purchase");
    expect(rt.recentEvents[0].pathname).toBe("/checkout");
    expect(rt.recentEvents[1].name).toBe("signup");
    expect(rt.recentEvents[0].receivedAt).toBeGreaterThanOrEqual(rt.recentEvents[1].receivedAt);
    expect(rt.recentEvents.every((e) => typeof e.receivedAt === "number")).toBe(true);
  });

  it("caps recentEvents at 20", async () => {
    const s = stub();
    for (let i = 0; i < 25; i++) {
      await s.record(event({ event_type: "custom", event_name: `ev-${i}` }));
    }
    const rt = await s.realtime();
    expect(rt.recentEvents).toHaveLength(20);
    expect(rt.recentEvents[0].name).toBe("ev-24");
    expect(rt.recentEvents[19].name).toBe("ev-5");
  });

  it("does not include event properties or visitor ids in recentEvents", async () => {
    const s = stub();
    await s.record(
      event({ event_type: "custom", event_name: "signup", event_properties: '{"plan":"pro"}' }),
    );
    const rt = await s.realtime();
    expect(Object.keys(rt.recentEvents[0]).sort()).toEqual(["name", "pathname", "receivedAt"]);
  });

  it("upgrades an old-schema events table missing event_name", async () => {
    const s = stub();
    await run(s, async (instance, ctx) => {
      ctx.storage.sql.exec("DROP TABLE events");
      ctx.storage.sql.exec(`
        CREATE TABLE events (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          received_ms INTEGER NOT NULL,
          visitor_id TEXT,
          event_type TEXT,
          pathname TEXT,
          referrer TEXT,
          country TEXT
        )
      `);
      new SiteEvents(ctx, instance.env as unknown as Env);
      const columns = ctx.storage.sql
        .exec("SELECT name FROM pragma_table_info('events')")
        .toArray() as unknown as { name: string }[];
      expect(columns.map((c) => c.name)).toContain("event_name");
    });
    // recording still works on the upgraded table
    await s.record(event({ event_type: "custom", event_name: "signup" }));
    const rt = await s.realtime();
    expect(rt.recentEvents[0].name).toBe("signup");
  });
});

describe("realtime route guard", () => {
  const rtUrl = "https://worker.test/realtime/mysite";

  it("rejects cross-site Origin (403)", async () => {
    const { SELF } = await import("cloudflare:test");
    const res = await SELF.fetch(rtUrl, {
      headers: { Origin: "https://evil.example" },
    });
    expect(res.status).toBe(403);
  });

  it("rejects unauthenticated same-origin request (401)", async () => {
    const { SELF } = await import("cloudflare:test");
    const res = await SELF.fetch(rtUrl, {
      headers: { Origin: "https://worker.test" },
    });
    expect(res.status).toBe(401);
  });

  it("rejects a signed-in suspended user (403)", async () => {
    const { SELF } = await import("cloudflare:test");
    const { migrate, userIdForEmail, verifiedSessionCookie } = await import("./helpers");
    await migrate();
    const email = `user-${crypto.randomUUID()}@t.dev`;
    const cookie = await verifiedSessionCookie(email);
    await env.DB.prepare("UPDATE user SET banned = 1 WHERE id = ?")
      .bind(await userIdForEmail(email))
      .run();
    const res = await SELF.fetch(rtUrl, {
      headers: { Cookie: cookie },
    });
    expect(res.status).toBe(403);
  });

  it("returns 404 for unknown site after auth", async () => {
    const { SELF } = await import("cloudflare:test");
    const { migrate, verifiedSessionCookie } = await import("./helpers");
    await migrate();
    const cookie = await verifiedSessionCookie("owner@example.com");
    const res = await SELF.fetch(rtUrl, {
      headers: { Cookie: cookie },
    });
    expect(res.status).toBe(404);
  });

  it("forwards an authed same-origin upgrade to the DO (101)", async () => {
    const { SELF } = await import("cloudflare:test");
    const { migrate, seedSite, verifiedSessionCookie } = await import("./helpers");
    await migrate();
    const cookie = await verifiedSessionCookie("owner@example.com");
    const { userIdForEmail } = await import("./helpers");
    await seedSite("mysite", { ownerId: await userIdForEmail("owner@example.com") });
    const res = await SELF.fetch(rtUrl, {
      headers: {
        Cookie: cookie,
        Upgrade: "websocket",
        Origin: "https://worker.test",
      },
    });
    expect(res.status).toBe(101);
    // snapshot arrives immediately
    const ws = res.webSocket;
    expect(ws).toBeTruthy();
  });

  it("routes /realtime/:domain to the Durable Object keyed by site_key", async () => {
    const { SELF } = await import("cloudflare:test");
    const { migrate, seedSite, verifiedSessionCookie } = await import("./helpers");
    await migrate();
    const cookie = await verifiedSessionCookie("owner@example.com");
    const { userIdForEmail } = await import("./helpers");
    const domain = `rt-${crypto.randomUUID()}.test`;
    const siteKey = await seedSite(domain, { ownerId: await userIdForEmail("owner@example.com") });
    // The event lives only in the site_key-addressed DO; a domain-addressed
    // DO would report an empty snapshot.
    await ns.get(ns.idFromName(siteKey)).record(event({ site_id: siteKey }));
    const res = await SELF.fetch(`https://worker.test/realtime/${domain}`, {
      headers: {
        Cookie: cookie,
        Upgrade: "websocket",
        Origin: "https://worker.test",
      },
    });
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    ws.accept();
    const snapshot = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no realtime snapshot")), 5000);
      ws.addEventListener(
        "message",
        (e) => {
          clearTimeout(timer);
          resolve(String(e.data));
        },
        { once: true },
      );
    });
    ws.close();
    expect(JSON.parse(snapshot).pageviews30m).toBe(1);
  });

  it("returns 404 rather than a socket for a foreign or NULL-owner site", async () => {
    const { SELF } = await import("cloudflare:test");
    const {
      migrate,
      seedSite,
      signUp,
      signIn,
      verifyLatest,
      userIdForEmail,
      verifiedSessionCookie,
    } = await import("./helpers");
    await migrate();
    const ownerCookie = await verifiedSessionCookie("owner@example.com");
    const ownerId = await userIdForEmail("owner@example.com");
    const domain = `foreign-${crypto.randomUUID()}.test`;
    await seedSite(domain, { ownerId });

    const bobEmail = `bob-${crypto.randomUUID()}@t.dev`;
    await signUp(bobEmail);
    await verifyLatest(bobEmail);
    const bobSignIn = await signIn(bobEmail);
    const bobCookie = bobSignIn.headers.get("set-cookie") ?? "";

    const foreign = await SELF.fetch(`https://worker.test/realtime/${domain}`, {
      headers: { Cookie: bobCookie, Upgrade: "websocket", Origin: "https://worker.test" },
    });
    expect(foreign.status).toBe(404);

    const orphanDomain = `orphan-${crypto.randomUUID()}.test`;
    await seedSite(orphanDomain);
    const orphan = await SELF.fetch(`https://worker.test/realtime/${orphanDomain}`, {
      headers: { Cookie: ownerCookie, Upgrade: "websocket", Origin: "https://worker.test" },
    });
    expect(orphan.status).toBe(404);
  });

  it("returns 404 for malformed percent encoding and invalid domains", async () => {
    const { SELF } = await import("cloudflare:test");
    const { migrate, verifiedSessionCookie } = await import("./helpers");
    await migrate();
    const cookie = await verifiedSessionCookie("owner@example.com");
    for (const path of ["%E0%A4%A", "https%3A%2F%2Fevil.example"]) {
      const response = await SELF.fetch(`https://worker.test/realtime/${path}`, {
        headers: { Cookie: cookie, Upgrade: "websocket", Origin: "https://worker.test" },
      });
      expect(response.status, path).toBe(404);
    }
  });

  it("deleteSite purges the Durable Object keyed by site_key", async () => {
    const { migrate, seedSite, seedUser } = await import("./helpers");
    const { deleteSite } = await import("../worker/sites/service");
    await migrate();
    const ownerId = await seedUser();
    const domain = `del-${crypto.randomUUID()}.test`;
    const siteKey = await seedSite(domain, { ownerId });
    const siteStub = ns.get(ns.idFromName(siteKey));
    await siteStub.record(event({ site_id: siteKey }));
    expect((await siteStub.realtime()).pageviews30m).toBe(1);

    const result = await deleteSite(env as unknown as Env, domain, ownerId);
    expect(result.deleted).toBe(true);
    // purge() wipes DO storage wholesale — realtime() either returns zeros or
    // throws on the now-missing events table; both prove erasure.
    let pageviews = -1;
    try {
      pageviews = (await siteStub.realtime()).pageviews30m;
    } catch {
      pageviews = 0;
    }
    expect(pageviews).toBe(0);
  });
});

describe("realtime socket leases", () => {
  function upgradeRequest() {
    return new Request("https://durable-object/realtime", {
      headers: { Upgrade: "websocket" },
    });
  }

  it("brings an idle alarm forward on upgrade even when the site has no rows", async () => {
    const s = stub();
    const result = await run(s, async (instance) => {
      const idleDue = Date.now() + 15 * 60_000;
      await instance.ctx.storage.setAlarm(idleDue);
      const response = await instance.fetch(upgradeRequest());
      expect(response.status).toBe(101);
      return { idleDue, alarm: await instance.ctx.storage.getAlarm() };
    });
    expect(result.alarm).not.toBeNull();
    expect(result.alarm!).toBeLessThan(result.idleDue);
    expect(result.alarm!).toBeLessThanOrEqual(Date.now() + 31_000);
  });

  it.each([
    { trigger: "alarm", attachment: () => ({ exp: Date.now() - 1 }) },
    { trigger: "alarm", attachment: () => null },
    { trigger: "record", attachment: () => ({ exp: Date.now() - 1 }) },
    { trigger: "record", attachment: () => null },
  ])(
    "closes a socket with lease $attachment via $trigger with 4001 and never broadcasts to it",
    async ({ trigger, attachment }) => {
      const s = stub();
      await s.record(event());
      const response = await s.fetch(upgradeRequest());
      expect(response.status).toBe(101);
      const ws = response.webSocket!;
      ws.accept();
      const snapshot = new Promise<string>((resolve) => {
        ws.addEventListener("message", (event) => resolve(String(event.data)), { once: true });
      });
      await snapshot;
      let messages = 0;
      ws.addEventListener("message", () => {
        messages++;
      });
      const closed = new Promise<number>((resolve) => {
        ws.addEventListener("close", (event) => resolve(event.code), { once: true });
      });

      await run(s, (instance) => {
        const socket = instance.ctx.getWebSockets()[0];
        expect(socket).toBeTruthy();
        socket.serializeAttachment(attachment());
        // Bypass the ordinary two-second throttle so the trigger must actively
        // exclude the expired socket rather than merely skipping a broadcast.
        Reflect.set(instance, "lastBroadcast", 0);
      });
      if (trigger === "alarm") {
        await expect(runDurableObjectAlarm(s)).resolves.toBe(true);
      } else {
        await s.record(event());
      }

      expect(await closed).toBe(4001);
      expect(messages).toBe(0);
    },
  );

  it("purge closes sockets with 1000 even when deleteAll fails", async () => {
    const s = stub();
    await s.record(event());
    const response = await s.fetch(upgradeRequest());
    expect(response.status).toBe(101);
    const ws = response.webSocket!;
    ws.accept();
    const snapshot = new Promise<string>((resolve) => {
      ws.addEventListener("message", (event) => resolve(String(event.data)), { once: true });
    });
    await snapshot;
    const closed = new Promise<number>((resolve) => {
      ws.addEventListener("close", (event) => resolve(event.code), { once: true });
    });

    await expect(
      run(s, async (instance, ctx) => {
        const spy = vi
          .spyOn(ctx.storage, "deleteAll")
          .mockRejectedValueOnce(new Error("storage unavailable"));
        try {
          await instance.purge();
        } finally {
          spy.mockRestore();
        }
      }),
    ).rejects.toThrow("storage unavailable");
    expect(await closed).toBe(1000);
  });
});
