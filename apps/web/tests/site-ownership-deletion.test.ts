/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, test } from "vite-plus/test";
import {
  migrate,
  PASSWORD,
  seedApiKey,
  seedSite,
  signUp,
  verifiedSessionCookie,
  verifyLatest,
} from "./helpers";
import { SitesRepository } from "../worker/sites/repository";

const ORIGIN = "http://localhost:8787";

async function userRow(email: string) {
  return env.DB.prepare("SELECT id, role FROM user WHERE email = ?").bind(email).first<{
    id: string;
    role: string | null;
  }>();
}

async function verifiedAdmin(email: string) {
  await signUp(email);
  const verification = await verifyLatest(email);
  const row = await userRow(email);
  expect(row).toBeTruthy();
  await env.DB.prepare("UPDATE user SET role = 'admin' WHERE id = ?").bind(row!.id).run();
  return { id: row!.id, cookie: verification.headers.get("set-cookie") ?? "" };
}

async function expectOwnedSiteAndValidKey(ownerId: string, domain: string) {
  await seedSite(domain, { ownerId });
  const key = await seedApiKey("sites", ownerId);
  const before = await SELF.fetch("https://worker.test/api/v1/sites", {
    headers: { Authorization: `Bearer ${key}` },
  });
  expect(before.status).toBe(200);
  return key;
}

async function expectDeletionFallout(email: string, ownerId: string, domain: string, key: string) {
  expect(await userRow(email)).toBeNull();
  const site = await env.DB.prepare("SELECT owner_id FROM sites WHERE domain = ?")
    .bind(domain)
    .first<{ owner_id: string | null }>();
  expect(site?.owner_id).toBeNull();
  await expect(new SitesRepository(env.DB).collectionStatus(domain)).resolves.toMatchObject({
    status: "active",
  });
  const after = await SELF.fetch("https://worker.test/api/v1/sites", {
    headers: { Authorization: `Bearer ${key}` },
  });
  expect(after.status).toBe(401);

  await signUp(email);
  await verifyLatest(email);
  const replacement = await userRow(email);
  expect(replacement?.id).toBeTruthy();
  expect(replacement?.id).not.toBe(ownerId);
  expect(
    (
      await env.DB.prepare("SELECT owner_id FROM sites WHERE domain = ?")
        .bind(domain)
        .first<{ owner_id: string | null }>()
    )?.owner_id,
  ).toBeNull();
  const replacementKey = await SELF.fetch("https://worker.test/api/v1/sites", {
    headers: { Authorization: `Bearer ${key}` },
  });
  expect(replacementKey.status).toBe(401);
}

describe("account deletion preserves sites while invalidating identity-linked keys", () => {
  beforeAll(migrate);

  test("self-service deletion sets owner_id null and same-email signup gets a new identity", async () => {
    const email = `self-${crypto.randomUUID()}@t.dev`;
    const target = await verifiedAdmin(email);
    const domain = `self-${crypto.randomUUID().slice(0, 8)}.dev`;
    const key = await expectOwnedSiteAndValidKey(target.id, domain);

    const deleted = await SELF.fetch("https://x/api/auth/delete-user", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: target.cookie,
        origin: ORIGIN,
      },
      body: JSON.stringify({ password: PASSWORD }),
    });
    expect(deleted.status).toBe(200);

    await expectDeletionFallout(email, target.id, domain, key);
  });

  test("admin removal sets owner_id null and same-email signup gets a new identity", async () => {
    const ownerCookie = await verifiedSessionCookie("owner@example.com");
    const email = `removed-${crypto.randomUUID()}@t.dev`;
    const target = await verifiedAdmin(email);
    const domain = `removed-${crypto.randomUUID().slice(0, 8)}.dev`;
    const key = await expectOwnedSiteAndValidKey(target.id, domain);

    const removed = await SELF.fetch("https://x/api/auth/admin/remove-user", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: ownerCookie,
        origin: ORIGIN,
      },
      body: JSON.stringify({ userId: target.id }),
    });
    expect(removed.status).toBe(200);

    await expectDeletionFallout(email, target.id, domain, key);
  });
});
