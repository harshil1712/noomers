/// <reference types="@cloudflare/vitest-plugin/types" />
import { createExecutionContext, env, SELF, waitOnExecutionContext } from "cloudflare:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import type { R2SQLAPI } from "../worker/analytics/r2-sql";
import { createApp } from "../worker/app";
import { createAuthorizationServer } from "../worker/oauth";
import { handleMcp } from "../worker/routes/mcp";
import {
  migrate,
  PASSWORD,
  seedApiKey,
  seedUser,
  signUp,
  userIdForEmail,
  verifyLatest,
} from "./helpers";

const BASE = "http://localhost:8787"; // BETTER_AUTH_URL in vitest.wrangler.jsonc
const CLIENT_ID = "https://client.example/oauth-client.json";
const CLIENT_REDIRECT = "https://client.example/callback";
const LOOPBACK_CLIENT_ID = "https://client.example/loopback.json";
const LOOPBACK_REDIRECT = "http://localhost:9876/callback";
const STATE = "123";

function stubClientMetadata() {
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === CLIENT_ID) {
      return Promise.resolve(
        Response.json({
          client_id: CLIENT_ID,
          client_name: "Test Client",
          redirect_uris: [CLIENT_REDIRECT],
          token_endpoint_auth_method: "none",
        }),
      );
    }
    if (url === "https://client.example/broken.json") {
      return Promise.resolve(new Response("upstream error", { status: 500 }));
    }
    if (url === LOOPBACK_CLIENT_ID) {
      return Promise.resolve(
        Response.json({
          client_id: LOOPBACK_CLIENT_ID,
          client_name: "Loopback App",
          redirect_uris: [LOOPBACK_REDIRECT],
          token_endpoint_auth_method: "none",
        }),
      );
    }
    return realFetch(input, init);
  });
}

function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

async function pkcePair() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: b64url(new Uint8Array(digest)) };
}

/** "name=value; name2=value2" from a Response's Set-Cookie headers. */
function cookiePairs(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

async function sessionCookie(email: string): Promise<string> {
  await signUp(email);
  const v = await verifyLatest(email);
  return cookiePairs(v);
}

function authorizeParams(opts: {
  clientId?: string;
  redirectUri?: string;
  challenge: string;
  scope?: string;
  state?: string;
}) {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: opts.clientId ?? CLIENT_ID,
    redirect_uri: opts.redirectUri ?? CLIENT_REDIRECT,
    state: opts.state ?? STATE,
    code_challenge: opts.challenge,
    code_challenge_method: "S256",
    scope: opts.scope ?? "noomers:read noomers:write",
    resource: `${BASE}/mcp`,
  });
  return params;
}

/** GET /oauth/authorize → the /connect bounce; returns the raw authorize query. */
async function beginAuthorize(query: URLSearchParams): Promise<string> {
  const res = await SELF.fetch(`${BASE}/oauth/authorize?${query}`, { redirect: "manual" });
  expect(res.status).toBe(302);
  const location = res.headers.get("Location") ?? "";
  expect(location.startsWith("/connect?request=")).toBe(true);
  return new URL(location, BASE).searchParams.get("request") ?? "";
}

interface ConsentResult {
  handle: string;
  client_name: string;
  client_domain: string | null;
  redirect_host: string;
  redirect_is_loopback: boolean;
  redirect_to?: string;
}

/** Authenticated GET /api/dashboard/oauth/request → consent body + binding cookie. */
async function consentRequest(
  raw: string,
  session: string,
): Promise<{ body: ConsentResult; status: number; bindingCookie: string; headers: Headers }> {
  const res = await SELF.fetch(
    `${BASE}/api/dashboard/oauth/request?request=${encodeURIComponent(raw)}`,
    { headers: { Cookie: session } },
  );
  const bindingCookie = cookiePairs(res);
  const body = (await res.json()) as ConsentResult;
  return { body, status: res.status, bindingCookie, headers: res.headers };
}

