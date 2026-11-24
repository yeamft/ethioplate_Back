-- Platform (multi-restaurant) administration.
--
-- A platform admin is an ordinary staff account (it belongs to one restaurant)
-- that may also create, rename, suspend and reactivate restaurants. Granted
-- with `npm run platform:grant -- --email=...`, never by the app itself.
create table if not exists public.platform_admins (
  user_id uuid primary key references auth.users (id) on delete cascade,
  created_at timestamptz not null default now()
);

-- The default restaurant was seeded as "Default Tenant"; give it a real name.
update public.tenants
set name = 'Main Restaurant', updated_at = now()
where id = '00000000-0000-4000-8000-000000000001' and name = 'Default Tenant';
