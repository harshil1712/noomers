import { describe, test, expect, vi, beforeEach, afterEach } from "vite-plus/test";
import { collectRequestHandler, type CollectionGate } from "../worker/analytics/collect";
import { handleCollectRequest } from "../worker/routes/collect";
import { resetVisitorSaltCacheForTests } from "../worker/analytics/visitor-salt";
import { createSiteEventsStub } from "../worker/__testutils__/site-events";
import type { CollectionFilters } from "../src/lib/collection-filters";

const { stub: siteEventsStub, namespace: siteEventsNamespace } = createSiteEventsStub();
const siteEventsRecord = siteEventsStub.record;
const SITE_KEY = "storage-key-0000-0000-0000-000000000002";
const browserUserAgent =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) " +
  "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const originalTZ = process.env.TZ;

describe("collect endpoint", () => {
  let mockEnv: any;

  beforeEach(() => {
    // Set timezone to EST for all tests
    process.env.TZ = "EST";
    vi.clearAllMocks();
    resetVisitorSaltCacheForTests();
    mockEnv = {
      SITE_EVENTS: siteEventsNamespace,
      DB: {
        prepare: vi.fn(() => ({
          bind: vi.fn().mockReturnThis(),
          first: vi.fn().mockResolvedValue({
            tombstoned: 0,
            site_key: SITE_KEY,
            domain: "example.com",
            owner_id: "owner-1",
            matches: 1,
            collection_filters: '{"allowedHostnames":[],"blockedReferrerHosts":[]}',
          }),
        })),
        batch: vi
          .fn()
          .mockResolvedValue([
            { results: [] },
            { results: [{ salt: "test-salt" }] },
            { results: [] },
          ]),
      },
    };
  });

  afterEach(() => {
    // Restore the original timezone
    process.env.TZ = originalTZ;
  });

  test("accepts ht parameter and doesn't return Last-Modified header", async () => {
    // Create a request with ht parameter
    const requestWithHt = new Request(
      "https://example.com/collect?sid=example.com&p=/test&h=example.com&r=&ht=1",
      { headers: { "user-agent": browserUserAgent, "sec-ch-ua": '"Chromium";v="120"' } },
    );

    const response = await collectRequestHandler(requestWithHt, mockEnv);

    // Verify standard headers
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/gif");
    expect(response.headers.get("Cache-Control")).toBe("no-cache");
    expect(response.headers.get("Pragma")).toBe("no-cache");

    // The key assertion: Last-Modified header should NOT be present when ht is provided
    expect(response.headers.get("Last-Modified")).toBeNull();
  });

  test("handles invalid ht parameter", async () => {
    // Create a request with invalid ht parameter
    const requestWithInvalidHt = new Request(
      "https://example.com/collect?sid=example.com&p=/test&h=example.com&r=&ht=invalid",
      { headers: { "user-agent": browserUserAgent, "sec-ch-ua": '"Chromium";v="120"' } },
    );

    const response = await collectRequestHandler(requestWithInvalidHt, mockEnv);

    expect(response.status).toBe(200);

    // Even with invalid ht, we should NOT set Last-Modified
    // because we're still using the ht parameter path
    expect(response.headers.get("Last-Modified")).toBeNull();
  });

  test("falls back to cache headers when hits is not provided", async () => {
    // Use a fixed date for testing
    const initialDate = new Date("2025-04-01T12:00:00Z");
    const initialDateString = initialDate.toUTCString();

    // Create a request without v and b parameters but with If-Modified-Since header
    const headers = new Headers();
    headers.set("user-agent", browserUserAgent);
    headers.set("sec-ch-ua", '"Chromium";v="120"');
    headers.set("If-Modified-Since", initialDateString);

    const requestWithoutVB = new Request(
      "https://example.com/collect?sid=example.com&p=/test&h=example.com&r=",
      { headers },
    );

    const response = await collectRequestHandler(requestWithoutVB, mockEnv);

    expect(response.status).toBe(200);

    // Last-Modified is no longer emitted; visits are sessionized server-side.
    expect(response.headers.get("Last-Modified")).toBeNull();
    expect(siteEventsRecord).toHaveBeenCalledOnce();
  });

  test("drops a bot user agent with a tracking pixel and a dropped marker", async () => {
    const request = new Request(
      "https://example.com/collect?sid=example.com&p=/test&h=example.com&r=",
      {
        headers: { "user-agent": "agent-browser" },
      },
    );

    const response = await collectRequestHandler(request, mockEnv);

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/gif");
    expect(response.headers.get("x-noomers-dropped")).toBe("1");
    expect(response.headers.get("Last-Modified")).toBeNull();
    expect(siteEventsRecord).not.toHaveBeenCalled();
  });

  test("preserves the first-party server tracker UA", async () => {
    const request = new Request(
      "https://example.com/collect?sid=example.com&p=/test&h=example.com&r=",
      {
        headers: { "user-agent": "noomers-tracker-server/3.4.1" },
      },
    );

    const response = await collectRequestHandler(request, mockEnv);

    expect(response.status).toBe(200);
    expect(response.headers.get("x-noomers-dropped")).toBeNull();
    expect(siteEventsRecord).toHaveBeenCalledOnce();
  });

  test("accepts native engagement events without a cache header", async () => {
    const env = { ...mockEnv };
    const request = new Request("https://example.com/collect", {
      method: "POST",
      headers: { "user-agent": browserUserAgent, "sec-ch-ua": '"Chromium";v="120"' },
      body: new URLSearchParams({
        sid: "example.com",
        h: "example.com",
        p: "/article",
        r: "",
        et: "engagement",
        e: "5000",
      }),
    });

    const response = await collectRequestHandler(request, env);

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/gif");
    expect(response.headers.get("Last-Modified")).toBeNull();
    expect(siteEventsRecord).toHaveBeenCalledOnce();
    expect(siteEventsRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        event_type: "engagement",
        engagement_time: 5000,
      }),
    );
  });

  test("sends the canonical event to EVENT_STREAM and records it in the DO", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const env = { ...mockEnv, EVENT_STREAM: { send } };
    const request = new Request(
      "https://example.com/collect?sid=example.com&p=/test&h=example.com&r=&ht=1",
      { headers: { "user-agent": browserUserAgent, "sec-ch-ua": '"Chromium";v="120"' } },
    );

    const response = await collectRequestHandler(request, env);

    expect(response.status).toBe(200);
    expect(send).toHaveBeenCalledOnce();
    const sent = send.mock.calls[0][0];
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual(
      expect.objectContaining({
        site_id: SITE_KEY,
        event_type: "pageview",
        pathname: "/test",
        hostname: "example.com",
      }),
    );
    expect(siteEventsRecord).toHaveBeenCalledOnce();
  });

  test("EVENT_STREAM.send rejecting fails the request (fail-closed 500)", async () => {
    const send = vi.fn().mockRejectedValue(new Error("pipeline down"));
    const env = { ...mockEnv, EVENT_STREAM: { send } };
    const request = new Request(
      "https://example.com/collect?sid=example.com&p=/test&h=example.com&r=&ht=1",
      { headers: { "user-agent": browserUserAgent, "sec-ch-ua": '"Chromium";v="120"' } },
    );

    const response = await collectRequestHandler(request, env);

    expect(response.status).toBe(500);
  });

  test("missing EVENT_STREAM (local dev) still records for realtime", async () => {
    const request = new Request(
      "https://example.com/collect?sid=example.com&p=/test&h=example.com&r=&ht=1",
      { headers: { "user-agent": browserUserAgent, "sec-ch-ua": '"Chromium";v="120"' } },
    );

    const response = await collectRequestHandler(request, mockEnv);

    expect(response.status).toBe(200);
    expect(siteEventsRecord).toHaveBeenCalledOnce();
  });

  test("unsupported methods get a 405 before any lookup", async () => {
    for (const method of ["HEAD", "PUT", "DELETE", "PATCH"]) {
      const response = await collectRequestHandler(
        new Request("https://example.com/collect?sid=example.com&p=/test&h=example.com&r=", {
          method,
          headers: { "user-agent": browserUserAgent, "sec-ch-ua": '"Chromium";v="120"' },
        }),
        mockEnv,
      );
      expect(response.status, method).toBe(405);
      expect(response.headers.get("Allow")).toBe("GET, POST, OPTIONS");
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    }
    expect(mockEnv.DB.prepare).not.toHaveBeenCalled();
    expect(mockEnv.DB.batch).not.toHaveBeenCalled();
    expect(siteEventsRecord).not.toHaveBeenCalled();
  });

  test("OPTIONS preflight is a 204 without touching DB, gate or pipeline", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const limit = vi.fn().mockResolvedValue({ success: true });
    const env = { ...mockEnv, EVENT_STREAM: { send }, COLLECT_RATE_LIMIT: { limit } };
    const gate = vi.fn().mockResolvedValue(false);
    const response = await collectRequestHandler(
      new Request("https://example.com/collect?sid=example.com", { method: "OPTIONS" }),
      env,
      {},
      "domain",
      gate,
    );
    expect(response.status).toBe(204);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(response.headers.get("Access-Control-Max-Age")).toBe("86400");
    expect(mockEnv.DB.prepare).not.toHaveBeenCalled();
    expect(mockEnv.DB.batch).not.toHaveBeenCalled();
    expect(limit).not.toHaveBeenCalled();
    expect(gate).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(siteEventsRecord).not.toHaveBeenCalled();
  });

  test("a denying collection gate silently drops before salt or writes", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const env = { ...mockEnv, EVENT_STREAM: { send } };
    const gate = vi.fn().mockResolvedValue(false);
    const request = new Request(
      "https://example.com/collect?sid=example.com&p=/test&h=example.com&r=&ht=1",
      { headers: { "user-agent": browserUserAgent, "sec-ch-ua": '"Chromium";v="120"' } },
    );

    const response = await collectRequestHandler(request, env, {}, "domain", gate);

    // A gate denial is indistinguishable from any other dropped hit.
    expect(response.status).toBe(200);
    expect(response.headers.get("x-noomers-dropped")).toBe("1");
    expect(gate).toHaveBeenCalledWith({
      siteKey: SITE_KEY,
      ownerId: "owner-1",
      eventType: "pageview",
      onIngestFailure: expect.any(Function),
    });
    expect(mockEnv.DB.prepare).not.toHaveBeenCalledWith(expect.stringContaining("visitor_salts"));
    expect(mockEnv.DB.batch).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(siteEventsRecord).not.toHaveBeenCalled();
  });

  test("a gate resolving to anything but true is still a silent drop", async () => {
    const gate = vi.fn().mockResolvedValue("true");
    const request = new Request(
      "https://example.com/collect?sid=example.com&p=/test&h=example.com&r=&ht=1",
      { headers: { "user-agent": browserUserAgent, "sec-ch-ua": '"Chromium";v="120"' } },
    );

    const response = await collectRequestHandler(request, mockEnv, {}, "domain", gate);

    expect(response.status).toBe(200);
    expect(response.headers.get("x-noomers-dropped")).toBe("1");
    expect(mockEnv.DB.batch).not.toHaveBeenCalled();
    expect(siteEventsRecord).not.toHaveBeenCalled();
  });

  test("handleCollectRequest registers waitUntil synchronously, denied ownerless site writes nothing", async () => {
    const ownerlessEnv = {
      ...mockEnv,
      DB: {
        prepare: vi.fn(() => ({
          bind: vi.fn().mockReturnThis(),
          first: vi.fn().mockResolvedValue({
            tombstoned: 0,
            site_key: SITE_KEY,
            domain: "example.com",
            owner_id: null,
            matches: 1,
            collection_filters: '{"allowedHostnames":[],"blockedReferrerHosts":[]}',
          }),
        })),
        batch: vi.fn().mockResolvedValue([]),
      },
    };
    const gate = vi.fn().mockResolvedValue(false);
    const registered: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void registered.push(p) };
    const request = new Request(
      "https://example.com/collect?sid=example.com&p=/test&h=example.com&r=&ht=1",
      { headers: { "user-agent": browserUserAgent, "sec-ch-ua": '"Chromium";v="120"' } },
    );

    const response = handleCollectRequest(request, ownerlessEnv, ctx, {
      siteIdentityMode: "domain",
      collectionGate: gate,
    });

    // Registration happens before the first await of the response.
    expect(registered).toHaveLength(1);
    const resolved = await response;
    expect(resolved.status).toBe(200);
    expect(resolved.headers.get("x-noomers-dropped")).toBe("1");
    await Promise.all(registered);
    expect(gate).toHaveBeenCalledWith({
      siteKey: SITE_KEY,
      ownerId: null,
      eventType: "pageview",
      onIngestFailure: expect.any(Function),
    });
    expect(ownerlessEnv.DB.prepare).not.toHaveBeenCalledWith(
      expect.stringContaining("visitor_salts"),
    );
    expect(ownerlessEnv.DB.batch).not.toHaveBeenCalled();
    expect(siteEventsRecord).not.toHaveBeenCalled();
  });

  test("a throwing collection gate returns 503 before salt or writes", async () => {
    const gate = vi.fn().mockRejectedValue(new Error("gate down"));
    const request = new Request(
      "https://example.com/collect?sid=example.com&p=/test&h=example.com&r=&ht=1",
      { headers: { "user-agent": browserUserAgent, "sec-ch-ua": '"Chromium";v="120"' } },
    );

    const response = await collectRequestHandler(request, mockEnv, {}, "domain", gate);

    expect(response.status).toBe(503);
    expect(mockEnv.DB.prepare).not.toHaveBeenCalledWith(expect.stringContaining("visitor_salts"));
    expect(mockEnv.DB.batch).not.toHaveBeenCalled();
    expect(siteEventsRecord).not.toHaveBeenCalled();
  });

  test.each([
    ["", "pageview"],
    ["&en=engagement", "custom"],
    ["&et=engagement&e=0&sd=1", "engagement"],
  ] as const)(
    "the gate sees the resolved event type %s → %s and keeps its release unused",
    async (extraParams, expected) => {
      const release = vi.fn(async () => {});
      const gate: CollectionGate = async (input) => {
        expect(input.eventType).toBe(expected);
        input.onIngestFailure(release);
        return true;
      };
      const request = new Request(
        `https://example.com/collect?sid=example.com&p=/test&h=example.com&r=${extraParams}`,
        {
          method: "POST",
          headers: {
            "user-agent": browserUserAgent,
            "sec-ch-ua": '"Chromium";v="120"',
          },
        },
      );

      const response = await collectRequestHandler(request, mockEnv, {}, "domain", gate);

      expect(response.status).toBe(200);
      expect(siteEventsRecord).toHaveBeenCalledWith(
        expect.objectContaining({ event_type: expected }),
      );
      // No pipeline locally — ingest counts as delivered, so no cleanup runs.
      expect(release).not.toHaveBeenCalled();
    },
  );

  test.each(["salt", "send", "realtime", "ok", "release throws"] as const)(
    "an admitted event runs gate cleanup only when it never reaches storage: %s",
    async (kind) => {
      const send = vi.fn();
      if (kind === "send" || kind === "release throws") {
        send.mockRejectedValue(new Error("pipeline down"));
      } else {
        send.mockResolvedValue(undefined);
      }
      if (kind === "realtime") {
        siteEventsRecord.mockRejectedValueOnce(new Error("durable object down"));
      }
      if (kind === "salt") {
        mockEnv.DB.batch.mockRejectedValueOnce(new Error("salt down"));
      }
      const release = vi.fn(async () => {
        if (kind === "release throws") throw new Error("cleanup failed");
      });
      const gate: CollectionGate = async (input) => {
        input.onIngestFailure(release);
        return true;
      };
      const env = { ...mockEnv, EVENT_STREAM: { send } };
      const request = new Request(
        "https://example.com/collect?sid=example.com&p=/test&h=example.com&r=&ht=1",
        { headers: { "user-agent": browserUserAgent, "sec-ch-ua": '"Chromium";v="120"' } },
      );

      const response = await collectRequestHandler(request, env, {}, "domain", gate);

      expect(response.status).toBe(kind === "ok" ? 200 : 500);
      const shouldRelease = kind === "salt" || kind === "send" || kind === "release throws";
      expect(release).toHaveBeenCalledTimes(shouldRelease ? 1 : 0);
      // Confirmed ingest never releases, even when realtime then fails.
      if (kind === "realtime") expect(send).toHaveBeenCalledOnce();
    },
  );

  test("a missing SITE_EVENTS binding fails closed before the gate runs", async () => {
    const gate = vi.fn().mockResolvedValue(true);
    const env = { ...mockEnv, SITE_EVENTS: undefined };
    const request = new Request(
      "https://example.com/collect?sid=example.com&p=/test&h=example.com&r=&ht=1",
      { headers: { "user-agent": browserUserAgent, "sec-ch-ua": '"Chromium";v="120"' } },
    );

    const response = await collectRequestHandler(request, env, {}, "domain", gate);

    expect(response.status).toBe(500);
    expect(gate).not.toHaveBeenCalled();
    expect(siteEventsRecord).not.toHaveBeenCalled();
  });

  test("a trusted server-token request with a foreign host still hits the gate", async () => {
    const gate = vi.fn().mockResolvedValue(true);
    const env = { ...mockEnv, SERVER_EVENTS_TOKEN: "secret-token" };
    const request = new Request(
      "https://example.com/collect?sid=example.com&p=/test&h=evil.example&r=&ht=1",
      {
        headers: {
          "user-agent": browserUserAgent,
          authorization: "Bearer secret-token",
        },
      },
    );

    const response = await collectRequestHandler(request, env, {}, "domain", gate);

    expect(response.status).toBe(200);
    expect(gate).toHaveBeenCalledWith({
      siteKey: SITE_KEY,
      ownerId: "owner-1",
      eventType: "pageview",
      onIngestFailure: expect.any(Function),
    });
    expect(siteEventsRecord).toHaveBeenCalledOnce();
  });

  test("bot, foreign-host and malformed requests never reach the gate", async () => {
    const gate = vi.fn().mockResolvedValue(false);

    const bot = await collectRequestHandler(
      new Request("https://example.com/collect?sid=example.com&p=/test&h=example.com&r=", {
        headers: { "user-agent": "agent-browser" },
      }),
      mockEnv,
      {},
      "domain",
      gate,
    );
    expect(bot.status).toBe(200);
    expect(bot.headers.get("x-noomers-dropped")).toBe("1");

    const foreign = await collectRequestHandler(
      new Request("https://example.com/collect?sid=example.com&p=/test&h=evil.example&r=", {
        headers: { "user-agent": browserUserAgent, "sec-ch-ua": '"Chromium";v="120"' },
      }),
      mockEnv,
      {},
      "domain",
      gate,
    );
    expect(foreign.status).toBe(200);
    expect(foreign.headers.get("x-noomers-dropped")).toBe("1");

    const malformed = await collectRequestHandler(
      new Request("https://example.com/collect", {
        method: "POST",
        headers: { "user-agent": browserUserAgent, "sec-ch-ua": '"Chromium";v="120"' },
        body: new URLSearchParams({
          sid: "example.com",
          h: "example.com",
          p: "/a",
          et: "engagement",
          e: "500",
        }),
      }),
      mockEnv,
      {},
      "domain",
      gate,
    );
    expect(malformed.status).toBe(400);

    expect(gate).not.toHaveBeenCalled();
    expect(siteEventsRecord).not.toHaveBeenCalled();
  });

  test("rejects native engagement with invalid time", async () => {
    const request = new Request("https://example.com/collect", {
      method: "POST",
      headers: { "user-agent": browserUserAgent, "sec-ch-ua": '"Chromium";v="120"' },
      body: new URLSearchParams({
        sid: "example.com",
        h: "example.com",
        p: "/article",
        r: "",
        et: "engagement",
        e: "500",
      }),
    });

    const response = await collectRequestHandler(request, mockEnv);

    expect(response.status).toBe(400);
    expect(siteEventsRecord).not.toHaveBeenCalled();
  });
});
describe("page hostname normalization", () => {
  beforeEach(() => {
    resetVisitorSaltCacheForTests();
  });
  const collectEnv = (send: ReturnType<typeof vi.fn>) => ({
    SITE_EVENTS: siteEventsNamespace,
    EVENT_STREAM: { send },
    DB: {
      prepare: vi.fn(() => ({
        bind: vi.fn().mockReturnThis(),
        first: vi.fn().mockResolvedValue({
          tombstoned: 0,
          site_key: SITE_KEY,
          domain: "example.com",
          matches: 1,
          collection_filters: '{"allowedHostnames":[],"blockedReferrerHosts":[]}',
        }),
      })),
      batch: vi
        .fn()
        .mockResolvedValue([
          { results: [] },
          { results: [{ salt: "test-salt" }] },
          { results: [] },
        ]),
    },
  });
  const sentEvent = (send: ReturnType<typeof vi.fn>) => send.mock.calls[0][0][0];

  test("records the hostname for an origin-form h", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const env = collectEnv(send);
    const response = await collectRequestHandler(
      new Request(
        "https://example.com/collect?sid=example.com&p=/test&h=https%3A%2F%2Fexample.com&r=&ht=1",
        {
          headers: { "user-agent": browserUserAgent, "sec-ch-ua": '"Chromium";v="120"' },
        },
      ),
      env,
    );
    expect(response.status).toBe(200);
    expect(sentEvent(send)).toEqual(expect.objectContaining({ hostname: "example.com" }));
  });

  test("records the hostname for a bare-host h", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const env = collectEnv(send);
    const response = await collectRequestHandler(
      new Request("https://example.com/collect?sid=example.com&p=/test&h=example.com&r=&ht=1", {
        headers: { "user-agent": browserUserAgent, "sec-ch-ua": '"Chromium";v="120"' },
      }),
      env,
    );
    expect(response.status).toBe(200);
    expect(sentEvent(send)).toEqual(expect.objectContaining({ hostname: "example.com" }));
  });

  test("engagement POST records the hostname for an origin-form h", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const env = collectEnv(send);
    const response = await collectRequestHandler(
      new Request("https://example.com/collect", {
        method: "POST",
        headers: { "user-agent": browserUserAgent, "sec-ch-ua": '"Chromium";v="120"' },
        body: new URLSearchParams({
          sid: "example.com",
          h: "https://example.com",
          p: "/article",
          r: "",
          et: "engagement",
          e: "5000",
        }),
      }),
      env,
    );
    expect(response.status).toBe(200);
    expect(sentEvent(send)).toEqual(
      expect.objectContaining({ event_type: "engagement", hostname: "example.com" }),
    );
  });
});

