import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const realFetch = globalThis.fetch;

function stubFetch(status: number, body: unknown) {
  globalThis.fetch = (() =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
    )) as typeof fetch;
}

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.resetModules();
});

describe("DashboardApiError", () => {
  it("is thrown with the response status on non-2xx GET", async () => {
    stubFetch(403, { error: "Forbidden" });
    const { dashboardApi, DashboardApiError } = await import("../src/lib/dashboard-api");
    const err = await dashboardApi.sites().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DashboardApiError);
    expect((err as InstanceType<typeof DashboardApiError>).status).toBe(403);
    expect((err as Error).message).toBe("/api/dashboard/sites failed: 403");
  });
});

describe("refreshSites", () => {
  it("sets forbidden (not error) on a 403", async () => {
    stubFetch(403, { error: "Forbidden" });
    const { refreshSites, sitesSnapshot } = await import("../src/lib/use-sites");
    await refreshSites();
    expect(sitesSnapshot()).toEqual({ sites: null, error: false, forbidden: true });
  });

  it("sets error (not forbidden) on other failures", async () => {
    stubFetch(500, { error: "nope" });
    const { refreshSites, sitesSnapshot } = await import("../src/lib/use-sites");
    await refreshSites();
    expect(sitesSnapshot()).toMatchObject({ error: true, forbidden: false });
  });

  it("clears forbidden on success", async () => {
    stubFetch(403, {});
    const { refreshSites, sitesSnapshot } = await import("../src/lib/use-sites");
    await refreshSites();
    stubFetch(200, { details: [{ domain: "a.test", timezone: "UTC" }] });
    await refreshSites();
    expect(sitesSnapshot()).toEqual({
      sites: [{ domain: "a.test", timezone: "UTC" }],
      error: false,
      forbidden: false,
    });
  });
});

describe("site cache identity", () => {
  it("clears sites when the account changes", async () => {
    stubFetch(200, { details: [{ domain: "alice.test", timezone: "UTC" }] });
    const { refreshSites, sitesSnapshot, syncSitesUser } = await import("../src/lib/use-sites");
    syncSitesUser("alice");
    await refreshSites();
    expect(sitesSnapshot().sites?.map((site) => site.domain)).toEqual(["alice.test"]);

    syncSitesUser("bob");
    expect(sitesSnapshot()).toEqual({ sites: null, error: false, forbidden: false });
  });

  it("ignores a late response started before an account change", async () => {
    let resolveFirst: ((response: Response) => void) | undefined;
    globalThis.fetch = (() =>
      new Promise<Response>((resolve) => {
        resolveFirst = resolve;
      })) as typeof fetch;
    const { refreshSites, sitesSnapshot, syncSitesUser } = await import("../src/lib/use-sites");
    syncSitesUser("alice");
    const stale = refreshSites();
    syncSitesUser("bob");
    resolveFirst?.(
      new Response(JSON.stringify({ details: [{ domain: "alice.test", timezone: "UTC" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await stale;
    expect(sitesSnapshot()).toEqual({ sites: null, error: false, forbidden: false });
  });

  it("clears loaded sites on a 401 and recovers on retry", async () => {
    stubFetch(200, { details: [{ domain: "alice.test", timezone: "UTC" }] });
    const { refreshSites, sitesSnapshot, syncSitesUser } = await import("../src/lib/use-sites");
    syncSitesUser("alice");
    await refreshSites();
    expect(sitesSnapshot().sites).toHaveLength(1);

    stubFetch(401, { error: "Unauthorized" });
    await refreshSites();
    expect(sitesSnapshot()).toEqual({ sites: null, error: true, forbidden: false });

    stubFetch(200, { details: [{ domain: "alice.test", timezone: "UTC" }] });
    await refreshSites();
    expect(sitesSnapshot()).toMatchObject({ error: false, forbidden: false });
    expect(sitesSnapshot().sites).toHaveLength(1);
  });
});
