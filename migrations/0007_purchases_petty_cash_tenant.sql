-- Tenant ownership for daily store purchases, storekeeper cash advances and
-- petty cash. Ids, document numbers and the fixed settings id repeat across
-- restaurants, so keys and unique constraints become per tenant.

do $$
declare
  t text;
begin
  foreach t in array array[
    'daily_purchases', 'storekeeper_cash_advances', 'daily_purchase_settings',
    'petty_cash_funds', 'petty_cash_ledger'
  ] loop
    execute format(
      'alter table public.%I add column if not exists tenant_id uuid not null default %L references public.tenants (id)',
      t, '00000000-0000-4000-8000-000000000001'
    );
  end loop;
end $$;

alter table public.petty_cash_ledger drop constraint if exists petty_cash_ledger_fund_id_fkey;

do $$
declare
  t text;
begin
  foreach t in array array[
    'daily_purchases', 'storekeeper_cash_advances', 'daily_purchase_settings',
    'petty_cash_funds', 'petty_cash_ledger'
  ] loop
    execute format('alter table public.%I drop constraint if exists %I', t, t || '_pkey');
    execute format('alter table public.%I add constraint %I primary key (tenant_id, id)', t, t || '_pkey');
  end loop;
end $$;

alter table public.petty_cash_ledger
  add constraint petty_cash_ledger_fund_id_fkey
    foreign key (tenant_id, fund_id) references public.petty_cash_funds (tenant_id, id)
    on delete cascade;

alter table public.daily_purchases
  drop constraint if exists daily_purchases_document_number_key,
  add constraint daily_purchases_document_number_key unique (tenant_id, document_number);

alter table public.storekeeper_cash_advances
  drop constraint if exists storekeeper_cash_advances_document_number_key,
  add constraint storekeeper_cash_advances_document_number_key unique (tenant_id, document_number);

-- One active fund per purchaser and store, per tenant.
drop index if exists public.petty_cash_funds_store_purchaser_uidx;
create unique index if not exists petty_cash_funds_store_purchaser_uidx
  on public.petty_cash_funds (tenant_id, destination_store, lower(purchaser))
  where active = true;

drop index if exists public.daily_purchases_date_idx;
drop index if exists public.daily_purchases_store_idx;
drop index if exists public.daily_purchases_status_idx;
drop index if exists public.storekeeper_cash_advances_store_idx;
drop index if exists public.petty_cash_funds_store_idx;
drop index if exists public.petty_cash_ledger_fund_idx;
drop index if exists public.petty_cash_ledger_date_idx;

create index if not exists daily_purchases_tenant_date_idx
  on public.daily_purchases (tenant_id, purchase_date desc, status);
create index if not exists storekeeper_cash_advances_tenant_issued_idx
  on public.storekeeper_cash_advances (tenant_id, issued_at desc);
create index if not exists petty_cash_ledger_tenant_fund_idx
  on public.petty_cash_ledger (tenant_id, fund_id, created_at desc);
