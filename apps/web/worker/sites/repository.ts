import { z } from "zod";
import { InvalidInputError } from "../lib/context";
import {
  emptyCollectionFilters,
  normalizeCollectionFilters,
  type CollectionFilters,
} from "../../src/lib/collection-filters";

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
  createdAt: number;
  customProperties: string[];
  trackerScriptConfiguration: TrackerScriptConfiguration;
  collectionFilters: CollectionFilters;
}

interface SiteRow {
  domain: string;
  site_key: string | null;
  tracker_id: string;
  timezone: string;
  created_at: number;
  custom_properties?: string;
  tracker_script_configuration: string;
  collection_filters: string;
}

export type SiteIdentityMode = "domain" | "tracker_id";

export type SiteCollectionStatus =
  | {
      status: "active";
      siteKey: string;
      domain: string;
      ownerId: string | null;
      collectionFilters: CollectionFilters;
    }
  | { status: "deleted" }
  | { status: "unknown" };

interface SiteCollectionStatusRow {
  tombstoned: number;
  site_key: string | null;
  domain: string | null;
  owner_id: string | null;
  matches?: number;
  collection_filters: string | null;
}

export class SiteLimitError extends InvalidInputError {}
export class SiteConflictError extends InvalidInputError {}
export class InvalidTimezoneError extends InvalidInputError {}

export const collectionFiltersSchema = z
  .object({
    allowedHostnames: z.array(z.string()),
    blockedReferrerHosts: z.array(z.string()),
  })
  .strict();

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
    throw new InvalidInputError("A valid domain is required.");
  }
  return domain;
}

const INVALID_STORED_FILTERS = "Stored collection filters are invalid.";
const defaultPolicy = JSON.stringify(emptyCollectionFilters());

/** Parse a stored policy without exposing its raw JSON in errors. Corrupt or
 * non-canonical data is invalid because collection must fail closed. */
function parseStoredCollectionFilters(
  serialized: string | null,
  domain: string,
): CollectionFilters {
  if (serialized === defaultPolicy) return emptyCollectionFilters();
  try {
    if (serialized) {
      const input = collectionFiltersSchema.parse(JSON.parse(serialized));
      const result = normalizeCollectionFilters(input, domain);
      if (result.ok && JSON.stringify(result.filters) === JSON.stringify(input)) {
        return result.filters;
      }
    }
  } catch {
    /* Never expose stored policy contents. */
  }
  throw new Error(INVALID_STORED_FILTERS);
}

function normalizeTimezone(value?: string): string {
  const timezone = value?.trim() || "Etc/UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format();
  } catch {
    throw new InvalidTimezoneError("A valid IANA timezone is required.");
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
      throw new InvalidInputError(`Unknown tracker script option: ${key}`);
    }
    if (key === "installation_type") {
      if (!["wordpress", "manual", "gtm", null].includes(value as never)) {
        throw new InvalidInputError("Invalid installation_type.");
      }
    } else if (typeof value !== "boolean") {
      throw new InvalidInputError(`Tracker script option ${key} must be a boolean.`);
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
    createdAt: row.created_at,
    customProperties,
    trackerScriptConfiguration: mergeTrackerConfiguration(DEFAULT_TRACKER_CONFIGURATION, stored),
    collectionFilters: parseStoredCollectionFilters(row.collection_filters, row.domain),
  };
}

