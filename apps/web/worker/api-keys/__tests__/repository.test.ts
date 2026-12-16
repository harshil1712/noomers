/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { beforeAll, describe, expect, test } from "vite-plus/test";
import { migrate, seedUser } from "../../../tests/helpers";
import { ApiKeysRepository, generateApiKey, hashApiKey } from "../repository";

// `env` is typed as Cloudflare.Env (empty); the real bindings live on Env.
const db = () => (env as Env).DB;
const repository = () => new ApiKeysRepository(db());

describe("ApiKeysRepository", () => {
  beforeAll(migrate);

  test("create returns a nmr_ key, prefix and never stores plaintext", async () => {
    const { key, apiKey } = await repository().create(
      { name: "CI", scope: "stats", createdBy: await seedUser() },
      1_000,
    );
    expect(key).toMatch(/^nmr_[A-Za-z0-9_-]{43}$/);
    expect(apiKey.prefix).toBe(key.slice(0, 12));
    expect(apiKey.created_at).toBe(1_000);
    expect(apiKey.last_used_at).toBeNull();
    expect(apiKey.revoked_at).toBeNull();

    const row = await db()
      .prepare("SELECT * FROM api_keys WHERE id = ?")
      .bind(apiKey.id)
      .first<{ key_hash: string; name: string; prefix: string; created_by: string }>();
    expect(row?.key_hash).toBe(await hashApiKey(key));
    expect(JSON.stringify(row)).not.toContain(key);
  });

  test("list is newest-first, owner-scoped, and includes revoked keys", async () => {
    const repo = repository();
    const ownerId = await seedUser();
    const otherOwner = await seedUser();
    const first = await repo.create({ name: "old", scope: "stats", createdBy: ownerId }, 100);
    const second = await repo.create({ name: "new", scope: "sites", createdBy: ownerId }, 200);
    const foreign = await repo.create(
      { name: "foreign", scope: "sites", createdBy: otherOwner },
      300,
    );
    await repo.revoke(first.apiKey.id, ownerId, 400);

    const list = await repo.list(ownerId);
    expect(list.map((k) => k.id)).toEqual([second.apiKey.id, first.apiKey.id]);
    expect(list.some((k) => k.id === foreign.apiKey.id)).toBe(false);
    expect(list.find((k) => k.id === first.apiKey.id)?.revoked_at).toBe(400);
  });

  test("revoke is idempotent, owner-scoped, and returns false for unknown or foreign ids", async () => {
    const repo = repository();
    const ownerId = await seedUser();
    const otherOwner = await seedUser();
    const { apiKey } = await repo.create({
      name: "x",
      scope: "stats",
      createdBy: ownerId,
    });

    expect(await repo.revoke(apiKey.id, otherOwner, 500)).toBe(false);
    expect(await repo.revoke(apiKey.id, ownerId, 1_000)).toBe(true);
    expect(await repo.revoke(apiKey.id, ownerId, 2_000)).toBe(true);
    const kept = (await repo.list(ownerId)).find((k) => k.id === apiKey.id);
    expect(kept?.revoked_at).toBe(1_000);

    expect(await repo.revoke(crypto.randomUUID(), ownerId)).toBe(false);
  });

  test("findActiveByHash returns ownership for a verified ordinary creator", async () => {
    const repo = repository();
    const ownerId = await seedUser();
    const { key, apiKey } = await repo.create({ name: "x", scope: "stats", createdBy: ownerId });
    const hash = await hashApiKey(key);
    expect(await repo.findActiveByHash(hash)).toMatchObject({
      id: apiKey.id,
      scope: "stats",
      ownerId,
    });
    await repo.revoke(apiKey.id, ownerId);
    expect(await repo.findActiveByHash(hash)).toBeNull();
    expect(await repo.findActiveByHash("0".repeat(64))).toBeNull();
  });

  test.each([
    ["missing user", undefined],
    ["unverified user", { emailVerified: false }],
    ["banned user", { banned: true }],
    ["user with a future ban", { banned: true, banExpires: new Date(Date.now() + 60_000) }],
  ])("findActiveByHash rejects a key whose creator is %s", async (_label, userOpts) => {
    const repo = repository();
    const createdBy = userOpts === undefined ? crypto.randomUUID() : await seedUser(userOpts);
    const { key } = await repo.create({ name: "x", scope: "stats", createdBy });
    expect(await repo.findActiveByHash(await hashApiKey(key))).toBeNull();
  });

  test("findActiveByHash accepts an expired ban without clearing it", async () => {
    const repo = repository();
    const ownerId = await seedUser({ banned: true, banExpires: new Date(Date.now() - 1_000) });
    const { key, apiKey } = await repo.create({ name: "x", scope: "stats", createdBy: ownerId });
    expect(await repo.findActiveByHash(await hashApiKey(key))).toMatchObject({
      id: apiKey.id,
      ownerId,
    });
    const row = await db()
      .prepare("SELECT banned, ban_expires FROM user WHERE id = ?")
      .bind(ownerId)
      .first<{ banned: number; ban_expires: number | null }>();
    expect(row?.banned).toBe(1);
    expect(row?.ban_expires).toEqual(expect.any(Number));
  });

  test("findActiveByHash accepts a null banned flag as unbanned", async () => {
    const repo = repository();
    const ownerId = await seedUser({ banned: null });
    const { key, apiKey } = await repo.create({ name: "x", scope: "stats", createdBy: ownerId });
    expect(await repo.findActiveByHash(await hashApiKey(key))).toMatchObject({
      id: apiKey.id,
      ownerId,
    });
  });

  test("touch updates last_used_at at most once per minute", async () => {
    const repo = repository();
    const { apiKey } = await repo.create({
      name: "x",
      scope: "sites",
      createdBy: await seedUser(),
    });
    const lastUsed = async () =>
      (
        await db()
          .prepare("SELECT last_used_at FROM api_keys WHERE id = ?")
          .bind(apiKey.id)
          .first<{ last_used_at: number | null }>()
      )?.last_used_at;

    await repo.touch(apiKey.id, 10_000);
    expect(await lastUsed()).toBe(10_000);
    await repo.touch(apiKey.id, 10_000 + 30_000);
    expect(await lastUsed()).toBe(10_000);
    await repo.touch(apiKey.id, 10_000 + 60_001);
    expect(await lastUsed()).toBe(70_001);
  });

  test("generateApiKey produces unique keys", () => {
    expect(generateApiKey()).not.toBe(generateApiKey());
  });
});
