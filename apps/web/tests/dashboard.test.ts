/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, SELF } from "cloudflare:test";
import { describe, expect, test } from "vitest";
import { beforeAll } from "vitest";
import { migrate, seedGoal, seedSite, userIdForEmail, verifiedSessionCookie } from "./helpers";

const BASE = "https://worker.test/api/dashboard";
let cookie = "";
let ownerId = "";

async function authed() {
  return cookie;
}

beforeAll(async () => {
  await migrate();
  cookie = await verifiedSessionCookie("owner@example.com");
  const owner = await env.DB.prepare("SELECT id FROM user WHERE email = ?")
    .bind("owner@example.com")
    .first<{ id: string }>();
  ownerId = owner!.id;
});

describe("/api/dashboard/* auth", () => {
  test("unauthenticated → 401", async () => {
    const res = await SELF.fetch(`${BASE}/stats?site=x`);
    expect(res.status).toBe(401);
  });

  test("suspended signed-in user → 403", async () => {
    await migrate();
    const email = `u-${crypto.randomUUID()}@t.dev`;
    const cookie = await verifiedSessionCookie(email);
    await env.DB.prepare("UPDATE user SET banned = 1 WHERE id = ?")
      .bind(await userIdForEmail(email))
      .run();
    const res = await SELF.fetch(`${BASE}/stats?site=x`, {
      headers: { Cookie: cookie },
    });
    expect(res.status).toBe(403);
  });

  test("verified user → sites list", async () => {
    const cookie = await authed();
    const domain = `d${crypto.randomUUID().slice(0, 8)}.dev`;
    await seedSite(domain, { ownerId });
    const res = await SELF.fetch(`${BASE}/sites`, { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    const body = await res.json<{ sites: string[] }>();
    expect(body.sites).toContain(domain);
  });

  // Basin R2_SQL_* env vars are not configured in the test env, so requests
  // that pass auth + site ownership reach sessionAnalyticsFactory, which
  // throws BasinNotConfiguredError; app.onError maps that to this 500 body.
  const BASIN_UNCONFIGURED = { error: "Something went wrong. Please try again." };

  test("verified user → stats reaches the Basin query boundary", async () => {
    const cookie = await authed();
    const domain = `d${crypto.randomUUID().slice(0, 8)}.dev`;
    await seedSite(domain, { ownerId });
    const res = await SELF.fetch(`${BASE}/stats?site=${domain}&interval=7d`, {
      headers: { Cookie: cookie },
    });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual(BASIN_UNCONFIGURED);
  });

  test("verified user → paths breakdown reaches the Basin query boundary", async () => {
    const cookie = await authed();
    const domain = `d${crypto.randomUUID().slice(0, 8)}.dev`;
    await seedSite(domain, { ownerId });
    const res = await SELF.fetch(`${BASE}/paths?site=${domain}&interval=7d&page=1`, {
      headers: { Cookie: cookie },
    });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual(BASIN_UNCONFIGURED);
  });

  test("props requires event and key", async () => {
    const cookie = await authed();
    const res = await SELF.fetch(`${BASE}/props?site=example.com`, {
      headers: { Cookie: cookie },
    });
    expect(res.status).toBe(400);
  });

  test("goals list reaches the Basin query boundary", async () => {
    const cookie = await authed();
    const domain = `d${crypto.randomUUID().slice(0, 8)}.dev`;
    await seedSite(domain, { ownerId });
    await seedGoal(domain, { name: "signup", type: "event", value: "signup" });
    const res = await SELF.fetch(`${BASE}/goals?site=${domain}&interval=7d`, {
      headers: { Cookie: cookie },
    });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual(BASIN_UNCONFIGURED);
  });
});
