/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, test } from "vite-plus/test";
import {
  migrate,
  PASSWORD,
  seedApiKey,
  seedSite,
  signIn,
  signUp,
  userIdForEmail,
  verifyLatest,
} from "./helpers";
import { SitesRepository } from "../worker/sites/repository";

const ORIGIN = "http://localhost:8787";

async function userRow(email: string) {
  return env.DB.prepare("SELECT id FROM user WHERE email = ?").bind(email).first<{
    id: string;
  }>();
}

async function verifiedUser(email: string, opts: { legacyAdmin?: boolean } = {}) {
  await signUp(email);
  const verification = await verifyLatest(email);
  const row = await userRow(email);
  expect(row).toBeTruthy();
  if (opts.legacyAdmin) {
    await env.DB.prepare("UPDATE user SET role = 'admin' WHERE id = ?").bind(row!.id).run();
  }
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
    const target = await verifiedUser(email);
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

  test("legacy admin endpoints are absent and leave the target and foreign data intact", async () => {
    const legacyAdmin = await verifiedUser(`legacy-admin-${crypto.randomUUID()}@t.dev`, {
      legacyAdmin: true,
    });
    const email = `target-${crypto.randomUUID()}@t.dev`;
    const target = await verifiedUser(email);
    const domain = `target-${crypto.randomUUID().slice(0, 8)}.dev`;
    const key = await expectOwnedSiteAndValidKey(target.id, domain);

    const post = (path: string, body: unknown) =>
      SELF.fetch(`https://x/api/auth/admin/${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: legacyAdmin.cookie,
          origin: ORIGIN,
        },
        body: JSON.stringify(body),
      });
    const responses = [
      await post("remove-user", { userId: target.id }),
      await post("set-role", { userId: target.id, role: "admin" }),
      await post("impersonate-user", { userId: target.id }),
      await SELF.fetch("https://x/api/auth/admin/list-users", {
        headers: { cookie: legacyAdmin.cookie },
      }),
    ];
    for (const response of responses) {
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain(email);
    }

    expect(await userRow(email)).toMatchObject({ id: target.id });
    expect(
      (
        await env.DB.prepare("SELECT owner_id FROM sites WHERE domain = ?")
          .bind(domain)
          .first<{ owner_id: string | null }>()
      )?.owner_id,
    ).toBe(target.id);
    const stillValid = await SELF.fetch("https://worker.test/api/v1/sites", {
      headers: { Authorization: `Bearer ${key}` },
    });
    expect(stillValid.status).toBe(200);
  });

  test("a legacy impersonated session does not grant dashboard access", async () => {
    const email = `impersonated-${crypto.randomUUID()}@t.dev`;
    await signUp(email);
    await verifyLatest(email);
    const userId = await userIdForEmail(email);
    const signedIn = await signIn(email);
    expect(signedIn.status).toBe(200);
    const cookie = signedIn.headers.get("set-cookie") ?? "";

    await env.DB.prepare("UPDATE session SET impersonated_by = ? WHERE user_id = ?")
      .bind(`legacy-admin-${crypto.randomUUID()}`, userId)
      .run();
    const dashboard = await SELF.fetch("https://worker.test/api/dashboard/sites", {
      headers: { cookie },
    });
    expect(dashboard.status).toBe(401);
  });
});
