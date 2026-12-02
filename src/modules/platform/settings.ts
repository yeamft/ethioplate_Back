import type { Queryable } from "../../db/client.js";

export const DEFAULT_RESTAURANT_SLUG = "default";

export async function readPlatformSettings(sql: Queryable) {
  const [row] = await sql<{ multi_restaurant_enabled: boolean }[]>`
    select multi_restaurant_enabled from public.platform_settings where id = true
  `;
  return {
    multiRestaurantEnabled: row?.multi_restaurant_enabled === true,
    defaultRestaurantSlug: DEFAULT_RESTAURANT_SLUG,
  };
}

/** SQL predicate for a restaurant aliased as t. Platform accounts stay accessible. */
export const restaurantModeAllows = (sql: Queryable) => sql`
  (t.kind = 'platform' or t.slug = ${DEFAULT_RESTAURANT_SLUG}
   or exists (select 1 from public.platform_settings where id = true and multi_restaurant_enabled))
`;

export async function restaurantEnabled(sql: Queryable, tenantId: string) {
  const [row] = await sql`
    select 1 from public.tenants t where t.id = ${tenantId} and ${restaurantModeAllows(sql)}
  `;
  return Boolean(row);
}
