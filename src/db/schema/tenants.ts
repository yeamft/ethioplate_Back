import { boolean, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

// A tenant is one customer business (restaurant group). Branches, users and
// operational data will hang off tenant_id as each domain moves to the API.
export const tenants = pgTable("tenants", {
  id: uuid("id").primaryKey().defaultRandom(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type Tenant = typeof tenants.$inferSelect;
