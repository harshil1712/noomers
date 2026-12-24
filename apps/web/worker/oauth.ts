import {
  AuthorizationError,
  CimdFetchError,
  OAuthAuthorizationServer,
  OAuthResourceServer,
  type GrantSummary,
  type OAuthHelpers,
  type OAuthResourceHandler,
} from "@cloudflare/workers-oauth-provider";
import { z } from "zod";
import { isActiveUser } from "./api-keys/repository";
import { readJsonBody } from "./lib/json-body";
import type { Ctx } from "./routes/dashboard";

/** Scopes advertised to MCP web assistants. Read-only is the default; the
 * consent page offers `noomers:write` as an explicit opt-in. No
 * `offline_access` — the library issues refresh tokens regardless. */
export const OAUTH_SCOPE_READ = "noomers:read";
export const OAUTH_SCOPE_WRITE = "noomers:write";
export const OAUTH_SCOPES = [OAUTH_SCOPE_READ, OAUTH_SCOPE_WRITE] as const;

export interface OAuthProps {
  userId: string;
}

export function oauthIssuer(env: Env): string {
  return new URL(env.BETTER_AUTH_URL).origin;
}

export function oauthResource(env: Env): string {
  return `${oauthIssuer(env)}/mcp`;
}

export function createAuthorizationServer(env: Env): OAuthAuthorizationServer<Env> {
  return new OAuthAuthorizationServer<Env>({
    issuer: oauthIssuer(env),
    authorizeEndpoint: "/oauth/authorize",
    resources: [oauthResource(env)],
    scopesSupported: [...OAUTH_SCOPES],
    clientIdMetadataDocumentEnabled: true,
  });
}

export function createResourceServer(
  env: Env,
  authServer: OAuthAuthorizationServer<Env>,
  handler: OAuthResourceHandler<Env, OAuthProps>,
): OAuthResourceServer<Env, OAuthProps> {
  return new OAuthResourceServer<Env, OAuthProps>({
    resourceMetadata: {
      resource: oauthResource(env),
      authorization_servers: [oauthIssuer(env)],
      bearer_methods_supported: ["header"],
      resource_name: "noomers MCP",
    },
    requiredScopes: [OAUTH_SCOPE_READ],
    validateToken: (e) => async (resource, token) => {
      const validated = await authServer.validateToken(resource, token, e);
      if (validated === null) return null;
      const ownerId = validated.userId ?? validated.props?.userId;
      // Verified + unsuspended — same bar API keys are held to. `null` makes
      // the host answer 401 invalid_token with the Bearer challenge.
      if (!ownerId || !(await isActiveUser(e.DB, ownerId))) return null;
      return validated;
    },
    handler,
  });
}

function oauthApi(env: Env): OAuthHelpers {
  return createAuthorizationServer(env).getOAuthApi(env);
}

/**
 * GET /oauth/authorize — the interactive endpoint. The real consent flow runs
 * inside the authenticated SPA, so this only bounces the browser to /connect
 * with the raw query preserved. Nothing is parsed or fetched here.
 */
export function handleAuthorizeRedirect(request: Request, env: Env): Response {
  if (!env.OAUTH_KV) return Response.json({ error: "not found" }, { status: 404 });
  const qIndex = request.url.indexOf("?");
  const raw = qIndex === -1 ? "" : request.url.slice(qIndex + 1);
  return new Response(null, {
    status: 302,
    headers: {
      Location: `/connect?request=${encodeURIComponent(raw)}`,
      "Cache-Control": "no-store",
    },
  });
}

export function handleAuthorizationServerFetch(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  return createAuthorizationServer(env).fetch(request, env, ctx);
}

export function handleProtectedResourceMetadata(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  // The metadata route never reaches the handler.
  const resource = createResourceServer(env, createAuthorizationServer(env), {
    fetch: () => Response.json({ error: "not found" }, { status: 404 }),
  });
  return resource.fetch(request, env, ctx);
}

