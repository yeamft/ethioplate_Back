#!/usr/bin/env bash
# Copies all data from the Supabase database into the VPS database.
#
# Run on the VPS from this repo root (where docker-compose.vps.yml is), AFTER:
#   1. the db container is up, and
#   2. migrations have been applied (the schema exists), and
#   3. writes to the old API have stopped (otherwise new orders are lost).
#
#   SUPABASE_DB_URL='postgresql://postgres.<ref>:<password>@aws-0-eu-west-1.pooler.supabase.com:5432/postgres' \
#     bash deploy/transfer-from-supabase.sh
#
# What it copies:
#   - every table in the public schema (data only; the VPS schema comes from the
#     app's own migrations), except public.schema_migrations
#   - staff logins from auth.users, including password hashes, so everyone
#     signs in with the same password as before
# It REPLACES any data already in the VPS database (e.g. migration seed rows).
set -euo pipefail
echo "transfer-from-supabase v3 (auth import with triggers off)"

: "${SUPABASE_DB_URL:?set SUPABASE_DB_URL to the Supabase Session pooler URI}"
COMPOSE=(docker compose --env-file .env.vps -f docker-compose.vps.yml)
PG_IMAGE=postgres:17-alpine
OUT=backups/supabase-$(date +%Y%m%d-%H%M%S)
umask 077
mkdir -p "$OUT"

# Columns the VPS auth.users table has (see server/db/supabase-compat.sql).
AUTH_COLS="instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  invited_at, confirmation_token, confirmation_sent_at, recovery_token, recovery_sent_at,
  email_change_token_new, email_change, email_change_sent_at, last_sign_in_at,
  raw_app_meta_data, raw_user_meta_data, is_super_admin, created_at, updated_at, phone,
  phone_confirmed_at, banned_until, deleted_at, coalesce(is_anonymous, false)"
AUTH_TARGET_COLS="${AUTH_COLS/coalesce(is_anonymous, false)/is_anonymous}"

# The db container has no internet access (internal network), so the export
# runs in a throwaway container on the default network.
pg_src() { docker run --rm -i -e PGCONNECT_TIMEOUT=20 "$PG_IMAGE" "$@"; }
psql_dst() { "${COMPOSE[@]}" exec -T db psql -v ON_ERROR_STOP=1 -U ethioplate -d ethioplate "$@"; }

echo "1/5 Exporting public data from Supabase..."
pg_src pg_dump "$SUPABASE_DB_URL" --data-only --schema=public \
  --exclude-table=public.schema_migrations --no-owner --no-privileges -Fc > "$OUT/public.dump"

echo "2/5 Exporting staff logins (auth.users)..."
pg_src psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -c \
  "\\copy (select $AUTH_COLS from auth.users) to stdout with (format csv)" > "$OUT/auth-users.csv"
echo "     $(wc -l < "$OUT/auth-users.csv") users"

echo "3/5 Clearing the VPS database (keeps the schema and migration history)..."
psql_dst <<'SQL'
do $$
declare stmt text;
begin
  select 'truncate table ' || string_agg(format('%I.%I', schemaname, tablename), ', ') || ' cascade'
    into stmt
  from pg_tables
  where (schemaname = 'public' and tablename <> 'schema_migrations')
     or (schemaname = 'auth' and tablename in ('users', 'identities'));
  if stmt is not null then execute stmt; end if;
end $$;
SQL

echo "4/5 Importing staff logins..."
# One psql session reads both the setting and the rows from stdin, so the
# triggers stay off for the import: inserting a user would otherwise run
# handle_new_user() and create a profile before its tenant is restored.
# Profiles come from the public data in the next step.
AUTH_TARGET_ONE_LINE=$(printf '%s' "$AUTH_TARGET_COLS" | tr -s '\n ' ' ')
{
  echo "set session_replication_role = replica;"
  echo "\\copy auth.users ($AUTH_TARGET_ONE_LINE) from stdin with (format csv)"
  cat "$OUT/auth-users.csv"
  echo '\.'
  echo "select count(*) as users_imported from auth.users;"
} | psql_dst

echo "5/5 Importing public data (all or nothing)..."
"${COMPOSE[@]}" exec -T db pg_restore -U ethioplate -d ethioplate --data-only \
  --disable-triggers --no-owner --single-transaction --exit-on-error < "$OUT/public.dump"

echo
echo "Row counts (Supabase -> VPS):"
COUNT_SQL="select 'tenants', count(*) from public.tenants
  union all select 'staff logins', count(*) from auth.users
  union all select 'profiles', count(*) from public.profiles
  union all select 'orders', count(*) from public.orders
  union all select 'payments', count(*) from public.payments_ledger
  union all select 'module_records', count(*) from public.module_records"
echo "Supabase:"; pg_src psql "$SUPABASE_DB_URL" -At -F': ' -c "$COUNT_SQL"
echo "VPS:";      psql_dst -At -F': ' -c "$COUNT_SQL"
echo
echo "Done. Export kept in $OUT (contains password hashes: keep it private)."
