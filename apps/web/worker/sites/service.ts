import { SitesRepository } from "./repository";

/**
 * Tombstone an owned site, drop its registry rows, and purge the realtime
 * buffer. The tombstone always wins over purge errors; a failed purge is
 * retried once immediately with a fresh object stub.
 */
export async function deleteSite(
  env: Env,
  domain: string,
  ownerId: string,
): Promise<{ deleted: false } | { deleted: true; siteKey: string; purgeFailed: boolean }> {
  const repository = new SitesRepository(env.DB);
  const siteKey = await repository.delete(domain, ownerId);
  if (!siteKey) return { deleted: false };

  const namespace = env.SITE_EVENTS;
  if (namespace) {
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await namespace.get(namespace.idFromName(siteKey)).purge();
        return { deleted: true, siteKey, purgeFailed: false };
      } catch (error) {
        lastError = error;
      }
    }
    console.error(
      JSON.stringify({
        message: "site events purge failed",
        error: String(lastError),
      }),
    );
    return { deleted: true, siteKey, purgeFailed: true };
  }
  return { deleted: true, siteKey, purgeFailed: false };
}
