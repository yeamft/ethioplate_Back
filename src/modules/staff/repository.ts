import type { Queryable } from "../../db/client.js";
import { loginLookup, lookupCandidates, matchingPasswordHashes } from "../auth/login-lookup.js";
import { findActiveUserById } from "../auth/repository.js";
import { MANAGER_ROLES } from "../auth/roles.js";

// bcrypt cost for new passwords (GoTrue uses 10). Existing hashes keep their own cost.
const BCRYPT_COST = 10;

export type StaffFields = {
  name: string;
  role: string;
  branch: string;
  avatar: string;
  staffSalesAll: boolean;
  assignedStore: string | null;
  assignedInventoryLocations: string[];
};

const metadataOf = (s: StaffFields) => ({
  name: s.name,
  role: s.role,
  branch: s.branch,
  avatar: s.avatar,
  staff_sales_all: s.staffSalesAll,
  assigned_store: s.assignedStore,
  assigned_inventory_locations: s.assignedInventoryLocations,
});

export async function listActiveStaff(sql: Queryable, tenantId: string) {
  return sql<
    {
      id: string;
      email: string | null;
      name: string;
      role: string;
      branch: string;
      avatar: string;
      staffSalesAll: boolean;
      assignedStore: string | null;
      assignedInventoryLocations: string[];
    }[]
  >`
    select id, email, name, role, branch, avatar,
           staff_sales_all as "staffSalesAll",
           assigned_store as "assignedStore",
           assigned_inventory_locations as "assignedInventoryLocations"
    from public.profiles
    where tenant_id = ${tenantId} and active
    order by name
  `;
}

export async function findStaffInTenant(sql: Queryable, tenantId: string, id: string) {
  const [row] = await sql<
    { id: string; name: string; role: string; active: boolean; email: string | null }[]
  >`
    select p.id, p.name, p.role, p.active, u.email
    from public.profiles p join auth.users u on u.id = p.id
    where p.id = ${id} and p.tenant_id = ${tenantId}
  `;
  return row ?? null;
}

/** True when another active staff member in the tenant already signs in with this password. */
export async function loginPasswordTaken(
  sql: Queryable,
  tenantId: string,
  password: string,
  exceptUserId?: string,
) {
  const candidates = await sql<{ login_password_hash: string }[]>`
    select p.login_password_hash from public.profiles p
    where p.tenant_id = ${tenantId} and p.active
      and p.login_password_hash is not null
      and p.id <> ${exceptUserId ?? "00000000-0000-0000-0000-000000000000"}::uuid
      and ${lookupCandidates(sql, tenantId, password)}
  `;
  return (await matchingPasswordHashes(password, candidates)).length > 0;
}

/** Other active managers in the tenant (a tenant must always keep one). */
export async function countOtherManagers(sql: Queryable, tenantId: string, exceptUserId: string) {
  const [row] = await sql<{ n: number }[]>`
    select count(*)::int as n from public.profiles
    where tenant_id = ${tenantId} and active and id <> ${exceptUserId}
      and role in ${sql(MANAGER_ROLES)}
  `;
  return row?.n ?? 0;
}

/**
 * Staff names must be unique among a restaurant's active staff: bills, tables and
 * reports show the name, so two people called "Eden" cannot be told apart on screen.
 * Compared like public.staff_name_key (case, spacing and punctuation ignored).
 * Takes a per-restaurant lock first, so two managers adding the same name at the same
 * moment cannot both succeed. Call inside a transaction.
 */
export async function staffNameTaken(
  sql: Queryable,
  tenantId: string,
  name: string,
  exceptUserId?: string,
) {
  await sql`select pg_advisory_xact_lock(hashtext(${`staff-name:${tenantId}`}))`;
  const [row] = await sql<{ name: string }[]>`
    select name from public.profiles
    where tenant_id = ${tenantId} and active
      and public.staff_name_key(name) = public.staff_name_key(${name})
      and id <> ${exceptUserId ?? "00000000-0000-0000-0000-000000000000"}::uuid
    limit 1
  `;
  return row?.name ?? null;
}

