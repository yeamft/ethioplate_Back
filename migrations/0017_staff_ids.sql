-- Identify staff on orders and tables by account id, not by display name.
--
-- Names are not unique ("Fasika", "Fasika 1", two people both called "Eden"),
-- so a name alone cannot say whose bill or table something is. The API now
-- stamps the profile id next to every staff name it stores and matches on the id;
-- the name columns stay as the printable label.
--
-- Ids are nullable: rows written before this change, or naming someone with no
-- account, keep only the name. A deleted profile clears the id (the name stays).

create or replace function public.staff_name_key(value text)
returns text
language sql
immutable
as $$
  select nullif(
    btrim(regexp_replace(regexp_replace(lower(btrim(coalesce(value, ''))), '[_./\\-]+', ' ', 'g'), '\s+', ' ', 'g')),
    ''
  )
$$;

alter table public.orders
  add column if not exists waiter_id uuid references public.profiles(id) on delete set null,
  add column if not exists ordered_by_waiter_id uuid references public.profiles(id) on delete set null,
  add column if not exists entered_by_cashier_id uuid references public.profiles(id) on delete set null,
  add column if not exists receipt_generated_by_id uuid references public.profiles(id) on delete set null,
  add column if not exists closed_by_cashier_id uuid references public.profiles(id) on delete set null,
  add column if not exists waiter_transfer_requested_to_id uuid references public.profiles(id) on delete set null;

alter table public.dining_tables
  add column if not exists server_id uuid references public.profiles(id) on delete set null;

create index if not exists orders_tenant_waiter_id_idx
  on public.orders (tenant_id, waiter_id) where waiter_id is not null;
create index if not exists orders_tenant_ordered_by_waiter_id_idx
  on public.orders (tenant_id, ordered_by_waiter_id) where ordered_by_waiter_id is not null;
create index if not exists dining_tables_tenant_server_id_idx
  on public.dining_tables (tenant_id, server_id) where server_id is not null;

-- Backfill: a stored name gets an id only when exactly one profile in the same
-- restaurant carries that name. Ambiguous names (two accounts, same name) stay
-- unresolved rather than being guessed.
create temporary table staff_name_owner on commit drop as
  select tenant_id, public.staff_name_key(name) as name_key, (array_agg(id))[1] as id
  from public.profiles
  where tenant_id is not null and public.staff_name_key(name) is not null
  group by tenant_id, public.staff_name_key(name)
  having count(*) = 1;

update public.orders o set waiter_id = s.id
from staff_name_owner s
where o.waiter_id is null and s.tenant_id = o.tenant_id and s.name_key = public.staff_name_key(o.waiter);

update public.orders o set ordered_by_waiter_id = s.id
from staff_name_owner s
where o.ordered_by_waiter_id is null and s.tenant_id = o.tenant_id
  and s.name_key = public.staff_name_key(o.ordered_by_waiter);

update public.orders o set entered_by_cashier_id = s.id
from staff_name_owner s
where o.entered_by_cashier_id is null and s.tenant_id = o.tenant_id
  and s.name_key = public.staff_name_key(o.entered_by_cashier);

update public.orders o set receipt_generated_by_id = s.id
from staff_name_owner s
where o.receipt_generated_by_id is null and s.tenant_id = o.tenant_id
  and s.name_key = public.staff_name_key(o.receipt_generated_by);

update public.orders o set closed_by_cashier_id = s.id
from staff_name_owner s
where o.closed_by_cashier_id is null and s.tenant_id = o.tenant_id
  and s.name_key = public.staff_name_key(o.closed_by_cashier);

update public.orders o set waiter_transfer_requested_to_id = s.id
from staff_name_owner s
where o.waiter_transfer_requested_to_id is null and s.tenant_id = o.tenant_id
  and s.name_key = public.staff_name_key(o.waiter_transfer_requested_to);

update public.dining_tables t set server_id = s.id
from staff_name_owner s
where t.server_id is null and s.tenant_id = t.tenant_id and s.name_key = public.staff_name_key(t.server);
