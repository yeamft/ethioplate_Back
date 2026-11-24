import { upsertTenantRows } from "../../db/tenant-upsert.js";
import { PAYMENT_WRITABLE_COLUMNS } from "./schema.js";
export async function listPayments(sql, tenantId, q) {
    const [count] = await sql `
    select count(*)::int as total from public.payments_ledger p
    where p.tenant_id = ${tenantId} and p.created_at >= ${q.since}::timestamptz
      ${q.until ? sql `and p.created_at <= ${q.until}::timestamptz` : sql ``}
  `;
    const rows = await sql `
    select p.* from public.payments_ledger p
    where p.tenant_id = ${tenantId} and p.created_at >= ${q.since}::timestamptz
      ${q.until ? sql `and p.created_at <= ${q.until}::timestamptz` : sql ``}
    order by p.created_at desc, p.id
    limit ${q.pageSize} offset ${(q.page - 1) * q.pageSize}
  `;
    return { rows, total: count?.total ?? 0 };
}
export async function upsertPayments(sql, tenantId, rows) {
    return upsertTenantRows(sql, {
        table: "payments_ledger",
        tenantId,
        columns: PAYMENT_WRITABLE_COLUMNS,
        rows,
        // A payment may only reference an order of the same tenant.
        rowGuard: `(r.order_id is null or exists (
      select 1 from public.orders o where o.id = r.order_id and o.tenant_id = $2::uuid
    ))`,
    });
}
//# sourceMappingURL=repository.js.map