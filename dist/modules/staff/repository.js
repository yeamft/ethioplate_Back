import { findActiveUserById } from "../auth/repository.js";
import { MANAGER_ROLES } from "../auth/roles.js";
// bcrypt cost for new passwords (GoTrue uses 10). Existing hashes keep their own cost.
const BCRYPT_COST = 10;
const metadataOf = (s) => ({
    name: s.name,
    role: s.role,
    branch: s.branch,
    avatar: s.avatar,
    staff_sales_all: s.staffSalesAll,
    assigned_store: s.assignedStore,
    assigned_inventory_locations: s.assignedInventoryLocations,
});
export async function listActiveStaff(sql, tenantId) {
    return sql `
    select id, email, name, role, branch, avatar,
           staff_sales_all as "staffSalesAll",
           assigned_store as "assignedStore",
           assigned_inventory_locations as "assignedInventoryLocations"
    from public.profiles
    where tenant_id = ${tenantId} and active
    order by name
  `;
}
export async function findStaffInTenant(sql, tenantId, id) {
    const [row] = await sql `
    select p.id, p.role, p.active, u.email
    from public.profiles p join auth.users u on u.id = p.id
    where p.id = ${id} and p.tenant_id = ${tenantId}
  `;
    return row ?? null;
}
/** True when another active staff member in the tenant already signs in with this password. */
export async function loginPasswordTaken(sql, tenantId, password, exceptUserId) {
    const rows = await sql `
    select 1 from public.profiles
    where tenant_id = ${tenantId} and active
      and login_password_hash is not null
      and login_password_hash = extensions.crypt(${password}, login_password_hash)
      and id <> ${exceptUserId ?? "00000000-0000-0000-0000-000000000000"}::uuid
    limit 1
  `;
    return rows.length > 0;
}
/** Other active managers in the tenant (a tenant must always keep one). */
export async function countOtherManagers(sql, tenantId, exceptUserId) {
    const [row] = await sql `
    select count(*)::int as n from public.profiles
    where tenant_id = ${tenantId} and active and id <> ${exceptUserId}
      and role in ${sql(MANAGER_ROLES)}
  `;
    return row?.n ?? 0;
}
export async function emailInUse(sql, email, exceptUserId) {
    const rows = await sql `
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
export async function insertStaff(sql, tenantId, input) {
    const [user] = await sql `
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
    const id = user.id;
    // The handle_new_user trigger has created the profile; set what it cannot know.
    await writeProfile(sql, tenantId, id, input);
    await sql `
    update public.profiles
    set login_password_hash = extensions.crypt(${input.password}, extensions.gen_salt('bf', ${BCRYPT_COST}))
    where id = ${id}
  `;
    return id;
}
export async function updateStaff(sql, tenantId, id, input) {
    await sql `
    update auth.users set
      raw_user_meta_data = coalesce(raw_user_meta_data, '{}'::jsonb)
        - 'login_password' - 'loginPassword'
        || ${JSON.stringify(metadataOf(input))}::jsonb,
      email = coalesce(${input.email ?? null}, email),
      updated_at = now()
    where id = ${id}
  `;
    if (input.password) {
        await sql `
      update auth.users
      set encrypted_password = extensions.crypt(${input.password}, extensions.gen_salt('bf', ${BCRYPT_COST}))
      where id = ${id}
    `;
        await sql `
      update public.profiles
      set login_password_hash = extensions.crypt(${input.password}, extensions.gen_salt('bf', ${BCRYPT_COST}))
      where id = ${id}
    `;
    }
    await writeProfile(sql, tenantId, id, input);
}
async function writeProfile(sql, tenantId, id, s) {
    await sql `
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
export async function deactivateStaff(sql, id) {
    await sql `
    update public.profiles set active = false, login_password_hash = null, updated_at = now()
    where id = ${id}
  `;
}
/** Ends every session of a user (their refresh tokens stop working). */
export async function revokeSessions(sql, userId) {
    await sql `
    update public.auth_refresh_tokens set revoked_at = now()
    where user_id = ${userId} and revoked_at is null
  `;
}
export { findActiveUserById };
//# sourceMappingURL=repository.js.map