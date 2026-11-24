import type { Queryable } from "../../db/client.js";
import { upsertTenantRows } from "../../db/tenant-upsert.js";
import { PAYMENT_WRITABLE_COLUMNS, type PaymentRowInput } from "./schema.js";

export async function listPayments(
  sql: Queryable,
  tenantId: string,
  q: { since: string; until?: string; page: number; pageSize: number },
) {
  const [count] = await sql<{ total: number }[]>`
    select count(*)::int as total from public.payments_ledger p
    where p.tenant_id = ${tenantId} and p.created_at >= ${q.since}::timestamptz
      ${q.until ? sql`and p.created_at <= ${q.until}::timestamptz` : sql``}
  `;
  const rows = await sql`
    select p.* from public.payments_ledger p
    where p.tenant_id = ${tenantId} and p.created_at >= ${q.since}::timestamptz
      ${q.until ? sql`and p.created_at <= ${q.until}::timestamptz` : sql``}
    order by p.created_at desc, p.id
    limit ${q.pageSize} offset ${(q.page - 1) * q.pageSize}
  `;
  return { rows, total: count?.total ?? 0 };
}

export async function upsertPayments(sql: Queryable, tenantId: string, rows: PaymentRowInput[]) {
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