describe("waitUntil registration at route entry", () => {
  beforeEach(() => {
    resetVisitorSaltCacheForTests();
  });
  const collectEnv = () => ({
    SITE_EVENTS: siteEventsNamespace,
    DB: {
      prepare: vi.fn(() => ({
        bind: vi.fn().mockReturnThis(),
        first: vi.fn().mockResolvedValue({
          tombstoned: 0,
          site_key: SITE_KEY,
          domain: "example.com",
          matches: 1,
          collection_filters: '{"allowedHostnames":[],"blockedReferrerHosts":[]}',
        }),
      })),
      batch: vi
        .fn()
        .mockResolvedValue([
          { results: [] },
          { results: [{ salt: "test-salt" }] },
          { results: [] },
        ]),
    },
  });
  const fakeContext = (request: Request, env: unknown) => {
    const waitUntilCalls: Promise<unknown>[] = [];
    const c = {
      req: { raw: request, header: () => null },
      env,
      get: () => "domain",
      executionCtx: { waitUntil: (p: Promise<unknown>) => waitUntilCalls.push(p) },
    } as never;
    return { c, waitUntilCalls };
  };

  test("/collect registers the handler promise synchronously, before awaiting", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const env = { ...collectEnv(), EVENT_STREAM: { send } };
    const request = new Request(
      "https://example.com/collect?sid=example.com&p=/test&h=example.com&r=&ht=1",
      { headers: { "user-agent": browserUserAgent, "sec-ch-ua": '"Chromium";v="120"' } },
    );
    const { c, waitUntilCalls } = fakeContext(request, env);
    const { handleCollect } = await import("../worker/routes/collect");
    const response = handleCollect(c);
    expect(waitUntilCalls).toHaveLength(1);
    expect(send).not.toHaveBeenCalled();
    const res = await response;
    expect(res.status).toBe(200);
    await expect(waitUntilCalls[0]).resolves.toBeInstanceOf(Response);
    expect(send).toHaveBeenCalled();
    expect(siteEventsRecord).toHaveBeenCalled();
  });

  test("/collect failure: registered promise still resolves, response is 500", async () => {
    const send = vi.fn().mockRejectedValue(new Error("pipeline down"));
    const env = { ...collectEnv(), EVENT_STREAM: { send } };
    const request = new Request(
      "https://example.com/collect?sid=example.com&p=/test&h=example.com&r=&ht=1",
      { headers: { "user-agent": browserUserAgent, "sec-ch-ua": '"Chromium";v="120"' } },
    );
    const { c, waitUntilCalls } = fakeContext(request, env);
    const { handleCollect } = await import("../worker/routes/collect");
    const res = await handleCollect(c);
    expect(res.status).toBe(500);
    await expect(waitUntilCalls[0]).resolves.toBeDefined();
    expect(siteEventsRecord).not.toHaveBeenCalled();
  });
});

