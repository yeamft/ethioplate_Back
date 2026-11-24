-- Platform-only accounts.
--
-- Platform administrators whose job is managing restaurants (not working in
-- one) belong to an internal "platform" tenant. It is not a restaurant: it is
-- never listed, has no public menu, POS password sign-in or restaurant data,
-- and its accounts may only use the platform routes. They sign in by email.
alter table public.tenants
  add column if not exists kind text not null default 'restaurant';

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'tenants_kind_check'
  ) then
    alter table public.tenants
      add constraint tenants_kind_check check (kind in ('restaurant', 'platform'));
  end if;
end $$;

insert into public.tenants (id, slug, name, kind)
values ('00000000-0000-4000-8000-000000000002', 'platform', 'EthioPlate Platform', 'platform')
on conflict (id) do nothing;
