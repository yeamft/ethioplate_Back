import { ident, upsertTenantRows } from "../../db/tenant-upsert.js";
import { columnsOf, documentRowSchema, goatRowSchema, itemRowSchema, ledgerRowSchema, lotRowSchema, policyRowSchema, settingsRowSchema, } from "./schema.js";
/** Everything the stock screens hydrate from, for one tenant (mirrors loadNormalizedInventorySnapshot). */
export async function loadSnapshot(sql, tenantId) {
    const [items, settings, policies, lots, ledger, documents, goatRegistrations] = await Promise.all([
        sql `select * from public.inventory_items where tenant_id = ${tenantId} and active order by name, id`,
        sql `select * from public.inventory_settings where tenant_id = ${tenantId} order by id limit 1`,
        sql `select * from public.inventory_location_policies where tenant_id = ${tenantId}
        order by item_name, location`,
        sql `select * from public.inventory_lots where tenant_id = ${tenantId} and active
        order by received_at desc`,
        sql `select * from public.inventory_ledger where tenant_id = ${tenantId}
        order by entry_date desc, transaction_at desc`,
        sql `select id, document_type, payload from public.inventory_documents
        where tenant_id = ${tenantId} and active order by created_at desc`,
        sql `select * from public.goat_registrations where tenant_id = ${tenantId} and active
        order by registered_at desc`,
    ]);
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
export async function listDocuments(sql, tenantId, types) {
    return sql `
    select id, document_type, payload from public.inventory_documents
    where tenant_id = ${tenantId} and active and document_type in ${sql(types)}
    order by created_at desc
  `;
}
const upsert = (sql, tenantId, table, columns, rows) => upsertTenantRows(sql, { table, tenantId, tenantKeyed: true, columns, rows });
export const upsertItems = (sql, tenantId, rows) => upsert(sql, tenantId, "inventory_items", columnsOf(itemRowSchema), rows.map((r) => ({ active: true, ...r })));
export async function deactivateItems(sql, tenantId, ids) {
    const res = await sql `
    update public.inventory_items set active = false
    where tenant_id = ${tenantId} and id in ${sql(ids)} and active
  `;
    return res.count;
}
export const upsertSettings = (sql, tenantId, row) => upsert(sql, tenantId, "inventory_settings", columnsOf(settingsRowSchema), [row]);
export const upsertPolicies = (sql, tenantId, rows) => upsert(sql, tenantId, "inventory_location_policies", columnsOf(policyRowSchema), rows);
/**
 * The client always sends the full current lot list: everything else becomes
 * inactive. One transaction, so a failure never leaves the tenant with no lots.
 */
export async function replaceLots(sql, tenantId, rows) {
    return sql.begin(async (tx) => {
        await tx `
      update public.inventory_lots set active = false
      where tenant_id = ${tenantId} and active
    `;
        if (rows.length === 0)
            return { saved: [], rejected: [] };
        return upsert(tx, tenantId, "inventory_lots", [...columnsOf(lotRowSchema), "active"], rows.map((r) => ({ ...r, active: true })));
    });
}
/** Append-only: new ids are inserted, ids already posted are skipped (never updated). */
export async function appendLedger(sql, tenantId, rows) {
    const byId = new Map(rows.map((r) => [r.id, r]));
    // Rows may carry different optional columns; insert each column set separately
    // so a missing optional value falls back to the column default.
    const groups = new Map();
    for (const row of byId.values()) {
        const key = LEDGER_COLUMNS.filter((c) => row[c] !== undefined).join(",");
        groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    const inserted = [];
    for (const [key, group] of groups) {
        const cols = key.split(",");
        const result = await sql.unsafe(`insert into public.inventory_ledger (${[...cols, "tenant_id"].map(ident).join(", ")})
       select ${cols.map((c) => `r.${ident(c)}`).join(", ")}, $2::uuid
       from jsonb_populate_recordset(null::public.inventory_ledger, $1::jsonb) as r
       on conflict (tenant_id, id) do nothing
       returning id`, [JSON.stringify(group), tenantId]);
        for (const r of result)
            inserted.push(r.id);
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
export async function upsertDocuments(sql, tenantId, rows) {
    const columns = columnsOf(documentRowSchema);
    return sql.begin(async (tx) => {
        const saved = [];
        const mergedInto = {};
        for (const row of rows) {
            const withActive = { active: true, ...row };
            try {
                await tx.savepoint((sp) => upsert(sp, tenantId, "inventory_documents", columns, [withActive]));
                saved.push(row.id);
            }
            catch (error) {
                if (!isUniqueViolation(error, "inventory_documents_document_type_document_number_key")) {
                    throw error;
                }
                const updatable = columns.filter((c) => c !== "id" && withActive[c] !== undefined);
                const [existing] = await tx.unsafe(`update public.inventory_documents as d
           set ${updatable.map((c) => `${ident(c)} = r.${ident(c)}`).join(", ")}
           from jsonb_populate_record(null::public.inventory_documents, $1::jsonb) as r
           where d.tenant_id = $2::uuid
             and d.document_type = r.document_type
             and d.document_number = r.document_number
           returning d.id`, [JSON.stringify(withActive), tenantId]);
                if (existing)
                    mergedInto[row.id] = existing.id;
            }
        }
        return { saved, mergedInto };
    });
}
export const upsertGoats = (sql, tenantId, rows) => upsert(sql, tenantId, "goat_registrations", columnsOf(goatRowSchema), rows.map((r) => ({ active: true, ...r })));
export async function deactivateGoats(sql, tenantId, ids) {
    const res = await sql `
    update public.goat_registrations set active = false, status = 'cancelled'
    where tenant_id = ${tenantId} and id in ${sql(ids)} and active
  `;
    return res.count;
}
export function isUniqueViolation(error, constraint) {
    const e = error;
    return e?.code === "23505" && (!constraint || e.constraint_name === constraint);
}
export function isForeignKeyViolation(error) {
    return error?.code === "23503";
}
//# sourceMappingURL=repository.js.map