/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import {
  migrate,
  PASSWORD,
  seedApiKey,
  seedSite,
  seedUser,
  signIn,
  signUp,
  userIdForEmail,
  verifyLatest,
} from "./helpers";
import { createAuth } from "../worker/auth";

const DASH = "https://worker.test/api/dashboard/sites";
const CONFIG = "https://x/api/public-config";
const ORIGIN = "http://localhost:8787";

function cookieOf(res: Response) {
  return res.headers.get("set-cookie") ?? "";
}

async function clearAccessState() {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM api_keys"),
    env.DB.prepare("DELETE FROM sites"),
    env.DB.prepare("DELETE FROM verification"),
    env.DB.prepare("DELETE FROM session"),
    env.DB.prepare("DELETE FROM account"),
    env.DB.prepare("DELETE FROM user"),
  ]);
}

async function withSignupDisabled<T>(value: string, run: () => Promise<T>): Promise<T> {
  const saved = env.SIGNUP_DISABLED;
  env.SIGNUP_DISABLED = value;
  try {
    return await run();
  } finally {
    env.SIGNUP_DISABLED = saved;
  }
}

async function signupEnabled() {
  const config = await SELF.fetch(CONFIG);
  return (await config.json<{ signupEnabled: boolean }>()).signupEnabled;
}

async function expectSignupProbe(open: boolean) {
  const email = `probe-${crypto.randomUUID()}@t.dev`;
  const response = await signUp(email);
  const row = await env.DB.prepare("SELECT 1 AS x FROM user WHERE email = ?").bind(email).first();
  if (open) {
    expect(response.status).toBe(200);
    expect(row).toBeTruthy();
  } else {
    expect(response.status).not.toBe(200);
    expect(row).toBeNull();
  }
}

async function expectGate(setup: () => Promise<unknown>, open: boolean) {
  await clearAccessState();
  await setup();
  expect(await signupEnabled()).toBe(open);
  await expectSignupProbe(open);
}

function signInWithPassword(email: string, password: string) {
  return SELF.fetch("https://x/api/auth/sign-in/email", {
    method: "POST",
    headers: { "content-type": "application/json", "x-captcha-response": "test-token" },
    body: JSON.stringify({ email, password }),
  });
}

async function resetTokenFor(email: string) {
  const row = await env.DB.prepare(
    "SELECT text FROM sent_email WHERE to_addr = ? AND subject LIKE 'Reset%' ORDER BY rowid DESC LIMIT 1",
  )
    .bind(email)
    .first<{ text: string }>();
  const url = row?.text.match(/https?:\/\/\S+/)?.[0];
  expect(url).toBeTruthy();
  const token = new URL(url!).pathname.split("/reset-password/")[1];
  expect(token).toBeTruthy();
  return decodeURIComponent(token);
}

async function createSessionFor(userId: string) {
  const auth = createAuth(env);
  const context = await auth.$context;
  return context.internalAdapter.createSession(userId);
}

