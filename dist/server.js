import { buildApp } from "./app.js";
import { SEEDED_ADMIN, seededAdminPasswordActive } from "./db/bootstrap.js";
import { createDb } from "./db/client.js";
import { loadEnv } from "./env.js";
const env = loadEnv();
const { db, sql } = createDb(env.DATABASE_URL, { ssl: env.DATABASE_SSL });
const app = await buildApp({ env, db, sql });
const shutdown = async (signal) => {
    app.log.info({ signal }, "shutting down");
    await app.close();
    process.exit(0);
};
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
try {
    await app.listen({ host: env.HOST, port: env.PORT });
    if (await seededAdminPasswordActive(sql).catch(() => false)) {
        app.log.warn(`${SEEDED_ADMIN.email} still signs in with the password from migration 020, which is public. ` +
            "Change it on the Staff page (or remove that account) before going live.");
    }
}
catch (error) {
    app.log.error(error);
    process.exit(1);
}
//# sourceMappingURL=server.js.map