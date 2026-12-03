import type { Queryable } from "../../db/client.js";
import { restaurantModeAllows } from "../platform/settings.js";
import { loginLookup, lookupCandidates, matchingPasswordHashes } from "./login-lookup.js";

export type StaffUser = {
  id: string;
  tenantId: string;
  /** Restaurant code used on the sign-in screen and in guest QR links. */
  tenantSlug: string;
  tenantName: string;
  /** May manage every restaurant on the platform. */
  platformAdmin: boolean;
  /** A platform account: manages restaurants, does not work in one. */
  platformOnly: boolean;
  email: string | null;
  name: string;
  role: string;
  branch: string;
  avatar: string;
  staffSalesAll: boolean;
  assignedStore: string | null;
  assignedInventoryLocations: string[];
};

type StaffRow = {
  id: string;
  tenant_id: string;
  tenant_slug: string;
  tenant_name: string;
  platform_admin: boolean;
  platform_only: boolean;
  email: string | null;
  name: string;
  role: string;
  branch: string;
  avatar: string;
  staff_sales_all: boolean;
  assigned_store: string | null;
  assigned_inventory_locations: string[];
};

const toStaffUser = (row: StaffRow): StaffUser => ({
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
const SIGN_IN_ALLOWED = (sql: Queryable) => sql`
  p.active
  and t.active
  and (${restaurantModeAllows(sql)}
       or exists (select 1 from public.platform_admins pa where pa.user_id = p.id))
  and u.deleted_at is null
  and (u.banned_until is null or u.banned_until <= now())
`;

const STAFF_COLUMNS = (sql: Queryable) => sql`
  p.id, p.tenant_id, coalesce(p.email, u.email) as email, p.name, p.role, p.branch,
  p.avatar, p.staff_sales_all, p.assigned_store, p.assigned_inventory_locations,
  t.slug as tenant_slug, t.name as tenant_name, t.kind = 'platform' as platform_only,
  exists (select 1 from public.platform_admins pa where pa.user_id = p.id) as platform_admin
`;

/** Email + password, checked against the bcrypt hash in auth.users. */
export async function findUserByEmailPassword(sql: Queryable, email: string, password: string) {
  const rows = await sql<StaffRow[]>`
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

export type PasswordOnlyResult =
  { kind: "ok"; user: StaffUser } | { kind: "none" } | { kind: "ambiguous" };

/**
 * Password-only staff login (the POS login screen): finds the single active
 * profile in the tenant whose login password matches. Two matches means two
 * staff share a password, which would let one sign in as the other, so that
 * is refused rather than picking one.
 */
export async function findUserByLoginPassword(
  sql: Queryable,
  tenantId: string,
  password: string,
): Promise<PasswordOnlyResult> {
  // Narrow to the profiles that can match (normally exactly one; more while
  // some profiles still lack a lookup), then bcrypt-check them in parallel.
  const lookup = loginLookup(tenantId, password);
  const candidates = await sql<
    (StaffRow & { login_password_hash: string; lookup_current: boolean })[]
  >`
    select ${STAFF_COLUMNS(sql)}, p.login_password_hash,
      p.login_password_lookup is not distinct from ${lookup} as lookup_current
    from public.profiles p
    join auth.users u on u.id = p.id
    join public.tenants t on t.id = p.tenant_id
    where p.tenant_id = ${tenantId}
      and p.login_password_hash is not null
      and ${lookupCandidates(sql, tenantId, password)}
      and ${SIGN_IN_ALLOWED(sql)}
  `;
  const matched = await matchingPasswordHashes(password, candidates);
  if (matched.length > 1) return { kind: "ambiguous" };
  const row = matched[0];
  if (!row) return { kind: "none" };
  if (lookup && !row.lookup_current) {
    // Signed in by the scan (no lookup yet, or an old key): store the lookup so
    // the next sign-in is a single check. Only if the hash is still the one
    // just verified, so a concurrent password change is not overwritten.
    await sql`
      update public.profiles set login_password_lookup = ${lookup}
      where id = ${row.id} and login_password_hash = ${row.login_password_hash}
    `;
  }
  return { kind: "ok", user: toStaffUser(row) };
}

/** Loads a user only if they are still allowed to sign in. */
export async function findActiveUserById(sql: Queryable, id: string) {
  const rows = await sql<StaffRow[]>`
    select ${STAFF_COLUMNS(sql)}
    from public.profiles p
    join auth.users u on u.id = p.id
    join public.tenants t on t.id = p.tenant_id
    where p.id = ${id} and ${SIGN_IN_ALLOWED(sql)}
    limit 1
  `;
  return rows[0] ? toStaffUser(rows[0]) : null;
}

export async function findActiveTenantIdBySlug(sql: Queryable, slug: string) {
  const rows = await sql<{ id: string }[]>`
    select t.id from public.tenants t
    where t.slug = ${slug} and t.active and t.kind = 'restaurant'
      and ${restaurantModeAllows(sql)} limit 1
  `;
  return rows[0]?.id ?? null;
}

export async function touchLastSignIn(sql: Queryable, userId: string) {
  await sql`update auth.users set last_sign_in_at = now() where id = ${userId}`;
}

// ── Refresh tokens ──────────────────────────────────────────────────────────

export type RefreshTokenRow = {
  id: string;
  family_id: string;
  user_id: string;
  tenant_id: string;
  expired: boolean;
  revoked: boolean;
};

export async function insertRefreshToken(
  sql: Queryable,
  token: {
    familyId: string;
    userId: string;
    tenantId: string;
    tokenHash: string;
    expiresAt: Date;
    userAgent: string | null;
    ip: string | null;
  },
) {
  await sql`
    insert into public.auth_refresh_tokens
      (family_id, user_id, tenant_id, token_hash, expires_at, user_agent, ip)
    values
      (${token.familyId}, ${token.userId}, ${token.tenantId}, ${token.tokenHash},
       ${token.expiresAt.toISOString()}::timestamptz, ${token.userAgent}, ${token.ip})
  `;
}

export async function lockRefreshTokenByHash(sql: Queryable, tokenHash: string) {
  const rows = await sql<RefreshTokenRow[]>`
    select id, family_id, user_id, tenant_id,
      expires_at <= now() as expired,
      revoked_at is not null as revoked
    from public.auth_refresh_tokens
    where token_hash = ${tokenHash}
    for update
  `;
  return rows[0] ?? null;
}

export async function revokeRefreshToken(sql: Queryable, id: string) {
  await sql`
    update public.auth_refresh_tokens set revoked_at = now()
    where id = ${id} and revoked_at is null
  `;
}

export async function revokeRefreshFamily(sql: Queryable, familyId: string) {
  await sql`
    update public.auth_refresh_tokens set revoked_at = now()
    where family_id = ${familyId} and revoked_at is null
  `;
}