// --- Consent handles bound to the signed-in user ------------------------------
// beginConsent() binds a handle only to the browser cookie; we additionally
// bind it to session.userId with an HMAC so one signed-in user can never spend
// another user's consent handle.

function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

function base64urlEncode(bytes: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function base64urlDecode(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const padded = value.replaceAll("-", "+").replaceAll("_", "/");
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

async function signConsentHandle(env: Env, userId: string, rawHandle: string): Promise<string> {
  const key = await hmacKey(env.BETTER_AUTH_SECRET);
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`oauth-consent:${userId}:${rawHandle}`),
  );
  return `${rawHandle}.${base64urlEncode(signature)}`;
}

/** Returns the raw library handle, or null when the signature is missing or wrong. */
async function verifyConsentHandle(
  env: Env,
  userId: string,
  handle: string,
): Promise<string | null> {
  const parts = handle.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const signature = base64urlDecode(parts[1]);
  if (!signature) return null;
  const key = await hmacKey(env.BETTER_AUTH_SECRET);
  const ok = await crypto.subtle.verify(
    "HMAC",
    key,
    signature,
    new TextEncoder().encode(`oauth-consent:${userId}:${parts[0]}`),
  );
  return ok ? parts[0] : null;
}

/** Map consent/authorization errors onto the JSON contract the SPA consumes. */
function oauthError(error: Error): Response {
  // `redirectTo` is only attached after the client and its exact redirect URI
  // have been validated, so echoing it as JSON is safe (the SPA navigates).
  if (error instanceof AuthorizationError && error.redirectTo) {
    return Response.json({ redirect_to: error.redirectTo });
  }
  if (error instanceof AuthorizationError) {
    return Response.json({ error: error.description }, { status: 400 });
  }
  if (error instanceof CimdFetchError) {
    return Response.json({ error: "This app could not be verified." }, { status: 400 });
  }
  throw error;
}

function notFound(): Response {
  return Response.json({ error: "Not found" }, { status: 404 });
}

/** All consent helper headers (cookies, no-store, anti-framing) — never Location. */
function consentHeaders(headers: Headers): Headers {
  const out = new Headers();
  for (const [name, value] of headers.entries()) {
    // Preserve every consent header (including anti-framing CSP/X-Frame-Options
    // and repeated Set-Cookie) except the redirect target and content type.
    if (name === "location" || name === "content-type") continue;
    out.append(name, value);
  }
  out.set("Content-Type", "application/json");
  return out;
}

// --- Dashboard handlers (verified-session gate applies upstream) ---------------

/** GET /api/dashboard/oauth/request?request=<raw authorize query> */
export async function oauthRequest(c: Ctx, request: Request): Promise<Response> {
  if (!c.env.OAUTH_KV) return notFound();
  const raw = new URL(request.url).searchParams.get("request") ?? "";
  const oauth = oauthApi(c.env);
  try {
    const authorize = new Request(`${oauthIssuer(c.env)}/oauth/authorize${raw ? `?${raw}` : ""}`);
    const authRequest = await oauth.parseAuthRequest(authorize);
    const details = await oauth.describeConsent(authRequest);
    const consent = await oauth.beginConsent(authRequest);
    const handle = await signConsentHandle(c.env, c.user.id, consent.handle);
    return new Response(
      JSON.stringify({
        handle,
        client_name: details.clientName,
        client_domain: details.clientDomain ?? null,
        redirect_host: details.redirectHost,
        redirect_is_loopback: details.redirectIsLoopback,
      }),
      { status: 200, headers: consentHeaders(consent.headers) },
    );
  } catch (error) {
    if (error instanceof Error) return oauthError(error);
    throw error;
  }
}

const decisionBody = z.strictObject({
  handle: z.string().min(1),
  decision: z.enum(["approve", "deny"]),
  write: z.boolean(),
});

const INVALID_HANDLE = {
  error: "This authorization request is invalid or expired. Start again from your app.",
};

