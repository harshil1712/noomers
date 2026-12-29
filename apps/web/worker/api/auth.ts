import { ApiKeysRepository, hashApiKey, type ApiKeyScope } from "../api-keys/repository";

function invalidKey() {
  return Response.json({ error: "Invalid API key" }, { status: 401 });
}

/** Per-owner throttle shared by API-key and OAuth /mcp calls. */
export async function checkApiRateLimit(env: Env, ownerId: string): Promise<Response | null> {
  const { success } = await env.RATE_LIMITER.limit({ key: `api:${ownerId}` });
  if (success) return null;
  return Response.json(
    { error: "Rate limit exceeded. Try again in a minute." },
    { status: 429, headers: { "Retry-After": "60" } },
  );
}

/**
 * Bearer-token gate for the Plausible-compatible APIs.
 *
 * `scope "stats"` (Read-only in the UI) gates reads across /api/v1; `scope
 * "sites"` (Full access) gates writes too. A dashboard-managed `nmr_` key with
 * scope "sites" also satisfies "stats". Keys are created in Settings → Integrations.
 */
export async function requireAPIKey(
  request: Request,
  env: Env,
  scope: ApiKeyScope,
): Promise<Response | { ownerId: string; scope: ApiKeyScope }> {
  const authorization = request.headers.get("Authorization") ?? "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!token || !token.startsWith("nmr_")) return invalidKey();

  const repository = new ApiKeysRepository(env.DB);
  const row = await repository.findActiveByHash(await hashApiKey(token));
  if (!row) return invalidKey();

  if (row.scope !== "sites" && row.scope !== scope) {
    return Response.json(
      {
        error: "This API key is read-only. Use a full-access key from Settings → Integrations.",
      },
      { status: 401 },
    );
  }

  const limited = await checkApiRateLimit(env, row.ownerId);
  if (limited) return limited;

  await repository.touch(row.id);
  return { ownerId: row.ownerId, scope: row.scope };
}
