-- API-issued authentication.
--
-- Staff accounts stay in auth.users + public.profiles (same rows Supabase used),
-- so existing passwords keep working after the data move. The API issues its own
-- short-lived JWT access tokens and long-lived, rotating refresh tokens.

-- Every staff profile belongs to exactly one tenant.
alter table public.profiles
  add column if not exists tenant_id uuid not null
    default '00000000-0000-4000-8000-000000000001'
    references public.tenants (id);

create index if not exists profiles_tenant_idx on public.profiles (tenant_id);

-- Refresh tokens are stored hashed (sha256). A "family" is one login session;
-- each refresh rotates the token within the family. Presenting an already-rotated
-- token means it leaked, so the whole family is revoked.
create table if not exists public.auth_refresh_tokens (
  id uuid primary key default gen_random_uuid(),
  family_id uuid not null,
  user_id uuid not null references auth.users (id) on delete cascade,
  tenant_id uuid not null references public.tenants (id) on delete cascade,
  token_hash text not null unique,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  user_agent text,
  ip text
);

create index if not exists auth_refresh_tokens_user_idx on public.auth_refresh_tokens (user_id);
create index if not exists auth_refresh_tokens_family_idx on public.auth_refresh_tokens (family_id);

-- Only the API (table owner) may touch refresh tokens.
alter table public.auth_refresh_tokens enable row level security;
revoke all on public.auth_refresh_tokens from anon, authenticated;
