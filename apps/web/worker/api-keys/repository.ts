import { and, desc, eq, isNull, lte, or } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { apiKeys } from "../../schema/api-keys";
import { user } from "../../src/auth-schema";

export type ApiKeyScope = "stats" | "sites";

/** Public JSON shape — never exposes key_hash or created_by internals. */
export interface ApiKeyRecord {
  id: string;
  name: string;
  scope: ApiKeyScope;
  prefix: string;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

/** `nmr_` + 32 random bytes, base64url without padding (43 chars). */
function generateApiKey(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const base64 = btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
  return `nmr_${base64}`;
}

/** SHA-256 lowercase hex — the only form of the key that is stored. */
export async function hashApiKey(key: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Verified, unsuspended user predicate — shared by API-key and OAuth grant lookups. */
export function activeUserCondition(now = new Date()) {
  return and(
    eq(user.emailVerified, true),
    or(isNull(user.banned), eq(user.banned, false), lte(user.banExpires, now)),
  );
}

/** Whether a user exists and is verified and unsuspended. */
export async function isActiveUser(database: D1Database, userId: string): Promise<boolean> {
  const db = drizzle(database);
  const row = await db
    .select({ id: user.id })
    .from(user)
    .where(and(eq(user.id, userId), activeUserCondition()))
    .get();
  return row !== undefined;
}

export class ApiKeysRepository {
  private db;

  constructor(database: D1Database) {
    this.db = drizzle(database);
  }

  async create(
    input: { name: string; scope: ApiKeyScope; createdBy: string },
    now = Date.now(),
  ): Promise<{ key: string; apiKey: ApiKeyRecord }> {
    const key = generateApiKey();
    const row = {
      id: crypto.randomUUID(),
      name: input.name,
      scope: input.scope,
      keyHash: await hashApiKey(key),
      prefix: key.slice(0, 12),
      createdBy: input.createdBy,
      createdAt: now,
      lastUsedAt: null,
      revokedAt: null,
    };
    await this.db.insert(apiKeys).values(row);
    return { key, apiKey: toRecord(row) };
  }

  async list(ownerId: string): Promise<ApiKeyRecord[]> {
    const rows = await this.db
      .select()
      .from(apiKeys)
      .where(eq(apiKeys.createdBy, ownerId))
      .orderBy(desc(apiKeys.createdAt));
    return rows.map(toRecord);
  }

  /** Idempotent: already-revoked keys keep their original revoked_at. */
  async revoke(id: string, ownerId: string, now = Date.now()): Promise<boolean> {
    const existing = await this.db
      .select({ id: apiKeys.id })
      .from(apiKeys)
      .where(and(eq(apiKeys.id, id), eq(apiKeys.createdBy, ownerId)))
      .get();
    if (!existing) return false;
    await this.db
      .update(apiKeys)
      .set({ revokedAt: now })
      .where(and(eq(apiKeys.id, id), eq(apiKeys.createdBy, ownerId), isNull(apiKeys.revokedAt)));
    return true;
  }

  async findActiveByHash(
    hash: string,
  ): Promise<{ id: string; scope: ApiKeyScope; ownerId: string } | null> {
    return (
      (await this.db
        .select({ id: apiKeys.id, scope: apiKeys.scope, ownerId: apiKeys.createdBy })
        .from(apiKeys)
        .innerJoin(user, eq(apiKeys.createdBy, user.id))
        .where(and(eq(apiKeys.keyHash, hash), isNull(apiKeys.revokedAt), activeUserCondition()))
        .get()) ?? null
    );
  }

  /** Updates last_used_at at most once per minute. */
  async touch(id: string, now = Date.now()): Promise<void> {
    await this.db
      .update(apiKeys)
      .set({ lastUsedAt: now })
      .where(
        and(
          eq(apiKeys.id, id),
          or(isNull(apiKeys.lastUsedAt), lte(apiKeys.lastUsedAt, now - 60_000)),
        ),
      );
  }
}

function toRecord(row: typeof apiKeys.$inferSelect): ApiKeyRecord {
  return {
    id: row.id,
    name: row.name,
    scope: row.scope,
    prefix: row.prefix,
    created_at: row.createdAt,
    last_used_at: row.lastUsedAt,
    revoked_at: row.revokedAt,
  };
}
