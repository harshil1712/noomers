/// <reference types="@cloudflare/vitest-plugin/types" />
import { SELF } from "cloudflare:test";
import { beforeAll, describe, expect, test } from "vite-plus/test";
import { migrate, seedApiKey } from "./helpers";

function ready(token?: string) {
  return SELF.fetch("https://analytics.example/api/health/ready", {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

describe("GET /api/health/ready", () => {
  beforeAll(migrate);

  test("rejects requests without an API key", async () => {
    const response = await ready();
    expect(response.status).toBe(401);
  });

  test("accepts a read-only stats key", async () => {
    const response = await ready(await seedApiKey("stats"));
    expect(response.status).toBe(200);
    // R2_SQL_TOKEN/R2_SQL_BUCKET are empty in the test env, so the Basin
    // check is skipped and only D1 is reported.
    await expect(response.json()).resolves.toEqual({
      status: "ready",
      checks: { d1: { ok: true } },
    });
  });

  test("accepts a full-access sites key", async () => {
    const response = await ready(await seedApiKey("sites"));
    expect(response.status).toBe(200);
    expect(((await response.json()) as { status: string }).status).toBe("ready");
  });
});