async function consentDecision(
  session: string,
  bindingCookie: string,
  decision: { handle: string; decision: "approve" | "deny"; write: boolean },
): Promise<Response> {
  return SELF.fetch(`${BASE}/api/dashboard/oauth/decision`, {
    method: "POST",
    headers: {
      Cookie: [session, bindingCookie].filter(Boolean).join("; "),
      "content-type": "application/json",
      origin: BASE,
    },
    body: JSON.stringify(decision),
  });
}

async function exchangeCode(opts: {
  code: string;
  verifier: string;
  redirectUri?: string;
  clientId?: string;
}): Promise<Response> {
  return SELF.fetch(`${BASE}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: opts.code,
      code_verifier: opts.verifier,
      redirect_uri: opts.redirectUri ?? CLIENT_REDIRECT,
      client_id: opts.clientId ?? CLIENT_ID,
      resource: `${BASE}/mcp`,
    }),
  });
}

/** Connect a real MCP SDK client to /mcp with a bearer credential. */
async function mcpClient(token: string): Promise<Client> {
  const client = new Client({ name: "oauth-test", version: "0.0.1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
      fetch: (input, init) => SELF.fetch(new Request(input, init)),
    }),
  );
  return client;
}

/** Run the whole authorize→consent→code path; returns the pieces the caller needs. */
async function authorize(opts: {
  session: string;
  write: boolean;
  redirectUri?: string;
  clientId?: string;
  scope?: string;
}): Promise<{
  verifier: string;
  redirectTo: string;
  code: string;
  consentBody: ConsentResult;
  consentHeaders: Headers;
  handle: string;
  bindingCookie: string;
}> {
  const { verifier, challenge } = await pkcePair();
  const raw = await beginAuthorize(
    authorizeParams({
      challenge,
      redirectUri: opts.redirectUri,
      clientId: opts.clientId,
      scope: opts.scope,
    }),
  );
  const consent = await consentRequest(raw, opts.session);
  expect(consent.status).toBe(200);
  const res = await consentDecision(opts.session, consent.bindingCookie, {
    handle: consent.body.handle,
    decision: "approve",
    write: opts.write,
  });
  expect(res.status).toBe(200);
  const { redirect_to } = (await res.json()) as { redirect_to: string };
  const redirect = new URL(redirect_to);
  return {
    verifier,
    redirectTo: redirect_to,
    code: redirect.searchParams.get("code") ?? "",
    consentBody: consent.body,
    consentHeaders: consent.headers,
    handle: consent.body.handle,
    bindingCookie: consent.bindingCookie,
  };
}

beforeAll(async () => {
  await migrate();
});

beforeEach(() => {
  stubClientMetadata();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("metadata and authorize redirect", () => {
  test("unauthenticated /mcp → 401 Bearer challenge naming the resource metadata", async () => {
    const res = await SELF.fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(res.status).toBe(401);
    const challenge = res.headers.get("WWW-Authenticate") ?? "";
    expect(challenge).toContain(
      `resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`,
    );
    expect(challenge).toContain('scope="noomers:read"');
  });

  test("protected resource metadata", async () => {
    const res = await SELF.fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`);
    expect(res.status).toBe(200);
    const meta = await res.json<{
      resource: string;
      authorization_servers: string[];
      scopes_supported: string[];
      bearer_methods_supported: string[];
    }>();
    expect(meta.resource).toBe(`${BASE}/mcp`);
    expect(meta.authorization_servers).toEqual([BASE]);
    expect(meta.scopes_supported).toContain("noomers:read");
    expect(meta.bearer_methods_supported).toEqual(["header"]);
  });

  test("authorization server metadata", async () => {
    const res = await SELF.fetch(`${BASE}/.well-known/oauth-authorization-server`);
    expect(res.status).toBe(200);
    const meta = await res.json<Record<string, unknown>>();
    expect(meta.issuer).toBe(BASE);
    expect(meta.authorization_endpoint).toBe(`${BASE}/oauth/authorize`);
    expect(meta.token_endpoint).toBe(`${BASE}/oauth/token`);
    expect(meta.client_id_metadata_document_supported).toBe(true);
    expect(meta.registration_endpoint).toBeUndefined();
  });

  test("GET /oauth/authorize bounces to /connect with the raw query preserved", async () => {
    const { challenge } = await pkcePair();
    const query = authorizeParams({ challenge });
    const res = await SELF.fetch(`${BASE}/oauth/authorize?${query}`, { redirect: "manual" });
    expect(res.status).toBe(302);
    const location = res.headers.get("Location") ?? "";
    expect(location.startsWith("/connect?request=")).toBe(true);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    // The raw authorize query survives byte-for-byte.
    const raw = new URL(location, BASE).searchParams.get("request") ?? "";
    expect(raw).toBe(query.toString());
  });
});

