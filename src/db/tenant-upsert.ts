import type { Queryable } from "./client.js";

export type UpsertResult = { saved: string[]; rejected: string[] };

type TenantUpsertOptions = {
  /**
   * Table in the public schema with a text key column and `tenant_id uuid`, keyed either
   * by the key alone or by `(tenant_id, key)` (see `tenantKeyed`).
   */
  table: string;
  /** Key column, `id` by default (e.g. `sku`, `name`). */
  key?: string;
  /** True when the primary key is (tenant_id, key), so keys may repeat across tenants. */
  tenantKeyed?: boolean;
  tenantId: string;
  /** Columns the caller may write. Anything else in a row is ignored. The key is implied. */
  columns: readonly string[];
  rows: Record<string, unknown>[];
  /**
   * Set only when the row is first inserted, e.g. { created_by: { value: userId, type: "uuid" } }.
   * `type` is a static SQL type name used to cast the parameter.
   */
  insertOnly?: Record<string, { value: string; type: string }>;
  /**
   * Extra SQL condition on the incoming row (alias `r`) that must hold for it to be written.
   * `$2` is the tenant id. Only ever pass static SQL here, never user input.
   */
  rowGuard?: string;
};

export const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;

/**
 * Batch upsert scoped to one tenant.
 *
 * - Rows go in as a single JSON parameter and are expanded with
 *   jsonb_populate_recordset, so column types (jsonb, numeric, timestamptz)
 *   are converted by Postgres and batch size is not bound by parameter limits.
 * - Only listed columns are written; a column missing from a row is left
 *   untouched on update rather than nulled (rows are grouped by the columns
 *   they actually carry).
 * - An existing row owned by another tenant is never overwritten: its key is
 *   reported in `rejected`. (With `tenantKeyed`, keys are per tenant and cannot clash.)
 */
export async function upsertTenantRows(
  sql: Queryable,
  opts: TenantUpsertOptions,
): Promise<UpsertResult> {
  const keyCol = opts.key ?? "id";
  const allowed = new Set(opts.columns);
  allowed.delete(keyCol);
  allowed.delete("tenant_id");
  for (const col of Object.keys(opts.insertOnly ?? {})) allowed.delete(col);

  // Last write wins within a batch; Postgres cannot upsert the same key twice in one statement.
  const byKey = new Map<string, Record<string, unknown>>();
  for (const row of opts.rows) byKey.set(String(row[keyCol]), row);

  const groups = new Map<string, Record<string, unknown>[]>();
  for (const row of byKey.values()) {
    const cols = Object.keys(row)
      .filter((k) => allowed.has(k) && row[k] !== undefined)
      .sort();
    const group = cols.join(",");
    const list = groups.get(group) ?? [];
    list.push(row);
    groups.set(group, list);
  }

  const table = `public.${ident(opts.table)}`;
  const key = ident(keyCol);
  const insertOnly = Object.entries(opts.insertOnly ?? {});
  const saved: string[] = [];

  for (const [group, rows] of groups) {
    const cols = group ? group.split(",") : [];
    const insertCols = [keyCol, ...cols, "tenant_id", ...insertOnly.map(([c]) => c)].map(ident);
    const selectCols = [
      `r.${key}`,
      ...cols.map((c) => `r.${ident(c)}`),
      "$2::uuid",
      ...insertOnly.map(([, v], i) => `$${i + 3}::${v.type}`),
    ];
    const updates = cols.map((c) => `${ident(c)} = excluded.${ident(c)}`);
    const set = updates.length
      ? updates.join(", ")
      : // Nothing to update, but still only "succeed" for rows this tenant owns.
        `${key} = excluded.${key}`;
    const conflict = opts.tenantKeyed
      ? `(tenant_id, ${key}) do update set ${set}`
      : `(${key}) do update set ${set} where ${table}.tenant_id = excluded.tenant_id`;

    const text = `
      insert into ${table} (${insertCols.join(", ")})
      select ${selectCols.join(", ")}
      from jsonb_populate_recordset(null::${table}, $1::jsonb) as r
      where ${opts.rowGuard ?? "true"}
      on conflict ${conflict}
      returning ${key} as key
    `;
    const params = [JSON.stringify(rows), opts.tenantId, ...insertOnly.map(([, v]) => v.value)];
    const result = await sql.unsafe<{ key: string }[]>(text, params);
    for (const r of result) saved.push(r.key);
  }

  const savedSet = new Set(saved);
  const rejected = [...byKey.keys()].filter((k) => !savedSet.has(k));
  return { saved, rejected };
}
