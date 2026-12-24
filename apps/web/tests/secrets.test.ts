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

  test.each([
    ["sites", "sites"],
    ["sites", "stats"],
    ["stats", "stats"],
  ] as const)("accepts a %s key on the %s scope", async (keyScope, scope) => {
    const key = keyScope === "sites" ? sitesKey : statsKey;
    const result = await requireAPIKey(requestWith(`Bearer ${key}`), env, scope);
    expect(result).toMatchObject({ scope: keyScope, ownerId });
  });

  test("a stats key on the sites scope gets the read-only error", async () => {
    const result = await requireAPIKey(requestWith(`Bearer ${statsKey}`), env, "sites");
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(401);
    await expect((result as Response).json()).resolves.toEqual({
      error: "This API key is read-only. Use a full-access key from Settings → API keys.",
    });
  });

  test.each([
    ["a token of a different length", () => "Bearer short", "sites"],
    ["a missing Authorization header", () => undefined, "sites"],
    ["a Basic Authorization header", () => `Basic ${sitesKey}`, "sites"],
    ["a header missing the space", () => `Bearer${sitesKey}`, "sites"],
    ["an unknown nmr_ key", () => "Bearer nmr_unknown", "stats"],
  ] as const)("rejects %s", async (_name, header, scope) => {
    const result = await requireAPIKey(requestWith(header()), env, scope);
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(401);
    await expect((result as Response).json()).resolves.toEqual({ error: "Invalid API key" });
  });
});