export class SitesRepository {
  constructor(
    private database: D1Database,
    private mode: SiteIdentityMode = "domain",
  ) {}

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
        `SELECT domain, site_key, tracker_id, timezone, tracker_script_configuration, collection_filters,
                    unixepoch(created_at) * 1000 AS created_at,
                    COALESCE((
                        SELECT json_group_array(property) FROM (
                            SELECT property FROM custom_properties
                            WHERE site_id = sites.site_key ORDER BY property
                        )
                    ), '[]') AS custom_properties
                 FROM sites WHERE domain = ? AND owner_id = ?`,
      )
      .bind(normalized, owner)
      .first<SiteRow>();
    return row ? toSite(row) : null;
  }

  /** Collection-time identity lookup. One selector column only — never a
   * dual domain/tracker fallback. Tombstones win on the same selector. */
  async collectionStatus(sid: string): Promise<SiteCollectionStatus> {
    if (this.mode === "tracker_id") {
      if (!sid || sid !== sid.trim() || sid.length > 64) return { status: "unknown" };
      const row = await this.database
        .prepare(
          `SELECT
                      EXISTS(SELECT 1 FROM site_tombstones WHERE tracker_id = ?1) AS tombstoned,
                      (SELECT site_key FROM sites WHERE tracker_id = ?1) AS site_key,
                      (SELECT domain FROM sites WHERE tracker_id = ?1) AS domain,
                      (SELECT owner_id FROM sites WHERE tracker_id = ?1) AS owner_id,
                      (SELECT collection_filters FROM sites WHERE tracker_id = ?1) AS collection_filters`,
        )
        .bind(sid)
        .first<SiteCollectionStatusRow>();
      if (row?.tombstoned) return { status: "deleted" };
      if (!row || !row.site_key || !row.domain) return { status: "unknown" };
      return {
        status: "active",
        siteKey: row.site_key,
        domain: row.domain,
        ownerId: row.owner_id ?? null,
        collectionFilters: parseStoredCollectionFilters(row.collection_filters, row.domain),
      };
    }
    let normalized: string;
    try {
      normalized = normalizeDomain(sid);
    } catch {
      return { status: "unknown" };
    }
    const row = await this.database
      .prepare(
        `SELECT
                    EXISTS(SELECT 1 FROM site_tombstones WHERE domain = ?1) AS tombstoned,
                    (SELECT site_key FROM sites WHERE domain = ?1) AS site_key,
                    (SELECT domain FROM sites WHERE domain = ?1) AS domain,
                    (SELECT owner_id FROM sites WHERE domain = ?1) AS owner_id,
                    (SELECT collection_filters FROM sites WHERE domain = ?1) AS collection_filters,
                    (SELECT COUNT(*) FROM sites WHERE domain = ?1) AS matches`,
      )
      .bind(normalized)
      .first<SiteCollectionStatusRow>();
    if (row?.tombstoned) return { status: "deleted" };
    if (!row || row.matches !== 1 || !row.site_key || !row.domain) {
      return { status: "unknown" };
    }
    return {
      status: "active",
      siteKey: row.site_key,
      domain: row.domain,
      ownerId: row.owner_id ?? null,
      collectionFilters: parseStoredCollectionFilters(row.collection_filters, row.domain),
    };
  }

  async list(input: { ownerId: string; after?: string; before?: string; limit?: number }) {
    const owner = this.owner(input.ownerId);
    const limit = input.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new InvalidInputError("limit must be between 1 and 100.");
    }
    if (input.after && input.before) {
      throw new InvalidInputError("Use either after or before, not both.");
    }
    const cursor = input.after || input.before;
    const operator = input.before ? "<" : ">";
    const direction = input.before ? "DESC" : "ASC";
    const statement = this.database.prepare(
      `SELECT domain, site_key, tracker_id, timezone, tracker_script_configuration, collection_filters,
                unixepoch(created_at) * 1000 AS created_at,
                COALESCE((
                    SELECT json_group_array(property) FROM (
                        SELECT property FROM custom_properties
                        WHERE site_id = sites.site_key ORDER BY property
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
    maxOwnedSites?: number;
  }): Promise<Site> {
    const owner = this.owner(input.ownerId);
    let cap: number | null = null;
    if (input.maxOwnedSites !== undefined) {
      if (!Number.isSafeInteger(input.maxOwnedSites) || input.maxOwnedSites <= 0) {
        throw new Error("maxOwnedSites must be a positive safe integer.");
      }
      cap = input.maxOwnedSites;
    }
    const site: Site = {
      domain: normalizeDomain(input.domain),
      siteKey: crypto.randomUUID(),
      trackerId: crypto.randomUUID(),
      timezone: normalizeTimezone(input.timezone),
      createdAt: Date.now(),
      customProperties: [],
      trackerScriptConfiguration: mergeTrackerConfiguration(
        DEFAULT_TRACKER_CONFIGURATION,
        input.trackerScriptConfiguration,
      ),
      collectionFilters: emptyCollectionFilters(),
    };
    const result = await this.database
      .prepare(
        `INSERT INTO sites (domain, site_key, tracker_id, timezone, tracker_script_configuration, owner_id)
                 SELECT ?1, ?2, ?3, ?4, ?5, ?6
                 WHERE NOT EXISTS (SELECT 1 FROM site_tombstones WHERE domain = ?1 AND (?7 = 'domain' OR owner_id = ?6))
                   AND NOT EXISTS (SELECT 1 FROM sites WHERE domain = ?1 AND (?7 = 'domain' OR owner_id = ?6))
                   AND (?8 IS NULL OR (SELECT COUNT(*) FROM sites WHERE owner_id = ?6) < ?8)`,
      )
      .bind(
        site.domain,
        site.siteKey,
        site.trackerId,
        site.timezone,
        JSON.stringify(site.trackerScriptConfiguration),
        owner,
        this.mode,
        cap,
      )
      .run()
      .catch((error: unknown) => {
        if (
          error instanceof Error &&
          error.message.includes("UNIQUE constraint failed: sites.owner_id, sites.domain")
        ) {
          throw new SiteConflictError("This domain is already registered.");
        }
        throw error;
      });
    if (result.meta.changes === 0) {
      const state = await this.database
        .prepare(
          `SELECT
                      EXISTS(SELECT 1 FROM site_tombstones WHERE domain = ?1 AND (?2 = 'domain' OR owner_id = ?3)) AS tombstoned,
                      EXISTS(SELECT 1 FROM sites WHERE domain = ?1 AND (?2 = 'domain' OR owner_id = ?3)) AS existing,
                      (SELECT COUNT(*) FROM sites WHERE owner_id = ?3) AS owned`,
        )
        .bind(site.domain, this.mode, owner)
        .first<{ tombstoned: number; existing: number; owned: number }>();
      if (state?.existing) {
        throw new SiteConflictError("This domain is already registered.");
      }
      if (state?.tombstoned) {
        throw new SiteConflictError("A deleted domain cannot be registered again.");
      }
      if (cap !== null && state && state.owned >= cap) {
        throw new SiteLimitError("This account has reached its site limit.");
      }
      throw new SiteConflictError("This domain is already registered.");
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
      throw new InvalidInputError("Changing a site's domain is not supported.");
    }
    const next: Site = {
      domain: current.domain,
      siteKey: current.siteKey,
      trackerId: current.trackerId,
      timezone: input.timezone ? normalizeTimezone(input.timezone) : current.timezone,
      createdAt: current.createdAt,
      customProperties: current.customProperties,
      trackerScriptConfiguration: mergeTrackerConfiguration(
        current.trackerScriptConfiguration,
        input.trackerScriptConfiguration,
      ),
      collectionFilters: current.collectionFilters,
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

  /** Owner-scoped traffic-filter update. Dedicated so timezone and tracker
   * configuration can never be clobbered by a filters patch. */
  async updateCollectionFilters(
    domain: string,
    ownerId: string,
    filters: CollectionFilters,
  ): Promise<boolean> {
    let normalized: string;
    try {
      normalized = normalizeDomain(domain);
    } catch {
      return false;
    }
    const owner = this.owner(ownerId);
    const result = await this.database
      .prepare(
        `UPDATE sites SET collection_filters = ?, updated_at = ?
                 WHERE domain = ? AND owner_id = ?`,
      )
      .bind(JSON.stringify(filters), new Date().toISOString(), normalized, owner)
      .run();
    return Number(result.meta.changes || 0) > 0;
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
          `INSERT INTO site_tombstones (domain, site_key, tracker_id, owner_id, deleted_at)
                     SELECT domain, site_key, tracker_id, owner_id, ? FROM sites WHERE domain = ? AND owner_id = ?`,
        )
        .bind(requestedAt, normalized, owner),
      this.database
        .prepare(
          `DELETE FROM goals WHERE site_id =
                     (SELECT site_key FROM sites WHERE domain = ?1 AND owner_id = ?2)`,
        )
        .bind(normalized, owner),
      this.database
        .prepare("DELETE FROM sites WHERE domain = ? AND owner_id = ? RETURNING site_key")
        .bind(normalized, owner),
    ]);
    return results[2].results[0]?.site_key ?? null;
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
