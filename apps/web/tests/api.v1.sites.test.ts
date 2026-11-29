/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, test } from "vite-plus/test";
import { migrate, seedSite, seedApiKey } from "./helpers";
import { GoalsRepository } from "../worker/goals/repository";
import { SINGLE_ORGANIZATION } from "../worker/sites/team";

let authToken = "";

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
    authToken = await seedApiKey("sites");
    await seedSite("example.com", { timezone: "Europe/London" });
  });

  test("rejects a Read-only key on the sites scope", async () => {
    const statsKey = await seedApiKey("stats");
    const response = await request("/api/v1/sites", "GET", undefined, statsKey);
    expect(response.status).toBe(401);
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
    await expect(response.json()).resolves.toMatchObject({
      domain: "created.example",
      timezone: "Europe/London",
      custom_properties: [],
      tracker_script_configuration: {
        id: expect.any(String),
        outbound_links: true,
      },
    });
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

    const goals = await new GoalsRepository(env.DB).list(domain);
    expect(goals[0].currency).toBe("USD");

    // find-or-create returns the existing goal; a different currency is ignored
    await put({ goal_type: "event", event_name: "buy", display_name: "buy", currency: "EUR" });
    expect((await new GoalsRepository(env.DB).list(domain)).length).toBe(1);
    expect((await new GoalsRepository(env.DB).list(domain))[0].currency).toBe("USD");

    const page = await put({
      goal_type: "page",
      page_path: "/thanks",
      display_name: "thanks",
      currency: "USD",
    });
    expect(page.status).toBe(200);
    const pageGoal = (await new GoalsRepository(env.DB).list(domain)).find(
      (g) => g.name === "thanks",
    );
    expect(pageGoal?.currency).toBeNull();

    const bad = await put({ goal_type: "event", event_name: "x", currency: "XXX" });
    expect(bad.status).toBe(400);
  });
});
