import { z } from "zod";

// Wire format = public.payments_ledger row, matching the frontend's paymentToRow.

const text = z.string().max(2000);
const optText = text.nullable().optional();
const amount = z.union([z.number().finite(), z.string().regex(/^-?\d+(\.\d+)?$/)]);

export const paymentRowSchema = z.object({
  id: z.string().min(1).max(100),
  order_id: z.string().max(100).nullable().optional(),
  ref: text,
  method: text,
  amount: amount,
  table_ref: optText,
  cashier: optText,
  time: optText,
  status: text.optional(),
  collected_by_waiter: optText,
  received_by_cashier: optText,
  amount_received: amount.nullable().optional(),
  change_amount: amount.nullable().optional(),
  receipt_number: optText,
  payment_received_at: optText,
  closed_by_cashier: optText,
  raw_payment: z.unknown().optional(),
});

export type PaymentRowInput = z.infer<typeof paymentRowSchema>;

export const PAYMENT_WRITABLE_COLUMNS = Object.keys(paymentRowSchema.shape);
