import { vi, test, describe, afterEach, expect } from "vite-plus/test";
import type { CacheLoaderBody } from "../worker/routes/collect";
import app from "../worker/index";
import { env } from "cloudflare:test";

describe("Cache route", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe("handler", () => {
    test("returns new visit for request with no If-Modified-Since header", async () => {
      const request = new Request("http://localhost:3000/cache");

      const response = await app.request(request, undefined, env);

      expect(response.status).toBe(200);

      const data = await response.json();
      expect(data).toEqual({
        ht: 1, // First hit (new visit) with no If-Modified-Since
      });

      // Verify headers
      expect(response.headers.get("Content-Type")).toBe("application/json");
      expect(response.headers.get("Last-Modified")).toBeTruthy();
      expect(response.headers.get("Cache-Control")).toBe("no-cache");
    });

    // handleCacheHeaders encodes the hit count in the seconds component of
    // the If-Modified-Since date: hits = min(3, seconds + 1) when the header
    // falls on the same local day, otherwise 1 (new visit).
    test.each<{
      name: string;
      now: string;
      ifModifiedSince: (now: Date) => Date;
      expectedHt: number;
    }>([
      {
        name: "if-modified-since is within 30 minutes",
        now: "2024-01-18T12:30:01",
        // 5 minutes ago, same day; seconds = 1 → ht = 2
        ifModifiedSince: (now) => new Date(now.getTime() - 5 * 60 * 1000),
        expectedHt: 2,
      },
      {
        name: "if-modified-since is within 30 minutes but over day boundary",
        now: "2024-01-18T00:15:00",
        // 25 minutes ago → previous day, so a new visit.
        ifModifiedSince: (now) => new Date(now.getTime() - 25 * 60 * 1000),
        expectedHt: 1,
      },
      {
        name: "if-modified-since is over 30 days ago",
        now: "2024-01-18T12:30:00",
        ifModifiedSince: (now) => new Date(now.getTime() - 31 * 24 * 60 * 60 * 1000),
        expectedHt: 1,
      },
      {
        name: "if-modified-since was yesterday",
        now: "2024-01-18T12:30:00",
        ifModifiedSince: (now) => new Date(now.getTime() - 24 * 60 * 60 * 1000),
        expectedHt: 1,
      },
      {
        name: "if-modified-since is one second after midnight",
        now: "2024-01-18T00:00:00",
        // seconds = 1 → ht = 2
        ifModifiedSince: (now) => new Date(now.getTime() + 1000),
        expectedHt: 2,
      },
      {
        name: "if-modified-since is two seconds after midnight",
        now: "2024-01-18T00:00:01",
        // seconds = 2 → ht = 3
        ifModifiedSince: (now) => new Date(now.getTime() + 1000),
        expectedHt: 3,
      },
    ])("$name", async ({ now, ifModifiedSince, expectedHt }) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(now));

      const request = new Request("http://localhost:3000/cache", {
        headers: {
          "If-Modified-Since": ifModifiedSince(new Date(now)).toUTCString(),
        },
      });

      const response = await app.request(request, undefined, env);
      const data = (await response.json()) as CacheLoaderBody;

      expect(data.ht).toBe(expectedHt);
    });
  });
});
