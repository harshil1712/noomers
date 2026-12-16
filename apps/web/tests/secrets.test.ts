import { beforeAll, describe, test, expect } from "vite-plus/test";
import { env as testEnv } from "cloudflare:test";
import { secretsEqual } from "../worker/lib/secrets";
import { requireAPIKey } from "../worker/api/auth";
import { ApiKeysRepository } from "../worker/api-keys/repository";
import { migrate, seedUser } from "./helpers";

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
  let ownerId = "";

  beforeAll(async () => {
    await migrate();
    const repository = new ApiKeysRepository(testEnv.DB);
    ownerId = await seedUser();
    statsKey = (await repository.create({ name: "stats", scope: "stats", createdBy: ownerId })).key;
    sitesKey = (await repository.create({ name: "sites", scope: "sites", createdBy: ownerId })).key;
  });

  const env = testEnv as unknown as Env;

  test("accepts a sites key on the sites scope", async () => {
    const result = await requireAPIKey(requestWith(`Bearer ${sitesKey}`), env, "sites");
    expect(result).toMatchObject({ scope: "sites", ownerId });
  });

  test("accepts a sites key on the stats scope", async () => {
    const result = await requireAPIKey(requestWith(`Bearer ${sitesKey}`), env, "stats");
    expect(result).toMatchObject({ scope: "sites", ownerId });
  });

  test("accepts a stats key on the stats scope", async () => {
    const result = await requireAPIKey(requestWith(`Bearer ${statsKey}`), env, "stats");
    expect(result).toMatchObject({ scope: "stats", ownerId });
  });

  test("rejects a stats key on the sites scope", async () => {
    const result = await requireAPIKey(requestWith(`Bearer ${statsKey}`), env, "sites");
    expect(result).toMatchObject({ status: 401 });
  });

  test("rejects a token of a different length", async () => {
    const result = await requireAPIKey(requestWith("Bearer short"), env, "sites");
    expect(result).toMatchObject({ status: 401 });
  });

  test("rejects a missing Authorization header", async () => {
    const result = await requireAPIKey(requestWith(), env, "sites");
    expect(result).toMatchObject({ status: 401 });
  });

  test("rejects a malformed Authorization header", async () => {
    await expect(
      requireAPIKey(requestWith(`Basic ${sitesKey}`), env, "sites"),
    ).resolves.toMatchObject({ status: 401 });
    await expect(
      requireAPIKey(requestWith(`Bearer${sitesKey}`), env, "sites"),
    ).resolves.toMatchObject({ status: 401 });
  });

  test("rejects an unknown nmr_ key", async () => {
    const result = await requireAPIKey(requestWith("Bearer nmr_unknown"), env, "stats");
    expect(result).toMatchObject({ status: 401 });
  });
});