/** POST /api/dashboard/oauth/decision */
export async function oauthDecision(c: Ctx, request: Request): Promise<Response> {
  if (!c.env.OAUTH_KV) return notFound();
  const body = await readJsonBody(request, decisionBody);
  if (body instanceof Response) return body;
  // Verify the user binding BEFORE the library consumes the single-use
  // handle — a bad signature leaves the KV record untouched.
  const rawHandle = await verifyConsentHandle(c.env, c.user.id, body.handle);
  if (!rawHandle) return Response.json(INVALID_HANDLE, { status: 400 });
  const oauth = oauthApi(c.env);
  try {
    if (body.decision === "deny") {
      const denied = await oauth.denyConsent(request, rawHandle);
      return new Response(JSON.stringify({ redirect_to: denied.redirectTo }), {
        status: 200,
        headers: consentHeaders(denied.headers),
      });
    }
    const scope = body.write ? [...OAUTH_SCOPES] : [OAUTH_SCOPE_READ];
    const approved = await oauth.approveConsent(request, rawHandle, { scope });
    // Client name is display metadata only; never fail approval over it.
    const clientName = await oauth
      .lookupClient(approved.request.clientId)
      .then((info) => info?.clientName ?? approved.request.clientId)
      .catch(() => approved.request.clientId);
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: c.user.id,
      scope: approved.request.scope,
      props: { userId: c.user.id },
      metadata: { clientName },
    });
    return new Response(JSON.stringify({ redirect_to: redirectTo }), {
      status: 200,
      headers: consentHeaders(approved.headers),
    });
  } catch (error) {
    if (error instanceof Error) return oauthError(error);
    throw error;
  }
}

async function allUserGrants(oauth: OAuthHelpers, userId: string): Promise<GrantSummary[]> {
  const grants: GrantSummary[] = [];
  let cursor: string | undefined;
  do {
    const page = await oauth.listUserGrants(userId, cursor ? { cursor } : undefined);
    grants.push(...page.items);
    cursor = page.cursor;
  } while (cursor !== undefined);
  return grants;
}

function grantClientDomain(g: GrantSummary): string | null {
  try {
    const url = new URL(g.clientId);
    return url.protocol === "https:" && url.hostname ? url.hostname : null;
  } catch {
    return null;
  }
}

/** GET /api/dashboard/connected-apps */
export async function listConnectedApps(c: Ctx): Promise<Response> {
  if (!c.env.OAUTH_KV) return notFound();
  const grants = await allUserGrants(oauthApi(c.env), c.user.id);
  const connected_apps = grants
    .map((g) => ({
      id: g.id,
      client_name: g.metadata?.clientName ?? g.clientId,
      client_domain: grantClientDomain(g),
      access: g.scope.includes(OAUTH_SCOPE_WRITE) ? "write" : "read",
      // The library stores Unix seconds; ApiKey.created_at is ms — match it.
      created_at: g.createdAt * 1000,
      expires_at: g.expiresAt ? g.expiresAt * 1000 : null,
    }))
    .sort((a, b) => b.created_at - a.created_at);
  return Response.json({ connected_apps });
}

/** DELETE /api/dashboard/connected-apps/:id */
export async function revokeConnectedApp(c: Ctx, id: string): Promise<Response> {
  if (!c.env.OAUTH_KV) return notFound();
  const oauth = oauthApi(c.env);
  const grants = await allUserGrants(oauth, c.user.id);
  if (!grants.some((g) => g.id === id)) {
    return Response.json({ error: "Connected app not found" }, { status: 404 });
  }
  await oauth.revokeGrant(id, c.user.id);
  return Response.json({ revoked: true });
}

/** Revoke every OAuth grant a user holds — called from user.deleteUser.afterDelete. */
export async function revokeAllUserOAuthGrants(env: Env, userId: string): Promise<void> {
  const oauth = oauthApi(env);
  const grants = await allUserGrants(oauth, userId);
  for (const g of grants) {
    await oauth.revokeGrant(g.id, userId);
  }
}
