/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { migrate } from "../../../tests/helpers";
import { getDailyVisitorSalt, resetVisitorSaltCacheForTests } from "../visitor-salt";

const db = () => (env as Env).DB;
const HEX64 = /^[0-9a-f]{64}$/;

describe("getDailyVisitorSalt", () => {
  beforeAll(migrate);

  beforeEach(async () => {
    resetVisitorSaltCacheForTests();
    await db().prepare("DELETE FROM visitor_salts").run();
  });

  test("first call creates and persists a 64-char lowercase hex salt", async () => {
    const salt = await getDailyVisitorSalt(db(), "2026-06-15");
    expect(salt).toMatch(HEX64);

    const row = await db()
      .prepare("SELECT salt FROM visitor_salts WHERE day = ?")
      .bind("2026-06-15")
      .first<{ salt: string }>();
    expect(row?.salt).toBe(salt);
  });

  test("same day hits the per-isolate cache without a second batch", async () => {
    const database = db();
    const spy = vi.spyOn(database, "batch");
    const first = await getDailyVisitorSalt(database, "2026-06-15");
    const second = await getDailyVisitorSalt(database, "2026-06-15");
    expect(second).toBe(first);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  test("day rollover misses the cache and returns a new distinct salt", async () => {
    const database = db();
    const spy = vi.spyOn(database, "batch");
    const today = await getDailyVisitorSalt(database, "2026-06-15");
    const tomorrow = await getDailyVisitorSalt(database, "2026-06-16");
    expect(tomorrow).toMatch(HEX64);
    expect(tomorrow).not.toBe(today);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  test("pre-existing row wins over the fresh candidate deterministically", async () => {
    const existing = "0".repeat(64);
    await db()
      .prepare("INSERT OR IGNORE INTO visitor_salts (day, salt) VALUES (?, ?)")
      .bind("2026-06-15", existing)
      .run();

    const database = db();
    const batchSpy = vi.spyOn(database, "batch");
    const salt = await getDailyVisitorSalt(database, "2026-06-15");
    expect(salt).toBe(existing);
    expect(batchSpy).not.toHaveBeenCalled();

    const count = await db()
      .prepare("SELECT COUNT(*) AS n FROM visitor_salts WHERE day = ?")
      .bind("2026-06-15")
      .first<{ n: number }>();
    expect(count?.n).toBe(1);
  });

  test("purges rows older than today, keeping only today's salt", async () => {
    for (const day of ["2026-06-12", "2026-06-13", "2026-06-14"]) {
      await db()
        .prepare("INSERT OR IGNORE INTO visitor_salts (day, salt) VALUES (?, ?)")
        .bind(day, day)
        .run();
    }

    await getDailyVisitorSalt(db(), "2026-06-15");

    const days = (
      await db().prepare("SELECT day FROM visitor_salts ORDER BY day").all<{ day: string }>()
    ).results.map((r) => r.day);
    expect(days).toEqual(["2026-06-15"]);
  });

  test("purge survives the year boundary", async () => {
    for (const day of ["2025-12-30", "2025-12-31"]) {
      await db()
        .prepare("INSERT OR IGNORE INTO visitor_salts (day, salt) VALUES (?, ?)")
        .bind(day, day)
        .run();
    }

    await getDailyVisitorSalt(db(), "2026-01-01");

    const days = (
      await db().prepare("SELECT day FROM visitor_salts ORDER BY day").all<{ day: string }>()
    ).results.map((r) => r.day);
    expect(days).toEqual(["2026-01-01"]);
  });

  test("warm D1 row returns via a read-only SELECT without batching", async () => {
    const existing = "1".repeat(64);
    await db()
      .prepare("INSERT OR IGNORE INTO visitor_salts (day, salt) VALUES (?, ?)")
      .bind("2026-06-15", existing)
      .run();
    await db()
      .prepare("INSERT OR IGNORE INTO visitor_salts (day, salt) VALUES (?, ?)")
      .bind("2026-06-14", "2".repeat(64))
      .run();

    const database = db();
    const batchSpy = vi.spyOn(database, "batch");
    const salt = await getDailyVisitorSalt(database, "2026-06-15");

    expect(salt).toBe(existing);
    expect(batchSpy).not.toHaveBeenCalled();
    // The read-only path must not prune older rows.
    const yesterday = await db()
      .prepare("SELECT salt FROM visitor_salts WHERE day = ?")
      .bind("2026-06-14")
      .first<{ salt: string }>();
    expect(yesterday?.salt).toBe("2".repeat(64));
  });

  test("D1 batch rejection throws and caches nothing", async () => {
    const database = db();
    const spy = vi.spyOn(database, "batch").mockRejectedValueOnce(new Error("D1 offline"));

    await expect(getDailyVisitorSalt(database, "2026-06-15")).rejects.toThrow("D1 offline");

    spy.mockRestore();
    const salt = await getDailyVisitorSalt(database, "2026-06-15");
    expect(salt).toMatch(HEX64);
  });

  test("empty SELECT result from batch throws", async () => {
    const database = db();
    vi.spyOn(database, "batch").mockResolvedValueOnce([
      { results: [] },
      { results: [] },
      { results: [] },
    ] as never);

    await expect(getDailyVisitorSalt(database, "2026-06-15")).rejects.toThrow(
      "Visitor salt unavailable for 2026-06-15",
    );
  });
});
