export async function handleRealtime(request: Request, env: Env, url: URL): Promise<Response> {
  let siteId: string;
  try {
    siteId = decodeURIComponent(url.pathname.slice("/realtime/".length));
  } catch {
    return new Response("Not Found", { status: 404 });
  }
  if (!siteId) return new Response("Not Found", { status: 404 });
  if (!env.SITE_EVENTS) {
    return new Response("Realtime unavailable", { status: 503 });
  }
  // Reject cross-site WebSocket upgrades — the dashboard only ever
  // connects from its own origin.
  const origin = request.headers.get("Origin");
  if (origin !== null) {
    let originHost: string;
    try {
      originHost = new URL(origin).origin;
    } catch {
      return new Response("Forbidden", { status: 403 });
    }
    if (originHost !== url.origin) {
      return new Response("Forbidden", { status: 403 });
    }
  }
  // Dashboard session (Better Auth) — realtime is a verified-account surface.
  const { authorizeDashboard, getSessionUser } = await import("./authz");
  const { SitesRepository } = await import("./sites/repository");
  const user = await getSessionUser(request, env);
  const dashboardAuth = authorizeDashboard(user);
  if (!dashboardAuth.ok) {
    return new Response(dashboardAuth.message, { status: dashboardAuth.status });
  }
  let site;
  try {
    site = await new SitesRepository(env.DB).get(siteId, dashboardAuth.user.id);
  } catch {
    return new Response("Realtime unavailable", { status: 503 });
  }
  if (!site) {
    return new Response("Not Found", { status: 404 });
  }
  const namespace = env.SITE_EVENTS;
  return namespace.get(namespace.idFromName(site.siteKey)).fetch(request);
}
