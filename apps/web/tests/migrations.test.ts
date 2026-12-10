/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, test } from "vite-plus/test";
import { migrate } from "./helpers";
import { SitesRepository } from "../worker/sites/repository";

const TABLES = [
  "goals",
  "sites",
  "site_tombstones",
  "custom_properties",
  "api_keys",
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

    const siteIndexes = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'sites'",
    ).all<{ name: string }>();
    expect(siteIndexes.results.map((r) => r.name)).toContain("sites_site_key_idx");
  });

  test("inserts without site_key default it to the domain via triggers", async () => {
    const domain = `t${crypto.randomUUID().slice(0, 8)}.dev`;
    await env.DB.prepare("INSERT INTO sites (domain, tracker_id, timezone) VALUES (?, ?, ?)")
      .bind(domain, "tracker-1", "Etc/UTC")
      .run();
    const site = await env.DB.prepare("SELECT site_key FROM sites WHERE domain = ?")
      .bind(domain)
      .first<{ site_key: string }>();
    expect(site?.site_key).toBe(domain);

    await env.DB.prepare("INSERT INTO site_tombstones (domain) VALUES (?)")
      .bind(`dead-${domain}`)
      .run();
    const tombstone = await env.DB.prepare("SELECT site_key FROM site_tombstones WHERE domain = ?")
      .bind(`dead-${domain}`)
      .first<{ site_key: string }>();
    expect(tombstone?.site_key).toBe(`dead-${domain}`);
  });

  test("site deletion records a tombstone with its site_key", async () => {
    const domain = "deleteme.example";
    const repository = new SitesRepository(env.DB);
    const site = await repository.create({ domain });
    await expect(repository.delete(domain)).resolves.toBe(true);

    const tombstone = await env.DB.prepare(
      "SELECT domain, site_key FROM site_tombstones WHERE domain = ?",
    )
      .bind(domain)
      .first<{ domain: string; site_key: string }>();
    expect(tombstone).toBeTruthy();
    expect(tombstone?.site_key).toBe(site.siteKey);
  });
});
