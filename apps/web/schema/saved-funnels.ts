import { primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const savedFunnels = sqliteTable(
  "saved_funnels",
  {
    siteId: text("site_id").notNull(),
    name: text("name").notNull(),
    steps: text("steps", { mode: "json" }).$type<string[]>().notNull(),
  },
  (table) => [primaryKey({ columns: [table.siteId, table.name] })],
);
