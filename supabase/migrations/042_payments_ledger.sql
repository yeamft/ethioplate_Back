-- Restore payments_ledger when a project was created without 001_core_pos
-- (PostgREST 404 / PGRST205: table not in schema cache).

create table if not exists public.payments_ledger (
  id text primary key,
  order_id text references public.orders(id) on delete cascade,
  ref text not null,
  method text not null,
  amount numeric(12, 2) not null default 0,
  table_ref text,
  cashier text,
  time text,
  status text not null default 'Settled',
  collected_by_waiter text,
  received_by_cashier text,
  amount_received numeric(12, 2),
  change_amount numeric(12, 2),
  receipt_number text,
  payment_received_at text,
  closed_by_cashier text,
  raw_payment jsonb,
  created_at timestamptz not null default now()
);

create index if not exists payments_ledger_created_at_idx on public.payments_ledger (created_at desc);
create index if not exists payments_ledger_order_id_idx on public.payments_ledger (order_id);

alter table public.payments_ledger enable row level security;

drop policy if exists "payments readable by staff" on public.payments_ledger;
create policy "payments readable by staff" on public.payments_ledger for select to authenticated using (true);
drop policy if exists "payments writable by staff" on public.payments_ledger;
create policy "payments writable by staff" on public.payments_ledger for all to authenticated using (true) with check (true);

alter table public.payments_ledger replica identity full;

grant select, insert, update, delete on public.payments_ledger to anon, authenticated, service_role;

do $$
begin
  alter publication supabase_realtime add table public.payments_ledger;
exception
  when duplicate_object then null;
  when undefined_object then null;
end $$;

notify pgrst, 'reload schema';