describe("signup access gate", () => {
  beforeAll(migrate);

  it("unset with no verified users, sites or keys is open", async () => {
    await withSignupDisabled("", async () => {
      await expectGate(async () => {}, true);
    });
  });

  it("unset stays open for pending registrations, which do not close the gate", async () => {
    await withSignupDisabled("", async () => {
      await clearAccessState();
      const pending = `pending-${crypto.randomUUID()}@t.dev`;
      expect((await signUp(pending)).status).toBe(200);
      expect(await signupEnabled()).toBe(true);
      await expectSignupProbe(true);
    });
  });

  it("unset closes for any verified user, including a banned verified user", async () => {
    await withSignupDisabled("", async () => {
      for (const banned of [false, true]) {
        await expectGate(async () => {
          await seedUser({ banned });
        }, false);
      }
    });
  });

  it("unset closes when only a site exists", async () => {
    await withSignupDisabled("", async () => {
      await expectGate(async () => {
        await seedSite(`gate-${crypto.randomUUID().slice(0, 8)}.dev`);
      }, false);
    });
  });

  it("unset closes when only an API key exists", async () => {
    await withSignupDisabled("", async () => {
      await expectGate(async () => {
        await seedApiKey("sites", crypto.randomUUID());
      }, false);
    });
  });

  it("SIGNUP_DISABLED=true is closed even on an empty install", async () => {
    await withSignupDisabled("true", async () => {
      await expectGate(async () => {}, false);
    });
  });

  it("SIGNUP_DISABLED=false is open even with verified users, sites and keys", async () => {
    await withSignupDisabled("false", async () => {
      await expectGate(async () => {
        const ownerId = await seedUser();
        await seedSite(`open-${crypto.randomUUID().slice(0, 8)}.dev`, { ownerId });
        await seedApiKey("sites", ownerId);
      }, true);
    });
  });

  it("a pending registration can verify after the gate closes", async () => {
    await withSignupDisabled("", async () => {
      await clearAccessState();
      const email = `finish-${crypto.randomUUID()}@t.dev`;
      expect((await signUp(email)).status).toBe(200);
      await seedUser();
      expect(await signupEnabled()).toBe(false);

      const verified = await verifyLatest(email);
      expect(verified.status).toBeLessThan(400);
      const row = await env.DB.prepare(
        "SELECT email_verified AS verified, role FROM user WHERE email = ?",
      )
        .bind(email)
        .first<{ verified: number; role: string | null }>();
      expect(row).toMatchObject({ verified: 1, role: null });
    });
  });

  it("applies the signup gate to Google account creation", async () => {
    await clearAccessState();
    const register = async () => {
      const { internalAdapter } = await createAuth(env).$context;
      return internalAdapter.createOAuthUser(
        { name: "T", email: `oauth-${crypto.randomUUID()}@t.dev`, emailVerified: true },
        { providerId: "google", accountId: crypto.randomUUID() },
      );
    };
    await withSignupDisabled("true", async () => {
      await expect(register()).rejects.toThrow("Failed to create user");
    });
    await withSignupDisabled("", async () => {
      expect((await register()).user.emailVerified).toBe(true);
      await expect(register()).rejects.toThrow("Failed to create user");
    });
    await withSignupDisabled("false", async () => {
      expect((await register()).account.providerId).toBe("google");
    });
  });

  it("two parallel registrants on an empty default installation verify as ordinary users", async () => {
    await withSignupDisabled("", async () => {
      await clearAccessState();
      const first = `parallel-a-${crypto.randomUUID()}@t.dev`;
      const second = `parallel-b-${crypto.randomUUID()}@t.dev`;
      const [firstSignup, secondSignup] = await Promise.all([signUp(first), signUp(second)]);
      expect(firstSignup.status).toBe(200);
      expect(secondSignup.status).toBe(200);
      const [firstVerify, secondVerify] = await Promise.all([
        verifyLatest(first),
        verifyLatest(second),
      ]);
      expect(firstVerify.status).toBeLessThan(400);
      expect(secondVerify.status).toBeLessThan(400);

      const rows = await env.DB.prepare(
        "SELECT email, email_verified AS verified, role FROM user WHERE email IN (?, ?) ORDER BY email",
      )
        .bind(first, second)
        .all<{ email: string; verified: number; role: string | null }>();
      expect(rows.results).toHaveLength(2);
      for (const row of rows.results) expect(row).toMatchObject({ verified: 1, role: null });

      for (const response of [firstVerify, secondVerify]) {
        const dashboard = await SELF.fetch(DASH, { headers: { cookie: cookieOf(response) } });
        expect(dashboard.status).toBe(200);
      }
    });
  });

  it("verification, sign-in and password reset still work after explicit closure", async () => {
    await clearAccessState();
    const email = `closed-flow-${crypto.randomUUID()}@t.dev`;
    await withSignupDisabled("false", async () => {
      expect((await signUp(email)).status).toBe(200);
    });

    await withSignupDisabled("true", async () => {
      const verified = await verifyLatest(email);
      expect(verified.status).toBeLessThan(400);
      const initialSignIn = await signIn(email);
      expect(initialSignIn.status).toBe(200);

      const requested = await SELF.fetch("https://x/api/auth/request-password-reset", {
        method: "POST",
        headers: { "content-type": "application/json", "x-captcha-response": "test-token" },
        body: JSON.stringify({ email }),
      });
      expect(requested.status).toBe(200);
      const token = await resetTokenFor(email);
      const newPassword = `replacement-${crypto.randomUUID()}`;
      const reset = await SELF.fetch("https://x/api/auth/reset-password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token, newPassword }),
      });
      expect(reset.status).toBe(200);
      expect((await signInWithPassword(email, newPassword)).status).toBe(200);
    });
  });
});

