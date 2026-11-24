-- Tenant ownership for POS orders and the payments ledger.
-- Existing rows belong to the default tenant.

alter table public.orders
  add column if not exists tenant_id uuid not null
    default '00000000-0000-4000-8000-000000000001'
    references public.tenants (id);

alter table public.payments_ledger
  add column if not exists tenant_id uuid not null
    default '00000000-0000-4000-8000-000000000001'
    references public.tenants (id);

-- Live POS snapshot: open orders by status, recent closed orders by updated_at.
create index if not exists orders_tenant_status_updated_idx
  on public.orders (tenant_id, status, updated_at desc);

-- Orders history / reports by day.
create index if not exists orders_tenant_created_idx
  on public.orders (tenant_id, created_at desc);

create index if not exists payments_ledger_tenant_created_idx
  on public.payments_ledger (tenant_id, created_at desc);

create index if not exists payments_ledger_order_idx
  on public.payments_ledger (order_id);
