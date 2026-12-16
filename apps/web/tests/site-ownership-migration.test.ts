/// <reference types="@cloudflare/vitest-plugin/types" />
import { applyD1Migrations, env, reset, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, test } from "vite-plus/test";
import { seedApiKey, seedSite, seedUser } from "./helpers";

const migrations = env.TEST_MIGRATIONS!;
const ownership = migrations.findIndex((m) => m.name === "0009_site_ownership.sql");

async function insertLegacySite(domain = "legacy.example") {
  await env.DB.prepare(
    `INSERT INTO sites (domain, site_key, tracker_id, timezone, tracker_script_configuration)
     VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(domain, "site-key-1", "tracker-1", "Europe/Berlin", "{}")
    .run();
}

async function ownerOf(domain = "legacy.example") {
  const row = await env.DB.prepare("SELECT owner_id FROM sites WHERE domain = ?")
    .bind(domain)
    .first<{ owner_id: string | null }>();
  return row?.owner_id;
}

async function expectLegacyIdentity() {
  const site = await env.DB.prepare(
    "SELECT site_key, tracker_id, timezone FROM sites WHERE domain = ?",
  )
    .bind("legacy.example")
    .first<{ site_key: string; tracker_id: string; timezone: string }>();
  expect(site).toEqual({
    site_key: "site-key-1",
    tracker_id: "tracker-1",
    timezone: "Europe/Berlin",
  });
}

describe("0009_site_ownership migration", () => {
  beforeEach(async () => {
    await reset();
    expect(ownership).toBeGreaterThan(0);
    await applyD1Migrations(env.DB, migrations.slice(0, ownership));
    await insertLegacySite();
  });

  test.each([
    ["zero admins", []],
    ["an unverified admin", [{ emailVerified: false, role: "admin" }]],
    ["a banned admin", [{ banned: true, role: "admin" }]],
    ["two eligible admins", [{ role: "admin" }, { role: "admin" }]],
    [
      "one eligible and two ineligible admins",
      [{ role: "admin" }, { emailVerified: false, role: "admin" }, { banned: true, role: "admin" }],
    ],
  ])("%s leave populated legacy sites unowned and preserve identity", async (_label, users) => {
    for (const user of users) await seedUser(user);
    await applyD1Migrations(env.DB, migrations);

    expect(await ownerOf()).toBeNull();
    await expectLegacyIdentity();
  });

  test("one eligible admin receives populated legacy sites without changing identity", async () => {
    await seedUser({ id: "owner-1", banned: null, role: "admin" });
    const key = await seedApiKey("sites", "owner-1");
    const ordinaryId = await seedUser({ role: "user" });
    const ordinaryKey = await seedApiKey("sites", ordinaryId);
    await applyD1Migrations(env.DB, migrations);

    expect(await ownerOf()).toBe("owner-1");
    await expectLegacyIdentity();
    await seedSite("unowned.example");
    for (const [token, domains] of [
      [key, ["legacy.example"]],
      [ordinaryKey, []],
    ] as const) {
      const result = await SELF.fetch("https://worker.test/api/v1/sites", {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(result.status).toBe(200);
      const { sites } = await result.json<{ sites: { domain: string }[] }>();
      expect(sites.map((site) => site.domain)).toEqual(domains);
    }
  });

  test("legacy writers can still insert NULL owners after the upgrade", async () => {
    await applyD1Migrations(env.DB, migrations);
    await env.DB.prepare(
      `INSERT INTO sites (domain, site_key, tracker_id, timezone, tracker_script_configuration)
       VALUES (?, ?, ?, ?, ?)`,
    )
      .bind("old-writer.example", crypto.randomUUID(), crypto.randomUUID(), "Etc/UTC", "{}")
      .run();

    const row = await env.DB.prepare("SELECT owner_id FROM sites WHERE domain = ?")
      .bind("old-writer.example")
      .first<{ owner_id: string | null }>();
    expect(row?.owner_id).toBeNull();
  });
});