describe("per-site collection filters", () => {
  const filtersEnv = (
    collectionFilters: CollectionFilters | string,
    options: { trackerId?: string } = {},
  ) => {
    const send = vi.fn().mockResolvedValue(undefined);
    const env = {
      SITE_EVENTS: siteEventsNamespace,
      EVENT_STREAM: { send },
      SERVER_EVENTS_TOKEN: "secret-token",
      DB: {
        prepare: vi.fn(() => ({
          bind: vi.fn().mockReturnThis(),
          first: vi.fn().mockResolvedValue({
            tombstoned: 0,
            site_key: SITE_KEY,
            tracker_id: options.trackerId ?? "tracker-1",
            domain: "example.com",
            owner_id: "owner-1",
            matches: 1,
            collection_filters:
              typeof collectionFilters === "string"
                ? collectionFilters
                : JSON.stringify(collectionFilters),
          }),
        })),
        batch: vi
          .fn()
          .mockResolvedValue([
            { results: [] },
            { results: [{ salt: "test-salt" }] },
            { results: [] },
          ]),
      },
    };
    return { env, send };
  };

  const filterRequest = (query: string, headers: Record<string, string> = {}) =>
    new Request(`https://example.com/collect?${query}`, {
      headers: {
        "user-agent": browserUserAgent,
        "sec-ch-ua": '"Chromium";v="120"',
        ...headers,
      },
    });

  const collect = async (
    collectionFilters: CollectionFilters | string,
    query = "sid=example.com&p=/test&h=example.com&r=&ht=1",
    options: {
      headers?: Record<string, string>;
      mode?: "domain" | "tracker_id";
      gate?: CollectionGate;
    } = {},
  ) => {
    const { env, send } = filtersEnv(collectionFilters);
    const gate = options.gate ?? vi.fn().mockResolvedValue(true);
    const request = filterRequest(query, options.headers);
    const response = await collectRequestHandler(request, env, {}, options.mode ?? "domain", gate);
    return { response, send, gate, env };
  };

  const empty = { allowedHostnames: [], blockedReferrerHosts: [] };

  beforeEach(() => {
    vi.clearAllMocks();
    resetVisitorSaltCacheForTests();
  });

  test("empty filters leave collection unchanged", async () => {
    const { response, send, gate } = await collect(empty);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-noomers-dropped")).toBeNull();
    expect(send).toHaveBeenCalledOnce();
    expect(gate).toHaveBeenCalledOnce();
    expect(siteEventsRecord).toHaveBeenCalledOnce();
  });

  test("an exact allowed page host and matching origin are accepted", async () => {
    const { response, send } = await collect(
      { allowedHostnames: ["example.com", "www.example.com"], blockedReferrerHosts: [] },
      "sid=example.com&p=/test&h=https%3A%2F%2Fwww.example.com&r=&ht=1",
      { headers: { origin: "https://www.example.com" } },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("x-noomers-dropped")).toBeNull();
    expect(send).toHaveBeenCalledOnce();
  });

  test("allowed host matching is case- and trailing-dot-insensitive but www-distinct", async () => {
    const exact = await collect(
      { allowedHostnames: ["www.example.com"], blockedReferrerHosts: [] },
      "sid=example.com&p=/test&h=WWW.EXAMPLE.COM.&r=&ht=1",
    );
    expect(exact.response.headers.get("x-noomers-dropped")).toBeNull();
    vi.clearAllMocks();

    const distinct = await collect(
      { allowedHostnames: ["example.com"], blockedReferrerHosts: [] },
      "sid=example.com&p=/test&h=www.example.com&r=&ht=1",
    );
    expect(distinct.response.headers.get("x-noomers-dropped")).toBe("1");
    expect(distinct.send).not.toHaveBeenCalled();
    expect(distinct.gate).not.toHaveBeenCalled();
    expect(siteEventsRecord).not.toHaveBeenCalled();
  });

  test("allowlists require both the page host and a supplied origin to be listed", async () => {
    const filters = { allowedHostnames: ["example.com"], blockedReferrerHosts: [] };
    const noOrigin = await collect(filters);
    expect(noOrigin.response.headers.get("x-noomers-dropped")).toBeNull();

    const mismatchedOrigin = await collect(filters, undefined, {
      headers: { origin: "https://www.example.com" },
    });
    expect(mismatchedOrigin.response.headers.get("x-noomers-dropped")).toBe("1");
    expect(mismatchedOrigin.send).not.toHaveBeenCalled();
    expect(mismatchedOrigin.gate).not.toHaveBeenCalled();
  });

  test.each([
    ["a bare host", "www.example.com"],
    ["whitespace", "   "],
    ["empty", ""],
    ["an ftp scheme", "ftp://www.example.com"],
    ["an unlisted subdomain", "https://docs.example.com"],
  ])("a nonempty allowlist drops %s origins before the gate or stream", async (_name, origin) => {
    const { response, send, gate } = await collect(
      { allowedHostnames: ["example.com"], blockedReferrerHosts: [] },
      undefined,
      { headers: { origin } },
    );
    expect(response.headers.get("x-noomers-dropped")).toBe("1");
    expect(send).not.toHaveBeenCalled();
    expect(gate).not.toHaveBeenCalled();
    expect(siteEventsRecord).not.toHaveBeenCalled();
  });

  test("an unlisted subdomain is dropped even though it passes baseline host validation", async () => {
    const { response, send, gate } = await collect(
      { allowedHostnames: ["example.com"], blockedReferrerHosts: [] },
      "sid=example.com&p=/test&h=docs.example.com&r=&ht=1",
    );
    expect(response.headers.get("x-noomers-dropped")).toBe("1");
    expect(send).not.toHaveBeenCalled();
    expect(gate).not.toHaveBeenCalled();
  });

  test.each([
    ["a bare host", "spam.example"],
    ["an https URL", "https://spam.example/path?x=1"],
    ["a dot-delimited subdomain", "https://deep.spam.example/"],
    ["a scheme-relative URL", "//sub.spam.example/path"],
  ])("blocked referrers drop %s", async (_name, referrer) => {
    const { response, send, gate } = await collect(
      { allowedHostnames: [], blockedReferrerHosts: ["spam.example"] },
      `sid=example.com&p=/test&h=example.com&r=${encodeURIComponent(referrer)}&ht=1`,
    );
    expect(response.headers.get("x-noomers-dropped")).toBe("1");
    expect(send).not.toHaveBeenCalled();
    expect(gate).not.toHaveBeenCalled();
  });

  test("blocked referrers require a dot boundary", async () => {
    const { response, send } = await collect(
      { allowedHostnames: [], blockedReferrerHosts: ["spam.example"] },
      `sid=example.com&p=/test&h=example.com&r=${encodeURIComponent("https://notspam.example/")}&ht=1`,
    );
    expect(response.headers.get("x-noomers-dropped")).toBeNull();
    expect(send).toHaveBeenCalledOnce();
  });

  test("self-referrals are ignored, including www variants", async () => {
    const { response, send } = await collect(
      { allowedHostnames: [], blockedReferrerHosts: ["example.com"] },
      `sid=example.com&p=/test&h=www.example.com&r=${encodeURIComponent("https://example.com/in")}&ht=1`,
    );
    expect(response.headers.get("x-noomers-dropped")).toBeNull();
    expect(send).toHaveBeenCalledOnce();
  });

  test("missing and malformed referrers are ignored", async () => {
    for (const referrer of ["", "not a url", "ftp://spam.example/"]) {
      const { response, send } = await collect(
        { allowedHostnames: [], blockedReferrerHosts: ["spam.example"] },
        `sid=example.com&p=/test&h=example.com&r=${encodeURIComponent(referrer)}&ht=1`,
      );
      expect(response.headers.get("x-noomers-dropped")).toBeNull();
      expect(send).toHaveBeenCalledOnce();
    }
  });

  test("the trusted server-token path bypasses collection filters", async () => {
    const { response, send, gate } = await collect(
      { allowedHostnames: ["only.example.com"], blockedReferrerHosts: ["spam.example"] },
      "sid=example.com&p=/test&h=other.example&r=spam.example&ht=1",
      { headers: { authorization: "Bearer secret-token" } },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("x-noomers-dropped")).toBeNull();
    expect(send).toHaveBeenCalledOnce();
    expect(gate).toHaveBeenCalledOnce();
  });

  test("filters apply in tracker_id identity mode", async () => {
    const { response, send, gate } = await collect(
      { allowedHostnames: ["example.com"], blockedReferrerHosts: [] },
      "sid=tracker-1&p=/test&h=www.example.com&r=&ht=1",
      { mode: "tracker_id" },
    );
    expect(response.headers.get("x-noomers-dropped")).toBe("1");
    expect(send).not.toHaveBeenCalled();
    expect(gate).not.toHaveBeenCalled();
  });

  test("corrupt stored filter data fails closed with 503 before the gate or stream", async () => {
    const { response, send, gate } = await collect('{"allowedHostnames":"example.com"}');
    expect(response.status).toBe(503);
    expect(send).not.toHaveBeenCalled();
    expect(gate).not.toHaveBeenCalled();
    expect(siteEventsRecord).not.toHaveBeenCalled();
  });
});
