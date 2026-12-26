/// <reference types="@cloudflare/vitest-plugin/types" />
import { createExecutionContext, env, SELF, waitOnExecutionContext } from "cloudflare:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeAll, describe, expect, test, vi } from "vite-plus/test";
import { ApiKeysRepository } from "../worker/api-keys/repository";
import type { R2SQLAPI } from "../worker/analytics/r2-sql";
import { createApp } from "../worker/app";
import { handleMcp } from "../worker/routes/mcp";
import { failingDb, migrate, seedApiKey, seedSite, seedUser } from "./helpers";

const ORIGIN = "https://worker.test";
const CONFIGURED_ORIGIN = "http://localhost:8787"; // BETTER_AUTH_URL in vitest.wrangler.jsonc
// OAuth discovery binds the issuer to BETTER_AUTH_URL, so MCP requests use it.
const MCP_URL = `${CONFIGURED_ORIGIN}/mcp`;

interface Actor {
  ownerId: string;
  domain: string;
  stats: string;
  sites: string;
}

// /mcp is rate-limited per owner (60/min), so every actor gets its own owner.
async function freshActor(): Promise<Actor> {
  const owner = await seedUser();
  const domain = `mcp-${crypto.randomUUID().slice(0, 8)}.example`;
  await seedSite(domain, { ownerId: owner });
  return {
    ownerId: owner,
    domain,
    stats: await seedApiKey("stats", owner),
    sites: await seedApiKey("sites", owner),
  };
}

function mcpFetch(input: RequestInfo | URL, init?: RequestInit) {
  return SELF.fetch(new Request(input, init));
}

function analyticsFetch(analytics: () => R2SQLAPI) {
  return (input: RequestInfo | URL, init?: RequestInit) =>
    handleMcp(new Request(input, init), env, createExecutionContext(), analytics, "domain");
}

async function connect(
  key: string,
  options: {
    fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
    origin?: string;
    versionNegotiation?: "legacy" | "auto" | { pin: string };
  } = {},
): Promise<Client> {
  const headers = new Headers();
  headers.set("Authorization", `Bearer ${key}`);
  if (options.origin) headers.set("Origin", options.origin);
  const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
    requestInit: { headers },
    fetch: options.fetch ?? mcpFetch,
  });
  const client = new Client(
    { name: "mcp-test", version: "0.0.1" },
    options.versionNegotiation
      ? { versionNegotiation: { mode: options.versionNegotiation } }
      : undefined,
  );
  await client.connect(transport);
  return client;
}

function callTool(client: Client, name: string, args: Record<string, unknown>) {
  return client.callTool({ name, arguments: args });
}

function toolData(result: { content?: unknown }): Record<string, unknown> {
  const content = result.content as { type: string; text?: string }[];
  const text = content.find((c) => c.type === "text")?.text;
  return text === undefined ? {} : JSON.parse(text);
}

function toolText(result: { content?: unknown }): string {
  const content = result.content as { type: string; text?: string }[];
  return content.find((c) => c.type === "text")?.text ?? "";
}

function rawMcpRequest(init?: RequestInit & { key?: string | null }) {
  const headers = new Headers(init?.headers);
  if (init?.key !== undefined && init.key !== null) {
    headers.set("Authorization", `Bearer ${init.key}`);
  }
  headers.set("Content-Type", "application/json");
  headers.set("Accept", "application/json, text/event-stream");
  return SELF.fetch(
    new Request(MCP_URL, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      ...init,
      headers,
    }),
  );
}

beforeAll(async () => {
  await migrate();
  const foreign = await seedUser();
  await seedSite("foreign.example", { ownerId: foreign });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  // Deliberately not client.close(): after `notifications/initialized` gets
  // its 202, StreamableHTTPClientTransport._send fires _startOrAuthSse() —
  // a background GET /mcp on the transport's AbortController — without
  // awaiting it. The server answers that GET 405 promptly, but close() aborts
  // the controller while the GET is still in flight in the same isolate and
  // the in-flight fetch's rejection surfaces as an unhandled AbortError.
  // Nothing needs cleanup: every request is stateless via SELF.fetch/handleMcp.
});

