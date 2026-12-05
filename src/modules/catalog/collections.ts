import { z } from "zod";
import type { Queryable } from "../../db/client.js";
import { loadTenantStaff, StaffDirectory, stampStaffIds, type StaffActor } from "../staff/identity.js";

// Row schemas mirror the table columns the frontend's *ToRow mappers write.
// Server-managed columns (tenant_id, created_at, updated_at) are not accepted;
// unknown keys are stripped.

const key = z.string().min(1).max(200);
const text = z.string().max(2000);
const optText = text.nullable().optional();
const num = z.union([z.number().finite(), z.string().regex(/^-?\d+(\.\d+)?$/)]);
const optNum = num.nullable().optional();
const int = z.number().int();
const store = z.enum(["Store 1", "Store 2"]);

const menuItem = z.object({
  id: key,
  name_en: text.min(1),
  name_am: text.optional(),
  category: text.min(1),
  price: num.optional(),
  cost: num.optional(),
  station: text.min(1),
  emoji: text.optional(),
  veg: z.boolean().optional(),
  active: z.boolean().optional(),
  pricing_mode: z.enum(["unit", "kg"]).optional(),
  default_qty: num.optional(),
  qty_step: num.optional(),
  stock_sku: text.optional(),
  vip_price: optNum,
  unit_label: optText,
  single_price: optNum,
  double_price: optNum,
  half_bottle_price: optNum,
  vvip_price: optNum,
  vvip_single_price: optNum,
  vvip_double_price: optNum,
  vvip_half_bottle_price: optNum,
});

const named = z.object({
  name: text.trim().min(1).max(200),
  position: int.min(0).optional(),
  active: z.boolean().optional(),
});

const diningTable = z.object({
  id: key,
  label: text.min(1),
  seats: int.min(0).optional(),
  area: text,
  status: z.enum(["Available", "Occupied", "Reserved", "Bill", "Cleaning"]).optional(),
  guests: int.nullable().optional(),
  server: optText,
  /** Profile id of the assigned waiter. Settled by the server (staff/identity.ts). */
  server_id: z.uuid().nullable().optional(),
  open_min: int.nullable().optional(),
  total: optNum,
  active: z.boolean().optional(),
});

const stockItem = z.object({
  sku: key,
  name: text.min(1),
  unit: text.optional(),
  store: text.optional(),
  on_hand: num.optional(),
  reorder_qty: num.optional(),
  value: num.optional(),
  supplier: text.optional(),
  active: z.boolean().optional(),
});

const supplier = z.object({
  id: key,
  name: text.min(1),
  contact: optText,
  category: text.optional(),
  outstanding: num.optional(),
  status: text.optional(),
  store: store.optional(),
  active: z.boolean().optional(),
});

const reservation = z.object({
  id: key,
  name: text.min(1),
  phone: text.optional(),
  time: text.optional(),
  party: int.min(0).optional(),
  table_ref: text.optional(),
  deposit: num.optional(),
  status: text.optional(),
  active: z.boolean().optional(),
});

const customer = z.object({
  id: key,
  name: text.min(1),
  phone: text.optional(),
  visits: int.min(0).optional(),
  spent: num.optional(),
  tier: text.optional(),
  last_visit: text.optional(),
  points: int.optional(),
  feedback: optText,
  active: z.boolean().optional(),
});

const dataRecord = z.object({ id: key, data: z.unknown() });

const purchaseOrder = z.object({
  id: key,
  supplier: text.min(1),
  sku: text.optional(),
  item: text.min(1),
  qty: num.optional(),
  unit: text.optional(),
  unit_cost: num.optional(),
  total: num.optional(),
  status: text.optional(),
  date: text.optional(),
  store: store.optional(),
  active: z.boolean().optional(),
});

export const GUEST_ORDER_STATUSES = [
  "QR_GENERATED",
  "SENT_TO_WAITER",
  "IMPORTED",
  "SENT_TO_CASHIER",
] as const;

export const guestOrderRow = z.object({
  id: key,
  table_number: text.min(1),
  area: text.optional(),
  waiter: text.optional(),
  status: z.enum(GUEST_ORDER_STATUSES).optional(),
  note: optText,
  created_at_text: text.optional(),
  total: num.optional(),
  items: z.array(z.unknown()).optional(),
});

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}/, "expected a date");
const timestamp = z.string().min(10).max(40);
const optTimestamp = timestamp.nullable().optional();

