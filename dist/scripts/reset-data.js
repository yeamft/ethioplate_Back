// Empty the database back to a fresh restaurant, keeping one staff account.
//   npm run db:reset-data -- --keep=manager@example.com            show what would be removed
//   npm run db:reset-data -- --keep=manager@example.com --confirm  do it
import postgres from "postgres";
import { connectionOptions } from "../db/client.js";
import { applyReset, planReset } from "../db/reset-data.js";
import { loadEnv } from "../env.js";
const env = loadEnv();
const keep = process.argv.find((a) => a.startsWith("--keep="))?.slice("--keep=".length);
const confirm = process.argv.includes("--confirm");
if (!keep) {
    console.error("Usage: npm run db:reset-data -- --keep=<email of the account to keep> [--confirm]");
    process.exit(1);
}
const sql = postgres(env.DATABASE_URL, {
    max: 1,
    onnotice: () => { },
    ...connectionOptions(env.DATABASE_URL, env.DATABASE_SSL),
});
try {
    const target = new URL(env.DATABASE_URL);
    console.log(`Database: ${target.hostname}:${target.port || 5432}${target.pathname}`);
    const plan = await planReset(sql, keep);
    console.log(`Keep account: ${plan.keep.name} <${plan.keep.email}> (${plan.keep.role})`);
    const withRows = plan.truncate.filter((t) => t.rows > 0);
    console.log(`Empty ${plan.truncate.length} tables (${withRows.length} have data):`);
    for (const t of withRows)
        console.log(`  ${t.table}: ${t.rows} rows`);
    console.log(plan.removeUsers.length
        ? `Remove ${plan.removeUsers.length} other account(s): ${plan.removeUsers.map((u) => u.email).join(", ")}`
        : "No other accounts to remove.");
    if (!confirm) {
        console.log("\nNothing was changed. Re-run with --confirm to empty the database.");
    }
    else {
        await applyReset(sql, plan);
        console.log("\nDone: database emptied; the kept account can still sign in.");
    }
}
catch (error) {
    console.error("\nReset failed:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
}
finally {
    await sql.end();
}
//# sourceMappingURL=reset-data.js.map