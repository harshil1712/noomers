export interface TrackerScriptConfiguration {
  installation_type: "wordpress" | "manual" | "gtm" | null;
  track_404_pages: boolean;
  hash_based_routing: boolean;
  outbound_links: boolean;
  file_downloads: boolean;
  revenue_tracking: boolean;
  tagged_events: boolean;
  form_submissions: boolean;
  pageview_props: boolean;
}

export interface Site {
  domain: string;
  siteKey: string;
  trackerId: string;
  timezone: string;
  customProperties: string[];
  trackerScriptConfiguration: TrackerScriptConfiguration;
}

interface SiteRow {
  domain: string;
  site_key: string | null;
  tracker_id: string;
  timezone: string;
  custom_properties?: string;
  tracker_script_configuration: string;
}

export type SiteCollectionStatus =
  | { status: "active"; siteKey: string }
  | { status: "deleted" }
  | { status: "unknown" };

interface SiteCollectionStatusRow {
  status: "active" | "deleted" | "unknown";
  site_key: string | null;
}

const DEFAULT_TRACKER_CONFIGURATION: TrackerScriptConfiguration = {
  installation_type: null,
  track_404_pages: false,
  hash_based_routing: false,
  outbound_links: false,
  file_downloads: false,
  revenue_tracking: false,
  tagged_events: false,
  form_submissions: false,
  pageview_props: false,
};

export function normalizeDomain(value: string): string {
  const domain = value.trim().toLowerCase();
  if (!domain || domain.length > 253 || /[\s/:]/.test(domain)) {
    throw new Error("A valid domain is required.");
  }
  return domain;
}

function normalizeTimezone(value?: string): string {
  const timezone = value?.trim() || "Etc/UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format();
  } catch {
    throw new Error("A valid IANA timezone is required.");
  }
  return timezone;
}

function mergeTrackerConfiguration(
  current: TrackerScriptConfiguration,
  input?: Partial<TrackerScriptConfiguration>,
): TrackerScriptConfiguration {
  if (!input) return current;
  const result = { ...current };
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(DEFAULT_TRACKER_CONFIGURATION, key)) {
      throw new Error(`Unknown tracker script option: ${key}`);
    }
    if (key === "installation_type") {
      if (!["wordpress", "manual", "gtm", null].includes(value as never)) {
        throw new Error("Invalid installation_type.");
      }
    } else if (typeof value !== "boolean") {
      throw new Error(`Tracker script option ${key} must be a boolean.`);
    }
    Object.assign(result, { [key]: value });
  }
  return result;
}

function toSite(row: SiteRow): Site {
  let stored: Partial<TrackerScriptConfiguration> = {};
  let customProperties: string[] = [];
  try {
    stored = JSON.parse(row.tracker_script_configuration);
  } catch {
    stored = {};
  }
  try {
    customProperties = JSON.parse(row.custom_properties || "[]");
  } catch {
    customProperties = [];
  }
  if (!row.site_key) {
    throw new Error(`Site ${row.domain} is missing site_key.`);
  }
  return {
    domain: row.domain,
    siteKey: row.site_key,
    trackerId: row.tracker_id,
    timezone: row.timezone,
    customProperties,
    trackerScriptConfiguration: mergeTrackerConfiguration(DEFAULT_TRACKER_CONFIGURATION, stored),
  };
}

export class SitesRepository {
  constructor(private database: D1Database) {}

  private owner(ownerId: string): string {
    const owner = ownerId.trim();
    if (!owner) throw new Error("ownerId is required.");
    return owner;
  }

  async get(domain: string, ownerId: string): Promise<Site | null> {
    let normalized: string;
    try {
      normalized = normalizeDomain(domain);
    } catch {
      return null;
    }
    const owner = this.owner(ownerId);
    const row = await this.database
      .prepare(
        `SELECT domain, site_key, tracker_id, timezone, tracker_script_configuration,
                    COALESCE((
                        SELECT json_group_array(property) FROM (
                            SELECT property FROM custom_properties
                            WHERE site_id = sites.domain ORDER BY property
                        )
                    ), '[]') AS custom_properties
                 FROM sites WHERE domain = ? AND owner_id = ?`,
      )
      .bind(normalized, owner)
      .first<SiteRow>();
    return row ? toSite(row) : null;
  }

  async collectionStatus(domain: string): Promise<SiteCollectionStatus> {
    let normalized: string;
    try {
      normalized = normalizeDomain(domain);
    } catch {
      return { status: "unknown" };
    }
    const row = await this.database
      .prepare(
        `SELECT
                    CASE
                        WHEN EXISTS (SELECT 1 FROM site_tombstones WHERE domain = ?1) THEN 'deleted'
                        WHEN site_key IS NOT NULL THEN 'active'
                        ELSE 'unknown'
                    END AS status,
                    site_key
                 FROM (SELECT (SELECT site_key FROM sites WHERE domain = ?1) AS site_key)`,
      )
      .bind(normalized)
      .first<SiteCollectionStatusRow>();
    if (!row || row.status === "unknown") {
      return { status: "unknown" };
    }
    if (row.status === "deleted") {
      return { status: "deleted" };
    }
    if (row.status !== "active" || !row.site_key) {
      return { status: "unknown" };
    }
    return { status: "active", siteKey: row.site_key };
  }

