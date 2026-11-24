/** Active records for the given modules, ordered like the frontend expects. */
export async function listActiveRecords(sql, tenantId, moduleKeys) {
    return sql `
    select module_key, record_id, data
    from public.module_records
    where tenant_id = ${tenantId} and module_key in ${sql(moduleKeys)} and active
    order by module_key, position, record_id
  `;
}
export async function getRecord(sql, tenantId, moduleKey, recordId) {
    const rows = await sql `
    select record_id, data, active
    from public.module_records
    where tenant_id = ${tenantId} and module_key = ${moduleKey} and record_id = ${recordId}
  `;
    return rows[0] ?? null;
}
/**
 * Same semantics as the frontend's replaceModuleRecords, in one transaction:
 * upsert `records` as active with position = index, then deactivate the ids the
 * client removed. `deactivateAll` clears the module (used when the client syncs
 * an empty list it has never synced before). Records are soft-deleted, never
 * removed, so history and the immutable stock ledger stay intact.
 */
export async function replaceRecords(sql, tenantId, moduleKey, input) {
    // Postgres cannot upsert the same key twice in one statement: last occurrence wins.
    const byId = new Map();
    input.records.forEach((record, position) => {
        byId.set(record.id, { record_id: record.id, data: record, position });
    });
    const rows = [...byId.values()];
    const keep = new Set(byId.keys());
    const removed = input.removedIds.filter((id) => !keep.has(id));
    return sql.begin(async (tx) => {
        if (rows.length > 0) {
            await tx `
        insert into public.module_records
          (tenant_id, module_key, record_id, data, position, active)
        select ${tenantId}::uuid, ${moduleKey}, r.record_id, r.data, r.position, true
        from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
          as r(record_id text, data jsonb, position int)
        on conflict (tenant_id, module_key, record_id) do update
          set data = excluded.data, position = excluded.position, active = true
      `;
        }
        let deactivated = 0;
        if (input.deactivateAll && rows.length === 0) {
            const res = await tx `
        update public.module_records set active = false
        where tenant_id = ${tenantId} and module_key = ${moduleKey} and active
      `;
            deactivated = res.count;
        }
        else if (removed.length > 0) {
            const res = await tx `
        update public.module_records set active = false
        where tenant_id = ${tenantId} and module_key = ${moduleKey}
          and record_id in ${tx(removed)} and active
      `;
            deactivated = res.count;
        }
        return { saved: rows.length, deactivated };
    });
}
/** Raised by the prevent_immutable_stock_ledger_mutation trigger (migration 014). */
export function isImmutableLedgerError(error) {
    const e = error;
    return e?.code === "P0001" && /immutable stock ledger/i.test(e.message ?? "");
}
//# sourceMappingURL=repository.js.map