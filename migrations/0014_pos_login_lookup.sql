-- Fast POS (password-only) sign-in.
--
-- A POS password was found by bcrypt-checking it against every staff member of
-- the restaurant: 100 waiters signing in meant 100 bcrypt checks per sign-in
-- (10,000 for the whole shift change). The API now also stores a keyed lookup
-- of the password (HMAC with a server-side secret, so the database alone cannot
-- reverse short PINs) and bcrypt-checks only the matching profile.
--
-- Profiles without a lookup (set before this change, or by the auth.users
-- trigger) still sign in by the old scan; the API fills the lookup in on their
-- first successful sign-in.

alter table public.profiles add column if not exists login_password_lookup text;

create index if not exists profiles_tenant_login_lookup_idx
  on public.profiles (tenant_id, login_password_lookup)
  where login_password_lookup is not null;

-- A lookup must never outlive the hash it was computed for: any writer that
-- changes the hash without a matching lookup clears it (back to the scan path).
create or replace function public.profiles_clear_stale_login_lookup()
returns trigger
language plpgsql
as $$
begin
  if new.login_password_hash is distinct from old.login_password_hash
     and new.login_password_lookup is not distinct from old.login_password_lookup then
    new.login_password_lookup := null;
  end if;
  return new;
end;
$$;

drop trigger if exists profiles_clear_stale_login_lookup on public.profiles;
create trigger profiles_clear_stale_login_lookup before update on public.profiles
  for each row execute function public.profiles_clear_stale_login_lookup();
