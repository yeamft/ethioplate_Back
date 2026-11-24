-- Tenant ownership for the normalized inventory tables.
--
-- Ids here are chosen by the client (SKUs like 'stk-5-label', the fixed
-- 'inventory-settings' row, document numbers), so they repeat across
-- restaurants: every key and unique constraint becomes per tenant, and
-- foreign keys to inventory_items carry the tenant too.

do $$
declare
  t text;
begin
  foreach t in array array[
    'inventory_items', 'inventory_settings', 'inventory_location_policies', 'inventory_lots',
    'inventory_ledger', 'inventory_documents', 'goat_registrations',
    'stock_reservations', 'waste_record'
  ] loop
    execute format(
      'alter table public.%I add column if not exists tenant_id uuid not null default %L references public.tenants (id)',
      t, '00000000-0000-4000-8000-000000000001'
    );
  end loop;
end $$;

-- Foreign keys must go before the primary key they depend on.
alter table public.inventory_location_policies drop constraint if exists inventory_location_policies_item_id_fkey;
alter table public.inventory_lots drop constraint if exists inventory_lots_item_id_fkey;
alter table public.stock_reservations drop constraint if exists stock_reservations_item_id_fkey;
alter table public.waste_record drop constraint if exists waste_record_item_id_fkey;

do $$
declare
  t text;
begin
  foreach t in array array[
    'inventory_items', 'inventory_settings', 'inventory_location_policies', 'inventory_lots',
    'inventory_ledger', 'inventory_documents', 'goat_registrations',
    'stock_reservations', 'waste_record'
  ] loop
    execute format('alter table public.%I drop constraint if exists %I', t, t || '_pkey');
    execute format('alter table public.%I add constraint %I primary key (tenant_id, id)', t, t || '_pkey');
  end loop;
end $$;

alter table public.inventory_location_policies
  drop constraint if exists inventory_location_policies_item_id_location_key,
  add constraint inventory_location_policies_item_id_location_key unique (tenant_id, item_id, location);

alter table public.inventory_documents
  drop constraint if exists inventory_documents_document_type_document_number_key,
  add constraint inventory_documents_document_type_document_number_key
    unique (tenant_id, document_type, document_number);

alter table public.goat_registrations
  drop constraint if exists goat_registrations_document_no_key,
  drop constraint if exists goat_registrations_reference_no_key,
  add constraint goat_registrations_document_no_key unique (tenant_id, document_no),
  add constraint goat_registrations_reference_no_key unique (tenant_id, reference_no);

alter table public.inventory_location_policies
  add constraint inventory_location_policies_item_id_fkey
    foreign key (tenant_id, item_id) references public.inventory_items (tenant_id, id) on delete cascade;
alter table public.inventory_lots
  add constraint inventory_lots_item_id_fkey
    foreign key (tenant_id, item_id) references public.inventory_items (tenant_id, id) on delete restrict;
alter table public.stock_reservations
  add constraint stock_reservations_item_id_fkey
    foreign key (tenant_id, item_id) references public.inventory_items (tenant_id, id) on delete restrict;
alter table public.waste_record
  add constraint waste_record_item_id_fkey
    foreign key (tenant_id, item_id) references public.inventory_items (tenant_id, id) on delete restrict;

-- Indexes lead with tenant_id so each restaurant's queries stay index-only.
drop index if exists public.inventory_ledger_date_idx;
drop index if exists public.inventory_ledger_item_location_idx;
drop index if exists public.inventory_ledger_reference_idx;
drop index if exists public.inventory_lots_item_location_idx;
drop index if exists public.inventory_documents_type_status_idx;
drop index if exists public.goat_registrations_registered_at_idx;
drop index if exists public.goat_registrations_reference_no_idx;

create index if not exists inventory_ledger_tenant_date_idx
  on public.inventory_ledger (tenant_id, entry_date desc, transaction_at desc);
create index if not exists inventory_ledger_tenant_item_location_idx
  on public.inventory_ledger (tenant_id, item_id, location);
create index if not exists inventory_ledger_tenant_reference_idx
  on public.inventory_ledger (tenant_id, reference_no);
create index if not exists inventory_lots_tenant_item_location_idx
  on public.inventory_lots (tenant_id, item_id, location, status, expiry_date);
create index if not exists inventory_documents_tenant_type_status_idx
  on public.inventory_documents (tenant_id, document_type, status, created_at desc);
create index if not exists goat_registrations_tenant_registered_at_idx
  on public.goat_registrations (tenant_id, registered_at desc);

-- The original clear_inventory_ledger() wiped every tenant's ledger.
drop function if exists public.clear_inventory_ledger();

create or replace function public.clear_inventory_ledger(p_tenant_id uuid)
returns bigint
language plpgsql
security definer
set search_path = public
as $$
declare
  removed bigint;
begin
  alter table public.inventory_ledger disable trigger inventory_ledger_immutable;
  delete from public.inventory_ledger where tenant_id = p_tenant_id;
  get diagnostics removed = row_count;
  alter table public.inventory_ledger enable trigger inventory_ledger_immutable;
  return removed;
end;
$$;

revoke all on function public.clear_inventory_ledger(uuid) from public;
revoke all on function public.clear_inventory_ledger(uuid) from anon, authenticated;
grant execute on function public.clear_inventory_ledger(uuid) to service_role;