const dailyPurchase = z.object({
  id: key,
  document_number: text.min(1),
  purchase_date: date,
  supplier_name: optText,
  purchased_by: text.min(1),
  purchased_by_user_id: optText,
  destination_store: text.min(1),
  payment_method: text.min(1),
  funding_source: text.min(1),
  cash_advance_id: optText,
  receipt_attachment_name: optText,
  notes: optText,
  status: text.min(1),
  subtotal: num.optional(),
  grv_id: optText,
  grv_number: optText,
  stock_received_at: optTimestamp,
  stock_received_by: optText,
  payload: z.unknown(),
  approval_history: z.array(z.unknown()).optional(),
  submitted_at: optTimestamp,
  approved_at: optTimestamp,
  approved_by: optText,
  rejected_at: optTimestamp,
  rejected_by: optText,
  rejection_reason: optText,
  active: z.boolean().optional(),
});

const cashAdvance = z.object({
  id: key,
  document_number: text.min(1),
  issued_date: date,
  issued_at: timestamp.optional(),
  issued_by: text.min(1),
  storekeeper: text.min(1),
  storekeeper_user_id: optText,
  destination_store: text.min(1),
  amount: num.optional(),
  spent_amount: num.optional(),
  returned_amount: num.optional(),
  reimbursed_amount: num.optional(),
  remaining_balance: num.optional(),
  status: text.min(1),
  notes: optText,
  purchase_ids: z.array(z.unknown()).optional(),
  payload: z.unknown(),
  closed_at: optTimestamp,
  closed_by: optText,
  active: z.boolean().optional(),
});

const dailyPurchaseSettings = z.object({
  id: key.default("daily-purchase-settings"),
  require_approval: z.boolean().optional(),
  approver_roles: z.array(z.unknown()).optional(),
  categories: z.array(z.unknown()).optional(),
  updated_by: text.optional(),
});

const pettyCashFund = z.object({
  id: key,
  destination_store: text.min(1),
  purchaser: text.min(1),
  purchaser_user_id: optText,
  started_on: date,
  balance: num.optional(),
  currency: text.optional(),
  payload: z.unknown(),
  created_by: text.min(1),
  active: z.boolean().optional(),
});

const pettyCashLedgerEntry = z.object({
  id: key,
  fund_id: key,
  entry_type: text.min(1),
  amount: num.optional(),
  balance_after: num.optional(),
  entry_date: date,
  notes: optText,
  payload: z.unknown(),
  created_by: text.min(1),
  active: z.boolean().optional(),
});

export type Collection = {
  table: string;
  key: string;
  schema: z.ZodObject;
  /** Has an `active` flag: lists show active rows, deletes are soft. */
  softDelete: boolean;
  /** Static ORDER BY for listing. */
  orderBy: string;
  /** Listed as a recent window on created_at (`since`, default 7 days) instead of everything. */
  windowed?: boolean;
  /** Supports `replace: true`: rows not sent are deactivated (categories, stations, floor). */
  replaceable?: boolean;
  /** Static column list for reads when some columns must not leave the server. Default `*`. */
  select?: string;
  /**
   * Server-side checks on incoming rows, run in the save transaction. Returns the rows to
   * write and the keys refused (reported as `rejected`).
   */
  prepare?: (input: {
    sql: Queryable;
    tenantId: string;
    actor: StaffActor;
    rows: Record<string, unknown>[];
  }) => Promise<{ rows: Record<string, unknown>[]; refused: string[] }>;
};

/**
 * Tables: the assigned waiter is stored by profile id as well as name, and only staff
 * who assign tables may change it — a waiter account updating a seat (status, guests)
 * cannot reassign it.
 */
