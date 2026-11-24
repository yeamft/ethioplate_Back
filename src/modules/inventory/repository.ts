import type { Queryable, Sql } from "../../db/client.js";
import { ident, upsertTenantRows } from "../../db/tenant-upsert.js";
import {
  columnsOf,
  documentRowSchema,
  goatRowSchema,
  itemRowSchema,
  ledgerRowSchema,
  lotRowSchema,
  policyRowSchema,
  settingsRowSchema,
  type DocumentRow,
  type GoatRow,
  type ItemRow,
  type LedgerRow,
  type LotRow,
  type PolicyRow,
  type SettingsRow,
} from "./schema.js";

/** Everything the stock screens hydrate from, for one tenant (mirrors loadNormalizedInventorySnapshot). */
export async function loadSnapshot(sql: Queryable, tenantId: string) {
  const [items, settings, policies, lots, ledger, documents, goatRegistrations] = await Promise.all(
    [
      sql`select * from public.inventory_items where tenant_id = ${tenantId} and active order by name, id`,
      sql`select * from public.inventory_settings where tenant_id = ${tenantId} order by id limit 1`,
      sql`select * from public.inventory_location_policies where tenant_id = ${tenantId}
        order by item_name, location`,
      sql`select * from public.inventory_lots where tenant_id = ${tenantId} and active
        order by received_at desc`,
      sql`select * from public.inventory_ledger where tenant_id = ${tenantId}
        order by entry_date desc, transaction_at desc`,
      sql`select id, document_type, payload from public.inventory_documents
        where tenant_id = ${tenantId} and active order by created_at desc`,
      sql`select * from public.goat_registrations where tenant_id = ${tenantId} and active
        order by registered_at desc`,
    ],
  );
  return {
    items,
    settings: settings[0] ?? null,
    policies,
    lots,
    ledger,
    documents,
    goatRegistrations,
  };
}

/** Active documents of the given types, newest first. */
export async function listDocuments(sql: Queryable, tenantId: string, types: string[]) {
  return sql`
    select id, document_type, payload from public.inventory_documents
    where tenant_id = ${tenantId} and active and document_type in ${sql(types)}
    order by created_at desc
  `;
}

const upsert = (
  sql: Queryable,
  tenantId: string,
  table: string,
  columns: string[],
  rows: Record<string, unknown>[],
) => upsertTenantRows(sql, { table, tenantId, tenantKeyed: true, columns, rows });

export const upsertItems = (sql: Queryable, tenantId: string, rows: ItemRow[]) =>
  upsert(
    sql,
    tenantId,
    "inventory_items",
    columnsOf(itemRowSchema),
    rows.map((r) => ({ active: true, ...r })),
  );

export async function deactivateItems(sql: Queryable, tenantId: string, ids: string[]) {
  const res = await sql`
    update public.inventory_items set active = false
    where tenant_id = ${tenantId} and id in ${sql(ids)} and active
  `;
  return res.count;
}

export const upsertSettings = (sql: Queryable, tenantId: string, row: SettingsRow) =>
  upsert(sql, tenantId, "inventory_settings", columnsOf(settingsRowSchema), [row]);

export const upsertPolicies = (sql: Queryable, tenantId: string, rows: PolicyRow[]) =>
  upsert(sql, tenantId, "inventory_location_policies", columnsOf(policyRowSchema), rows);

/**
 * The client always sends the full current lot list: everything else becomes
 * inactive. One transaction, so a failure never leaves the tenant with no lots.
 */
export async function replaceLots(sql: Sql, tenantId: string, rows: LotRow[]) {
  return sql.begin(async (tx) => {
    await tx`
      update public.inventory_lots set active = false
      where tenant_id = ${tenantId} and active
    `;
    if (rows.length === 0) return { saved: [] as string[], rejected: [] as string[] };
    return upsert(
      tx,
      tenantId,
      "inventory_lots",
      [...columnsOf(lotRowSchema), "active"],
      rows.map((r) => ({ ...r, active: true })),
    );
  });
}

