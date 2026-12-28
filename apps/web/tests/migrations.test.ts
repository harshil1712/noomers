/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, test } from "vite-plus/test";
import { migrate, seedUser } from "./helpers";
import { SitesRepository } from "../worker/sites/repository";

const TABLES = [
  "goals",
  "sites",
  "site_tombstones",
  "custom_properties",
  "api_keys",
  "saved_funnels",
  "visitor_salts",
  "user",
  "session",
  "account",
  "verification",
];

describe("D1 migration baseline", () => {
  beforeAll(migrate);

  test("creates every expected table with the baseline columns", async () => {
    for (const table of TABLES) {
      const row = await env.DB.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
      )
        .bind(table)
        .first();
      expect(row, `missing table ${table}`).toBeTruthy();
    }

    const goalColumns = await env.DB.prepare("PRAGMA table_info(goals)").all<{ name: string }>();
    expect(goalColumns.results.map((r) => r.name)).toContain("currency");

    const siteColumns = await env.DB.prepare("PRAGMA table_info(sites)").all<{ name: string }>();
    expect(siteColumns.results.map((r) => r.name)).toContain("site_key");
    const tombstoneColumns = await env.DB.prepare("PRAGMA table_info(site_tombstones)").all<{
      name: string;
    }>();
    expect(tombstoneColumns.results.map((r) => r.name)).toContain("site_key");

    expect(siteColumns.results.map((r) => r.name)).toContain("owner_id");
    expect(siteColumns.results.map((r) => r.name)).toContain("collection_filters");

    const siteIndexes = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'sites'",
    ).all<{ name: string }>();
    expect(siteIndexes.results.map((r) => r.name)).toContain("sites_site_key_idx");
    expect(siteIndexes.results.map((r) => r.name)).toContain("sites_owner_domain_idx");
    const keyIndexes = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'api_keys'",
    ).all<{ name: string }>();
    expect(keyIndexes.results.map((r) => r.name)).toContain("api_keys_creator_created_idx");
  });

  test("inserts without site_key default it to the domain via triggers", async () => {
    const domain = `t${crypto.randomUUID().slice(0, 8)}.dev`;
    await env.DB.prepare("INSERT INTO sites (domain, tracker_id, timezone) VALUES (?, ?, ?)")
      .bind(domain, "tracker-1", "Etc/UTC")
      .run();
    const site = await env.DB.prepare(
      "SELECT site_key, collection_filters FROM sites WHERE domain = ?",
    )
      .bind(domain)
      .first<{ site_key: string; collection_filters: string }>();
    expect(site?.site_key).toBe(domain);
    expect(JSON.parse(site?.collection_filters ?? "{}")).toEqual({
      allowedHostnames: [],
      blockedReferrerHosts: [],
    });

    await env.DB.prepare("INSERT INTO site_tombstones (domain) VALUES (?)")
      .bind(`dead-${domain}`)
      .run();
    const tombstone = await env.DB.prepare("SELECT site_key FROM site_tombstones WHERE domain = ?")
      .bind(`dead-${domain}`)
      .first<{ site_key: string }>();
    expect(tombstone?.site_key).toBe(`dead-${domain}`);
  });

  test("collection_filters rejects malformed JSON at the database boundary", async () => {
    const domain = `badjson${crypto.randomUUID().slice(0, 8)}.dev`;
    await env.DB.prepare("INSERT INTO sites (domain, tracker_id, timezone) VALUES (?, ?, ?)")
      .bind(domain, "tracker-bad-json", "Etc/UTC")
      .run();
    await expect(
      env.DB.prepare("UPDATE sites SET collection_filters = ? WHERE domain = ?")
        .bind("not-json", domain)
        .run(),
    ).rejects.toThrow();
  });

  test("fresh install: saved funnels key on site_key and cascade per owner", async () => {
    const domain = `fresh-${crypto.randomUUID().slice(0, 8)}.test`;
    const ownerA = await seedUser();
    const ownerB = await seedUser();
    const repository = new SitesRepository(env.DB, "tracker_id");
    const siteA = await repository.create({ domain, ownerId: ownerA });
    const siteB = await repository.create({ domain, ownerId: ownerB });

    const inserted = await repository.create({
      domain: `fresh-after-${crypto.randomUUID().slice(0, 8)}.test`,
      ownerId: ownerA,
    });
    expect(inserted.domain).toBeTruthy();

    await env.DB.prepare(
      "INSERT INTO saved_funnels (site_id, name, steps) VALUES (?, 'Signup', ?), (?, 'Signup', ?)",
    )
      .bind(
        siteA.siteKey,
        JSON.stringify(["/", "signup"]),
        siteB.siteKey,
        JSON.stringify(["/", "start"]),
      )
      .run();
    const count = (siteKey: string) =>
      env.DB.prepare("SELECT COUNT(*) AS n FROM saved_funnels WHERE site_id = ?")
        .bind(siteKey)
        .first<{ n: number }>();
    expect((await count(siteA.siteKey))?.n).toBe(1);
    expect((await count(siteB.siteKey))?.n).toBe(1);

    await expect(repository.delete(domain, ownerA)).resolves.toBe(siteA.siteKey);
    expect((await count(siteA.siteKey))?.n).toBe(0);
    expect((await count(siteB.siteKey))?.n).toBe(1);

    const violations = await env.DB.prepare("PRAGMA foreign_key_check").all();
    expect(violations.results).toEqual([]);
  });

  test("get and list expose the TEXT created_at as epoch milliseconds", async () => {
    const domain = `created-${crypto.randomUUID().slice(0, 8)}.test`;
    const owner = await seedUser();
    const repository = new SitesRepository(env.DB);
    await repository.create({ domain, ownerId: owner });
    await env.DB.prepare("UPDATE sites SET created_at = ? WHERE domain = ?")
      .bind("2026-01-02 03:04:05", domain)
      .run();
    const expected = Date.UTC(2026, 0, 2, 3, 4, 5);
    expect((await repository.get(domain, owner))?.createdAt).toBe(expected);
    const { sites } = await repository.list({ ownerId: owner });
    expect(sites.find((site) => site.domain === domain)?.createdAt).toBe(expected);
  });

  test("site deletion records a tombstone with its site_key", async () => {
    const domain = "deleteme.example";
    const repository = new SitesRepository(env.DB);
    await seedUser({ id: "owner-1" });
    const site = await repository.create({ domain, ownerId: "owner-1" });
    await expect(repository.delete(domain, "owner-1")).resolves.toBe(site.siteKey);

    const tombstone = await env.DB.prepare(
      "SELECT domain, site_key FROM site_tombstones WHERE domain = ?",
    )
      .bind(domain)
      .first<{ domain: string; site_key: string }>();
    expect(tombstone).toBeTruthy();
    expect(tombstone?.site_key).toBe(site.siteKey);
  });
});
