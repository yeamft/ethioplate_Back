-- Cashier requests Bono reprint; manager approves by printing.
alter table public.orders
  add column if not exists bono_reprint_requested_by text;

alter table public.orders
  add column if not exists bono_reprint_requested_at text;
