/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, test } from "vite-plus/test";
import { failingDb, migrate, seedSite, seedApiKey, seedUser } from "./helpers";
import { GoalsRepository } from "../worker/goals/repository";
import { SINGLE_ORGANIZATION } from "../worker/sites/team";
import { createApp } from "../worker/app";
import { createSiteEventsStub } from "../worker/__testutils__/site-events";

let authToken = "";
let ownerId = "";

function request(path: string, method = "GET", body?: unknown, token = authToken) {
  return SELF.fetch(`https://analytics.example${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

describe("Plausible Sites API", () => {
  beforeAll(async () => {
    await migrate();
    ownerId = await seedUser();
    authToken = await seedApiKey("sites", ownerId);
    await seedSite("example.com", { timezone: "Europe/London", ownerId });
  });

  test("lists sites with pagination metadata", async () => {
    const response = await request("/api/v1/sites?limit=25");
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      sites: [{ domain: "example.com", timezone: "Europe/London" }],
      meta: { after: null, before: null, limit: 25 },
    });
  });

  test("returns the synthetic organization and validates team_id", async () => {
    const teamsResponse = await request("/api/v1/sites/teams");
    await expect(teamsResponse.json()).resolves.toEqual({
      teams: [SINGLE_ORGANIZATION],
      meta: { after: null, before: null, limit: 100 },
    });

    const listResponse = await request("/api/v1/sites?team_id=another-team");
    expect(listResponse.status).toBe(400);

    const createResponse = await request("/api/v1/sites", "POST", {
      domain: "another.example",
      team_id: "another-team",
    });
    expect(createResponse.status).toBe(400);
    // nothing was created for the rejected team
    const row = await env.DB.prepare("SELECT domain FROM sites WHERE domain = ?")
      .bind("another.example")
      .first();
    expect(row).toBeNull();
  });

  test("creates a site and returns resolved tracker configuration", async () => {
    const response = await request("/api/v1/sites", "POST", {
      domain: "created.example",
      timezone: "Europe/London",
      tracker_script_configuration: { outbound_links: true },
    });

    expect(response.status).toBe(200);
    const json = await response.json<Record<string, unknown>>();
    expect(json).toMatchObject({
      domain: "created.example",
      timezone: "Europe/London",
      custom_properties: [],
      tracker_script_configuration: {
        id: expect.any(String),
        outbound_links: true,
      },
    });
    expect(json).not.toHaveProperty("owner_id");
    expect(json).not.toHaveProperty("ownerId");
    const row = await env.DB.prepare("SELECT owner_id FROM sites WHERE domain = ?")
      .bind("created.example")
      .first<{ owner_id: string | null }>();
    expect(row?.owner_id).toBe(ownerId);
  });

  test.each(["owner_id", "ownerId"])("rejects %s on create and update", async (field) => {
    const ownedDomain = `owned-${crypto.randomUUID().slice(0, 8)}.dev`;
    const createDomain = `forged-${crypto.randomUUID().slice(0, 8)}.dev`;
    await seedSite(ownedDomain, { ownerId });

    const createResponse = await request("/api/v1/sites", "POST", {
      domain: createDomain,
      [field]: crypto.randomUUID(),
    });
    expect(createResponse.status).toBe(400);
    expect(
      await env.DB.prepare("SELECT domain FROM sites WHERE domain = ?").bind(createDomain).first(),
    ).toBeNull();

    const updateResponse = await request(`/api/v1/sites/${ownedDomain}`, "PUT", {
      [field]: crypto.randomUUID(),
    });
    expect(updateResponse.status).toBe(400);
    const row = await env.DB.prepare("SELECT owner_id FROM sites WHERE domain = ?")
      .bind(ownedDomain)
      .first<{ owner_id: string | null }>();
    expect(row?.owner_id).toBe(ownerId);
  });

  test("rejects a non-object JSON body without throwing", async () => {
    const response = await SELF.fetch("https://analytics.example/api/v1/sites", {
      method: "POST",
      headers: { Authorization: `Bearer ${authToken}`, "Content-Type": "application/json" },
      body: JSON.stringify("a string, not an object"),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: expect.any(String) });
  });

  test("a database failure is a 500 without internals", async () => {
    const response = await createApp().request(
      "https://analytics.example/api/v1/sites",
      { headers: { Authorization: `Bearer ${authToken}` } },
      { ...env, DB: failingDb(env.DB, "FROM sites") },
    );
    expect(response.status).toBe(500);
    const body = await response.json<{ error: string }>();
    expect(body.error).toBe("Something went wrong. Please try again.");
    expect(body.error).not.toContain("d1 exploded");
  });

  test("a database failure on site update is a 500 without internals", async () => {
    const response = await createApp().request(
      "https://analytics.example/api/v1/sites/example.com",
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${authToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ timezone: "Etc/UTC" }),
      },
      { ...env, DB: failingDb(env.DB, "UPDATE sites") },
    );
    expect(response.status).toBe(500);
    const body = await response.json<{ error: string }>();
    expect(body.error).toBe("Something went wrong. Please try again.");
    expect(body.error).not.toContain("d1 exploded");
  });

  test("gets, updates, and deletes a site", async () => {
    const getResponse = await request("/api/v1/sites/example.com");
    expect(((await getResponse.json()) as { domain: string }).domain).toBe("example.com");

    const putResponse = await request("/api/v1/sites/example.com", "PUT", { timezone: "Etc/UTC" });
    expect(((await putResponse.json()) as { timezone: string }).timezone).toBe("Etc/UTC");

    const siteKey = (
      await env.DB.prepare("SELECT site_key FROM sites WHERE domain = ?")
        .bind("example.com")
        .first<{ site_key: string }>()
    )?.site_key;
    const deleteResponse = await request("/api/v1/sites/example.com", "DELETE");
    await expect(deleteResponse.json()).resolves.toEqual({ deleted: "true", site_key: siteKey });
  });

  test("delete returns site_key even when the realtime purge fails", async () => {
    const domain = `purge-${crypto.randomUUID().slice(0, 8)}.dev`;
    const siteKey = await seedSite(domain, { ownerId });
    const { stub, namespace } = createSiteEventsStub();
    stub.purge.mockRejectedValue(new Error("still down"));
    const response = await createApp().request(
      `https://analytics.example/api/v1/sites/${domain}`,
      { method: "DELETE", headers: { Authorization: `Bearer ${authToken}` } },
      { ...env, SITE_EVENTS: namespace },
    );
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toEqual({
      deleted: "true",
      site_key: siteKey,
      warning: "site tombstoned, but realtime-buffered data purge failed",
    });
  });

  test("goal currency: stored uppercase, conflicts on mismatch, ignored for page goals", async () => {
    const domain = `cur${crypto.randomUUID().slice(0, 8)}.dev`;
    await request("/api/v1/sites", "POST", { domain });

    const put = (body: Record<string, unknown>) =>
      request("/api/v1/sites/goals", "PUT", { site_id: domain, ...body });

    const res = await put({
      goal_type: "event",
      event_name: "buy",
      display_name: "buy",
      currency: "usd",
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { currency: string }).currency).toBe("USD");
    expect((await new GoalsRepository(env.DB, ownerId).list(domain))[0].currency).toBe("USD");

    // listing exposes the stored currency too
    const list = await request(`/api/v1/sites/goals?site_id=${domain}`);
    const { goals } = await list.json<{
      goals: { event_name: string; currency: string | null }[];
    }>();
    expect(goals.find((goal) => goal.event_name === "buy")?.currency).toBe("USD");

    // same currency (case-insensitive) is idempotent
    const same = await put({
      goal_type: "event",
      event_name: "buy",
      display_name: "buy",
      currency: "USD",
    });
    expect(same.status).toBe(200);
    expect(((await same.json()) as { currency: string }).currency).toBe("USD");

    // a different currency on an existing event goal → 409, stored value kept
    const conflict = await put({
      goal_type: "event",
      event_name: "buy",
      display_name: "buy",
      currency: "EUR",
    });
    expect(conflict.status).toBe(409);
    await expect(conflict.json()).resolves.toEqual({
      error:
        "Goal already exists with currency USD. Delete the goal and create it again to change its currency.",
    });
    expect((await new GoalsRepository(env.DB, ownerId).list(domain)).length).toBe(1);
    expect((await new GoalsRepository(env.DB, ownerId).list(domain))[0].currency).toBe("USD");

    // omitting currency returns the existing goal
    const omitted = await put({ goal_type: "event", event_name: "buy", display_name: "buy" });
    expect(omitted.status).toBe(200);
    expect(((await omitted.json()) as { currency: string }).currency).toBe("USD");

    // an invalid currency 400s even when a matching goal exists
    const badExisting = await put({
      goal_type: "event",
      event_name: "buy",
      display_name: "buy",
      currency: "XXX",
    });
    expect(badExisting.status).toBe(400);
    await expect(badExisting.json()).resolves.toEqual({ error: "Invalid goal currency." });
    const bad = await put({ goal_type: "event", event_name: "x", currency: "XXX" });
    expect(bad.status).toBe(400);
    await expect(bad.json()).resolves.toEqual({ error: "Invalid goal currency." });

    // page goals ignore currency entirely
    const page = await put({
      goal_type: "page",
      page_path: "/thanks",
      display_name: "thanks",
      currency: "USD",
    });
    expect(page.status).toBe(200);
    expect(((await page.json()) as { currency: string | null }).currency).toBeNull();
    const pageAgain = await put({
      goal_type: "page",
      page_path: "/thanks",
      display_name: "thanks",
      currency: "EUR",
    });
    expect(pageAgain.status).toBe(200);
    const pageGoal = (await new GoalsRepository(env.DB, ownerId).list(domain)).find(
      (g) => g.name === "thanks",
    );
    expect(pageGoal?.currency).toBeNull();
  });

  test("adding a currency to a goal that has none → 409", async () => {
    const domain = `nocol-${crypto.randomUUID().slice(0, 8)}.dev`;
    await request("/api/v1/sites", "POST", { domain });
    const put = (body: Record<string, unknown>) =>
      request("/api/v1/sites/goals", "PUT", { site_id: domain, ...body });

    await put({ goal_type: "event", event_name: "buy" });
    const conflict = await put({ goal_type: "event", event_name: "buy", currency: "USD" });
    expect(conflict.status).toBe(409);
    await expect(conflict.json()).resolves.toEqual({
      error:
        "Goal already exists with no currency. Delete the goal and create it again to change its currency.",
    });
    expect((await new GoalsRepository(env.DB, ownerId).list(domain))[0].currency).toBeNull();
  });
});