describe("full OAuth flow", () => {
  test("read-only consent → code → tokens → 7 MCP tools → refresh", async () => {
    const email = `oauth-${crypto.randomUUID()}@t.dev`;
    const session = await sessionCookie(email);

    const { verifier, redirectTo, code, consentBody, consentHeaders } = await authorize({
      session,
      write: false,
    });
    // Anti-framing headers from beginConsent survive the JSON round-trip.
    expect(consentHeaders.get("X-Frame-Options")).toBe("DENY");
    expect(consentHeaders.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(consentBody.client_name).toBe("Test Client");
    expect(consentBody.client_domain).toBe("client.example");
    expect(consentBody.redirect_host).toBe("client.example");
    expect(consentBody.redirect_is_loopback).toBe(false);
    // state survives byte-for-byte; iss is the RFC 9207 issuer.
    const redirect = new URL(redirectTo);
    expect(redirect.searchParams.get("state")).toBe(STATE);
    expect(redirect.searchParams.get("iss")).toBe(BASE);
    expect(code).toBeTruthy();

    const tokenRes = await exchangeCode({ code, verifier });
    expect(tokenRes.status).toBe(200);
    const tokens = await tokenRes.json<{
      access_token: string;
      refresh_token?: string;
      token_type: string;
    }>();
    expect(tokens.access_token).toBeTruthy();
    // Refresh token is issued without offline_access.
    expect(tokens.refresh_token).toBeTruthy();

    const client = await mcpClient(tokens.access_token);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "check_install",
      "list_event_properties",
      "list_goals",
      "list_saved_funnels",
      "list_sites",
      "query_stats",
      "run_funnel",
    ]);

    const refreshed = await SELF.fetch(`${BASE}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token!,
        client_id: CLIENT_ID,
        resource: `${BASE}/mcp`,
      }),
    });
    expect(refreshed.status).toBe(200);
    const refreshedTokens = await refreshed.json<{ access_token: string }>();
    const mcp = await SELF.fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${refreshedTokens.access_token}`,
        "content-type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(mcp.status).toBe(200);
  });

  test("write consent → 9 MCP tools", async () => {
    const email = `oauthw-${crypto.randomUUID()}@t.dev`;
    const session = await sessionCookie(email);
    const { verifier, code } = await authorize({ session, write: true });
    const tokenRes = await exchangeCode({ code, verifier });
    expect(tokenRes.status).toBe(200);
    const { access_token } = await tokenRes.json<{ access_token: string }>();
    const client = await mcpClient(access_token);
    const { tools } = await client.listTools();
    expect(tools.length).toBe(9);
    expect(tools.map((t) => t.name)).toContain("create_site");
    expect(tools.map((t) => t.name)).toContain("create_goal");
  });

  test("loopback client marks redirect_is_loopback", async () => {
    const email = `oauthl-${crypto.randomUUID()}@t.dev`;
    const session = await sessionCookie(email);
    const { challenge } = await pkcePair();
    const raw = await beginAuthorize(
      authorizeParams({
        challenge,
        clientId: LOOPBACK_CLIENT_ID,
        redirectUri: LOOPBACK_REDIRECT,
      }),
    );
    const consent = await consentRequest(raw, session);
    expect(consent.status).toBe(200);
    expect(consent.body.redirect_is_loopback).toBe(true);
    expect(consent.body.redirect_host).toBe("localhost");
  });
});

