-- Daily store purchases, cash advances, and category settings.
-- module_records remains the live UI cache; these tables are the durable source.

create table if not exists public.daily_purchases (
  id text primary key,
  document_number text not null unique,
  purchase_date date not null,
  supplier_name text,
  purchased_by text not null,
  purchased_by_user_id text,
  destination_store text not null,
  payment_method text not null,
  funding_source text not null,
  cash_advance_id text,
  receipt_attachment_name text,
  notes text,
  status text not null,
  subtotal numeric(12, 2) not null default 0,
  grv_id text,
  grv_number text,
  stock_received_at timestamptz,
  stock_received_by text,
  payload jsonb not null default '{}'::jsonb,
  approval_history jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  submitted_at timestamptz,
  approved_at timestamptz,
  approved_by text,
  rejected_at timestamptz,
  rejected_by text,
  rejection_reason text,
  active boolean not null default true
);

create index if not exists daily_purchases_date_idx on public.daily_purchases (purchase_date desc, status);
create index if not exists daily_purchases_store_idx on public.daily_purchases (destination_store, purchase_date desc);
create index if not exists daily_purchases_status_idx on public.daily_purchases (status, updated_at desc);

create table if not exists public.storekeeper_cash_advances (
  id text primary key,
  document_number text not null unique,
  issued_date date not null,
  issued_at timestamptz not null default now(),
  issued_by text not null,
  storekeeper text not null,
  storekeeper_user_id text,
  destination_store text not null,
  amount numeric(12, 2) not null default 0,
  spent_amount numeric(12, 2) not null default 0,
  returned_amount numeric(12, 2) not null default 0,
  reimbursed_amount numeric(12, 2) not null default 0,
  remaining_balance numeric(12, 2) not null default 0,
  status text not null,
  notes text,
  purchase_ids jsonb not null default '[]'::jsonb,
  payload jsonb not null default '{}'::jsonb,
  closed_at timestamptz,
  closed_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  active boolean not null default true
);

create index if not exists storekeeper_cash_advances_store_idx
  on public.storekeeper_cash_advances (destination_store, status);

create table if not exists public.daily_purchase_settings (
  id text primary key default 'daily-purchase-settings',
  require_approval boolean not null default true,
  approver_roles jsonb not null default '[]'::jsonb,
  categories jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now(),
  updated_by text not null default 'System'
);

alter table public.daily_purchases enable row level security;
alter table public.storekeeper_cash_advances enable row level security;
alter table public.daily_purchase_settings enable row level security;

drop policy if exists "daily purchases readable by staff" on public.daily_purchases;
create policy "daily purchases readable by staff" on public.daily_purchases for select to authenticated using (true);
drop policy if exists "daily purchases writable by staff" on public.daily_purchases;
create policy "daily purchases writable by staff" on public.daily_purchases for all to authenticated using (true) with check (true);

drop policy if exists "cash advances readable by staff" on public.storekeeper_cash_advances;
create policy "cash advances readable by staff" on public.storekeeper_cash_advances for select to authenticated using (true);
drop policy if exists "cash advances writable by staff" on public.storekeeper_cash_advances;
create policy "cash advances writable by staff" on public.storekeeper_cash_advances for all to authenticated using (true) with check (true);

drop policy if exists "daily purchase settings readable by staff" on public.daily_purchase_settings;
create policy "daily purchase settings readable by staff" on public.daily_purchase_settings for select to authenticated using (true);
drop policy if exists "daily purchase settings writable by staff" on public.daily_purchase_settings;
create policy "daily purchase settings writable by staff" on public.daily_purchase_settings for all to authenticated using (true) with check (true);

alter table public.daily_purchases replica identity full;
alter table public.storekeeper_cash_advances replica identity full;
alter table public.daily_purchase_settings replica identity full;

grant select, insert, update, delete on public.daily_purchases to anon, authenticated, service_role;
grant select, insert, update, delete on public.storekeeper_cash_advances to anon, authenticated, service_role;
grant select, insert, update, delete on public.daily_purchase_settings to anon, authenticated, service_role;

do $$
begin
  begin
    alter publication supabase_realtime add table public.daily_purchases;
  exception when duplicate_object then null;
  end;
  begin
    alter publication supabase_realtime add table public.storekeeper_cash_advances;
  exception when duplicate_object then null;
  end;
end $$;