describe("HTTP surface", () => {
  test("no key → 401 with the OAuth Bearer challenge", async () => {
    const res = await rawMcpRequest({ key: null });
    expect(res.status).toBe(401);
    const challenge = res.headers.get("WWW-Authenticate") ?? "";
    expect(challenge).toContain("Bearer");
    expect(challenge).toContain(
      `resource_metadata="${CONFIGURED_ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );
    expect(challenge).toContain('scope="noomers:read"');
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  test("an unknown nmr_ key → 401 on the API-key path", async () => {
    const res = await rawMcpRequest({ key: "nmr_doesnotexist" });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe("Bearer");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  test("a revoked key gets 401 with WWW-Authenticate", async () => {
    const owner = await seedUser();
    const repo = new ApiKeysRepository(env.DB);
    const { key, apiKey } = await repo.create({
      name: "rev",
      scope: "stats",
      createdBy: owner,
    });
    await repo.revoke(apiKey.id, owner);
    const res = await rawMcpRequest({ key });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe("Bearer");
  });

  test("GET /mcp → 405", async () => {
    const res = await SELF.fetch(
      new Request(MCP_URL, {
        method: "GET",
        headers: { Authorization: `Bearer ${(await freshActor()).stats}` },
      }),
    );
    expect(res.status).toBe(405);
  });

  test("/api/v1 does not gain WWW-Authenticate", async () => {
    const res = await SELF.fetch(`${ORIGIN}/api/v1/sites`, {
      headers: { Authorization: "Bearer nmr_doesnotexist" },
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBeNull();
  });

  test("rate limited → 429 with Retry-After", async () => {
    const res = await handleMcp(
      new Request(MCP_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${(await freshActor()).stats}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
      { ...env, RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: false }) } as never },
      createExecutionContext(),
      () => ({}) as never,
      "domain",
    );
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("60");
  });

  test("foreign Origin → 403", async () => {
    const res = await rawMcpRequest({
      key: (await freshActor()).stats,
      headers: { Origin: "https://evil.example" },
    });
    expect(res.status).toBe(403);
  });

  test("configured origin and absent Origin both work", async () => {
    const actor = await freshActor();
    const withOrigin = await connect(actor.stats, { origin: CONFIGURED_ORIGIN });
    expect((await withOrigin.listTools()).tools.length).toBe(7);
    const noOrigin = await connect(actor.stats);
    expect((await noOrigin.listTools()).tools.length).toBe(7);
  });

  test("/.well-known/* → JSON 404", async () => {
    const res = await SELF.fetch(`${ORIGIN}/.well-known/oauth-protected-resource`);
    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({ error: "not found" });
    expect(res.headers.get("content-type")).toContain("application/json");
  });
});

describe("tool visibility and scope", () => {
  test("read-only key sees exactly the 7 read tools", async () => {
    const client = await connect((await freshActor()).stats);
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "check_install",
      "list_event_properties",
      "list_goals",
      "list_saved_funnels",
      "list_sites",
      "query_stats",
      "run_funnel",
    ]);
    for (const name of names) {
      expect(name).not.toMatch(/delete|update/);
    }
  });

  test("full-access key sees 9 tools", async () => {
    const client = await connect((await freshActor()).sites);
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "check_install",
      "create_goal",
      "create_site",
      "list_event_properties",
      "list_goals",
      "list_saved_funnels",
      "list_sites",
      "query_stats",
      "run_funnel",
    ]);
    for (const name of names) {
      expect(name).not.toMatch(/delete|update/);
    }
  });

  test("a read-only key cannot call create_site and creates nothing", async () => {
    const client = await connect((await freshActor()).stats);
    const domain = `nope-${crypto.randomUUID().slice(0, 8)}.dev`;
    await expect(callTool(client, "create_site", { domain })).rejects.toThrow();
    const row = await env.DB.prepare("SELECT domain FROM sites WHERE domain = ?")
      .bind(domain)
      .first();
    expect(row).toBeNull();
  });
});

describe("owner isolation", () => {
  const cases: [string, Record<string, unknown>][] = [
    ["check_install", { site_id: "foreign.example" }],
    ["query_stats", { site_id: "foreign.example", metrics: ["visitors"], date_range: "7d" }],
    ["run_funnel", { site_id: "foreign.example", steps: ["/a", "/b"], date_range: "7d" }],
    ["list_goals", { site_id: "foreign.example" }],
    ["list_saved_funnels", { site_id: "foreign.example" }],
    ["list_event_properties", { site_id: "foreign.example", event_name: "buy" }],
    ["create_goal", { site_id: "foreign.example", goal_type: "event", event_name: "buy" }],
  ];
  test.each(cases)("%s on another owner's site → Site not found", async (name, args) => {
    const actor = await freshActor();
    const client = await connect(name === "create_goal" ? actor.sites : actor.stats);
    const result = await callTool(client, name, args);
    expect(result.isError).toBe(true);
    expect(toolText(result)).toBe("Site not found");
  });
});

describe("query_stats mapping and error handling", () => {
  function stubClient(key: string, stub: { getBasicMetrics: ReturnType<typeof vi.fn> }) {
    return connect(key, {
      fetch: analyticsFetch(() => stub as unknown as R2SQLAPI),
    });
  }

  test("filters, order_by, limit and offset reach the analytics call", async () => {
    const actor = await freshActor();
    const getBasicMetrics = vi.fn().mockResolvedValue({ rows: [], totalRows: 0 });
    const client = await stubClient(actor.stats, { getBasicMetrics });
    const result = await callTool(client, "query_stats", {
      site_id: actor.domain,
      metrics: ["visitors", "pageviews"],
      date_range: "7d",
      dimensions: ["event:page"],
      filters: [
        { operator: "is", dimension: "visit:utm_source", values: ["(not set)"] },
        { operator: "contains", dimension: "event:page", values: ["/blog"] },
      ],
      order_by: { field: "visitors", direction: "asc" },
      limit: 5,
      offset: 2,
    });
    expect(result.isError).toBeUndefined();
    expect(getBasicMetrics).toHaveBeenCalledOnce();
    const [, , , filters, , , options] = getBasicMetrics.mock.calls[0];
    expect(filters).toEqual([
      { field: "utmSource", operator: "is", values: [""] },
      { field: "path", operator: "contains", values: ["/blog"] },
    ]);
    expect(options.orderBy).toEqual([{ field: "visitors", direction: "asc" }]);
    expect(options.pagination).toEqual({ limit: 5, offset: 2 });
  });

  test("an unsupported dimension reports the specific error", async () => {
    const actor = await freshActor();
    const getBasicMetrics = vi.fn().mockResolvedValue({ rows: [], totalRows: 0 });
    const client = await stubClient(actor.stats, { getBasicMetrics });
    const result = await callTool(client, "query_stats", {
      site_id: actor.domain,
      metrics: ["visitors"],
      date_range: "7d",
      dimensions: ["visit:contry"],
    });
    expect(result.isError).toBe(true);
    expect(toolText(result)).toContain('Unsupported dimension "visit:contry". Supported: ');
    expect(getBasicMetrics).not.toHaveBeenCalled();
  });

  test.each(["list_sites", "create_site"] as const)(
    "a D1 failure during %s is not leaked",
    async (tool) => {
      const actor = await freshActor();
      const client = await connect(tool === "create_site" ? actor.sites : actor.stats, {
        fetch: (input, init) =>
          handleMcp(
            new Request(input, init),
            { ...env, DB: failingDb(env.DB, "FROM sites") },
            createExecutionContext(),
            () => ({}) as never,
            "domain",
          ),
      });
      const result = await callTool(
        client,
        tool,
        tool === "create_site" ? { domain: "db-fail.example" } : {},
      );
      expect(result.isError).toBe(true);
      expect(toolText(result)).toBe("Something went wrong. Try again.");
    },
  );

  test("an unexpected internal error is not leaked", async () => {
    const actor = await freshActor();
    const getBasicMetrics = vi.fn().mockRejectedValue(new Error("secret internal db detail"));
    const client = await stubClient(actor.stats, { getBasicMetrics });
    const result = await callTool(client, "query_stats", {
      site_id: actor.domain,
      metrics: ["visitors"],
      date_range: "7d",
    });
    expect(result.isError).toBe(true);
    expect(toolText(result)).toBe("Something went wrong. Try again.");
  });
});

describe("protocol compatibility", () => {
  test("legacy (2025-era) client connects and lists tools", async () => {
    const client = await connect((await freshActor()).stats, { versionNegotiation: "legacy" });
    const { tools } = await client.listTools();
    expect(tools.length).toBe(7);
  });

  test("modern client pinned to 2026-07-28 negotiates modern and lists tools", async () => {
    const client = await connect((await freshActor()).stats, {
      versionNegotiation: { pin: "2026-07-28" },
    });
    const { tools } = await client.listTools();
    expect(tools.length).toBe(7);
    // A pin that failed to negotiate modern would have thrown on connect.
    expect(client.getServerVersion()?.name).toBe("noomers");
  });
});

describe("agent workflow (history stubbed)", () => {
  test("create site → install check → real pageview → goal → stats", async () => {
    const actor = await freshActor();
    const client = await connect(actor.sites);
    const domain = `workflow-${crypto.randomUUID().slice(0, 8)}.example`;

    const created = toolData(await callTool(client, "create_site", { domain }));
    const snippet = created.tracker_snippet as string;
    const siteId = snippet.match(/data-site-id="([^"]+)"/)?.[1];
    expect(siteId).toBe(domain);

    const before = toolData(await callTool(client, "check_install", { site_id: domain }));
    expect(before.receiving_events).toBe(false);

    // A real pageview through /collect into the real SiteEvents DO.
    const send = vi.fn().mockResolvedValue(undefined);
    const ctx = createExecutionContext();
    const collected = await createApp().fetch(
      new Request(
        `${ORIGIN}/collect?sid=${encodeURIComponent(siteId!)}&p=/welcome&h=${domain}&r=`,
        {
          headers: {
            "user-agent":
              "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
              "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
            "sec-ch-ua": '"Chromium";v="120"',
            origin: `https://${domain}`,
            "cf-connecting-ip": "10.9.8.7",
          },
        },
      ),
      { ...env, EVENT_STREAM: { send } },
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(collected.status).toBe(200);
    expect(send).toHaveBeenCalledOnce();

    const after = toolData(await callTool(client, "check_install", { site_id: domain }));
    expect(after.receiving_events).toBe(true);
    expect(after.top_pages).toEqual([{ pathname: "/welcome", views: 1 }]);

    const goal = toolData(
      await callTool(client, "create_goal", {
        site_id: domain,
        goal_type: "event",
        event_name: "signup",
      }),
    );
    expect(goal.goal_type).toBe("event");
    expect(goal.event_name).toBe("signup");

    // History is stubbed: query_stats answers the top-pages question.
    const getBasicMetrics = vi.fn().mockResolvedValue({
      rows: [{ dimension: "/welcome", visitors: 1, views: 2, events: 2 }],
      totalRows: 1,
    });
    const historyClient = await connect(actor.sites, {
      fetch: analyticsFetch(() => ({ getBasicMetrics }) as unknown as R2SQLAPI),
    });
    const stats = toolData(
      await callTool(historyClient, "query_stats", {
        site_id: domain,
        metrics: ["visitors", "pageviews"],
        date_range: "7d",
        dimensions: ["event:page"],
      }),
    );
    expect(stats.results).toEqual([{ dimensions: ["/welcome"], metrics: [1, 2] }]);
  });
});