describe("consent security", () => {
  test("dashboard OAuth routes require a verified session", async () => {
    // Signed out → 401.
    for (const [method, path] of [
      ["GET", "/api/dashboard/oauth/request?request=x%3Dy"],
      ["POST", "/api/dashboard/oauth/decision"],
      ["GET", "/api/dashboard/connected-apps"],
      ["DELETE", "/api/dashboard/connected-apps/some-id"],
    ] as const) {
      const res = await SELF.fetch(`${BASE}${path}`, {
        method,
        headers: { "content-type": "application/json", origin: BASE },
        body: method === "POST" ? "{}" : null,
      });
      expect(res.status).toBe(401);
    }
    // Verified then unverified → 403.
    const email = `unv-${crypto.randomUUID()}@t.dev`;
    const session = await sessionCookie(email);
    await env.DB.prepare("UPDATE user SET email_verified = 0 WHERE email = ?").bind(email).run();
    const res = await SELF.fetch(`${BASE}/api/dashboard/connected-apps`, {
      headers: { Cookie: session },
    });
    expect(res.status).toBe(403);
  });

  test("a consent handle works once", async () => {
    const email = `once-${crypto.randomUUID()}@t.dev`;
    const session = await sessionCookie(email);
    const { challenge } = await pkcePair();
    const raw = await beginAuthorize(authorizeParams({ challenge }));
    const consent = await consentRequest(raw, session);
    const body = { handle: consent.body.handle, decision: "deny" as const, write: false };
    const first = await consentDecision(session, consent.bindingCookie, body);
    expect(first.status).toBe(200);
    const second = await consentDecision(session, consent.bindingCookie, body);
    expect(second.status).toBe(400);
  });

  test("a consent handle fails without its binding cookie", async () => {
    const email = `nocookie-${crypto.randomUUID()}@t.dev`;
    const session = await sessionCookie(email);
    const { challenge } = await pkcePair();
    const raw = await beginAuthorize(authorizeParams({ challenge }));
    const consent = await consentRequest(raw, session);
    const res = await consentDecision(session, "", {
      handle: consent.body.handle,
      decision: "approve",
      write: false,
    });
    expect(res.status).toBe(400);
  });

  test("a consent handle cannot be spent by another user", async () => {
    const emailA = `victim-${crypto.randomUUID()}@t.dev`;
    const emailB = `thief-${crypto.randomUUID()}@t.dev`;
    const sessionA = await sessionCookie(emailA);
    const sessionB = await sessionCookie(emailB);
    const { challenge, verifier } = await pkcePair();
    const raw = await beginAuthorize(authorizeParams({ challenge }));
    const consent = await consentRequest(raw, sessionA);

    // User B holds A's handle AND A's binding cookie — still 400 (user binding).
    const stolen = await consentDecision(sessionB, consent.bindingCookie, {
      handle: consent.body.handle,
      decision: "approve",
      write: true,
    });
    expect(stolen.status).toBe(400);
    const stolenBody = await stolen.json<{ error: string }>();
    expect(stolenBody.error).toContain("invalid or expired");

    // A's handle is NOT consumed — A can still approve.
    const ok = await consentDecision(sessionA, consent.bindingCookie, {
      handle: consent.body.handle,
      decision: "approve",
      write: false,
    });
    expect(ok.status).toBe(200);
    const { redirect_to } = await ok.json<{ redirect_to: string }>();
    const code = new URL(redirect_to).searchParams.get("code") ?? "";
    const tokenRes = await exchangeCode({ code, verifier });
    expect(tokenRes.status).toBe(200);

    // And no grant exists for B.
    const bApps = await SELF.fetch(`${BASE}/api/dashboard/connected-apps`, {
      headers: { Cookie: sessionB },
    });
    expect((await bApps.json<{ connected_apps: unknown[] }>()).connected_apps).toEqual([]);
  });

  test("deny redirects with access_denied, state and iss — and creates no grant", async () => {
    const email = `deny-${crypto.randomUUID()}@t.dev`;
    const session = await sessionCookie(email);
    const { challenge } = await pkcePair();
    const raw = await beginAuthorize(authorizeParams({ challenge }));
    const consent = await consentRequest(raw, session);
    const res = await consentDecision(session, consent.bindingCookie, {
      handle: consent.body.handle,
      decision: "deny",
      write: false,
    });
    expect(res.status).toBe(200);
    const { redirect_to } = await res.json<{ redirect_to: string }>();
    const redirect = new URL(redirect_to);
    expect(redirect.searchParams.get("error")).toBe("access_denied");
    expect(redirect.searchParams.get("state")).toBe(STATE);
    expect(redirect.searchParams.get("iss")).toBe(BASE);
    const apps = await SELF.fetch(`${BASE}/api/dashboard/connected-apps`, {
      headers: { Cookie: session },
    });
    expect((await apps.json<{ connected_apps: unknown[] }>()).connected_apps).toEqual([]);
  });

  test("an unregistered redirect_uri is a local 400, never a redirect", async () => {
    const email = `redir-${crypto.randomUUID()}@t.dev`;
    const session = await sessionCookie(email);
    const { challenge } = await pkcePair();
    const raw = await beginAuthorize(
      authorizeParams({ challenge, redirectUri: "https://client.example/not-registered" }),
    );
    const consent = await consentRequest(raw, session);
    expect(consent.status).toBe(400);
    const body = consent.body as { error?: string; redirect_to?: string };
    expect(body.redirect_to).toBeUndefined();
    expect(body.error).toBeTruthy();
  });

  test("a wrong PKCE verifier fails the code exchange", async () => {
    const email = `pkce-${crypto.randomUUID()}@t.dev`;
    const session = await sessionCookie(email);
    const { code } = await authorize({ session, write: false });
    const res = await exchangeCode({ code, verifier: b64url(new Uint8Array(32).fill(7)) });
    expect(res.status).toBe(400);
    const body = await res.json<{ error: string }>();
    expect(body.error).toBe("invalid_grant");
  });

  test("an unverifiable client metadata document is a local 400", async () => {
    const email = `cimd-${crypto.randomUUID()}@t.dev`;
    const session = await sessionCookie(email);
    const { challenge } = await pkcePair();
    const raw = await beginAuthorize(
      authorizeParams({ challenge, clientId: "https://client.example/broken.json" }),
    );
    const consent = await consentRequest(raw, session);
    expect(consent.status).toBe(400);
    const body = consent.body as { error?: string; redirect_to?: string };
    expect(body.error).toBe("This app could not be verified.");
    expect(body.redirect_to).toBeUndefined();
  });

  test("a token without noomers:read is refused with insufficient_scope", async () => {
    const email = `scope-${crypto.randomUUID()}@t.dev`;
    await signUp(email);
    await verifyLatest(email);
    const userId = await userIdForEmail(email);
    const { challenge, verifier } = await pkcePair();
    const oauth = createAuthorizationServer(env).getOAuthApi(env);
    const authRequest = await oauth.parseAuthRequest(
      new Request(`${BASE}/oauth/authorize?${authorizeParams({ challenge })}`),
    );
    const { redirectTo } = await oauth.completeAuthorization({
      request: authRequest,
      userId,
      scope: ["noomers:write"],
      props: { userId },
      metadata: { clientName: "Test Client" },
    });
    const code = new URL(redirectTo).searchParams.get("code") ?? "";
    const tokenRes = await exchangeCode({ code, verifier });
    expect(tokenRes.status).toBe(200);
    const { access_token } = await tokenRes.json<{ access_token: string }>();
    const res = await SELF.fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(res.status).toBe(403);
    const challengeHeader = res.headers.get("WWW-Authenticate") ?? "";
    expect(challengeHeader).toContain('error="insufficient_scope"');
    expect(challengeHeader).toContain('scope="noomers:read"');
  });
});