async function prepareDiningTables({
  sql,
  tenantId,
  actor,
  rows,
}: Parameters<NonNullable<Collection["prepare"]>>[0]) {
  const ids = rows.map((row) => String(row.id));
  const stored = new Map(
    (
      await sql<{ id: string; server: string | null; server_id: string | null }[]>`
        select id, server, server_id from public.dining_tables
        where tenant_id = ${tenantId} and id in ${sql(ids)}
      `
    ).map((row) => [row.id, row] as const),
  );
  const directory = new StaffDirectory(await loadTenantStaff(sql, tenantId));
  const out: Record<string, unknown>[] = [];
  const refused: string[] = [];
  for (const row of rows) {
    const previous = stored.get(String(row.id)) ?? null;
    if (actor.role === "Waiter" && previous) {
      const { server: _server, server_id: _serverId, ...rest } = row;
      out.push(rest);
      continue;
    }
    const stamped = stampStaffIds({
      row,
      previous,
      specs: [{ name: "server", id: "server_id", kind: "waiter" }],
      directory,
      actor,
    });
    if (!stamped.ok || !stamped.row) refused.push(String(row.id));
    else out.push(stamped.row);
  }
  return { rows: out, refused };
}

/** URL segment → table. Every table is keyed by (tenant_id, key). */
export const COLLECTIONS = {
  "menu-items": {
    table: "menu_items",
    key: "id",
    schema: menuItem,
    softDelete: true,
    orderBy: "category, name_en",
  },
  "menu-categories": {
    table: "menu_categories",
    key: "name",
    schema: named,
    softDelete: true,
    orderBy: "position, name",
    replaceable: true,
  },
  stations: {
    table: "production_stations",
    key: "name",
    schema: named,
    softDelete: true,
    orderBy: "position, name",
    replaceable: true,
  },
  "dining-tables": {
    table: "dining_tables",
    key: "id",
    schema: diningTable,
    softDelete: true,
    orderBy: "area, label",
    replaceable: true,
    prepare: prepareDiningTables,
  },
  "stock-items": {
    table: "stock_items",
    key: "sku",
    schema: stockItem,
    softDelete: true,
    orderBy: "sku",
  },
  suppliers: { table: "suppliers", key: "id", schema: supplier, softDelete: true, orderBy: "name" },
  reservations: {
    table: "reservations",
    key: "id",
    schema: reservation,
    softDelete: true,
    orderBy: "time",
  },
  customers: { table: "customers", key: "id", schema: customer, softDelete: true, orderBy: "name" },
  "sales-records": {
    table: "sales_records",
    key: "id",
    schema: dataRecord,
    softDelete: false,
    orderBy: "created_at desc",
    windowed: true,
  },
  "expense-records": {
    table: "expense_records",
    key: "id",
    schema: dataRecord,
    softDelete: false,
    orderBy: "created_at desc",
    windowed: true,
  },
  "purchase-orders": {
    table: "purchase_orders",
    key: "id",
    schema: purchaseOrder,
    softDelete: true,
    orderBy: "created_at desc",
    windowed: true,
  },
  "guest-orders": {
    table: "guest_order_requests",
    key: "id",
    schema: guestOrderRow,
    softDelete: false,
    orderBy: "created_at desc",
    windowed: true,
    // guest_token_hash stays server-side.
    select:
      "tenant_id, id, table_number, area, waiter, status, note, created_at_text, total, items, created_at, updated_at",
  },
  "daily-purchases": {
    table: "daily_purchases",
    key: "id",
    schema: dailyPurchase,
    softDelete: true,
    orderBy: "purchase_date desc, id",
  },
  "cash-advances": {
    table: "storekeeper_cash_advances",
    key: "id",
    schema: cashAdvance,
    softDelete: true,
    orderBy: "issued_at desc",
  },
  "daily-purchase-settings": {
    table: "daily_purchase_settings",
    key: "id",
    schema: dailyPurchaseSettings,
    softDelete: false,
    orderBy: "id",
  },
  "petty-cash-funds": {
    table: "petty_cash_funds",
    key: "id",
    schema: pettyCashFund,
    softDelete: true,
    orderBy: "updated_at desc",
  },
  "petty-cash-ledger": {
    table: "petty_cash_ledger",
    key: "id",
    schema: pettyCashLedgerEntry,
    softDelete: true,
    orderBy: "created_at desc",
  },
} satisfies Record<string, Collection>;

export type CollectionName = keyof typeof COLLECTIONS;
