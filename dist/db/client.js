import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema/index.js";
/**
 * Connection settings that depend on where Postgres runs. Supabase requires
 * TLS, and its transaction pooler (port 6543) cannot use prepared statements;
 * prefer the session pooler (port 5432) for this long-running server.
 */
export function connectionOptions(databaseUrl, ssl) {
    const url = new URL(databaseUrl);
    const supabaseHost = /\.supabase\.(co|com)$/.test(url.hostname);
    return {
        ssl: (ssl ?? supabaseHost) ? "require" : false,
        prepare: url.port !== "6543",
    };
}
export function createDb(databaseUrl, options) {
    const sql = postgres(databaseUrl, {
        max: 10,
        idle_timeout: 30,
        connect_timeout: 10,
        ...connectionOptions(databaseUrl, options?.ssl),
    });
    const db = drizzle(sql, { schema });
    return { db, sql };
}
//# sourceMappingURL=client.js.map