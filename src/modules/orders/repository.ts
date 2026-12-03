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

/** Resolve cached ids without the live feed's history cutoff. */
export async function listOrdersByIds(sql: Queryable, tenantId: string, ids: string[]) {
  return sql`
    select ${sql.unsafe(SELECT_COLUMNS)} from public.orders o
    where o.tenant_id = ${tenantId} and o.id in ${sql(ids)}
  `;
}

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

export const formatOrderNo = (n: number) => `ORD-${String(n).padStart(4, "0")}`;

/** Reserves `count` consecutive order numbers for the restaurant; returns the first. */
async function reserveOrderNumbers(sql: Queryable, tenantId: string, count: number) {
  const [row] = await sql<{ last_no: string }[]>`
    insert into public.order_counters (tenant_id, last_no)
    values (${tenantId}, 1000 + ${count})
    on conflict (tenant_id) do update set last_no = public.order_counters.last_no + ${count}
    returning last_no
  `;
  return Number(row!.last_no) - count + 1;
}

export type OrderSaveRow = OrderRowInput & {
  /**
   * The order version this row was based on. 0 = a new order (must not exist yet).
   * Omitted = unconditional write (imports and repair tools).
   */
  version?: number;
};

export type OrderSaveResult = {
  saved: string[];
  /** Ids owned by another restaurant: never written. */
  rejected: string[];
  /** Server-assigned numbers for orders created by this request, by id. */
  orderNos: Record<string, string>;
  /** New version of every saved order, by id. */
  versions: Record<string, number>;
  /**
   * Orders not written because they changed since the device's version.
   * Each is the current row; the device merges its edit onto it and resends.
   */
  conflicts: Record<string, unknown>[];
  /** Orders the device based an edit on that no longer exist (deleted by a manager). */
  gone: string[];
};

/**
 * Saves client-built order rows with optimistic concurrency. Run inside a
 * transaction.
 *
 * - Existing rows are locked (FOR UPDATE, in id order so batches cannot
 *   deadlock) before their version is checked, so check-and-write is atomic:
 *   two devices saving the same order are serialised, and the second one gets
 *   a conflict instead of silently overwriting the first.
 * - The server owns order numbers: a new order gets the restaurant's next
 *   number (whatever the device proposed), and an existing order keeps its number.
 */
export async function upsertOrders(
  sql: Queryable,
  tenantId: string,
  userId: string,
  rows: OrderSaveRow[],
): Promise<OrderSaveResult> {
  // Last row wins within a batch.
  const byId = new Map<string, OrderSaveRow>();
  for (const row of rows) byId.set(row.id, row);
  const ids = [...byId.keys()];

  const current = new Map(
    (
      await sql<{ id: string; tenant_id: string | null; version: string; order_no: string }[]>`
        select id, tenant_id, version, order_no from public.orders
        where id in ${sql(ids)}
        order by id
        for update
      `
    ).map((row) => [row.id, row] as const),
  );

  const rejected: string[] = [];
  const conflictIds: string[] = [];
  const gone: string[] = [];
  const writable: OrderSaveRow[] = [];
  for (const row of byId.values()) {
    const existing = current.get(row.id);
    if (existing && existing.tenant_id !== tenantId) {
      rejected.push(row.id);
      continue;
    }
    const expected = row.version;
    if (expected !== undefined) {
      if (existing && Number(existing.version) !== expected) {
        conflictIds.push(row.id);
        continue;
      }
      if (!existing && expected > 0) {
        gone.push(row.id);
        continue;
      }
    }
    writable.push(row);
  }

  const newIds = writable.map((row) => row.id).filter((id) => !current.has(id));
  const orderNos: Record<string, string> = {};
  if (newIds.length > 0) {
    const first = await reserveOrderNumbers(sql, tenantId, newIds.length);
    newIds.forEach((id, index) => {
      orderNos[id] = formatOrderNo(first + index);
    });
  }

  // Existing orders keep their stored number whatever the device sends. (It is
  // sent rather than omitted: the upsert's insert half needs the not-null column.)
  const prepared = writable.map(({ version: _version, ...row }) => ({
    ...row,
    order_no: orderNos[row.id] ?? current.get(row.id)!.order_no,
  }));

  const saved =
    prepared.length > 0
      ? (
          await upsertTenantRows(sql, {
            table: "orders",
            tenantId,
            columns: ORDER_WRITABLE_COLUMNS,
            rows: prepared,
            insertOnly: { created_by: { value: userId, type: "uuid" } },
          })
        ).saved
      : [];

  const versions: Record<string, number> = {};
  if (saved.length > 0) {
    const rows = await sql<{ id: string; version: string }[]>`
      select id, version from public.orders
      where tenant_id = ${tenantId} and id in ${sql(saved)}
    `;
    for (const row of rows) versions[row.id] = Number(row.version);
  }

  const conflicts =
    conflictIds.length > 0
      ? await sql`
          select ${sql.unsafe(SELECT_COLUMNS)} from public.orders o
          where o.tenant_id = ${tenantId} and o.id in ${sql(conflictIds)}
        `
      : [];

  const savedSet = new Set(saved);
  return {
    saved,
    rejected,
    orderNos: Object.fromEntries(Object.entries(orderNos).filter(([id]) => savedSet.has(id))),
    versions,
    conflicts: [...conflicts],
    gone,
  };
}

export async function deleteOrder(sql: Queryable, tenantId: string, id: string) {
  const rows = await sql`
    delete from public.orders where id = ${id} and tenant_id = ${tenantId} returning id
  `;
  return rows.length > 0;
}
