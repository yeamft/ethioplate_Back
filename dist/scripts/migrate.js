// npm run db:migrate              apply pending migrations
// npm run db:migrate -- --dry-run  show the plan, change nothing
import postgres from "postgres";
import { connectionOptions } from "../db/client.js";
import { runMigrations } from "../db/migrations.js";
import { loadEnv } from "../env.js";
const env = loadEnv();
const dryRun = process.argv.includes("--dry-run");
const sql = postgres(env.DATABASE_URL, {
    max: 1,
    onnotice: () => { },
    ...connectionOptions(env.DATABASE_URL, env.DATABASE_SSL),
});
try {
    const target = new URL(env.DATABASE_URL);
    console.log(`Database: ${target.hostname}:${target.port || 5432}${target.pathname}${dryRun ? " (dry run)" : ""}`);
    const result = await runMigrations(sql, { dryRun, log: (line) => console.log(line) });
    const summary = `${result.applied} to apply, ${result.baselined} to record as already applied`;
    if (dryRun)
        console.log(`\nPlan: ${summary}. Nothing was changed.`);
    else
        console.log(result.plan.length === 0
            ? "Database is up to date."
            : `Done: ${summary.replace(/to /g, "")}.`);
}
catch (error) {
    console.error("\nMigration failed:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
}
finally {
    await sql.end();
}
//# sourceMappingURL=migrate.js.map