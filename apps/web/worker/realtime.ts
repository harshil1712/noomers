export async function handleRealtime(request: Request, env: Env, url: URL): Promise<Response> {
  const siteId = decodeURIComponent(url.pathname.slice("/realtime/".length));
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
  // Dashboard session (Better Auth) — realtime is an admin-only surface.
  const { authorizeDashboard, authorizeSite, getSessionUser } = await import("./authz");
  const { SitesRepository } = await import("./sites/repository");
  const user = await getSessionUser(request, env);
  const dashboardAuth = authorizeDashboard(user);
  if (!dashboardAuth.ok) {
    return new Response(dashboardAuth.message, { status: dashboardAuth.status });
  }
  const repository = new SitesRepository(env.DB);
  const status = await repository.collectionStatus(siteId);
  if (status.status !== "active") {
    return new Response("Not Found", { status: 404 });
  }
  const siteAuth = authorizeSite(dashboardAuth.user, status.siteKey);
  if (!siteAuth.ok) {
    return new Response(siteAuth.message, { status: siteAuth.status });
  }
  const namespace = env.SITE_EVENTS;
  return namespace.get(namespace.idFromName(status.siteKey)).fetch(request);
}