describe("tracker_snippet", () => {
  test("returns the snippet on create and get in domain mode", async () => {
    const domain = `snip-${crypto.randomUUID().slice(0, 8)}.dev`;
    const created = await request("/api/v1/sites", "POST", { domain });
    expect(created.status).toBe(200);
    const body = await created.json<{ tracker_snippet: string }>();
    expect(body.tracker_snippet).toBe(
      `<script defer src="https://analytics.example/tracker.js" data-site-id="${domain}"></script>`,
    );

    const got = await request(`/api/v1/sites/${domain}`);
    expect(got.status).toBe(200);
    const gotBody = await got.json<{ tracker_snippet: string }>();
    expect(gotBody.tracker_snippet).toBe(body.tracker_snippet);
  });

  test("uses the tracker id as data-site-id in tracker_id mode", async () => {
    const domain = `snip-${crypto.randomUUID().slice(0, 8)}.dev`;
    const app = createApp({ siteIdentityMode: "tracker_id" });
    const created = await app.request(
      "https://analytics.example/api/v1/sites",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${authToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ domain }),
      },
      env,
    );
    expect(created.status).toBe(200);
    const body = await created.json<{
      tracker_script_configuration: { id: string };
      tracker_snippet: string;
    }>();
    const snippet = `<script defer src="https://analytics.example/tracker.js" data-site-id="${body.tracker_script_configuration.id}"></script>`;
    expect(body.tracker_snippet).toBe(snippet);

    const got = await app.request(
      `https://analytics.example/api/v1/sites/${domain}`,
      { headers: { Authorization: `Bearer ${authToken}` } },
      env,
    );
    expect(got.status).toBe(200);
    const gotBody = await got.json<{ tracker_snippet: string }>();
    expect(gotBody.tracker_snippet).toBe(snippet);
  });
});
