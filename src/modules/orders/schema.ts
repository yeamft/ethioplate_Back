import { z } from "zod";

// Wire format = public.orders row (snake_case), the same shape the frontend's
// orderToRow / orderFromRow already use with Supabase. Server-managed columns
// (tenant_id, created_by, created_at, updated_at) are not accepted from clients;
// unknown keys are stripped.

export const ORDER_STATUSES = [
  "PENDING_CASHIER",
  "NEW",
  "PARTIALLY READY",
  "READY TO SERVE",
  "RECEIPT_GENERATED",
  "CLOSED",
  "CANCELLED",
  "RETURNED",
] as const;

export const FINAL_ORDER_STATUSES = ["CLOSED", "CANCELLED", "RETURNED"] as const;
export const LIVE_ORDER_STATUSES = ORDER_STATUSES.filter(
  (s) => !(FINAL_ORDER_STATUSES as readonly string[]).includes(s),
);

const text = z.string().max(2000);
const optText = text.nullable().optional();
const json = z.unknown();
const jsonArray = z.array(z.unknown());
const amount = z.union([z.number().finite(), z.string().regex(/^-?\d+(\.\d+)?$/)]);
/** Profile id behind a staff name. The server checks and settles it; see staff/identity.ts. */
const staffId = z.uuid().nullable().optional();

export const orderRowSchema = z.object({
  id: z.string().min(1).max(100),
  order_no: text,
  source: z.enum(["Dine-in", "Takeaway", "Room", "Delivery", "QR"]),
  ref: text,
  area: text,
  table_number: text,
  ordered_by_waiter: text.optional(),
  ordered_by_waiter_id: staffId,
  waiter: text.optional(),
  waiter_id: staffId,
  entered_by_cashier: text.optional(),
  entered_by_cashier_id: staffId,
  server: optText,
  items: jsonArray.optional(),
  station_tickets: jsonArray.optional(),
  sent_at: text.optional(),
  requested_at: optText,
  cashier_accepted_at: optText,
  station_sent_at: optText,
  status: z.enum(ORDER_STATUSES).optional(),
  payment_status: z.enum(["Unpaid", "Paid", "Partially Paid", "Refunded"]).optional(),
  opened_min: z.number().int().optional(),
  total: amount.optional(),
  customer_name: optText,
  receipt: json.optional(),
  receipt_number: optText,
  receipt_generated_at: optText,
  receipt_generated_by: optText,
  receipt_generated_by_id: staffId,
  locked_for_editing: z.boolean().nullable().optional(),
  manager_authorized_changes_by: optText,
  manager_authorized_changes_at: optText,
  payment_received_at: optText,
  closed_by_cashier: optText,
  closed_by_cashier_id: staffId,
  cancelled_at: optText,
  cancelled_by: optText,
  payment: json.optional(),
  void_requested_by: optText,
  void_requested_at: optText,
  void_reason: optText,
  void_requested_lines: jsonArray.nullable().optional(),
  return_requested_by: optText,
  return_requested_at: optText,
  return_reason: optText,
  return_requested_lines: jsonArray.nullable().optional(),
  returned_at: optText,
  returned_by: optText,
  waiter_transfers: jsonArray.optional(),
  waiter_transfer_requested_to: optText,
  waiter_transfer_requested_to_id: staffId,
  waiter_transfer_requested_by: optText,
  waiter_transfer_requested_at: optText,
  table_cleared_at: optText,
  table_cleared_by: optText,
  bono_print_count: z.number().int().min(0).optional(),
  bono_last_printed_at: optText,
  bono_last_printed_by: optText,
  bono_reprint_requested_by: optText,
  bono_reprint_requested_at: optText,
  cancel_reason: optText,
  stock_exception_outcome: z
    .enum(["release_only", "wastage", "reversal", "packaged_return"])
    .nullable()
    .optional(),
  lines_updated_at: optText,
});

export type OrderRowInput = z.infer<typeof orderRowSchema>;

export const ORDER_WRITABLE_COLUMNS = Object.keys(orderRowSchema.shape);

/**
 * A row as saved by a device: the order plus the version its edit was based on
 * (0 = new order). The version is checked, never written; the database bumps it.
 */
export const orderSaveRowSchema = orderRowSchema.extend({
  version: z.number().int().min(0).optional(),
});

/** Rows are returned as stored; numeric columns arrive as strings (frontend accepts both). */
export const orderRowOutput = z.record(z.string(), z.unknown());

export const upsertResultSchema = z.object({
  saved: z.array(z.string()),
  rejected: z.array(z.string()),
  /** Server-assigned numbers for orders created by this request, by id. */
  orderNos: z.record(z.string(), z.string()).optional(),
});

export const orderSaveResultSchema = upsertResultSchema.extend({
  orderNos: z.record(z.string(), z.string()),
  /** New version of each saved order, by id. */
  versions: z.record(z.string(), z.number()),
  /** Current rows of orders that changed since the device's version (not written). */
  conflicts: z.array(z.record(z.string(), z.unknown())),
  /** Orders that no longer exist (deleted); the device should drop them. */
  gone: z.array(z.string()),
  /**
   * Orders this user may not change (e.g. a waiter editing another waiter's bill), or
   * that name staff outside the restaurant. Not written; each is the current row (or
   * just `{ id }` for a new order) so the device can drop its edit.
   */
  forbidden: z.array(z.record(z.string(), z.unknown())),
  /** Staff ids the server settled on each saved order, by order id. */
  staffIds: z.record(z.string(), z.record(z.string(), z.string().nullable())),
});
