// Create a restaurant (tenant) and its first Administrator, or add an
// Administrator to an existing restaurant.
//   npm run admin:create -- --slug=default --email=owner@example.com --name="Owner"
//   npm run admin:create -- --slug=addis-grill --restaurant="Addis Grill" --email=... --name=...
// The password is read from ADMIN_PASSWORD, or prompted for (not echoed to history).
import { createInterface } from "node:readline/promises";
import { createRestaurantAdmin } from "../db/bootstrap.js";
import { createDb } from "../db/client.js";
import { loadEnv } from "../env.js";
const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const slug = arg("slug") ?? "default";
const email = arg("email");
const adminName = arg("name");
if (!email || !adminName) {
    console.error('Usage: npm run admin:create -- --email=<email> --name="<full name>" ' +
        '[--slug=<restaurant slug, default "default">] [--restaurant="<name, for a new slug>"] ' +
        "[--branch=<branch>]\nPassword: set ADMIN_PASSWORD or type it when asked.");
    process.exit(1);
}
let password = process.env.ADMIN_PASSWORD;
if (!password) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    password = await rl.question("Admin password (min 8 characters): ");
    rl.close();
}
const env = loadEnv();
const { sql } = createDb(env.DATABASE_URL, { ssl: env.DATABASE_SSL });
try {
    const result = await createRestaurantAdmin(sql, {
        slug,
        name: arg("restaurant"),
        adminEmail: email,
        adminName,
        adminPassword: password,
        branch: arg("branch"),
    });
    if (!result.ok) {
        console.error(`Not created (${result.error}): ${result.message}`);
        process.exitCode = 1;
    }
    else {
        console.log(`${result.tenantCreated ? "Created restaurant" : "Restaurant"} "${slug}" (${result.tenantId})\n` +
            `Administrator ${email} created (${result.userId}).\n` +
            `Sign in with that email and password, or the password alone on the POS screen` +
            (slug === "default" ? "." : ` (build the client with VITE_TENANT_SLUG=${slug}).`));
    }
}
finally {
    await sql.end();
}
//# sourceMappingURL=create-admin.js.map