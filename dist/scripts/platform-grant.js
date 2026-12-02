// Make an existing staff account a platform administrator (manages every
// restaurant on this install), or take that right away again.
//   npm run platform:grant -- --email=owner@example.com
//   npm run platform:grant -- --email=owner@example.com --revoke
import { createDb } from "../db/client.js";
import { loadEnv } from "../env.js";
const email = process.argv
    .find((a) => a.startsWith("--email="))
    ?.slice("--email=".length)
    .trim()
    .toLowerCase();
const revoke = process.argv.includes("--revoke");
if (!email) {
    console.error("Usage: npm run platform:grant -- --email=<staff email> [--revoke]");
    process.exit(1);
}
const env = loadEnv();
const { sql } = createDb(env.DATABASE_URL, { ssl: env.DATABASE_SSL });
try {
    const [user] = await sql `
    select p.id, p.name, t.slug
    from auth.users u
    join public.profiles p on p.id = u.id
    join public.tenants t on t.id = p.tenant_id
    where lower(u.email) = ${email} and p.active
  `;
    if (!user) {
        console.error(`No active staff account with email ${email}.`);
        process.exitCode = 1;
    }
    else if (revoke) {
        await sql `delete from public.platform_admins where user_id = ${user.id}`;
        console.log(`${user.name} <${email}> is no longer a platform administrator.`);
    }
    else {
        await sql `
      insert into public.platform_admins (user_id) values (${user.id})
      on conflict (user_id) do nothing
    `;
        console.log(`${user.name} <${email}> (restaurant "${user.slug}") is now a platform administrator.\n` +
            "They see a Platform page after their next sign-in.");
    }
}
finally {
    await sql.end();
}
//# sourceMappingURL=platform-grant.js.map