/** Append-only: new ids are inserted, ids already posted are skipped (never updated). */
export async function appendLedger(sql: Queryable, tenantId: string, rows: LedgerRow[]) {
  const byId = new Map(rows.map((r) => [r.id, r]));

  // Rows may carry different optional columns; insert each column set separately
  // so a missing optional value falls back to the column default.
  const groups = new Map<string, LedgerRow[]>();
  for (const row of byId.values()) {
    const key = LEDGER_COLUMNS.filter(
      (c) => (row as Record<string, unknown>)[c] !== undefined,
    ).join(",");
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }

  const inserted: string[] = [];
  for (const [key, group] of groups) {
    const cols = key.split(",");
    const result = await sql.unsafe<{ id: string }[]>(
      `insert into public.inventory_ledger (${[...cols, "tenant_id"].map(ident).join(", ")})
       select ${cols.map((c) => `r.${ident(c)}`).join(", ")}, $2::uuid
       from jsonb_populate_recordset(null::public.inventory_ledger, $1::jsonb) as r
       on conflict (tenant_id, id) do nothing
       returning id`,
      [JSON.stringify(group), tenantId],
    );
    for (const r of result) inserted.push(r.id);
  }
  const done = new Set(inserted);
  return { inserted, skipped: [...byId.keys()].filter((id) => !done.has(id)) };
}

const LEDGER_COLUMNS = columnsOf(ledgerRowSchema);

/**
 * Upsert by id. Older clients reused document sequence numbers, so a new id can
 * collide with an existing (type, number): in that case the existing document
 * is updated instead, as the Supabase client did.
 */
export async function upsertDocuments(sql: Sql, tenantId: string, rows: DocumentRow[]) {
  const columns = columnsOf(documentRowSchema);
  return sql.begin(async (tx) => {
    const saved: string[] = [];
    const mergedInto: Record<string, string> = {};
    for (const row of rows) {
      const withActive = { active: true, ...row };
      try {
        await tx.savepoint((sp) =>
          upsert(sp, tenantId, "inventory_documents", columns, [withActive]),
        );
        saved.push(row.id);
      } catch (error) {
        if (!isUniqueViolation(error, "inventory_documents_document_type_document_number_key")) {
          throw error;
        }
        const updatable = columns.filter(
          (c) => c !== "id" && (withActive as Record<string, unknown>)[c] !== undefined,
        );
        const [existing] = await tx.unsafe<{ id: string }[]>(
          `update public.inventory_documents as d
           set ${updatable.map((c) => `${ident(c)} = r.${ident(c)}`).join(", ")}
           from jsonb_populate_record(null::public.inventory_documents, $1::jsonb) as r
           where d.tenant_id = $2::uuid
             and d.document_type = r.document_type
             and d.document_number = r.document_number
           returning d.id`,
          [JSON.stringify(withActive), tenantId],
        );
        if (existing) mergedInto[row.id] = existing.id;
      }
    }
    return { saved, mergedInto };
  });
}

export const upsertGoats = (sql: Queryable, tenantId: string, rows: GoatRow[]) =>
  upsert(
    sql,
    tenantId,
    "goat_registrations",
    columnsOf(goatRowSchema),
    rows.map((r) => ({ active: true, ...r })),
  );

export async function deactivateGoats(sql: Queryable, tenantId: string, ids: string[]) {
  const res = await sql`
    update public.goat_registrations set active = false, status = 'cancelled'
    where tenant_id = ${tenantId} and id in ${sql(ids)} and active
  `;
  return res.count;
}

export function isUniqueViolation(error: unknown, constraint?: string) {
  const e = error as { code?: string; constraint_name?: string } | null;
  return e?.code === "23505" && (!constraint || e.constraint_name === constraint);
}

export function isForeignKeyViolation(error: unknown) {
  return (error as { code?: string } | null)?.code === "23503";
}
