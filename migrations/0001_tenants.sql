-- Multi-tenancy root. Every operational table will gain a tenant_id that
-- references this table as its domain moves into the API. Existing data is
-- owned by the default tenant seeded below.

create table if not exists public.tenants (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,
  name text not null,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

insert into public.tenants (id, slug, name)
values ('00000000-0000-4000-8000-000000000001', 'default', 'Default Tenant')
on conflict (id) do nothing;
