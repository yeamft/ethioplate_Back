import type { Queryable } from "../../db/client.js";
import { upsertTenantRows } from "../../db/tenant-upsert.js";
import {
  FINAL_ORDER_STATUSES,
  LIVE_ORDER_STATUSES,
  ORDER_WRITABLE_COLUMNS,
  type OrderRowInput,
} from "./schema.js";

// The client sends updated_at but the orders_touch_updated_at trigger owns it,
// and tenant_id / created_by / created_at are set by the server.
const SELECT_COLUMNS = "o.*";

/** Open orders plus orders closed within the lookback window (POS / floor snapshot). */
export async function listLiveOrders(sql: Queryable, tenantId: string, closedSinceDays: number) {
  return sql`
    select ${sql.unsafe(SELECT_COLUMNS)} from public.orders o
    where o.tenant_id = ${tenantId}
      and (
        o.status in ${sql(LIVE_ORDER_STATUSES)}
        or (
          o.status in ${sql(FINAL_ORDER_STATUSES)}
          and o.updated_at >= now() - make_interval(days => ${closedSinceDays})
        )
      )
    order by o.created_at desc
  `;
}

export type OrdersPageQuery = {
  page: number;
  pageSize: number;
  statuses?: string[];
  /** Inclusive YYYY-MM-DD dates in Ethiopia time (UTC+3). */
  fromDate?: string;
  toDate?: string;
};

/**
 * Paged order history, newest activity first.
 *
 * With a date range this returns orders created or updated within the range
 * padded by one day on each side (Ethiopia time, UTC+3). The frontend narrows
 * that superset with orderReportDayKey, which can fall back to other order
 * timestamps; this mirrors the Supabase query it replaces.
 */
export async function listOrdersPage(sql: Queryable, tenantId: string, q: OrdersPageQuery) {
  const statusFilter = q.statuses?.length ? sql`and o.status in ${sql(q.statuses)}` : sql``;
  const dateFilter =
    q.fromDate && q.toDate
      ? sql`and (
          (o.created_at >= ((${q.fromDate}::date - 1)::timestamp at time zone 'Africa/Addis_Ababa')
            and o.created_at < ((${q.toDate}::date + 2)::timestamp at time zone 'Africa/Addis_Ababa'))
          or (o.updated_at >= ((${q.fromDate}::date - 1)::timestamp at time zone 'Africa/Addis_Ababa')
            and o.updated_at < ((${q.toDate}::date + 2)::timestamp at time zone 'Africa/Addis_Ababa'))
        )`
      : sql``;

  const [count] = await sql<{ total: number }[]>`
    select count(*)::int as total from public.orders o
    where o.tenant_id = ${tenantId} ${statusFilter} ${dateFilter}
  `;
  const rows = await sql`
    select ${sql.unsafe(SELECT_COLUMNS)} from public.orders o
    where o.tenant_id = ${tenantId} ${statusFilter} ${dateFilter}
    order by o.updated_at desc, o.id
    limit ${q.pageSize} offset ${(q.page - 1) * q.pageSize}
  `;
  return { rows, total: count?.total ?? 0 };
}

export async function upsertOrders(
  sql: Queryable,
  tenantId: string,
  userId: string,
  rows: OrderRowInput[],
) {
  return upsertTenantRows(sql, {
    table: "orders",
    tenantId,
    columns: ORDER_WRITABLE_COLUMNS,
    rows,
    insertOnly: { created_by: { value: userId, type: "uuid" } },
  });
}

export async function deleteOrder(sql: Queryable, tenantId: string, id: string) {
  const rows = await sql`
    delete from public.orders where id = ${id} and tenant_id = ${tenantId} returning id
  `;
  return rows.length > 0;
}
