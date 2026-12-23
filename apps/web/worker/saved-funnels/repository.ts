import { and, asc, count, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { savedFunnels } from "../../schema/saved-funnels";

export const MAX_SAVED_FUNNELS_PER_SITE = 20;

export interface SavedFunnel {
  name: string;
  steps: string[];
}

export class SavedFunnelsRepository {
  private db;

  constructor(database: D1Database) {
    this.db = drizzle(database);
  }

  async list(siteKey: string): Promise<SavedFunnel[]> {
    return this.db
      .select({ name: savedFunnels.name, steps: savedFunnels.steps })
      .from(savedFunnels)
      .where(eq(savedFunnels.siteId, siteKey))
      .orderBy(asc(savedFunnels.name));
  }

  async create(
    siteKey: string,
    name: string,
    steps: string[],
  ): Promise<"created" | "duplicate" | "limit"> {
    const existing = await this.db
      .select({ total: count() })
      .from(savedFunnels)
      .where(eq(savedFunnels.siteId, siteKey))
      .get();
    if ((existing?.total ?? 0) >= MAX_SAVED_FUNNELS_PER_SITE) {
      return "limit";
    }
    // A race reaching 21 rows is harmless.
    const result = await this.db
      .insert(savedFunnels)
      .values({ siteId: siteKey, name, steps })
      .onConflictDoNothing()
      .run();
    return result.meta.changes > 0 ? "created" : "duplicate";
  }

  async delete(siteKey: string, name: string): Promise<boolean> {
    const result = await this.db
      .delete(savedFunnels)
      .where(and(eq(savedFunnels.siteId, siteKey), eq(savedFunnels.name, name)))
      .run();
    return result.meta.changes > 0;
  }
}