describe("grants, revocation and token isolation", () => {
  test("grants are listed, isolated per owner, and revocable", async () => {
    const emailA = `ga-${crypto.randomUUID()}@t.dev`;
    const emailB = `gb-${crypto.randomUUID()}@t.dev`;
    const sessionA = await sessionCookie(emailA);
    const sessionB = await sessionCookie(emailB);

    const grantA = await authorize({ session: sessionA, write: false });
    const grantB = await authorize({ session: sessionB, write: false });
    const tokenA = await (
      await exchangeCode({ code: grantA.code, verifier: grantA.verifier })
    ).json<{ access_token: string }>();
    const tokenB = await (
      await exchangeCode({ code: grantB.code, verifier: grantB.verifier })
    ).json<{ access_token: string }>();

    const listA = await SELF.fetch(`${BASE}/api/dashboard/connected-apps`, {
      headers: { Cookie: sessionA },
    });
    const { connected_apps: appsA } = await listA.json<{
      connected_apps: { id: string; client_name: string; access: string }[];
    }>();
    expect(appsA.length).toBe(1);
    expect(appsA[0].client_name).toBe("Test Client");
    expect(appsA[0].client_domain).toBe("client.example");
    expect(appsA[0].access).toBe("read");

    // User A cannot revoke user B's grant.
    const listB = await SELF.fetch(`${BASE}/api/dashboard/connected-apps`, {
      headers: { Cookie: sessionB },
    });
    const { connected_apps: appsB } = await listB.json<{ connected_apps: { id: string }[] }>();
    const foreignDelete = await SELF.fetch(`${BASE}/api/dashboard/connected-apps/${appsB[0].id}`, {
      method: "DELETE",
      headers: { Cookie: sessionA, origin: BASE },
    });
    expect(foreignDelete.status).toBe(404);

    // B's token still works; revoking B's own grant kills it.
    const bStillWorks = await SELF.fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokenB.access_token}`,
        "content-type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(bStillWorks.status).toBe(200);

    const ownDelete = await SELF.fetch(`${BASE}/api/dashboard/connected-apps/${appsB[0].id}`, {
      method: "DELETE",
      headers: { Cookie: sessionB, origin: BASE },
    });
    expect(ownDelete.status).toBe(200);
    expect(await ownDelete.json()).toEqual({ revoked: true });

    const bDead = await SELF.fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokenB.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(bDead.status).toBe(401);
    void tokenA;
  });

  test("a suspended user's token is rejected", async () => {
    const email = `susp-${crypto.randomUUID()}@t.dev`;
    const session = await sessionCookie(email);
    const grant = await authorize({ session, write: false });
    const { access_token } = await (
      await exchangeCode({ code: grant.code, verifier: grant.verifier })
    ).json<{ access_token: string }>();
    await env.DB.prepare("UPDATE user SET banned = 1 WHERE email = ?").bind(email).run();
    const res = await SELF.fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(res.status).toBe(401);
  });

  test("deleting the account revokes its OAuth grants", async () => {
    const email = `del-${crypto.randomUUID()}@t.dev`;
    const session = await sessionCookie(email);
    const grant = await authorize({ session, write: false });
    const { access_token } = await (
      await exchangeCode({ code: grant.code, verifier: grant.verifier })
    ).json<{ access_token: string }>();
    const deleted = await SELF.fetch(`${BASE}/api/auth/delete-user`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: session, origin: BASE },
      body: JSON.stringify({ password: PASSWORD }),
    });
    expect(deleted.status).toBe(200);
    const res = await SELF.fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(res.status).toBe(401);
  });

  test("an OAuth access token is rejected by /api/v1", async () => {
    const email = `notv1-${crypto.randomUUID()}@t.dev`;
    const session = await sessionCookie(email);
    const grant = await authorize({ session, write: true });
    const { access_token } = await (
      await exchangeCode({ code: grant.code, verifier: grant.verifier })
    ).json<{ access_token: string }>();
    const sites = await SELF.fetch(`${BASE}/api/v1/sites`, {
      headers: { Authorization: `Bearer ${access_token}` },
    });
    expect(sites.status).toBe(401);
    const query = await SELF.fetch(`${BASE}/api/v1/query`, {
      method: "POST",
      headers: { Authorization: `Bearer ${access_token}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(query.status).toBe(401);
  });

  test("an OAuth token still hits the per-owner /mcp rate limit", async () => {
    const email = `limited-${crypto.randomUUID()}@t.dev`;
    const session = await sessionCookie(email);
    const grant = await authorize({ session, write: false });
    const { access_token } = await (
      await exchangeCode({ code: grant.code, verifier: grant.verifier })
    ).json<{ access_token: string }>();
    const res = await handleMcp(
      new Request(`${BASE}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${access_token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
      { ...env, RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: false }) } as never },
      () => ({}) as never as R2SQLAPI,
      "domain",
      { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext,
    );
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("60");
  });

  test("POST /oauth/token is protected by authRateLimit", async () => {
    const ctx = createExecutionContext();
    const res = await createApp().fetch(
      new Request(`${BASE}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "grant_type=authorization_code",
      }),
      { ...env, RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: false }) } as never },
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(429);
  });
});

