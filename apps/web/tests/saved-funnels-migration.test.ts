/// <reference types="@cloudflare/vitest-plugin/types" />
import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, test } from "vite-plus/test";
import { seedUser } from "./helpers";
import { SitesRepository } from "../worker/sites/repository";

const migrations = env.TEST_MIGRATIONS!;

async function funnelCount(siteKey: string) {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM saved_funnels WHERE site_id = ?")
    .bind(siteKey)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

describe("0012_saved_funnels migration", () => {
  test("production order: saved funnels key on site_key after site-key isolation", async () => {
    const beforeSavedFunnels = migrations.filter((migration) => migration.name < "0012");
    expect(beforeSavedFunnels.map((migration) => migration.name)).toEqual(
      expect.arrayContaining(["0010_site_key_isolation.sql", "0011_collection_filters.sql"]),
    );
    await applyD1Migrations(env.DB, beforeSavedFunnels);

    const domain = `migrate-${crypto.randomUUID().slice(0, 8)}.test`;
    const ownerA = await seedUser();
    const ownerB = await seedUser();
    const repository = new SitesRepository(env.DB, "tracker_id");
    const siteA = await repository.create({ domain, ownerId: ownerA });
    const siteB = await repository.create({ domain, ownerId: ownerB });

    await applyD1Migrations(env.DB, migrations);

    const inserted = await repository.create({
      domain: `after-${crypto.randomUUID().slice(0, 8)}.test`,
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
    expect(await funnelCount(siteA.siteKey)).toBe(1);
    expect(await funnelCount(siteB.siteKey)).toBe(1);

    await expect(repository.delete(domain, ownerA)).resolves.toBe(siteA.siteKey);
    expect(await funnelCount(siteA.siteKey)).toBe(0);
    expect(await funnelCount(siteB.siteKey)).toBe(1);

    const violations = await env.DB.prepare("PRAGMA foreign_key_check").all();
    expect(violations.results).toEqual([]);
  });
});
