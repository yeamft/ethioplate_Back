-- Tenant ownership for the remaining POS tables (menu, floor, catalogs,
-- sales/expense records, purchase orders, guest QR orders).
--
-- Keys here are client-chosen ids, SKUs and names ('Kitchen', 'tri-sga', ...)
-- that repeat across restaurants, so every primary key becomes (tenant_id, key).

do $$
declare
  t text;
begin
  foreach t in array array[
    'menu_items', 'menu_categories', 'production_stations', 'dining_tables', 'stock_items',
    'suppliers', 'reservations', 'customers', 'sales_records', 'expense_records',
    'purchase_orders', 'guest_order_requests'
  ] loop
    execute format(
      'alter table public.%I add column if not exists tenant_id uuid not null default %L references public.tenants (id)',
      t, '00000000-0000-4000-8000-000000000001'
    );
  end loop;
end $$;

alter table public.menu_items drop constraint if exists menu_items_station_fkey;

do $$
declare
  spec text[];
begin
  foreach spec slice 1 in array array[
    ['menu_items', 'id'], ['menu_categories', 'name'], ['production_stations', 'name'],
    ['dining_tables', 'id'], ['stock_items', 'sku'], ['suppliers', 'id'],
    ['reservations', 'id'], ['customers', 'id'], ['sales_records', 'id'],
    ['expense_records', 'id'], ['purchase_orders', 'id'], ['guest_order_requests', 'id']
  ] loop
    execute format('alter table public.%I drop constraint if exists %I', spec[1], spec[1] || '_pkey');
    execute format(
      'alter table public.%I add constraint %I primary key (tenant_id, %I)',
      spec[1], spec[1] || '_pkey', spec[2]
    );
  end loop;
end $$;

-- Renaming a station still renames it on every menu item (same tenant only).
alter table public.menu_items
  add constraint menu_items_station_fkey
    foreign key (tenant_id, station) references public.production_stations (tenant_id, name)
    on update cascade;

drop index if exists public.purchase_orders_store_idx;
drop index if exists public.suppliers_store_idx;
create index if not exists purchase_orders_tenant_created_idx
  on public.purchase_orders (tenant_id, created_at desc);
create index if not exists suppliers_tenant_store_idx on public.suppliers (tenant_id, store);
create index if not exists sales_records_tenant_created_idx
  on public.sales_records (tenant_id, created_at desc);
create index if not exists expense_records_tenant_created_idx
  on public.expense_records (tenant_id, created_at desc);
create index if not exists guest_order_requests_tenant_created_idx
  on public.guest_order_requests (tenant_id, created_at desc);

-- Guests (QR menu, no account) may only change a request they created: the API
-- hands out a random token on creation and stores its sha256 here.
alter table public.guest_order_requests add column if not exists guest_token_hash text;