  async list(input: { ownerId: string; after?: string; before?: string; limit?: number }) {
    const owner = this.owner(input.ownerId);
    const limit = input.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new Error("limit must be between 1 and 100.");
    }
    if (input.after && input.before) {
      throw new Error("Use either after or before, not both.");
    }
    const cursor = input.after || input.before;
    const operator = input.before ? "<" : ">";
    const direction = input.before ? "DESC" : "ASC";
    const statement = this.database.prepare(
      `SELECT domain, site_key, tracker_id, timezone, tracker_script_configuration,
                COALESCE((
                    SELECT json_group_array(property) FROM (
                        SELECT property FROM custom_properties
                        WHERE site_id = sites.domain ORDER BY property
                    )
                ), '[]') AS custom_properties
             FROM sites
             WHERE owner_id = ?${cursor ? ` AND domain ${operator} ?` : ""}
             ORDER BY domain ${direction} LIMIT ?`,
    );
    const result = cursor
      ? await statement.bind(owner, cursor, limit + 1).all<SiteRow>()
      : await statement.bind(owner, limit + 1).all<SiteRow>();
    const hasMore = result.results.length > limit;
    let rows = result.results.slice(0, limit);
    if (input.before) rows = rows.reverse();
    return {
      sites: rows.map(toSite),
      after: input.before
        ? rows.at(-1)?.domain || null
        : hasMore
          ? rows.at(-1)?.domain || null
          : null,
      before: input.before
        ? hasMore
          ? rows[0]?.domain || null
          : null
        : input.after
          ? rows[0]?.domain || null
          : null,
      limit,
    };
  }

  async create(input: {
    domain: string;
    ownerId: string;
    timezone?: string;
    trackerScriptConfiguration?: Partial<TrackerScriptConfiguration>;
  }): Promise<Site> {
    const owner = this.owner(input.ownerId);
    const site: Site = {
      domain: normalizeDomain(input.domain),
      siteKey: crypto.randomUUID(),
      trackerId: crypto.randomUUID(),
      timezone: normalizeTimezone(input.timezone),
      customProperties: [],
      trackerScriptConfiguration: mergeTrackerConfiguration(
        DEFAULT_TRACKER_CONFIGURATION,
        input.trackerScriptConfiguration,
      ),
    };
    const result = await this.database
      .prepare(
        `INSERT INTO sites (domain, site_key, tracker_id, timezone, tracker_script_configuration, owner_id)
                 SELECT ?1, ?2, ?3, ?4, ?5, ?6
                 WHERE NOT EXISTS (SELECT 1 FROM site_tombstones WHERE domain = ?1)`,
      )
      .bind(
        site.domain,
        site.siteKey,
        site.trackerId,
        site.timezone,
        JSON.stringify(site.trackerScriptConfiguration),
        owner,
      )
      .run()
      .catch((error: unknown) => {
        if (
          error instanceof Error &&
          error.message.includes("UNIQUE constraint failed: sites.domain")
        ) {
          throw new Error("This domain is already registered.");
        }
        throw error;
      });
    if (result.meta.changes === 0) {
      throw new Error("A deleted domain cannot be registered again.");
    }
    return site;
  }

  async update(
    currentDomain: string,
    ownerId: string,
    input: {
      domain?: string;
      timezone?: string;
      trackerScriptConfiguration?: Partial<TrackerScriptConfiguration>;
    },
  ): Promise<Site | null> {
    const owner = this.owner(ownerId);
    const current = await this.get(currentDomain, owner);
    if (!current) return null;
    if (input.domain && normalizeDomain(input.domain) !== current.domain) {
      throw new Error("Changing a site's domain is not supported.");
    }
    const next: Site = {
      domain: current.domain,
      siteKey: current.siteKey,
      trackerId: current.trackerId,
      timezone: input.timezone ? normalizeTimezone(input.timezone) : current.timezone,
      customProperties: current.customProperties,
      trackerScriptConfiguration: mergeTrackerConfiguration(
        current.trackerScriptConfiguration,
        input.trackerScriptConfiguration,
      ),
    };
    const result = await this.database
      .prepare(
        `UPDATE sites SET timezone = ?, tracker_script_configuration = ?, updated_at = ?
                 WHERE domain = ? AND owner_id = ?`,
      )
      .bind(
        next.timezone,
        JSON.stringify(next.trackerScriptConfiguration),
        new Date().toISOString(),
        current.domain,
        owner,
      )
      .run();
    return Number(result.meta.changes || 0) > 0 ? next : null;
  }

  /** Atomically tombstone and delete only an owned site. Returns the deleted site's key. */
  async delete(domain: string, ownerId: string): Promise<string | null> {
    let normalized: string;
    try {
      normalized = normalizeDomain(domain);
    } catch {
      return null;
    }
    const owner = this.owner(ownerId);
    const requestedAt = new Date().toISOString();
    const results = await this.database.batch<{ site_key?: string }>([
      this.database
        .prepare(
          `INSERT OR IGNORE INTO site_tombstones (domain, site_key, deleted_at)
                     SELECT domain, site_key, ? FROM sites WHERE domain = ? AND owner_id = ?`,
        )
        .bind(requestedAt, normalized, owner),
      this.database
        .prepare(
          `DELETE FROM goals WHERE site_id = ?1 AND EXISTS
                     (SELECT 1 FROM sites WHERE domain = ?1 AND owner_id = ?2)`,
        )
        .bind(normalized, owner),
      this.database
        .prepare(
          `DELETE FROM custom_properties WHERE site_id = ?1 AND EXISTS
                     (SELECT 1 FROM sites WHERE domain = ?1 AND owner_id = ?2)`,
        )
        .bind(normalized, owner),
      this.database
        .prepare("DELETE FROM sites WHERE domain = ? AND owner_id = ? RETURNING site_key")
        .bind(normalized, owner),
    ]);
    return results[3].results[0]?.site_key ?? null;
  }
}

export function siteResponse(site: Site) {
  return {
    domain: site.domain,
    timezone: site.timezone,
    custom_properties: site.customProperties || [],
    tracker_script_configuration: {
      id: site.trackerId,
      ...site.trackerScriptConfiguration,
    },
  };
}
