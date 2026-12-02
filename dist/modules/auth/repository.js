import { restaurantModeAllows } from "../platform/settings.js";
const toStaffUser = (row) => ({
    id: row.id,
    tenantId: row.tenant_id,
    tenantSlug: row.tenant_slug,
    tenantName: row.tenant_name,
    platformAdmin: row.platform_admin,
    platformOnly: row.platform_only,
    email: row.email,
    name: row.name,
    role: row.role,
    branch: row.branch,
    avatar: row.avatar,
    staffSalesAll: row.staff_sales_all,
    assignedStore: row.assigned_store,
    assignedInventoryLocations: row.assigned_inventory_locations ?? [],
});
// An account can sign in only if its profile is active, its tenant is active
// and the underlying auth.users row is neither deleted nor banned.
const SIGN_IN_ALLOWED = (sql) => sql `
  p.active
  and t.active
  and (${restaurantModeAllows(sql)}
       or exists (select 1 from public.platform_admins pa where pa.user_id = p.id))
  and u.deleted_at is null
  and (u.banned_until is null or u.banned_until <= now())
`;
const STAFF_COLUMNS = (sql) => sql `
  p.id, p.tenant_id, coalesce(p.email, u.email) as email, p.name, p.role, p.branch,
  p.avatar, p.staff_sales_all, p.assigned_store, p.assigned_inventory_locations,
  t.slug as tenant_slug, t.name as tenant_name, t.kind = 'platform' as platform_only,
  exists (select 1 from public.platform_admins pa where pa.user_id = p.id) as platform_admin
`;
/** Email + password, checked against the bcrypt hash in auth.users. */
export async function findUserByEmailPassword(sql, email, password) {
    const rows = await sql `
    select ${STAFF_COLUMNS(sql)}
    from auth.users u
    join public.profiles p on p.id = u.id
    join public.tenants t on t.id = p.tenant_id
    where lower(u.email) = lower(${email})
      and u.encrypted_password is not null
      and u.encrypted_password = extensions.crypt(${password}, u.encrypted_password)
      and ${SIGN_IN_ALLOWED(sql)}
    limit 1
  `;
    return rows[0] ? toStaffUser(rows[0]) : null;
}
/**
 * Password-only staff login (the POS login screen): finds the single active
 * profile in the tenant whose login password matches. Two matches means two
 * staff share a password, which would let one sign in as the other, so that
 * is refused rather than picking one.
 */
export async function findUserByLoginPassword(sql, tenantId, password) {
    const rows = await sql `
    select ${STAFF_COLUMNS(sql)}
    from public.profiles p
    join auth.users u on u.id = p.id
    join public.tenants t on t.id = p.tenant_id
    where p.tenant_id = ${tenantId}
      and p.login_password_hash is not null
      and p.login_password_hash = extensions.crypt(${password}, p.login_password_hash)
      and ${SIGN_IN_ALLOWED(sql)}
    limit 2
  `;
    if (rows.length > 1)
        return { kind: "ambiguous" };
    return rows[0] ? { kind: "ok", user: toStaffUser(rows[0]) } : { kind: "none" };
}
/** Loads a user only if they are still allowed to sign in. */
export async function findActiveUserById(sql, id) {
    const rows = await sql `
    select ${STAFF_COLUMNS(sql)}
    from public.profiles p
    join auth.users u on u.id = p.id
    join public.tenants t on t.id = p.tenant_id
    where p.id = ${id} and ${SIGN_IN_ALLOWED(sql)}
    limit 1
  `;
    return rows[0] ? toStaffUser(rows[0]) : null;
}
export async function findActiveTenantIdBySlug(sql, slug) {
    const rows = await sql `
    select t.id from public.tenants t
    where t.slug = ${slug} and t.active and t.kind = 'restaurant'
      and ${restaurantModeAllows(sql)} limit 1
  `;
    return rows[0]?.id ?? null;
}
export async function touchLastSignIn(sql, userId) {
    await sql `update auth.users set last_sign_in_at = now() where id = ${userId}`;
}
export async function insertRefreshToken(sql, token) {
    await sql `
    insert into public.auth_refresh_tokens
      (family_id, user_id, tenant_id, token_hash, expires_at, user_agent, ip)
    values
      (${token.familyId}, ${token.userId}, ${token.tenantId}, ${token.tokenHash},
       ${token.expiresAt.toISOString()}::timestamptz, ${token.userAgent}, ${token.ip})
  `;
}
export async function lockRefreshTokenByHash(sql, tokenHash) {
    const rows = await sql `
    select id, family_id, user_id, tenant_id,
      expires_at <= now() as expired,
      revoked_at is not null as revoked
    from public.auth_refresh_tokens
    where token_hash = ${tokenHash}
    for update
  `;
    return rows[0] ?? null;
}
export async function revokeRefreshToken(sql, id) {
    await sql `
    update public.auth_refresh_tokens set revoked_at = now()
    where id = ${id} and revoked_at is null
  `;
}
export async function revokeRefreshFamily(sql, familyId) {
    await sql `
    update public.auth_refresh_tokens set revoked_at = now()
    where family_id = ${familyId} and revoked_at is null
  `;
}
//# sourceMappingURL=repository.js.map