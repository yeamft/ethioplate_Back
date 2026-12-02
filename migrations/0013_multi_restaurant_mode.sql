-- Single-restaurant mode is the default. Only the platform API can change it.
create table if not exists public.platform_settings (
  id boolean primary key default true check (id),
  multi_restaurant_enabled boolean not null default false,
  updated_at timestamptz not null default now()
);

insert into public.platform_settings (id) values (true) on conflict (id) do nothing;
alter table public.platform_settings enable row level security;
