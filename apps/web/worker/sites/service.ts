import { normalizeDomain, SitesRepository } from "./repository";

/**
 * Tombstone a site, drop its registry rows, and purge the realtime buffer. Shared by the Sites API DELETE and the dashboard
 * delete — both keep the same failure semantics (tombstone always wins over
 * purge errors).
 */
export async function deleteSite(
  env: Env,
  domain: string,
): Promise<{ deleted: false } | { deleted: true; siteKey: string; purgeFailed: boolean }> {
  const normalized = normalizeDomain(domain);
  const repository = new SitesRepository(env.DB);
  const site = await repository.get(normalized);
  if (!site) return { deleted: false };
  const deleted = await repository.delete(normalized);
  if (!deleted) return { deleted: false };

  const namespace = env.SITE_EVENTS;
  if (namespace) {
    try {
      await namespace.get(namespace.idFromName(site.siteKey)).purge();
    } catch (error) {
      console.error(
        JSON.stringify({
          message: "site events purge failed",
          error: String(error),
        }),
      );
      return { deleted: true, siteKey: site.siteKey, purgeFailed: true };
    }
  }
  return { deleted: true, siteKey: site.siteKey, purgeFailed: false };
}
