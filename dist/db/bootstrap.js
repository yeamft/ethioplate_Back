import { findUserByEmailPassword } from "../modules/auth/repository.js";
import { makeAvatar } from "../modules/staff/assignment.js";
import { emailInUse, insertStaff, loginPasswordTaken } from "../modules/staff/repository.js";
import { readPlatformSettings } from "../modules/platform/settings.js";
/** Account seeded by legacy migration 020 with a password that is in the repository. */
export const SEEDED_ADMIN = { email: "manager@example.com", password: "manager123" };
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
/** Codes that would be confusing in URLs (/r/<code>) or support conversations. */
const RESERVED_SLUGS = new Set([
    "admin",
    "api",
    "app",
    "login",
    "platform",
    "public",
    "r",
    "m",
    "www",
]);
export function slugProblem(raw) {
    const slug = raw.trim().toLowerCase();
    if (!SLUG.test(slug))
        return "Code must be lowercase letters, digits and dashes (max 64).";
    if (RESERVED_SLUGS.has(slug))
        return "That code is reserved; choose another.";
    return null;
}
const MIN_PASSWORD = 8;
const fail = (error, message) => ({
    ok: false,
    error,
    message,
});
/**
 * Creates a restaurant (tenant) if its slug is new, and an Administrator in it
 * who can sign in by email + password and by password alone on the POS screen.
 * Runs in one transaction: nothing is written if any check fails.
 */
export async function createRestaurantAdmin(sql, input) {
    const slug = input.slug.trim().toLowerCase();
    const email = input.adminEmail.trim().toLowerCase();
    const adminName = input.adminName.trim();
    const problem = slugProblem(slug);
    if (problem)
        return fail("invalid_slug", problem);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return fail("invalid_email", "A valid admin email is required.");
    }
    if (!adminName)
        return fail("invalid_name", "Admin name is required.");
    if (input.adminPassword.length < MIN_PASSWORD) {
        return fail("weak_password", `Password must be at least ${MIN_PASSWORD} characters.`);
    }
    if (input.adminPassword === SEEDED_ADMIN.password) {
        return fail("weak_password", "That password is public; choose another.");
    }
    // A failure inside the transaction is thrown so the tenant insert rolls back.
    class Refused extends Error {
        result;
        constructor(result) {
            super(result.ok ? "ok" : result.message);
            this.result = result;
        }
    }
    const refused = (error, message) => new Refused(fail(error, message));
    try {
        return await sql.begin(async (tx) => {
            const [existing] = await tx `
      select id from public.tenants where slug = ${slug}
    `;
            if (existing && input.requireNew) {
                throw refused("slug_taken", "A restaurant already uses that code.");
            }
            let tenantId = existing?.id;
            if (!tenantId) {
                // Lock against a concurrent mode change before provisioning another restaurant.
                await tx `select id from public.platform_settings where id = true for update`;
                if (!(await readPlatformSettings(tx)).multiRestaurantEnabled) {
                    throw refused("multi_restaurant_disabled", "Enable multi-restaurant mode in the Platform Admin dashboard first.");
                }
                const name = input.name?.trim();
                if (!name)
                    throw refused("invalid_name", "A restaurant name is required for a new slug.");
                const [created] = await tx `
        insert into public.tenants (slug, name) values (${slug}, ${name}) returning id
      `;
                tenantId = created.id;
            }
            if (await emailInUse(tx, email))
                throw refused("email_in_use", "That email is already in use.");
            if (await loginPasswordTaken(tx, tenantId, input.adminPassword)) {
                throw refused("password_in_use", "That password is already used by staff in this restaurant.");
            }
            const userId = await insertStaff(tx, tenantId, {
                email,
                password: input.adminPassword,
                name: adminName,
                role: "Administrator",
                branch: input.branch?.trim() || "Bole",
                avatar: makeAvatar(adminName),
                staffSalesAll: true,
                assignedStore: null,
                assignedInventoryLocations: [],
            });
            return { ok: true, tenantId, tenantCreated: !existing, userId };
        });
    }
    catch (error) {
        if (error instanceof Refused)
            return error.result;
        throw error;
    }
}
/** Internal tenant that holds platform-only accounts (migration 0010). */
export const PLATFORM_TENANT_ID = "00000000-0000-4000-8000-000000000002";
/**
 * Creates a platform administrator: an account that manages restaurants and
 * signs in at /admin. It belongs to the internal platform tenant, not to any
 * restaurant.
 */
export async function createPlatformAdmin(sql, input) {
    const email = input.email.trim().toLowerCase();
    const name = input.name.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return { ok: false, error: "invalid_email", message: "A valid email is required." };
    }
    if (!name)
        return { ok: false, error: "invalid_name", message: "Name is required." };
    if (input.password.length < MIN_PASSWORD || input.password === SEEDED_ADMIN.password) {
        return {
            ok: false,
            error: "weak_password",
            message: `Password must be at least ${MIN_PASSWORD} characters and not a public one.`,
        };
    }
    return sql.begin(async (tx) => {
        if (await emailInUse(tx, email)) {
            return {
                ok: false,
                error: "email_in_use",
                message: "That email is already in use.",
            };
        }
        const userId = await insertStaff(tx, PLATFORM_TENANT_ID, {
            email,
            password: input.password,
            name,
            role: "Administrator",
            branch: "Platform",
            avatar: makeAvatar(name),
            staffSalesAll: false,
            assignedStore: null,
            assignedInventoryLocations: [],
        });
        // Platform accounts sign in by email only: no POS password-only sign-in.
        await tx `update public.profiles set login_password_hash = null where id = ${userId}`;
        await tx `insert into public.platform_admins (user_id) values (${userId})`;
        return { ok: true, userId };
    });
}
/** True while the account seeded by migration 020 still accepts its public password. */
export async function seededAdminPasswordActive(sql) {
    return (await findUserByEmailPassword(sql, SEEDED_ADMIN.email, SEEDED_ADMIN.password)) !== null;
}
//# sourceMappingURL=bootstrap.js.map