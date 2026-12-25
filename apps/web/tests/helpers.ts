import { env, SELF, applyD1Migrations } from "cloudflare:test";
import { ApiKeysRepository } from "../worker/api-keys/repository";
import { expect } from "vite-plus/test";

// The hand-maintained migrations (drizzle-kit generate is/was broken — see
// migrations/README.md) are applied exactly as alchemy applies them, proving
// they work unmodified.
let migrated = false;
export async function migrate() {
  if (migrated) return;
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
  await env.DB.exec(
    "CREATE TABLE IF NOT EXISTS sent_email (to_addr text, subject text, text text, html text)",
  );
  migrated = true;
}

export const PASSWORD = "test-password-123";

/** A D1 wrapper that rejects only statements whose SQL contains `match` —
 * every other query (auth included) still reaches the real database. */
export function failingDb(db: D1Database, match: string): D1Database {
  const fail = () => Promise.reject(new Error("d1 exploded"));
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement =>
    ({
      bind: (...values: unknown[]) => wrap(statement.bind(...values)),
      first: fail,
      run: fail,
      all: fail,
      raw: fail,
    }) as D1PreparedStatement;
  return {
    prepare: (sql: string) => (sql.includes(match) ? wrap(db.prepare(sql)) : db.prepare(sql)),
    batch: (statements: D1PreparedStatement[]) => db.batch(statements),
    exec: (sql: string) => db.exec(sql),
    withSession: (bookmark?: D1SessionBookmark | D1SessionConstraint) => db.withSession(bookmark),
    dump: () => db.dump(),
  } as D1Database;
}

export async function signUp(email: string, captchaToken = "test-token") {
  return SELF.fetch("https://x/api/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json", "x-captcha-response": captchaToken },
    body: JSON.stringify({ name: "T", email, password: PASSWORD }),
  });
}

export async function verifyLatest(email: string) {
  // Pull the verification URL out of the email the sink captured.
  const row = await env.DB.prepare(
    "SELECT text FROM sent_email WHERE to_addr = ? ORDER BY rowid DESC LIMIT 1",
  )
    .bind(email)
    .first<{ text: string }>();
  const url = row?.text.match(/https?:\/\/\S+/)?.[0];
  expect(url).toBeTruthy();
  // redirect:manual — the session cookie lives on the 302, not the target.
  return SELF.fetch(url!, { redirect: "manual" });
}

export async function signIn(email: string) {
  return SELF.fetch("https://x/api/auth/sign-in/email", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-captcha-response": "test-token",
    },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
}

/** Sign up (or sign in if the user exists), verify, and return the session
 * cookie header value. */
export async function verifiedSessionCookie(email: string) {
  // Sign-in on an unknown email throws APIError inside the worker, which
  // surfaces to Vitest as an unhandled error — check D1 first instead.
  const exists = await env.DB.prepare("SELECT 1 FROM user WHERE email = ?").bind(email).first();
  if (exists) {
    const signedIn = await signIn(email);
    if (signedIn.ok) {
      return signedIn.headers.get("set-cookie") ?? "";
    }
  }
  await signUp(email);
  const v = await verifyLatest(email);
  return v.headers.get("set-cookie") ?? "";
}

export async function userIdForEmail(email: string): Promise<string> {
  const row = await env.DB.prepare("SELECT id FROM user WHERE email = ?")
    .bind(email)
    .first<{ id: string }>();
  expect(row?.id).toBeTruthy();
  return row!.id;
}

// --- noomers analytics seeds ------------------------------------------------

/** Insert a Better Auth user directly — API-key fixtures need a real creator
 * for the live ownership join, without going through the auth routes. */
export async function seedUser(
  opts: {
    id?: string;
    email?: string;
    role?: string | null;
    emailVerified?: boolean;
    banned?: boolean | null;
    banExpires?: Date | null;
  } = {},
) {
  const id = opts.id ?? crypto.randomUUID();
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO user (id, name, email, email_verified, created_at, updated_at, role, banned, ban_expires)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      "T",
      opts.email ?? `${id}@t.dev`,
      opts.emailVerified === false ? 0 : 1,
      now,
      now,
      opts.role ?? null,
      opts.banned === undefined ? 0 : opts.banned === null ? null : opts.banned ? 1 : 0,
      opts.banExpires?.getTime() ?? null,
    )
    .run();
  return id;
}

/** Insert a sites row directly — the v1 route tests seed the registry rather
 * than going through the API under test. */
export async function seedSite(
  domain: string,
  opts: { timezone?: string; trackerConfig?: object; siteKey?: string; ownerId?: string } = {},
) {
  const siteKey = opts.siteKey ?? crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO sites (domain, site_key, tracker_id, timezone, tracker_script_configuration, owner_id)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      domain,
      siteKey,
      crypto.randomUUID(),
      opts.timezone ?? "Etc/UTC",
      JSON.stringify(opts.trackerConfig ?? {}),
      opts.ownerId ?? null,
    )
    .run();
  return siteKey;
}

/** goals/custom_properties are keyed by the site's opaque storage key; these
 * helpers take the public domain and translate it. */
async function siteKeyForDomain(domain: string): Promise<string> {
  // Reject ambiguity: shared domains in tracker_id mode have several keys.
  const row = await env.DB.prepare(
    "SELECT MIN(site_key) AS site_key FROM sites WHERE domain = ? HAVING COUNT(*) = 1",
  )
    .bind(domain)
    .first<{ site_key: string }>();
  expect(row?.site_key, `site ${domain} must exist and be unambiguous`).toBeTruthy();
  return row!.site_key;
}

export async function seedGoal(
  siteId: string,
  goal: {
    id?: string;
    name: string;
    type: "event" | "pageview";
    value: string;
    customProps?: object;
  },
) {
  const id = goal.id ?? crypto.randomUUID();
  const siteKey = await siteKeyForDomain(siteId);
  await env.DB.prepare(
    `INSERT INTO goals (id, site_id, name, type, value, custom_props) VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, siteKey, goal.name, goal.type, goal.value, JSON.stringify(goal.customProps ?? {}))
    .run();
  return id;
}

export async function seedCustomProperty(siteId: string, property: string) {
  const siteKey = await siteKeyForDomain(siteId);
  await env.DB.prepare(`INSERT INTO custom_properties (site_id, property) VALUES (?, ?)`)
    .bind(siteKey, property)
    .run();
}

/** Create a dashboard-managed API key directly in D1 — the API route tests
 * authenticate with a real `nmr_` key rather than going through the
 * dashboard POST under test. */
export async function seedApiKey(scope: "stats" | "sites", ownerId?: string) {
  const { key } = await new ApiKeysRepository(env.DB).create({
    name: `test-${scope}`,
    scope,
    createdBy: ownerId ?? (await seedUser()),
  });
  return key;
}