describe("session creation and live access enforcement", () => {
  beforeAll(migrate);

  it("rejects session creation for a missing user", async () => {
    await expect(createSessionFor(`missing-${crypto.randomUUID()}`)).rejects.toThrow(
      "This account has been suspended.",
    );
  });

  it("rejects session creation for indefinite and future bans without writes", async () => {
    for (const banExpires of [null, new Date(Date.now() + 60_000)]) {
      const userId = await seedUser({ banned: true, banExpires });
      await expect(createSessionFor(userId)).rejects.toThrow("This account has been suspended.");
    }
  });

  it("allows session creation for an expired ban without clearing it", async () => {
    const banExpires = new Date(Date.now() - 1_000);
    const userId = await seedUser({ banned: true, banExpires });
    const session = await createSessionFor(userId);
    expect(session.token).toBeTruthy();
    const row = await env.DB.prepare("SELECT banned, ban_expires FROM user WHERE id = ?")
      .bind(userId)
      .first<{ banned: number; ban_expires: number | null }>();
    expect(row).toMatchObject({ banned: 1, ban_expires: banExpires.getTime() });
  });

  it("unverified password sign-in fails and creates no session", async () => {
    const email = `unverified-${crypto.randomUUID()}@t.dev`;
    expect((await signUp(email)).status).toBe(200);
    const denied = await signIn(email);
    expect(denied.status).toBeGreaterThanOrEqual(400);
    const userId = await userIdForEmail(email);
    const sessions = await env.DB.prepare("SELECT COUNT(*) AS n FROM session WHERE user_id = ?")
      .bind(userId)
      .first<{ n: number }>();
    expect(sessions?.n).toBe(0);
  });

  it("live dashboard and realtime enforce unverified, active, future and expired bans", async () => {
    for (const state of ["unverified", "banned", "future-ban", "expired-ban"] as const) {
      const email = `${state}-${crypto.randomUUID()}@t.dev`;
      await signUp(email);
      const verified = await verifyLatest(email);
      const cookie = cookieOf(verified);
      const userId = await userIdForEmail(email);
      const domain = `${state}-${crypto.randomUUID().slice(0, 8)}.dev`;
      await seedSite(domain, { ownerId: userId });

      if (state === "unverified") {
        await env.DB.prepare("UPDATE user SET email_verified = 0 WHERE id = ?").bind(userId).run();
      } else if (state === "banned") {
        await env.DB.prepare("UPDATE user SET banned = 1, ban_expires = NULL WHERE id = ?")
          .bind(userId)
          .run();
      } else {
        const offset = state === "future-ban" ? 60_000 : -60_000;
        await env.DB.prepare("UPDATE user SET banned = 1, ban_expires = ? WHERE id = ?")
          .bind(Date.now() + offset, userId)
          .run();
      }

      if (state !== "unverified") {
        const login = await signIn(email);
        if (state === "expired-ban") {
          expect(login.status).toBe(200);
        } else {
          expect(login.status).toBe(403);
          expect(await login.json()).toMatchObject({ code: "BANNED_USER" });
          expect(login.headers.get("set-cookie")).toBeNull();
        }
      }
      const dashboard = await SELF.fetch(DASH, { headers: { cookie } });
      const realtime = await SELF.fetch(`https://worker.test/realtime/${domain}`, {
        headers: { cookie, Upgrade: "websocket", Origin: "https://worker.test" },
      });
      if (state === "expired-ban") {
        expect(dashboard.status).toBe(200);
        expect(realtime.status).toBe(101);
        realtime.webSocket?.accept();
        realtime.webSocket?.close();
      } else {
        expect(dashboard.status, `${state} dashboard`).toBe(403);
        expect(realtime.status, `${state} realtime`).toBe(403);
      }
    }
  });

  it("API keys work for verified ordinary and expired-ban users but not missing, unverified or suspended users", async () => {
    const cases = [
      { label: "ordinary", opts: {}, status: 200 },
      {
        label: "expired ban",
        opts: { banned: true, banExpires: new Date(Date.now() - 1_000) },
        status: 200,
      },
      { label: "missing", opts: undefined, status: 401 },
      { label: "unverified", opts: { emailVerified: false }, status: 401 },
      { label: "banned", opts: { banned: true }, status: 401 },
      {
        label: "future ban",
        opts: { banned: true, banExpires: new Date(Date.now() + 60_000) },
        status: 401,
      },
    ] as const;
    for (const testCase of cases) {
      const ownerId =
        testCase.opts === undefined ? crypto.randomUUID() : await seedUser(testCase.opts);
      const key = await seedApiKey("sites", ownerId);
      const response = await SELF.fetch("https://worker.test/api/v1/sites", {
        headers: { Authorization: `Bearer ${key}` },
      });
      expect(response.status, testCase.label).toBe(testCase.status);
    }
  });
});

