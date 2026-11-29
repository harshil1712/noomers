import { beforeAll, describe, test, expect } from "vite-plus/test";
import { env as testEnv } from "cloudflare:test";
import { secretsEqual } from "../worker/lib/secrets";
import { requireAPIKey } from "../worker/api/auth";
import { ApiKeysRepository } from "../worker/api-keys/repository";
import { migrate } from "./helpers";

function requestWith(header?: string) {
  return new Request("http://localhost", {
    headers: header === undefined ? {} : { Authorization: header },
  });
}

describe("secretsEqual", () => {
  test("accepts identical strings", async () => {
    await expect(secretsEqual("secret-value", "secret-value")).resolves.toBe(true);
  });

  test("rejects a different string of the same length", async () => {
    await expect(secretsEqual("secret-value", "secret-valuf")).resolves.toBe(false);
  });

  test("rejects a different-length string", async () => {
    await expect(secretsEqual("secret-value", "secret")).resolves.toBe(false);
  });
});

describe("requireAPIKey", () => {
  let statsKey = "";
  let sitesKey = "";

  beforeAll(async () => {
    await migrate();
    const repository = new ApiKeysRepository(testEnv.DB);
    statsKey = (await repository.create({ name: "stats", scope: "stats", createdBy: "test" })).key;
    sitesKey = (await repository.create({ name: "sites", scope: "sites", createdBy: "test" })).key;
  });

  const env = testEnv as unknown as Env;

  test("accepts a sites key on the sites scope", async () => {
    const result = await requireAPIKey(requestWith(`Bearer ${sitesKey}`), env, "sites");
    expect(result).toBeNull();
  });

  test("accepts a sites key on the stats scope", async () => {
    const result = await requireAPIKey(requestWith(`Bearer ${sitesKey}`), env, "stats");
    expect(result).toBeNull();
  });

  test("accepts a stats key on the stats scope", async () => {
    const result = await requireAPIKey(requestWith(`Bearer ${statsKey}`), env, "stats");
    expect(result).toBeNull();
  });

  test("rejects a stats key on the sites scope", async () => {
    const result = await requireAPIKey(requestWith(`Bearer ${statsKey}`), env, "sites");
    expect(result?.status).toBe(401);
  });

  test("rejects a revoked key", async () => {
    const repository = new ApiKeysRepository(testEnv.DB);
    const { key, apiKey } = await repository.create({
      name: "revoked",
      scope: "stats",
      createdBy: "test",
    });
    await repository.revoke(apiKey.id);
    const result = await requireAPIKey(requestWith(`Bearer ${key}`), env, "stats");
    expect(result?.status).toBe(401);
  });

  test("rejects an nmr_ key with a wrong tail", async () => {
    const wrong = `${sitesKey.slice(0, -1)}${sitesKey.endsWith("a") ? "b" : "a"}`;
    const result = await requireAPIKey(requestWith(`Bearer ${wrong}`), env, "sites");
    expect(result?.status).toBe(401);
  });

  test("rejects a token of a different length", async () => {
    const result = await requireAPIKey(requestWith("Bearer short"), env, "sites");
    expect(result?.status).toBe(401);
  });

  test("rejects a missing Authorization header", async () => {
    const result = await requireAPIKey(requestWith(), env, "sites");
    expect(result?.status).toBe(401);
  });

  test("rejects a malformed Authorization header", async () => {
    expect((await requireAPIKey(requestWith(`Basic ${sitesKey}`), env, "sites"))?.status).toBe(401);
    expect((await requireAPIKey(requestWith(`Bearer${sitesKey}`), env, "sites"))?.status).toBe(401);
  });

  test("rejects an unknown nmr_ key", async () => {
    const result = await requireAPIKey(requestWith("Bearer nmr_unknown"), env, "stats");
    expect(result?.status).toBe(401);
  });
});
