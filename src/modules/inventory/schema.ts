import { z } from "zod";

// Wire format = table rows (snake_case), as written by the frontend's
// inventory-persistence.ts. Server-managed columns (tenant_id, created_at,
// updated_at) are not accepted; unknown keys are stripped.

const id = z.string().min(1).max(200);
const text = z.string().max(2000);
const optText = text.nullable().optional();
const num = z.union([z.number().finite(), z.string().regex(/^-?\d+(\.\d+)?$/)]);
const optNum = num.nullable().optional();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}/, "expected a date");
const timestamp = z.string().min(10).max(40);

export const itemRowSchema = z.object({
  id,
  name: text.min(1),
  category: text.optional(),
  base_unit: text.optional(),
  purchase_price: num.optional(),
  selling_price: num.optional(),
  vip_selling_price: optNum,
  vvip_selling_price: optNum,
  standard_cost: optNum,
  reorder_level: num.optional(),
  preferred_location: text.optional(),
  supplier_name: optText,
  conversions: z.array(z.unknown()).optional(),
  track_batch_expiry: z.boolean().optional(),
  notes: optText,
  opening_stock: num.optional(),
  active: z.boolean().optional(),
});

export const settingsRowSchema = z.object({
  id: id.default("inventory-settings"),
  costing_method: z.enum(["Weighted Average", "FIFO", "Standard Cost"]).optional(),
  allow_negative_stock: z.boolean().optional(),
  updated_by: text.optional(),
  pos_reservation_trigger: z.enum(["order_submit", "station_accept", "prep_start"]).optional(),
  pos_deduction_timing: z
    .enum([
      "order_submit",
      "station_accept",
      "prep_start",
      "item_ready",
      "item_served",
      "payment_completed",
      "order_closed",
    ])
    .optional(),
  pos_out_of_stock_behavior: z
    .enum(["block", "warn_manager", "allow_negative_authorized", "auto_unavailable"])
    .optional(),
});

export const policyRowSchema = z.object({
  id,
  item_id: id,
  item_name: text,
  location: text,
  minimum_stock: num.optional(),
  maximum_stock: num.optional(),
  reorder_level: num.optional(),
  reorder_quantity: num.optional(),
  safety_stock: num.optional(),
  preferred_source_store: optText,
  preferred_supplier: optText,
});

export const lotRowSchema = z.object({
  id,
  item_id: id,
  item_name: text,
  location: text,
  batch_number: text,
  manufacturing_date: date.nullable().optional(),
  expiry_date: date.nullable().optional(),
  quantity: num.optional(),
  unit: text,
  unit_cost: num.optional(),
  status: z.enum(["Available", "Quarantine", "Expired", "Blocked", "Recalled"]).optional(),
  received_at: timestamp.optional(),
  reference_no: optText,
});

export const ledgerRowSchema = z.object({
  id,
  entry_type: text,
  entry_date: date,
  item_id: id.nullable().optional(),
  item_name: text,
  category: optText,
  location: text,
  from_location: optText,
  to_location: optText,
  quantity: num.refine((v) => Number(v) > 0, "quantity must be > 0"),
  unit: text,
  unit_price: optNum,
  total_cost: num.optional(),
  quantity_in: num.optional(),
  quantity_out: num.optional(),
  supplier_name: optText,
  approved_by: optText,
  received_by: optText,
  entered_by: text,
  reason: optText,
  notes: optText,
  reference_no: optText,
  batch_number: optText,
  expiry_date: date.nullable().optional(),
  lot_status: optText,
  transaction_at: timestamp.optional(),
  immutable: z.boolean().optional(),
});

export const documentRowSchema = z.object({
  id,
  document_type: text,
  document_number: text,
  status: text,
  location: optText,
  source_location: optText,
  destination_location: optText,
  created_by: text,
  posted_at: timestamp.nullable().optional(),
  payload: z.unknown(),
  approval_history: z.array(z.unknown()).optional(),
  active: z.boolean().optional(),
});

export const goatRowSchema = z.object({
  id,
  document_no: text,
  registered_at: timestamp.optional(),
  registered_by: text,
  goat_type: text,
  purchase_price: num,
  supplier_name: optText,
  front_leg_kg: num.optional(),
  back_leg_kg: num.optional(),
  inside_parts_kg: num.optional(),
  bone_kg: num.optional(),
  waste_kg: num.optional(),
  limb_kg: num.optional(),
  location: text.optional(),
  status: text.optional(),
  reference_no: text,
  notes: optText,
  active: z.boolean().optional(),
});

export const columnsOf = (schema: z.ZodObject) => Object.keys(schema.shape);

export type ItemRow = z.infer<typeof itemRowSchema>;
export type SettingsRow = z.infer<typeof settingsRowSchema>;
export type PolicyRow = z.infer<typeof policyRowSchema>;
export type LotRow = z.infer<typeof lotRowSchema>;
export type LedgerRow = z.infer<typeof ledgerRowSchema>;
export type DocumentRow = z.infer<typeof documentRowSchema>;
export type GoatRow = z.infer<typeof goatRowSchema>;
