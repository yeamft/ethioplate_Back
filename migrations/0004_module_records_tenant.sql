-- module_records is the app's main document store (stock, purchases, petty cash,
-- branches, receipts, ...). Record ids are chosen by the client and repeat across
-- restaurants (e.g. settings/default), so the tenant must be part of the key.

alter table public.module_records
  add column if not exists tenant_id uuid not null
    default '00000000-0000-4000-8000-000000000001'
    references public.tenants (id);

alter table public.module_records drop constraint if exists module_records_pkey;
alter table public.module_records
  add constraint module_records_pkey primary key (tenant_id, module_key, record_id);

drop index if exists public.module_records_module_active_idx;
create index if not exists module_records_tenant_module_active_idx
  on public.module_records (tenant_id, module_key, active, position);
