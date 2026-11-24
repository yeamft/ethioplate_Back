import type { Queryable, Sql } from "../../db/client.js";
import { ident, upsertTenantRows } from "../../db/tenant-upsert.js";
import type { Collection } from "./collections.js";

export async function listRows(
  sql: Queryable,
  c: Collection,
  tenantId: string,
  window: { since: string; until?: string } | null,
) {
  const params: string[] = [tenantId];
  const filters = ["tenant_id = $1::uuid"];
  if (c.softDelete) filters.push("active");
  if (window) {
    params.push(window.since);
    filters.push(`created_at >= $${params.length}::timestamptz`);
    if (window.until) {
      params.push(window.until);
      filters.push(`created_at <= $${params.length}::timestamptz`);
    }
  }
  return sql.unsafe(
    `select ${c.select ?? "*"} from public.${ident(c.table)}
     where ${filters.join(" and ")} order by ${c.orderBy}`,
    params,
  );
}

/**
 * Upsert rows; with `replace`, every active row not sent is deactivated in the
 * same transaction (the client's full list for categories, stations and the floor).
 */
export async function saveRows(
  sql: Sql,
  c: Collection,
  tenantId: string,
  rows: Record<string, unknown>[],
  replace: boolean,
) {
  return sql.begin(async (tx) => {
    const softDeleteCols = c.softDelete ? ["active"] : [];
    const result = rows.length
      ? await upsertTenantRows(tx, {
          table: c.table,
          key: c.key,
          tenantKeyed: true,
          tenantId,
          columns: [...Object.keys(c.schema.shape), ...softDeleteCols],
          // A row that is saved is live again unless the client says otherwise.
          rows: c.softDelete ? rows.map((r) => ({ active: true, ...r })) : rows,
        })
      : { saved: [], rejected: [] };

    let deactivatedKeys: string[] = [];
    if (replace && c.softDelete) {
      const res = await tx.unsafe<{ key: string }[]>(
        `update public.${ident(c.table)} set active = false
         where tenant_id = $1::uuid and active
           and ${ident(c.key)} not in (select jsonb_array_elements_text($2::jsonb))
         returning ${ident(c.key)} as key`,
        [tenantId, JSON.stringify(result.saved)],
      );
      deactivatedKeys = res.map((r) => r.key);
    }
    return { ...result, deactivated: deactivatedKeys.length, deactivatedKeys };
  });
}

/** Returns the keys that were active and are now deactivated. */
export async function deactivateRows(
  sql: Queryable,
  c: Collection,
  tenantId: string,
  keys: string[],
) {
  const res = await sql.unsafe<{ key: string }[]>(
    `update public.${ident(c.table)} set active = false
     where tenant_id = $1::uuid and active
       and ${ident(c.key)} in (select jsonb_array_elements_text($2::jsonb))
     returning ${ident(c.key)} as key`,
    [tenantId, JSON.stringify(keys)],
  );
  return res.map((r) => r.key);
}
