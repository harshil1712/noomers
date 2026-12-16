/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { Hono } from "hono";
import { expect, it } from "vite-plus/test";
import { createApp } from "../worker/app";
import selfHosted from "../worker/index";

it("mounts extra routes only on the requested app, before both fallbacks", async () => {
  const routes = new Hono<{ Bindings: Env }>();
  routes.get("/api/extra", (c) => c.text("extra"));
  routes.get("/extra", (c) => c.text("extra page"));
  const extended = createApp({ additionalRoutes: routes });

  const response = await extended.request("/api/extra", undefined, env);
  expect(await response.text()).toBe("extra");
  expect(response.headers.get("x-request-id")).toBeTruthy();
  const extraPage = await extended.request("/extra", undefined, env);
  expect(await extraPage.text()).toBe("extra page");
  for (const app of [selfHosted, createApp()]) {
    const missing = await app.request("/api/extra", undefined, env);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "not found" });
  }
});

it("keeps built-in routes and asset handling when adding routes", async () => {
  const routes = new Hono<{ Bindings: Env }>();
  routes.get("/api/health", (c) => c.text("overridden"));
  const app = createApp({ additionalRoutes: routes });
  const health = await app.request("/api/health", undefined, env);
  expect(await health.text()).toBe("ok");
  const asset = await app.request("/assets/tracker.js", undefined, env);
  expect(asset.status).toBe(200);
  expect(await asset.text()).toContain("test tracker fixture");
});
