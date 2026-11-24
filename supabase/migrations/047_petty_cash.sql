-- Petty cash funds and ledger for purchaser float (manager seed / top-up).

create table if not exists public.petty_cash_funds (
  id text primary key,
  destination_store text not null,
  purchaser text not null,
  purchaser_user_id text,
  started_on date not null,
  balance numeric(12, 2) not null default 0,
  currency text not null default 'ETB',
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  created_by text not null,
  active boolean not null default true
);

create unique index if not exists petty_cash_funds_store_purchaser_uidx
  on public.petty_cash_funds (destination_store, lower(purchaser))
  where active = true;

create index if not exists petty_cash_funds_store_idx
  on public.petty_cash_funds (destination_store, updated_at desc);

create table if not exists public.petty_cash_ledger (
  id text primary key,
  fund_id text not null references public.petty_cash_funds (id) on delete cascade,
  entry_type text not null,
  amount numeric(12, 2) not null default 0,
  balance_after numeric(12, 2) not null default 0,
  entry_date date not null,
  notes text,
  payload jsonb not null default '{}'::jsonb,
  created_by text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  active boolean not null default true
);

create index if not exists petty_cash_ledger_fund_idx
  on public.petty_cash_ledger (fund_id, created_at desc);

create index if not exists petty_cash_ledger_date_idx
  on public.petty_cash_ledger (entry_date desc);

alter table public.petty_cash_funds enable row level security;
alter table public.petty_cash_ledger enable row level security;

drop policy if exists "petty cash funds readable by staff" on public.petty_cash_funds;
create policy "petty cash funds readable by staff" on public.petty_cash_funds for select to authenticated using (true);
drop policy if exists "petty cash funds writable by staff" on public.petty_cash_funds;
create policy "petty cash funds writable by staff" on public.petty_cash_funds for all to authenticated using (true) with check (true);

drop policy if exists "petty cash ledger readable by staff" on public.petty_cash_ledger;
create policy "petty cash ledger readable by staff" on public.petty_cash_ledger for select to authenticated using (true);
drop policy if exists "petty cash ledger writable by staff" on public.petty_cash_ledger;
create policy "petty cash ledger writable by staff" on public.petty_cash_ledger for all to authenticated using (true) with check (true);

alter table public.petty_cash_funds replica identity full;
alter table public.petty_cash_ledger replica identity full;

grant select, insert, update, delete on public.petty_cash_funds to anon, authenticated, service_role;
grant select, insert, update, delete on public.petty_cash_ledger to anon, authenticated, service_role;

do $$
begin
  begin
    alter publication supabase_realtime add table public.petty_cash_funds;
  exception when duplicate_object then null;
  end;
  begin
    alter publication supabase_realtime add table public.petty_cash_ledger;
  exception when duplicate_object then null;
  end;
end $$;
