/** Per-site collection filters shared by the owner dashboard and collector. */
export interface CollectionFilters {
  allowedHostnames: string[];
  blockedReferrerHosts: string[];
}

export function emptyCollectionFilters(): CollectionFilters {
  return { allowedHostnames: [], blockedReferrerHosts: [] };
}

export const COLLECTION_FILTER_LIMITS = {
  hostnamesPerList: 15,
  serializedBytesPerList: 1500,
} as const;

export type CollectionFilterValidation =
  | { ok: true; filters: CollectionFilters }
  | {
      ok: false;
      error: string;
      field?: keyof CollectionFilters;
    };

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

/** Canonical hostname form used by stored filters: lower-case IDNA ASCII,
 * no trailing dot, and `www` preserved as a distinct label. Returns null for
 * URLs, IP addresses, single-label names and malformed hostnames. */
export function canonicalizeFilterHostname(value: string): string | null {
  let host = value.trim().toLowerCase();
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (!host || host.length > 253) return null;
  // These characters mean the input was a URL, authority, wildcard, IP
  // literal or otherwise not a bare hostname.
  if (
    Array.from(host).some((char) => {
      const code = char.charCodeAt(0);
      return code < 32 || code === 127;
    }) ||
    /[\s:/?#[\]@*\\%]/.test(host)
  ) {
    return null;
  }

  let canonical: string;
  try {
    canonical = new URL(`https://${host}`).hostname;
  } catch {
    return null;
  }
  if (!canonical || canonical.endsWith(".") || canonical.length > 253) return null;
  if (!canonical.includes(".")) return null;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(canonical)) return null;

  const labels = canonical.split(".");
  if (
    labels.some(
      (label) =>
        label.length === 0 || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
    )
  ) {
    return null;
  }
  return canonical;
}

function normalizeEntries(
  entries: readonly string[],
  field: keyof CollectionFilters,
): { ok: true; hosts: string[] } | { ok: false; error: string; field: keyof CollectionFilters } {
  if (entries.length > COLLECTION_FILTER_LIMITS.hostnamesPerList) {
    return {
      ok: false,
      field,
      error: `Use at most ${COLLECTION_FILTER_LIMITS.hostnamesPerList} hostnames.`,
    };
  }
  const hosts: string[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    const canonical = canonicalizeFilterHostname(entry);
    if (!canonical) {
      return {
        ok: false,
        field,
        error: `Hostname ${index + 1} is not a valid hostname.`,
      };
    }
    if (!seen.has(canonical)) {
      seen.add(canonical);
      hosts.push(canonical);
    }
  }
  if (byteLength(JSON.stringify(hosts)) > COLLECTION_FILTER_LIMITS.serializedBytesPerList) {
    return {
      ok: false,
      field,
      error: "This hostname list is too large.",
    };
  }
  return { ok: true, hosts };
}

function registeredDomainBase(siteDomain: string): string | null {
  const canonical = canonicalizeFilterHostname(siteDomain);
  return canonical?.startsWith("www.") ? canonical.slice(4) : canonical;
}

/** Validate and canonicalize owner-supplied filters. `siteDomain` scopes the
 * allowlist to the registered host (using collection's existing www-equivalent
 * registered-domain rule) and true dot-boundary subdomains. */
export function normalizeCollectionFilters(
  input: CollectionFilters,
  siteDomain?: string,
): CollectionFilterValidation {
  const allowed = normalizeEntries(input.allowedHostnames, "allowedHostnames");
  if (!allowed.ok) return allowed;
  const blocked = normalizeEntries(input.blockedReferrerHosts, "blockedReferrerHosts");
  if (!blocked.ok) return blocked;

  if (siteDomain !== undefined && allowed.hosts.length > 0) {
    const base = registeredDomainBase(siteDomain);
    if (!base || allowed.hosts.some((host) => host !== base && !host.endsWith(`.${base}`))) {
      return {
        ok: false,
        field: "allowedHostnames",
        error: "Allowed hostnames must be the site domain or one of its subdomains.",
      };
    }
  }

  return {
    ok: true,
    filters: {
      allowedHostnames: allowed.hosts,
      blockedReferrerHosts: blocked.hosts,
    },
  };
}

export function hasCollectionFilters(filters: CollectionFilters): boolean {
  return filters.allowedHostnames.length > 0 || filters.blockedReferrerHosts.length > 0;
}

function hostnameFromAuthority(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return canonicalizeFilterHostname(url.hostname);
  } catch {
    return null;
  }
}

function referrerHostname(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("//")) return hostnameFromAuthority(`https:${trimmed}`);
  if (!trimmed.includes("://") && /[\s:/?#[\]@\\%]/.test(trimmed)) return null;
  return hostnameFromAuthority(trimmed);
}

function withoutWww(host: string): string {
  return host.startsWith("www.") ? host.slice(4) : host;
}

/** Collection-time filter decision. Allowlist entries are exact hostnames
 * (`www` stays distinct); blocked referrers include dot-boundary subdomains.
 * Missing or malformed referrers are ignored, as are self-referrals. */
export function shouldDropByFilters(
  filters: CollectionFilters,
  origin: string | null,
  page: string,
  referrer: string,
): boolean {
  if (!hasCollectionFilters(filters)) return false;
  const pageHost = hostnameFromAuthority(page);
  if (filters.allowedHostnames.length > 0) {
    if (!pageHost || !filters.allowedHostnames.includes(pageHost)) return true;
    if (origin !== null) {
      let url: URL;
      try {
        url = new URL(origin);
      } catch {
        return true;
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") return true;
      const originHost = canonicalizeFilterHostname(url.hostname);
      if (!originHost || !filters.allowedHostnames.includes(originHost)) return true;
    }
  }

  if (filters.blockedReferrerHosts.length === 0 || !referrer.trim()) return false;
  const referrerHost = referrerHostname(referrer);
  if (!referrerHost) return false;
  if (pageHost && withoutWww(referrerHost) === withoutWww(pageHost)) return false;
  return filters.blockedReferrerHosts.some(
    (blocked) => referrerHost === blocked || referrerHost.endsWith(`.${blocked}`),
  );
}
