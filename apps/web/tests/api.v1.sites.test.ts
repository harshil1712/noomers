/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, test } from "vite-plus/test";
import { migrate, seedSite, seedApiKey, seedUser } from "./helpers";
import { GoalsRepository } from "../worker/goals/repository";
import { SINGLE_ORGANIZATION } from "../worker/sites/team";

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

  test("gets, updates, and deletes a site", async () => {
    const getResponse = await request("/api/v1/sites/example.com");
    expect(((await getResponse.json()) as { domain: string }).domain).toBe("example.com");

    const putResponse = await request("/api/v1/sites/example.com", "PUT", { timezone: "Etc/UTC" });
    expect(((await putResponse.json()) as { timezone: string }).timezone).toBe("Etc/UTC");

    const deleteResponse = await request("/api/v1/sites/example.com", "DELETE");
    await expect(deleteResponse.json()).resolves.toEqual({ deleted: "true" });
  });

  test("goal currency: stored uppercase, dropped for page goals, invalid rejected", async () => {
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
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty("currency");

    const goals = await new GoalsRepository(env.DB, ownerId).list(domain);
    expect(goals[0].currency).toBe("USD");

    // find-or-create returns the existing goal; a different currency is ignored
    await put({ goal_type: "event", event_name: "buy", display_name: "buy", currency: "EUR" });
    expect((await new GoalsRepository(env.DB, ownerId).list(domain)).length).toBe(1);
    expect((await new GoalsRepository(env.DB, ownerId).list(domain))[0].currency).toBe("USD");

    const page = await put({
      goal_type: "page",
      page_path: "/thanks",
      display_name: "thanks",
      currency: "USD",
    });
    expect(page.status).toBe(200);
    const pageGoal = (await new GoalsRepository(env.DB, ownerId).list(domain)).find(
      (g) => g.name === "thanks",
    );
    expect(pageGoal?.currency).toBeNull();

    const bad = await put({ goal_type: "event", event_name: "x", currency: "XXX" });
    expect(bad.status).toBe(400);
  });
});
