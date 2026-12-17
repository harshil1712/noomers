/// <reference types="@cloudflare/vitest-plugin/types" />
import { SELF } from "cloudflare:test";
import { beforeAll, describe, expect, test } from "vite-plus/test";
import { migrate } from "./helpers";

describe("GET /api/health/ready", () => {
  beforeAll(migrate);

  test("is public and reports only check names and ok flags", async () => {
    const response = await SELF.fetch("https://analytics.example/api/health/ready");
    expect(response.status).toBe(200);
    // R2_SQL_TOKEN/R2_SQL_BUCKET are empty in the test env, so the Basin
    // check is skipped and only D1 is reported.
    await expect(response.json()).resolves.toEqual({
      status: "ready",
      checks: { d1: { ok: true } },
    });
    // CI's rollback guard reads this marker from the pre-deploy Worker.
    expect(response.headers.get("x-noomers-registry")).toBe("0010");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});
