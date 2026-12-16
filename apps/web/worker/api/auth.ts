import { ApiKeysRepository, hashApiKey, type ApiKeyScope } from "../api-keys/repository";

function invalidKey() {
  return Response.json({ error: "Invalid API key" }, { status: 401 });
}

/**
 * Bearer-token gate for the Plausible-compatible APIs.
 *
 * `scope "stats"` (Read-only in the UI) gates /api/v1/query; `scope "sites"`
 * (Full access) gates /api/v1/*. A dashboard-managed `nmr_` key with scope
 * "sites" also satisfies "stats". Keys are created in Settings → API keys.
 */
export async function requireAPIKey(
  request: Request,
  env: Env,
  scope: ApiKeyScope,
): Promise<Response | { ownerId: string; scope: ApiKeyScope }> {
  const authorization = request.headers.get("Authorization") ?? "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!token) return invalidKey();

  if (token.startsWith("nmr_")) {
    const repository = new ApiKeysRepository(env.DB);
    const row = await repository.findActiveByHash(await hashApiKey(token));
    if (row && (row.scope === "sites" || row.scope === scope)) {
      await repository.touch(row.id);
      return { ownerId: row.ownerId, scope: row.scope };
    }
  }

  return invalidKey();
}
