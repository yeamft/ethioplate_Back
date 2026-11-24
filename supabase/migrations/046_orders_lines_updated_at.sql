alter table public.orders
  add column if not exists lines_updated_at text;
