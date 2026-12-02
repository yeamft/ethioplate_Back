// Create a platform administrator: manages every restaurant and signs in at
// /admin with email and password. Not a member of any restaurant.
//   npm run platform:create-admin -- --email=you@example.com --name="Your Name"
// The password is read from ADMIN_PASSWORD, or prompted for.
import { createInterface } from "node:readline/promises";
import { createPlatformAdmin } from "../db/bootstrap.js";
import { createDb } from "../db/client.js";
import { loadEnv } from "../env.js";
const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const email = arg("email");
const name = arg("name");
if (!email || !name) {
    console.error('Usage: npm run platform:create-admin -- --email=<email> --name="<full name>"\n' +
        "Password: set ADMIN_PASSWORD or type it when asked (min 8 characters).");
    process.exit(1);
}
let password = process.env.ADMIN_PASSWORD;
if (!password) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    password = await rl.question("Platform admin password (min 8 characters): ");
    rl.close();
}
const env = loadEnv();
const { sql } = createDb(env.DATABASE_URL, { ssl: env.DATABASE_SSL });
try {
    const result = await createPlatformAdmin(sql, { email, name, password });
    if (!result.ok) {
        console.error(`Not created (${result.error}): ${result.message}`);
        process.exitCode = 1;
    }
    else {
        console.log(`Platform administrator ${email} created (${result.userId}).\n` +
            "Sign in at <app>/admin with this email and password.");
    }
}
finally {
    await sql.end();
}
//# sourceMappingURL=create-platform-admin.js.map