describe("without OAUTH_KV", () => {
  function noKv() {
    return { ...env, OAUTH_KV: undefined } as unknown as typeof env;
  }

  test("unauthenticated /mcp falls back to the API-key Bearer challenge", async () => {
    const ctx = createExecutionContext();
    const res = await createApp().fetch(
      new Request(`${BASE}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
      noKv(),
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe("Bearer");
  });

  test("an nmr_ API key still works without OAUTH_KV", async () => {
    const key = await seedApiKey("stats", await seedUser());
    const ctx = createExecutionContext();
    const res = await createApp().fetch(
      new Request(`${BASE}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "content-type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      noKv(),
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
  });

  test("OAuth endpoints are JSON 404s without OAUTH_KV", async () => {
    const ctx = createExecutionContext();
    const app = createApp();
    const envNoKv = noKv();
    const as = await app.fetch(
      new Request(`${BASE}/.well-known/oauth-authorization-server`),
      envNoKv,
      ctx,
    );
    const prm = await app.fetch(
      new Request(`${BASE}/.well-known/oauth-protected-resource/mcp`),
      envNoKv,
      ctx,
    );
    const authorize = await app.fetch(new Request(`${BASE}/oauth/authorize?x=1`), envNoKv, ctx);
    const token = await app.fetch(
      new Request(`${BASE}/oauth/token`, { method: "POST" }),
      envNoKv,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    for (const res of [as, prm, authorize, token]) {
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toContain("application/json");
    }
  });

  test("dashboard OAuth routes are 404 without OAUTH_KV", async () => {
    const email = `nokv-${crypto.randomUUID()}@t.dev`;
    const session = await sessionCookie(email);
    const ctx = createExecutionContext();
    const app = createApp();
    for (const path of [
      "/api/dashboard/oauth/request?request=x%3Dy",
      "/api/dashboard/connected-apps",
    ]) {
      const res = await app.fetch(
        new Request(`${BASE}${path}`, { headers: { Cookie: session } }),
        noKv(),
        ctx,
      );
      expect(res.status).toBe(404);
    }
    const res = await app.fetch(
      new Request(`${BASE}/api/dashboard/oauth/decision`, {
        method: "POST",
        headers: { Cookie: session, "content-type": "application/json", origin: BASE },
        body: JSON.stringify({ handle: "x.y", decision: "deny", write: false }),
      }),
      noKv(),
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(404);
  });
});
