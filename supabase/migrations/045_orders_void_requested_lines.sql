alter table public.orders
  add column if not exists void_requested_lines jsonb default '[]'::jsonb;
