/// <reference types="@cloudflare/vitest-plugin/types" />
import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { describe, expect, test } from "vite-plus/test";

const migrations = env.TEST_MIGRATIONS!;

describe("GET /api/health/ready before migrations", () => {
  test("reports degraded when the sites table is missing", async () => {
    const response = await SELF.fetch("https://analytics.example/api/health/ready");
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      status: "degraded",
      checks: { d1: { ok: false } },
    });
  });

  test("reports degraded when the ownership column is missing", async () => {
    const ownership = migrations.findIndex((m) => m.name === "0009_site_ownership.sql");
    expect(ownership).toBeGreaterThan(0);
    await applyD1Migrations(env.DB, migrations.slice(0, ownership));

    const response = await SELF.fetch("https://analytics.example/api/health/ready");
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      status: "degraded",
      checks: { d1: { ok: false } },
    });
  });

  test("reports degraded on the 0009 schema before site-key isolation", async () => {
    const isolation = migrations.findIndex((m) => m.name === "0010_site_key_isolation.sql");
    expect(isolation).toBeGreaterThan(0);
    await applyD1Migrations(env.DB, migrations.slice(0, isolation));

    const response = await SELF.fetch("https://analytics.example/api/health/ready");
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      status: "degraded",
      checks: { d1: { ok: false } },
    });
  });
});
