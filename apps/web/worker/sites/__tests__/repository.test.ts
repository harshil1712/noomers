import { beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { SitesRepository, siteResponse } from "../repository";

describe("SitesRepository", () => {
  const first = vi.fn();
  const all = vi.fn();
  const run = vi.fn();
  const bind = vi.fn(() => ({ first, all, run }));
  const batch = vi.fn(async (stmts: unknown[]) =>
    (stmts as { run: () => unknown }[]).map(() => ({ meta: { changes: 1 } })),
  );
  const prepare = vi.fn(() => ({ bind }));
  const repository = new SitesRepository({ prepare, batch } as unknown as D1Database);

  beforeEach(() => {
    vi.clearAllMocks();
    first.mockResolvedValue(null);
    run.mockResolvedValue({ success: true, meta: { changes: 1 } });
  });

  test("creates normalized sites with resolved tracker settings", async () => {
    const site = await repository.create({
      domain: " Example.COM ",
      ownerId: "owner-1",
      timezone: "Europe/London",
      trackerScriptConfiguration: { outbound_links: true },
    });

    expect(site.domain).toBe("example.com");
    expect(site.siteKey).toBeTruthy();
    expect(site.siteKey).not.toBe(site.trackerId);
    expect(site.trackerId).toBeTruthy();
    expect(site.timezone).toBe("Europe/London");
    expect(site.trackerScriptConfiguration.outbound_links).toBe(true);
    expect(site.trackerScriptConfiguration.file_downloads).toBe(false);
    expect(bind).toHaveBeenCalledWith(
      "example.com",
      site.siteKey,
      site.trackerId,
      "Europe/London",
      JSON.stringify(site.trackerScriptConfiguration),
      "owner-1",
      "domain",
      null,
    );
    const response = siteResponse(site);
    expect(response).toMatchObject({
      domain: "example.com",
      custom_properties: [],
      tracker_script_configuration: {
        id: site.trackerId,
        outbound_links: true,
      },
    });
    expect(JSON.stringify(response)).not.toContain(site.siteKey);
  });

  test("hydrates defaults around stored tracker settings", async () => {
    first.mockResolvedValue({
      domain: "example.com",
      site_key: "key-1",
      tracker_id: "tracker-1",
      timezone: "Etc/UTC",
      tracker_script_configuration: '{"form_submissions":true}',
      custom_properties: '["author","title"]',
      collection_filters: '{"allowedHostnames":[],"blockedReferrerHosts":[]}',
    });

    const site = await repository.get("EXAMPLE.COM", "owner-1");
    expect(bind).toHaveBeenCalledWith("example.com", "owner-1");
    expect(site?.siteKey).toBe("key-1");
    expect(site?.trackerScriptConfiguration).toMatchObject({
      form_submissions: true,
      outbound_links: false,
    });
    expect(site?.customProperties).toEqual(["author", "title"]);
  });

  test("rejects rows missing a site_key", async () => {
    first.mockResolvedValue({
      domain: "example.com",
      site_key: null,
      tracker_id: "tracker-1",
      timezone: "Etc/UTC",
      tracker_script_configuration: "{}",
      custom_properties: "[]",
      collection_filters: '{"allowedHostnames":[],"blockedReferrerHosts":[]}',
    });

    await expect(repository.get("example.com", "owner-1")).rejects.toThrow("missing site_key");
  });

  test("reports active collection status with its site_key", async () => {
    first.mockResolvedValue({
      tombstoned: 0,
      site_key: "key-1",
      domain: "example.com",
      matches: 1,
      collection_filters: '{"allowedHostnames":[],"blockedReferrerHosts":[]}',
    });
    await expect(repository.collectionStatus("EXAMPLE.COM")).resolves.toEqual({
      status: "active",
      siteKey: "key-1",
      domain: "example.com",
      ownerId: null,
      collectionFilters: { allowedHostnames: [], blockedReferrerHosts: [] },
    });
    expect(bind).toHaveBeenCalledWith("example.com");
  });

  test.each([
    ["deleted", { tombstoned: 1, site_key: null, domain: "example.com", matches: 0 }],
    ["unknown", { tombstoned: 0, site_key: null, domain: null, matches: 0 }, { status: "unknown" }],
    [
      "ambiguous",
      { tombstoned: 0, site_key: "key-1", domain: "example.com", matches: 2 },
      { status: "unknown" },
    ],
  ])("reports %s collection status", async (_name, row, expected) => {
    first.mockResolvedValue(row);
    await expect(repository.collectionStatus("EXAMPLE.COM")).resolves.toEqual(
      expected ?? { status: _name },
    );
    expect(bind).toHaveBeenCalledWith("example.com");
  });

  test.each(["domain", "tracker_id"] as const)(
    "collection status selects and parses filters in %s identity mode",
    async (mode) => {
      first.mockResolvedValue({
        tombstoned: 0,
        site_key: "key-1",
        domain: "example.com",
        owner_id: "owner-1",
        matches: 1,
        collection_filters:
          '{"allowedHostnames":["example.com"],"blockedReferrerHosts":["spam.example"]}',
      });
      const scoped = new SitesRepository({ prepare, batch } as unknown as D1Database, mode);

      await expect(
        scoped.collectionStatus(mode === "domain" ? "example.com" : "tracker-1"),
      ).resolves.toEqual({
        status: "active",
        siteKey: "key-1",
        domain: "example.com",
        ownerId: "owner-1",
        collectionFilters: {
          allowedHostnames: ["example.com"],
          blockedReferrerHosts: ["spam.example"],
        },
      });
      expect(prepare).toHaveBeenCalledWith(expect.stringContaining("collection_filters"));
    },
  );

  test("corrupt stored filters throw one generic error without raw JSON", async () => {
    const corrupt = '{"allowedHostnames":"example.com","blockedReferrerHosts":[]}';
    first.mockResolvedValue({
      tombstoned: 0,
      site_key: "key-1",
      domain: "example.com",
      owner_id: "owner-1",
      matches: 1,
      collection_filters: corrupt,
    });

    await expect(repository.collectionStatus("example.com")).rejects.toThrow(
      /^Stored collection filters are invalid\.$/,
    );
    await expect(repository.collectionStatus("example.com")).rejects.not.toThrow(corrupt);
  });

  test.each([
    ["null", null],
    ["undefined", undefined],
    ["empty", ""],
    ["out-of-scope", '{"allowedHostnames":["other.example"],"blockedReferrerHosts":[]}'],
    ["duplicate", '{"allowedHostnames":["example.com","example.com"],"blockedReferrerHosts":[]}'],
    [
      "noncanonical",
      '{"allowedHostnames":["EXAMPLE.COM"],"blockedReferrerHosts":["WWW.spam.example"]}',
    ],
  ])("rejects %s stored filters without exposing contents", async (_name, stored) => {
    first.mockResolvedValue({
      tombstoned: 0,
      site_key: "key-1",
      domain: "example.com",
      owner_id: "owner-1",
      matches: 1,
      collection_filters: stored,
    });

    await expect(repository.collectionStatus("example.com")).rejects.toThrow(
      /^Stored collection filters are invalid\.$/,
    );
  });

  test("the default stored policy resolves to fresh empty arrays", async () => {
    first.mockResolvedValue({
      tombstoned: 0,
      site_key: "key-1",
      domain: "example.com",
      owner_id: "owner-1",
      matches: 1,
      collection_filters: '{"allowedHostnames":[],"blockedReferrerHosts":[]}',
    });

    const firstStatus = await repository.collectionStatus("example.com");
    const secondStatus = await repository.collectionStatus("example.com");
    if (firstStatus.status !== "active" || secondStatus.status !== "active") {
      throw new Error("expected active statuses");
    }
    expect(firstStatus.collectionFilters).toEqual({
      allowedHostnames: [],
      blockedReferrerHosts: [],
    });
    expect(firstStatus.collectionFilters.allowedHostnames).not.toBe(
      secondStatus.collectionFilters.allowedHostnames,
    );
    expect(firstStatus.collectionFilters.blockedReferrerHosts).not.toBe(
      secondStatus.collectionFilters.blockedReferrerHosts,
    );
    firstStatus.collectionFilters.allowedHostnames.push("polluted.example");
    expect(secondStatus.collectionFilters.allowedHostnames).toEqual([]);
  });

  test("updateCollectionFilters uses a dedicated owner-scoped update", async () => {
    run.mockResolvedValue({ success: true, meta: { changes: 1 } });
    const filters = {
      allowedHostnames: ["example.com"],
      blockedReferrerHosts: ["spam.example"],
    };

    await expect(
      repository.updateCollectionFilters(" EXAMPLE.COM ", " owner-1 ", filters),
    ).resolves.toBe(true);
    const sql = prepare.mock.calls.at(-1)?.[0];
    expect(sql).toContain("UPDATE sites SET collection_filters = ?, updated_at = ?");
    expect(sql).not.toContain("timezone =");
    expect(sql).not.toContain("tracker_script_configuration");
    expect(bind).toHaveBeenCalledWith(
      JSON.stringify(filters),
      expect.any(String),
      "example.com",
      "owner-1",
    );
  });

  test("updateCollectionFilters returns false for cross-owner or invalid domains", async () => {
    run.mockResolvedValue({ success: true, meta: { changes: 0 } });
    await expect(
      repository.updateCollectionFilters("example.com", "owner-1", {
        allowedHostnames: [],
        blockedReferrerHosts: [],
      }),
    ).resolves.toBe(false);
    await expect(
      repository.updateCollectionFilters("https://example.com", "owner-1", {
        allowedHostnames: [],
        blockedReferrerHosts: [],
      }),
    ).resolves.toBe(false);
  });

  test("reports unknown status for invalid domains without hitting D1", async () => {
    await expect(repository.collectionStatus("https://example.com")).resolves.toEqual({
      status: "unknown",
    });
    expect(prepare).not.toHaveBeenCalled();
  });

  test("rows with a null site_key resolve as unknown, never active", async () => {
    // A site row without a site_key can never reach the active branch.
    first.mockResolvedValue({ tombstoned: 0, site_key: null, domain: "example.com", matches: 1 });
    await expect(repository.collectionStatus("example.com")).resolves.toEqual({
      status: "unknown",
    });
  });

  test("returns stable forward pagination cursors", async () => {
    all.mockResolvedValue({
      results: ["a.com", "b.com", "c.com"].map((domain) => ({
        domain,
        site_key: `key-${domain}`,
        tracker_id: `tracker-${domain}`,
        timezone: "Etc/UTC",
        tracker_script_configuration: "{}",
        collection_filters: '{"allowedHostnames":[],"blockedReferrerHosts":[]}',
      })),
    });

    const page = await repository.list({ ownerId: "owner-1", limit: 2 });
    expect(page.sites.map((site) => site.domain)).toEqual(["a.com", "b.com"]);
    expect(page.sites[0].siteKey).toBe("key-a.com");
    expect(page.after).toBe("b.com");
    expect(page.before).toBeNull();
  });

  test("rejects invalid domains, timezones, and tracker options", async () => {
    await expect(
      repository.create({ domain: "https://example.com", ownerId: "owner-1" }),
    ).rejects.toThrow("valid domain");
    await expect(
      repository.create({ domain: "example.com", ownerId: "owner-1", timezone: "Moon/Base" }),
    ).rejects.toThrow("IANA timezone");
    await expect(
      repository.create({
        domain: "example.com",
        ownerId: "owner-1",
        trackerScriptConfiguration: { outbound_links: "yes" as never },
      }),
    ).rejects.toThrow("must be a boolean");
    expect(prepare).not.toHaveBeenCalled();
  });

  test("rejects domain renames before mutating D1", async () => {
    first.mockResolvedValue({
      domain: "example.com",
      site_key: "key-1",
      tracker_id: "tracker-1",
      timezone: "Etc/UTC",
      tracker_script_configuration: "{}",
      collection_filters: '{"allowedHostnames":[],"blockedReferrerHosts":[]}',
    });

    await expect(
      repository.update("example.com", "owner-1", {
        domain: "renamed.example.com",
      }),
    ).rejects.toThrow("not supported");
    expect(run).not.toHaveBeenCalled();
  });

  test("partial update preserves tracker config and site_key", async () => {
    const existing = {
      domain: "example.com",
      site_key: "key-1",
      tracker_id: "tracker-1",
      timezone: "Europe/Berlin",
      tracker_script_configuration: JSON.stringify({
        outbound_links: true,
        file_downloads: false,
      }),
      custom_properties: "[]",
      collection_filters: '{"allowedHostnames":[],"blockedReferrerHosts":[]}',
    };
    first.mockResolvedValue(existing);

    const site = await repository.update("example.com", "owner-1", {
      trackerScriptConfiguration: { file_downloads: true },
    });

    expect(site?.siteKey).toBe("key-1");
    expect(site?.timezone).toBe("Europe/Berlin");
    expect(site?.trackerScriptConfiguration.outbound_links).toBe(true);
    expect(site?.trackerScriptConfiguration.file_downloads).toBe(true);
    expect(bind).toHaveBeenCalledWith(
      "Europe/Berlin",
      expect.stringContaining('"outbound_links":true'),
      expect.any(String),
      "example.com",
      "owner-1",
    );
  });

  test("update without a timezone keeps the stored value", async () => {
    first.mockResolvedValue({
      domain: "example.com",
      site_key: "key-1",
      tracker_id: "tracker-1",
      timezone: "Etc/UTC",
      tracker_script_configuration: "{}",
      custom_properties: "[]",
      collection_filters: '{"allowedHostnames":[],"blockedReferrerHosts":[]}',
    });
    const site = await repository.update("example.com", "owner-1", {});
    expect(site?.siteKey).toBe("key-1");
    expect(site?.timezone).toBe("Etc/UTC");
    expect(bind).toHaveBeenCalledWith(
      "Etc/UTC",
      expect.any(String),
      expect.any(String),
      "example.com",
      "owner-1",
    );
  });

  test("prevents deleted domains from being registered again", async () => {
    run.mockResolvedValueOnce({ meta: { changes: 0 } });
    first.mockResolvedValueOnce({ tombstoned: 1, existing: 0, owned: 0 });

    await expect(repository.create({ domain: "example.com", ownerId: "owner-1" })).rejects.toThrow(
      "cannot be registered again",
    );
    expect(prepare).toHaveBeenCalledTimes(2);
  });

  test("sanitizes the duplicate-domain insert error", async () => {
    run.mockRejectedValueOnce(new Error("UNIQUE constraint failed: sites.owner_id, sites.domain"));

    await expect(repository.create({ domain: "example.com", ownerId: "owner-1" })).rejects.toThrow(
      "This domain is already registered.",
    );
  });

  test("classifies a same-owner duplicate via the follow-up read", async () => {
    run.mockResolvedValueOnce({ meta: { changes: 0 } });
    first.mockResolvedValueOnce({ tombstoned: 0, existing: 1, owned: 1 });

    await expect(repository.create({ domain: "example.com", ownerId: "owner-1" })).rejects.toThrow(
      "This domain is already registered.",
    );
  });

  test("enforces an owned-site cap with a dedicated error", async () => {
    run.mockResolvedValueOnce({ meta: { changes: 0 } });
    first.mockResolvedValueOnce({ tombstoned: 0, existing: 0, owned: 1 });

    await expect(
      repository.create({ domain: "example.com", ownerId: "owner-1", maxOwnedSites: 1 }),
    ).rejects.toThrow("site limit");
  });

  test("atomically tombstones and removes only owned configuration, returning the site key", async () => {
    const batch = vi.fn().mockResolvedValue([
      { meta: { changes: 1 }, results: [] },
      { meta: { changes: 1 }, results: [] },
      { meta: { changes: 1 }, results: [{ site_key: "key-1" }] },
    ]);
    const deletionRepository = new SitesRepository({
      prepare,
      batch,
    } as unknown as D1Database);

    await expect(deletionRepository.delete("example.com", "owner-1")).resolves.toBe("key-1");
    expect(batch).toHaveBeenCalledOnce();
    expect(prepare).toHaveBeenCalledWith(
      expect.stringContaining(
        "INSERT INTO site_tombstones (domain, site_key, tracker_id, owner_id, deleted_at)",
      ),
    );
    expect(prepare).toHaveBeenCalledWith(
      expect.stringContaining("DELETE FROM goals WHERE site_id ="),
    );
    expect(prepare).toHaveBeenCalledWith(
      "DELETE FROM sites WHERE domain = ? AND owner_id = ? RETURNING site_key",
    );
  });

  test("invalid domains return null for owned lookups and deletes without hitting D1", async () => {
    await expect(repository.get("https://example.com", "owner-1")).resolves.toBeNull();
    await expect(repository.delete("https://example.com", "owner-1")).resolves.toBeNull();
    expect(prepare).not.toHaveBeenCalled();
  });

  test("blank owners are rejected before create, read, list, update, or delete", async () => {
    await expect(repository.create({ domain: "example.com", ownerId: " " })).rejects.toThrow(
      "ownerId is required",
    );
    await expect(repository.get("example.com", " ")).rejects.toThrow("ownerId is required");
    await expect(repository.list({ ownerId: " " })).rejects.toThrow("ownerId is required");
    await expect(repository.update("example.com", " ", {})).rejects.toThrow("ownerId is required");
    await expect(repository.delete("example.com", " ")).rejects.toThrow("ownerId is required");
  });
});