describe("legacy role and suspension fields", () => {
  beforeAll(migrate);

  it("signup and profile requests cannot set role or ban fields", async () => {
    const email = `fields-${crypto.randomUUID()}@t.dev`;
    const fields = {
      role: "admin",
      banReason: "self-appointed",
      banExpires: new Date(Date.now() + 60_000).toISOString(),
    };
    const register = (field: string, value: string | boolean) =>
      SELF.fetch("https://x/api/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json", "x-captcha-response": "test-token" },
        body: JSON.stringify({ name: "T", email, password: PASSWORD, [field]: value }),
      });
    for (const [field, value] of Object.entries(fields)) {
      expect((await register(field, value)).status, field).toBe(400);
    }
    expect(
      await env.DB.prepare("SELECT 1 FROM user WHERE email = ?").bind(email).first(),
    ).toBeNull();

    // Better Auth substitutes the server default for banned on signup.
    expect((await register("banned", true)).status).toBe(200);
    expect(
      await env.DB.prepare("SELECT banned FROM user WHERE email = ?").bind(email).first(),
    ).toEqual({ banned: 0 });
    const cookie = cookieOf(await verifyLatest(email));
    for (const [field, value] of Object.entries({ ...fields, banned: true })) {
      const updated = await SELF.fetch("https://x/api/auth/update-user", {
        method: "POST",
        headers: { "content-type": "application/json", cookie, origin: ORIGIN },
        body: JSON.stringify({ name: "Updated", [field]: value }),
      });
      expect(updated.status, field).toBe(400);
    }
    const validUpdate = await SELF.fetch("https://x/api/auth/update-user", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie,
        origin: ORIGIN,
      },
      body: JSON.stringify({ name: "Updated" }),
    });
    expect(validUpdate.status).toBe(200);

    const row = await env.DB.prepare(
      "SELECT name, role, banned, ban_reason AS banReason, ban_expires AS banExpires FROM user WHERE email = ?",
    )
      .bind(email)
      .first<{
        name: string;
        role: string | null;
        banned: number | null;
        banReason: string | null;
        banExpires: number | null;
      }>();
    expect(row).toMatchObject({
      name: "Updated",
      role: null,
      banned: 0,
      banReason: null,
      banExpires: null,
    });
  });

  it("omits legacy role and ban reason from sessions regardless of role", async () => {
    const email = `legacy-${crypto.randomUUID()}@t.dev`;
    await signUp(email);
    const cookie = cookieOf(await verifyLatest(email));
    for (const role of [null, "user", "admin"]) {
      await env.DB.prepare("UPDATE user SET role = ?, ban_reason = 'legacy' WHERE email = ?")
        .bind(role, email)
        .run();
      const session = await SELF.fetch("https://x/api/auth/get-session", {
        headers: { cookie },
      });
      expect(session.status).toBe(200);
      const { user } = await session.json<{ user: { email: string } }>();
      expect(user.email).toBe(email);
      expect(user).not.toHaveProperty("role");
      expect(user).not.toHaveProperty("banReason");
      expect((await SELF.fetch(DASH, { headers: { cookie } })).status).toBe(200);
    }
  });
});
