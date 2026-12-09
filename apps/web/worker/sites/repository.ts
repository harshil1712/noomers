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

  async get(domain: string): Promise<Site | null> {
    const row = await this.database
      .prepare(
        `SELECT domain, site_key, tracker_id, timezone, tracker_script_configuration,
                    COALESCE((
                        SELECT json_group_array(property) FROM (
                            SELECT property FROM custom_properties
                            WHERE site_id = sites.domain ORDER BY property
                        )
                    ), '[]') AS custom_properties
                 FROM sites WHERE domain = ?`,
      )
      .bind(normalizeDomain(domain))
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
    if (!row.site_key) {
      throw new Error(`Site ${normalized} is missing site_key.`);
    }
    return { status: "active", siteKey: row.site_key };
  }

  async list(input: { after?: string; before?: string; limit?: number } = {}) {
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
             ${cursor ? `WHERE domain ${operator} ?` : ""}
             ORDER BY domain ${direction} LIMIT ?`,
    );
    const result = cursor
      ? await statement.bind(cursor, limit + 1).all<SiteRow>()
      : await statement.bind(limit + 1).all<SiteRow>();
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
    timezone?: string;
    trackerScriptConfiguration?: Partial<TrackerScriptConfiguration>;
  }): Promise<Site> {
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
    const tombstone = await this.database
      .prepare("SELECT domain FROM site_tombstones WHERE domain = ?")
      .bind(site.domain)
      .first();
    if (tombstone) {
      throw new Error("A deleted domain cannot be registered again.");
    }
    await this.database
      .prepare(
        `INSERT INTO sites (domain, site_key, tracker_id, timezone, tracker_script_configuration)
                 VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(
        site.domain,
        site.siteKey,
        site.trackerId,
        site.timezone,
        JSON.stringify(site.trackerScriptConfiguration),
      )
      .run();
    return site;
  }

  async update(
    currentDomain: string,
    input: {
      domain?: string;
      timezone?: string;
      trackerScriptConfiguration?: Partial<TrackerScriptConfiguration>;
    },
  ): Promise<Site | null> {
    const current = await this.get(currentDomain);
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
    await this.database.batch([
      this.database
        .prepare(
          `UPDATE sites SET domain = ?, timezone = ?,
                     tracker_script_configuration = ?, updated_at = ?
                     WHERE domain = ?`,
        )
        .bind(
          next.domain,
          next.timezone,
          JSON.stringify(next.trackerScriptConfiguration),
          new Date().toISOString(),
          current.domain,
        ),
      this.database
        .prepare("UPDATE goals SET site_id = ? WHERE site_id = ?")
        .bind(next.domain, current.domain),
    ]);
    return next;
  }

  async delete(domain: string): Promise<boolean> {
    const normalized = normalizeDomain(domain);
    const requestedAt = new Date().toISOString();
    const results = await this.database.batch([
      this.database
        .prepare(
          `INSERT OR IGNORE INTO site_tombstones (domain, site_key, deleted_at)
                     SELECT domain, site_key, ? FROM sites WHERE domain = ?`,
        )
        .bind(requestedAt, normalized),
      this.database.prepare("DELETE FROM goals WHERE site_id = ?").bind(normalized),
      this.database.prepare("DELETE FROM custom_properties WHERE site_id = ?").bind(normalized),
      this.database.prepare("DELETE FROM sites WHERE domain = ?").bind(normalized),
    ]);
    return Number(results[3].meta.changes || 0) > 0;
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
