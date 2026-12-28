/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, test, vi } from "vite-plus/test";
import { migrate, seedSite, userIdForEmail, verifiedSessionCookie } from "./helpers";

const BASE = "https://worker.test/api/dashboard/sites";
let cookie = "";

function req(path: string, method: string, body?: unknown, headers: Record<string, string> = {}) {
  return SELF.fetch(path, {
    method,
    headers: {
      Cookie: cookie,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

beforeAll(async () => {
  await migrate();
  cookie = await verifiedSessionCookie("owner@example.com");
});

describe("/api/dashboard/sites mutations", () => {
  test("unauthenticated → 401", async () => {
    const res = await SELF.fetch(BASE, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(401);
  });

  test("unverified or suspended users → 403", async () => {
    for (const mark of ["unverified", "banned"] as const) {
      const email = `u-${mark}-${crypto.randomUUID()}@t.dev`;
      const other = await verifiedSessionCookie(email);
      const column = mark === "unverified" ? "email_verified = 0" : "banned = 1";
      await env.DB.prepare(`UPDATE user SET ${column} WHERE id = ?`)
        .bind(await userIdForEmail(email))
        .run();
      const res = await SELF.fetch(BASE, {
        method: "POST",
        headers: { Cookie: other, "content-type": "application/json" },
        body: "{}",
      });
      expect(res.status).toBe(403);
    }
  });

  test("create → 201 and listed", async () => {
    const domain = `c${crypto.randomUUID().slice(0, 8)}.dev`;
    const res = await req(BASE, "POST", { domain, timezone: "Europe/Berlin" });
    expect(res.status).toBe(201);
    const json = await res.json<Record<string, unknown>>();
    expect(json).toMatchObject({ domain, timezone: "Europe/Berlin" });
    expect(json).not.toHaveProperty("owner_id");
    expect(json).not.toHaveProperty("ownerId");

    const owner = await env.DB.prepare("SELECT id FROM user WHERE email = ?")
      .bind("owner@example.com")
      .first<{ id: string }>();
    const row = await env.DB.prepare("SELECT owner_id FROM sites WHERE domain = ?")
      .bind(domain)
      .first<{ owner_id: string | null }>();
    expect(row?.owner_id).toBe(owner?.id);

    const list = await req(BASE, "GET");
    const body = await list.json<{ sites: string[]; details: { domain: string }[] }>();
    expect(body.sites).toContain(domain);
    expect(body.details.map((d) => d.domain)).toContain(domain);
    const detail = body.details.find((d) => d.domain === domain);
    expect(detail).not.toHaveProperty("collectionFilters");
  });

  test("create with unknown or owner key → 400", async () => {
    expect((await req(BASE, "POST", { domain: "x.dev", nope: true })).status).toBe(400);
    expect(
      (await req(BASE, "POST", { domain: "x.dev", owner_id: crypto.randomUUID() })).status,
    ).toBe(400);
  });

  test("create with invalid domain/timezone → 400", async () => {
    expect((await req(BASE, "POST", { domain: "not a domain!" })).status).toBe(400);
    expect((await req(BASE, "POST", { domain: "ok.dev", timezone: "Mars/Olympus" })).status).toBe(
      400,
    );
  });

  test("create duplicate / tombstoned → 400", async () => {
    const domain = `d${crypto.randomUUID().slice(0, 8)}.dev`;
    await seedSite(domain);
    const duplicate = await req(BASE, "POST", { domain });
    expect(duplicate.status).toBe(400);
    expect(await duplicate.json()).toEqual({ error: "This domain is already registered." });
  });

  test("oversized body → 413", async () => {
    const res = await SELF.fetch(BASE, {
      method: "POST",
      headers: {
        Cookie: cookie,
        "content-type": "application/json",
        "content-length": String(5 * 1024),
      },
      body: "{}",
    });
    expect(res.status).toBe(413);
  });

  test("patch timezone → 200, persisted; patch unknown → 404; extra key → 400", async () => {
    const domain = `p${crypto.randomUUID().slice(0, 8)}.dev`;
    await req(BASE, "POST", { domain });

    const patch = await req(`${BASE}/${domain}`, "PATCH", { timezone: "America/New_York" });
    expect(patch.status).toBe(200);
    expect(await patch.json()).toEqual({ domain, timezone: "America/New_York" });
    const row = await env.DB.prepare("SELECT timezone FROM sites WHERE domain = ?")
      .bind(domain)
      .first<{ timezone: string }>();
    expect(row?.timezone).toBe("America/New_York");

    expect(
      (
        await req(`${BASE}/missing-${crypto.randomUUID().slice(0, 8)}.dev`, "PATCH", {
          timezone: "UTC",
        })
      ).status,
    ).toBe(404);
    expect(
      (await req(`${BASE}/${domain}`, "PATCH", { timezone: "UTC", domain: "x.dev" })).status,
    ).toBe(400);
  });

  test("patch collection filters canonicalizes, preserves timezone, lists, and clears", async () => {
    const domain = `f${crypto.randomUUID().slice(0, 8)}.dev`;
    await req(BASE, "POST", { domain, timezone: "Europe/Berlin" });

    const patch = await req(`${BASE}/${domain}`, "PATCH", {
      collectionFilters: {
        allowedHostnames: [` WWW.${domain.toUpperCase()}. `, `www.${domain}`, domain],
        blockedReferrerHosts: ["Bücher.de", "bücher.de."],
      },
    });
    expect(patch.status).toBe(200);
    const collectionFilters = {
      allowedHostnames: [`www.${domain}`, domain],
      blockedReferrerHosts: ["xn--bcher-kva.de"],
    };
    expect(await patch.json()).toEqual({ domain, collectionFilters });

    const row = await env.DB.prepare(
      "SELECT timezone, tracker_script_configuration, collection_filters FROM sites WHERE domain = ?",
    )
      .bind(domain)
      .first<{
        timezone: string;
        tracker_script_configuration: string;
        collection_filters: string;
      }>();
    expect(row?.timezone).toBe("Europe/Berlin");
    expect(JSON.parse(row?.tracker_script_configuration ?? "{}")).toEqual({
      installation_type: null,
      track_404_pages: false,
      hash_based_routing: false,
      outbound_links: false,
      file_downloads: false,
      revenue_tracking: false,
      tagged_events: false,
      form_submissions: false,
      pageview_props: false,
    });
    expect(JSON.parse(row?.collection_filters ?? "{}")).toEqual(collectionFilters);

    const list = await req(BASE, "GET");
    const body = await list.json<{
      details: { domain: string; collectionFilters?: typeof collectionFilters }[];
    }>();
    expect(body.details.find((d) => d.domain === domain)?.collectionFilters).toEqual(
      collectionFilters,
    );

    const timezone = await req(`${BASE}/${domain}`, "PATCH", { timezone: "America/New_York" });
    expect(timezone.status).toBe(200);
    expect(await timezone.json()).toEqual({ domain, timezone: "America/New_York" });
    const preserved = await env.DB.prepare("SELECT collection_filters FROM sites WHERE domain = ?")
      .bind(domain)
      .first<{ collection_filters: string }>();
    expect(JSON.parse(preserved?.collection_filters ?? "{}")).toEqual(collectionFilters);

    const clear = await req(`${BASE}/${domain}`, "PATCH", {
      collectionFilters: { allowedHostnames: [], blockedReferrerHosts: [] },
    });
    expect(clear.status).toBe(200);
    expect(await clear.json()).toEqual({
      domain,
      collectionFilters: { allowedHostnames: [], blockedReferrerHosts: [] },
    });
    const clearedTimezone = await env.DB.prepare("SELECT timezone FROM sites WHERE domain = ?")
      .bind(domain)
      .first<{ timezone: string }>();
    expect(clearedTimezone?.timezone).toBe("America/New_York");

    const clearedList = await req(BASE, "GET");
    const clearedBody = await clearedList.json<{
      details: { domain: string; collectionFilters?: unknown }[];
    }>();
    expect(clearedBody.details.find((d) => d.domain === domain)).not.toHaveProperty(
      "collectionFilters",
    );
  });

  test("patch timezone rejects an invalid IANA name with 400", async () => {
    const domain = `tz${crypto.randomUUID().slice(0, 8)}.dev`;
    await req(BASE, "POST", { domain });
    const res = await req(`${BASE}/${domain}`, "PATCH", { timezone: "Moon/Base" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "A valid IANA timezone is required." });
  });

  test("a corrupt stored policy returns a sanitized 503 on a timezone patch", async () => {
    const domain = `tp${crypto.randomUUID().slice(0, 8)}.dev`;
    await req(BASE, "POST", { domain });
    const corrupt = '{"allowedHostnames":"example.com","blockedReferrerHosts":[]}';
    await env.DB.prepare("UPDATE sites SET collection_filters = ? WHERE domain = ?")
      .bind(corrupt, domain)
      .run();

    const res = await req(`${BASE}/${domain}`, "PATCH", { timezone: "Etc/UTC" });
    expect(res.status).toBe(503);
    const body = await res.text();
    expect(body).toBe('{"error":"Site settings are temporarily unavailable."}');
    expect(body).not.toContain(corrupt);
  });

  test("a failing filter update answers a sanitized 503 without exposing internals", async () => {
    const domain = `tf${crypto.randomUUID().slice(0, 8)}.dev`;
    await req(BASE, "POST", { domain });
    await env.DB.prepare(
      `CREATE TRIGGER abort_filters_patch BEFORE UPDATE OF collection_filters ON sites
             WHEN NEW.domain = '${domain}' BEGIN SELECT RAISE(ABORT, 'injected failure'); END`,
    ).run();
    try {
      const res = await req(`${BASE}/${domain}`, "PATCH", {
        collectionFilters: { allowedHostnames: [], blockedReferrerHosts: ["spam.example"] },
      });
      expect(res.status).toBe(503);
      const body = await res.text();
      expect(body).toBe('{"error":"Site settings are temporarily unavailable."}');
      expect(body).not.toContain("injected failure");
    } finally {
      await env.DB.prepare("DROP TRIGGER abort_filters_patch").run();
    }
    const row = await env.DB.prepare("SELECT collection_filters FROM sites WHERE domain = ?")
      .bind(domain)
      .first<{ collection_filters: string }>();
    expect(JSON.parse(row?.collection_filters ?? "{}")).toEqual({
      allowedHostnames: [],
      blockedReferrerHosts: [],
    });
  });

  test("an uppercase valid filter patch returns the stored domain", async () => {
    const domain = `uc${crypto.randomUUID().slice(0, 8)}.dev`;
    await req(BASE, "POST", { domain });
    const res = await req(`${BASE}/${domain.toUpperCase()}`, "PATCH", {
      collectionFilters: { allowedHostnames: [], blockedReferrerHosts: ["spam.example"] },
    });
    expect(res.status).toBe(200);
    expect((await res.json<{ domain: string }>()).domain).toBe(domain);
  });

  test("patch collection filters rejects empty patches, unknown keys and malformed hosts", async () => {
    const domain = `fv${crypto.randomUUID().slice(0, 8)}.dev`;
    await req(BASE, "POST", { domain });
    const valid = { allowedHostnames: [], blockedReferrerHosts: ["spam.example"] };

    expect((await req(`${BASE}/${domain}`, "PATCH", {})).status).toBe(400);
    expect(
      (
        await req(`${BASE}/${domain}`, "PATCH", {
          timezone: "Etc/UTC",
          collectionFilters: valid,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await req(`${BASE}/${domain}`, "PATCH", {
          collectionFilters: { ...valid, unexpected: true },
        })
      ).status,
    ).toBe(400);

    const malformed = [
      "https://spam.example",
      "spam.example/path",
      "spam.example:8443",
      "user@spam.example",
      "*.spam.example",
      "127.0.0.1",
      "localhost",
      "bad..spam.example",
      "-bad.spam.example",
      "bad\u0001spam.example",
    ];
    for (const host of malformed) {
      const res = await req(`${BASE}/${domain}`, "PATCH", {
        collectionFilters: { allowedHostnames: [], blockedReferrerHosts: [host] },
      });
      expect(res.status, host).toBe(400);
    }
  });

  test("patch collection filters enforces allowlist scope and bounds", async () => {
    const domain = `fb${crypto.randomUUID().slice(0, 8)}.dev`;
    await req(BASE, "POST", { domain });

    for (const host of [`not-${domain}`, "unrelated.example"]) {
      const res = await req(`${BASE}/${domain}`, "PATCH", {
        collectionFilters: { allowedHostnames: [host], blockedReferrerHosts: [] },
      });
      expect(res.status, host).toBe(400);
    }

    const tooMany = await req(`${BASE}/${domain}`, "PATCH", {
      collectionFilters: {
        allowedHostnames: [],
        blockedReferrerHosts: Array.from({ length: 16 }, () => "spam.example"),
      },
    });
    expect(tooMany.status).toBe(400);

    const longHost = (index: number) =>
      `${index}${"a".repeat(62)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(52)}.example`;
    const tooLarge = await req(`${BASE}/${domain}`, "PATCH", {
      collectionFilters: {
        allowedHostnames: [],
        blockedReferrerHosts: Array.from({ length: 7 }, (_, index) => longHost(index)),
      },
    });
    expect(tooLarge.status).toBe(400);
  });

  test("patch collection filters is owner-scoped and returns 404 across owners", async () => {
    const domain = `fo${crypto.randomUUID().slice(0, 8)}.dev`;
    await req(BASE, "POST", { domain });
    const otherCookie = await verifiedSessionCookie(`other-${crypto.randomUUID()}@example.com`);
    const res = await SELF.fetch(`${BASE}/${domain}`, {
      method: "PATCH",
      headers: { Cookie: otherCookie, "content-type": "application/json" },
      body: JSON.stringify({
        collectionFilters: { allowedHostnames: [], blockedReferrerHosts: ["spam.example"] },
      }),
    });
    expect(res.status).toBe(404);
    const row = await env.DB.prepare("SELECT collection_filters FROM sites WHERE domain = ?")
      .bind(domain)
      .first<{ collection_filters: string }>();
    expect(JSON.parse(row?.collection_filters ?? "{}")).toEqual({
      allowedHostnames: [],
      blockedReferrerHosts: [],
    });
  });

  test("corrupt stored collection filter data fails collection closed without logging raw JSON", async () => {
    const domain = `fc${crypto.randomUUID().slice(0, 8)}.dev`;
    await req(BASE, "POST", { domain });
    const corrupt = '{"allowedHostnames":"example.com","blockedReferrerHosts":[]}';
    await env.DB.prepare("UPDATE sites SET collection_filters = ? WHERE domain = ?")
      .bind(corrupt, domain)
      .run();

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const collect = await SELF.fetch(
        `https://worker.test/collect?sid=${domain}&h=${domain}&p=/&ht=1`,
        {
          headers: {
            "user-agent":
              "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
            "sec-ch-ua": '"Chromium";v="120"',
          },
        },
      );
      expect(collect.status).toBe(503);
    } finally {
      const logged = errorSpy.mock.calls.flat().join(" ");
      errorSpy.mockRestore();
      expect(logged).toContain("Stored collection filters are invalid.");
      expect(logged).not.toContain(corrupt);
    }
  });

  test("delete is case-insensitive on the domain", async () => {
    const domain = `mixed-${crypto.randomUUID().slice(0, 8)}.dev`;
    await req(BASE, "POST", { domain });
    const del = await req(`${BASE}/${domain.toUpperCase()}`, "DELETE");
    expect(del.status).toBe(200);
    const row = await env.DB.prepare("SELECT domain FROM sites WHERE domain = ?")
      .bind(domain)
      .first();
    expect(row).toBeNull();
  });

  test("delete → 200, collection fails closed, deletion job pending, re-create → 400; unknown → 404", async () => {
    const domain = `z${crypto.randomUUID().slice(0, 8)}.dev`;
    await req(BASE, "POST", { domain });

    const del = await req(`${BASE}/${domain}`, "DELETE");
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({
      deleted: true,
      site_key: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });

    // Collection fails closed for deleted sites, same as unknown ones.
    const collect = await SELF.fetch(`https://worker.test/collect?sid=${domain}&h=${domain}&p=/`, {
      headers: { "user-agent": "Mozilla/5.0 (Macintosh) Chrome/120 Safari/537.36" },
    });
    expect(collect.status).not.toBe(200);

    expect((await req(BASE, "POST", { domain })).status).toBe(400);
    expect(
      (await req(`${BASE}/gone-${crypto.randomUUID().slice(0, 8)}.dev`, "DELETE")).status,
    ).toBe(404);
  });

  test("delete cascades to the site's saved funnels", async () => {
    const domain = `cascade-${crypto.randomUUID().slice(0, 8)}.dev`;
    await req(BASE, "POST", { domain });
    const saved = await req("https://worker.test/api/dashboard/funnels", "POST", {
      intent: "create",
      site: domain,
      name: "Signup",
      steps: ["/", "signup"],
    });
    expect(saved.status).toBe(200);

    const site = await env.DB.prepare("SELECT site_key FROM sites WHERE domain = ?")
      .bind(domain)
      .first<{ site_key: string }>();
    const siteKey = site?.site_key ?? "";
    expect(siteKey).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/));
    const count = () =>
      env.DB.prepare("SELECT COUNT(*) AS n FROM saved_funnels WHERE site_id = ?")
        .bind(siteKey)
        .first<{ n: number }>();
    expect((await count())?.n).toBe(1);

    const del = await req(`${BASE}/${domain}`, "DELETE");
    expect(del.status).toBe(200);

    expect((await count())?.n).toBe(0);
  });
});
