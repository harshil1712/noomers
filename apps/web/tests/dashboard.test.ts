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

describe("/api/dashboard/funnels", () => {
  function postFunnels(body: unknown, cookieHeader = cookie) {
    return SELF.fetch(`${BASE}/funnels`, {
      method: "POST",
      headers: { Cookie: cookieHeader, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  function listFunnels(site: string) {
    return SELF.fetch(`${BASE}/funnels?site=${site}`, { headers: { Cookie: cookie } });
  }

  async function ownedSite() {
    const domain = `f${crypto.randomUUID().slice(0, 8)}.dev`;
    await seedSite(domain, { ownerId });
    return domain;
  }

  test("unauthenticated → 401", async () => {
    expect((await SELF.fetch(`${BASE}/funnels?site=x`)).status).toBe(401);
    expect(
      (await postFunnels({ intent: "create", site: "x", name: "n", steps: ["/", "a"] }, "")).status,
    ).toBe(401);
  });

  test("save → list → delete round trip", async () => {
    const domain = await ownedSite();
    const steps = ["/", "signup"];
    const created = await postFunnels({ intent: "create", site: domain, name: "Signup", steps });
    expect(created.status).toBe(200);

    const listed = await listFunnels(domain);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({ funnels: [{ name: "Signup", steps }] });

    const deleted = await postFunnels({ intent: "delete", site: domain, name: "Signup" });
    expect(deleted.status).toBe(200);
    expect(await (await listFunnels(domain)).json()).toEqual({ funnels: [] });

    const missing = await postFunnels({ intent: "delete", site: domain, name: "Signup" });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "Funnel not found" });
  });

  test("duplicate name → 400 and the original steps are kept", async () => {
    const domain = await ownedSite();
    await postFunnels({ intent: "create", site: domain, name: "Signup", steps: ["/", "signup"] });
    const duplicate = await postFunnels({
      intent: "create",
      site: domain,
      name: "Signup",
      steps: ["/pricing", "purchase"],
    });
    expect(duplicate.status).toBe(400);
    expect(await duplicate.json()).toEqual({ error: "You already have a funnel with that name." });
    expect(await (await listFunnels(domain)).json()).toEqual({
      funnels: [{ name: "Signup", steps: ["/", "signup"] }],
    });
  });

  test("the 21st saved funnel → 400", async () => {
    const domain = await ownedSite();
    for (let i = 1; i <= 20; i++) {
      const res = await postFunnels({
        intent: "create",
        site: domain,
        name: `funnel-${i}`,
        steps: ["/", `step${i}`],
      });
      expect(res.status).toBe(200);
    }
    const overflow = await postFunnels({
      intent: "create",
      site: domain,
      name: "funnel-21",
      steps: ["/", "step21"],
    });
    expect(overflow.status).toBe(400);
    expect(await overflow.json()).toEqual({ error: "A site can have at most 20 saved funnels." });
  });

  test.each([
    ["one step", { intent: "create", site: "", name: "n", steps: ["/"] }],
    [
      "nine steps",
      {
        intent: "create",
        site: "",
        name: "n",
        steps: ["1", "2", "3", "4", "5", "6", "7", "8", "9"],
      },
    ],
    ["duplicate steps", { intent: "create", site: "", name: "n", steps: ["/", "/"] }],
    ["blank name", { intent: "create", site: "", name: "  ", steps: ["/", "a"] }],
    ["81-char name", { intent: "create", site: "", name: "n".repeat(81), steps: ["/", "a"] }],
    [
      "257-char step",
      { intent: "create", site: "", name: "n", steps: ["/", `/${"p".repeat(256)}`] },
    ],
    ["unknown key", { intent: "create", site: "", name: "n", steps: ["/", "a"], extra: true }],
  ])("invalid body: %s → 400", async (_label, body) => {
    const domain = await ownedSite();
    const res = await postFunnels({ ...(body as Record<string, unknown>), site: domain });
    expect(res.status).toBe(400);
  });

  test("length errors are user-readable", async () => {
    const domain = await ownedSite();
    const longName = await postFunnels({
      intent: "create",
      site: domain,
      name: "n".repeat(81),
      steps: ["/", "a"],
    });
    expect(await longName.json()).toEqual({ error: "Funnel names can be at most 80 characters." });
    const longStep = await postFunnels({
      intent: "create",
      site: domain,
      name: "n",
      steps: ["/", `/${"p".repeat(256)}`],
    });
    expect(await longStep.json()).toEqual({ error: "Steps can be at most 256 characters." });
  });
});
