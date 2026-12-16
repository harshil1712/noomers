export class CustomPropertiesRepository {
  constructor(
    private database: D1Database,
    private ownerId: string,
  ) {
    if (!ownerId.trim()) throw new Error("ownerId is required.");
  }

  private async ownedSite(siteId: string): Promise<boolean> {
    const row = await this.database
      .prepare("SELECT 1 AS owned FROM sites WHERE domain = ? AND owner_id = ?")
      .bind(siteId, this.ownerId)
      .first();
    return row !== null;
  }

  async list(siteId: string): Promise<string[]> {
    const result = await this.database
      .prepare(
        `SELECT property FROM custom_properties
                 WHERE site_id = ?1 AND EXISTS
                   (SELECT 1 FROM sites WHERE domain = ?1 AND owner_id = ?2)
                 ORDER BY property ASC`,
      )
      .bind(siteId, this.ownerId)
      .all<{ property: string }>();
    return result.results.map(({ property }) => property);
  }

  /** Returns null when ownership is absent; an existing valid property remains idempotently true. */
  async create(siteId: string, value: string): Promise<boolean | null> {
    const property = normalizeProperty(value);
    const result = await this.database
      .prepare(
        `INSERT OR IGNORE INTO custom_properties (site_id, property)
                 SELECT ?, ?
                 WHERE EXISTS (SELECT 1 FROM sites WHERE domain = ? AND owner_id = ?)`,
      )
      .bind(siteId, property, siteId, this.ownerId)
      .run();
    if (Number(result.meta.changes || 0) > 0) return true;
    if (!(await this.ownedSite(siteId))) return null;
    return true;
  }

  async delete(siteId: string, value: string): Promise<boolean> {
    const property = normalizeProperty(value);
    const result = await this.database
      .prepare(
        `DELETE FROM custom_properties
                 WHERE site_id = ?1 AND property = ?2 AND EXISTS
                   (SELECT 1 FROM sites WHERE domain = ?1 AND owner_id = ?3)`,
      )
      .bind(siteId, property, this.ownerId)
      .run();
    return Number(result.meta.changes || 0) > 0;
  }
}

function normalizeProperty(value: string): string {
  const property = value.trim();
  if (!property || property.length > 80) {
    throw new Error("property must be between 1 and 80 characters.");
  }
  return property;
}