export async function emailInUse(sql: Queryable, email: string, exceptUserId?: string) {
  const rows = await sql`
    select 1 from auth.users
    where lower(email) = lower(${email})
      and id <> ${exceptUserId ?? "00000000-0000-0000-0000-000000000000"}::uuid
    limit 1
  `;
  return rows.length > 0;
}

/**
 * Creates the auth user (email/password sign-in) and its profile (POS
 * password-only sign-in) with the same password, in the manager's tenant.
 */
export async function insertStaff(
  sql: Queryable,
  tenantId: string,
  input: { email: string; password: string } & StaffFields,
) {
  const [user] = await sql<{ id: string }[]>`
    insert into auth.users
      (id, aud, role, email, encrypted_password, email_confirmed_at,
       raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
    values
      (gen_random_uuid(), 'authenticated', 'authenticated', ${input.email},
       extensions.crypt(${input.password}, extensions.gen_salt('bf', ${BCRYPT_COST})), now(),
       ${JSON.stringify({ provider: "email", providers: ["email"] })}::jsonb,
       ${JSON.stringify(metadataOf(input))}::jsonb, now(), now())
    returning id
  `;
  const id = user!.id;
  // The handle_new_user trigger has created the profile; set what it cannot know.
  await writeProfile(sql, tenantId, id, input);
  await sql`
    update public.profiles
    set login_password_hash = extensions.crypt(${input.password}, extensions.gen_salt('bf', ${BCRYPT_COST})),
        login_password_lookup = ${loginLookup(tenantId, input.password)}
    where id = ${id}
  `;
  return id;
}

export async function updateStaff(
  sql: Queryable,
  tenantId: string,
  id: string,
  input: { email?: string; password?: string } & StaffFields,
) {
  await sql`
    update auth.users set
      raw_user_meta_data = coalesce(raw_user_meta_data, '{}'::jsonb)
        - 'login_password' - 'loginPassword'
        || ${JSON.stringify(metadataOf(input))}::jsonb,
      email = coalesce(${input.email ?? null}, email),
      updated_at = now()
    where id = ${id}
  `;
  if (input.password) {
    await sql`
      update auth.users
      set encrypted_password = extensions.crypt(${input.password}, extensions.gen_salt('bf', ${BCRYPT_COST}))
      where id = ${id}
    `;
    await sql`
      update public.profiles
      set login_password_hash = extensions.crypt(${input.password}, extensions.gen_salt('bf', ${BCRYPT_COST})),
          login_password_lookup = ${loginLookup(tenantId, input.password)}
      where id = ${id}
    `;
  }
  await writeProfile(sql, tenantId, id, input);
}

async function writeProfile(sql: Queryable, tenantId: string, id: string, s: StaffFields) {
  await sql`
    update public.profiles set
      tenant_id = ${tenantId},
      email = (select email from auth.users where id = ${id}),
      name = ${s.name},
      role = ${s.role},
      branch = ${s.branch},
      avatar = ${s.avatar},
      staff_sales_all = ${s.staffSalesAll},
      assigned_store = ${s.assignedStore},
      assigned_inventory_locations = (
        select coalesce(array_agg(value), '{}') from jsonb_array_elements_text(
          ${JSON.stringify(s.assignedInventoryLocations)}::jsonb
        )
      ),
      active = true,
      updated_at = now()
    where id = ${id}
  `;
}

export async function deactivateStaff(sql: Queryable, id: string) {
  await sql`
    update public.profiles set active = false, login_password_hash = null, login_password_lookup = null, updated_at = now()
    where id = ${id}
  `;
}

/** Ends every session of a user (their refresh tokens stop working). */
export async function revokeSessions(sql: Queryable, userId: string) {
  await sql`
    update public.auth_refresh_tokens set revoked_at = now()
    where user_id = ${userId} and revoked_at is null
  `;
}

export { findActiveUserById };
