import { defineConfig } from "drizzle-kit";

// SQL files (see src/scripts/migrate.ts) are the source of truth for schema
// changes. `npm run db:pull` introspects the live database into typed Drizzle
// tables under src/db/introspected/ so legacy tables can be queried safely.
export default defineConfig({
  dialect: "postgresql",
  out: "./src/db/introspected",
  schemaFilter: ["public"],
  dbCredentials: {
    url: process.env.DATABASE_URL ?? "postgres://ethioplate:ethioplate@localhost:5432/ethioplate",
  },
});
