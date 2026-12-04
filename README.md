# EthioPlate API

Self-hosted backend replacing Supabase: **Fastify + TypeScript + Zod + Drizzle + PostgreSQL**.

The frontend talks to this API. PostgreSQL can run on Supabase or on your own VPS;
the API supplies authentication and realtime updates.

## Deploy the standalone backend repository to AWS

The `ethioplate_Back` repository contains the backend at its root. Clone that
repository on the VPS; the frontend remains on Vercel. Run the following commands
inside `ethioplate_Back`, where `Dockerfile` and `package.json` are located.

Deployment files included here:

- `docker-compose.vps.yml`: PostgreSQL 17 and API; build context is `.`.
- `deploy/nginx-api-http.conf`: HTTP certificate validation for the API hostname.
- `deploy/nginx-api-https.conf`: HTTPS and Socket.IO reverse proxy on port 443.
- `.env.vps.example`: public API hostname and the Vercel origin, with empty secrets.

The Caddy service is retained under the optional `caddy` profile for the earlier
8443 setup. The deployment below uses host Nginx, which already serves ports 80/443;
no additional AWS inbound rule is needed. The API binds only to `127.0.0.1:4000`,
and PostgreSQL is not published to the host. The existing admin site remains in
`/etc/nginx/sites-enabled/admin`; do not edit that file for this deployment.

First check the VPS prerequisites:

```bash
cat /etc/os-release
docker --version
docker compose version
```

Install Docker Engine and its Compose plugin for the Linux distribution if missing.
For a **new installation only**, after pushing/pulling the deployment files:

```bash
cp .env.vps.example .env.vps
chmod 600 .env.vps
openssl rand -hex 32
openssl rand -hex 48
```

Edit `.env.vps` and paste the first generated value into `POSTGRES_PASSWORD` and the
second into `JWT_SECRET`. Keep `CORS_ORIGIN=https://etplate-repo.vercel.app` and
`API_HOST=100.31.224.159.sslip.io`. Use a stable AWS public IP; if it changes, update
the IP embedded in the hostname and all frontend API URLs. This hostname relies
on the external sslip.io DNS service.

For a new installation, validate the configuration, build the API image, and start
PostgreSQL. Existing installations keep their `.env.vps`, database volume and image:

```bash
docker compose --env-file .env.vps -f docker-compose.vps.yml config --quiet
docker compose --env-file .env.vps -f docker-compose.vps.yml build api
docker compose --env-file .env.vps -f docker-compose.vps.yml up -d --wait db
```

This deployment starts with a fresh database, as chosen for this VPS. Supabase data
is not copied. The API applies migrations automatically on startup. If migrating
data in a different installation, restore it before starting the API and preserve
both the public application data and required auth rows.

### Enable the API on the existing Nginx HTTPS listener

These steps also switch an already-running VPS from port 8443 to standard HTTPS.
Run them after pulling the current deployment files. They do not recreate the
database volume or reset credentials.

```bash
docker compose --env-file .env.vps -f docker-compose.vps.yml config --quiet
docker compose --env-file .env.vps -f docker-compose.vps.yml up -d --wait api
curl --fail --connect-timeout 5 --max-time 15 http://127.0.0.1:4000/health/db
```

Resolve any warning about a public seeded administrator password before exposing
the API. Record the admin site's current HTTP response and confirm its browser
behavior before and after the Nginx reloads:

```bash
curl -sS --max-time 15 -o /dev/null -w 'Admin site HTTP status: %{http_code}\n' https://admin.goanotherlevel.tewostechsolutions.com
```

On this VPS the baseline was HTTP 302. The duplicate port-80 redirect warning comes
from the existing admin configuration; leave those entries unchanged.

Install Certbot if it is not already available. On Ubuntu 22.04:

```bash
if ! command -v certbot >/dev/null 2>&1; then
  apt-get update && apt-get install -y certbot
fi
```

Replace only our API's HTTP rule. `install -b` saves any previous copy with a `~`
suffix, outside Nginx's `*.conf` include. The rule serves validation files for this
hostname; it does not modify other virtual hosts. If a new Nginx error appears,
stop before reloading and restore the backed-up API file.

```bash
install -d -m 755 /var/www/etplate-acme
install -b -m 644 deploy/nginx-api-http.conf /etc/nginx/conf.d/etplate-api-http.conf
nginx -t && systemctl reload nginx
```

Obtain a dedicated certificate with the webroot authenticator. `certonly` does not
automatically rewrite the admin site's Nginx configuration. Complete any email and
terms prompts in the terminal. The deploy hook is saved for future renewals:

```bash
certbot certonly --webroot -w /var/www/etplate-acme \
  --cert-name etplate-api -d 100.31.224.159.sslip.io \
  --deploy-hook 'nginx -t && systemctl reload nginx'
```

Only after certificate issuance succeeds, install the API's HTTPS virtual host:

```bash
install -b -m 644 deploy/nginx-api-https.conf /etc/nginx/conf.d/etplate-api-https.conf
nginx -t && systemctl reload nginx
curl --fail --connect-timeout 5 --max-time 15 https://100.31.224.159.sslip.io/health/db
curl -sS --max-time 15 -o /dev/null -w 'Admin site HTTP status: %{http_code}\n' https://admin.goanotherlevel.tewostechsolutions.com
```

Check both sites in a browser as well. The API hostname selects the new server
block on the existing 443 listener. Nginx forwards WebSocket upgrades to the API
and sets forwarding headers itself. Once these checks pass, stop only the unused
Caddy service (if it was started previously), retaining its volumes:

```bash
docker compose --env-file .env.vps -f docker-compose.vps.yml stop proxy
certbot renew --cert-name etplate-api --dry-run
systemctl list-timers --all | grep -i certbot
```

Confirm a Certbot renewal timer (or an existing renewal cron job) is enabled. For
the Ubuntu apt package, enable it with `systemctl enable --now certbot.timer` if
needed. Keep the HTTP validation directory and rule in place for renewals. If the
API hostname changes, update both Nginx files, issue a certificate covering the
new name, and update the frontend/printer URLs.

### Connect Vercel and the print agent

Only after the API works publicly, set the frontend's Vercel production variables:

```dotenv
VITE_API_URL=/api
VITE_WS_URL=https://100.31.224.159.sslip.io
```

In the **frontend repository**, change the `/api/:path*` rewrite destination in
`vercel.json` to `https://100.31.224.159.sslip.io/:path*`, then redeploy. Check
`https://etplate-repo.vercel.app/api/health/db`, login, session restoration after a
reload, live updates and printing. On the cashier computer, set
`PRINT_API_URL=https://100.31.224.159.sslip.io` and restart the print agent. Its
credentials must belong to a restaurant account with printing permissions.

The `.env.vps` file is private and separate from the existing `.env` pointing at
Supabase. Ignore rules do not untrack already committed files: remove `.env` from
Git tracking and rotate any real credentials that were committed. Never commit
database backups. Keep backups off the VPS and do not run `down -v`, which deletes
the database and certificate volumes.

## Run locally

Requires Docker (for Postgres) and Node 22+.

```bash
# from the repo root: start Postgres only
docker compose up -d db

cd server
cp .env.example .env
npm install
npm run db:migrate   # compat layer + supabase/migrations + migrations
npm run dev          # http://localhost:4000/health, /health/db
```

Or run the whole stack (Postgres + API, migrations run on start):

```bash
docker compose up -d --build
```

## Scripts

| Script                                  | What it does                                                                                                                                    |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run dev`                           | API with hot reload (reads `.env`)                                                                                                              |
| `npm test`                              | Route + integration tests (in-process Postgres via PGlite, no Docker); files run one at a time — parallel PGlite instances crashed Node 24's V8 |
| `npm run typecheck` / `build` / `start` | TypeScript check, compile to `dist/`, run compiled build                                                                                        |
| `npm run db:migrate`                    | Apply pending SQL migrations, tracked in `public.schema_migrations`                                                                             |
| `npm run platform:create-admin`         | Create a platform administrator (signs in at `/admin`, manages restaurants, belongs to none)                                                    |
| `npm run platform:grant`                | Make an existing account a platform administrator (`--email=...`, `--revoke` to undo)                                                           |
| `npm run admin:create`                  | Create a restaurant (tenant) and its first Administrator, or add an Administrator to one (see "First sign-in")                                  |
| `npm run db:pull`                       | Introspect the database into typed Drizzle tables (`src/db/introspected/`)                                                                      |

## Database

### Using a Supabase-hosted database

Supabase is used as Postgres only; the API never calls Supabase's REST/Auth/Realtime.

1. Put the Session pooler URI (Supabase → Connect → Session pooler, port 5432) in `.env` as
   `DATABASE_URL`. TLS is enabled automatically for Supabase hosts.
2. `npm run db:migrate -- --dry-run` and read the plan. On a database where the legacy
   migrations were applied by hand, each one is either recorded as already applied
   (`baseline`, its tables/columns/functions exist, or it only seeds data) or applied because
   something it creates is missing. Seed migrations are never re-run.
3. `npm run db:migrate` to apply it.

The API migrations change keys to `(tenant_id, …)` and replace the print RPCs, so after they
run, an app still talking to that project through Supabase's REST API can no longer write to
it. Run them against the live project only at cut-over; use a separate project before that.

- `db/supabase-compat.sql` recreates the Supabase-only pieces the legacy migrations need
  (`auth.users`, `auth.identities`, `auth.uid()`, `auth.jwt()`, the `anon` / `authenticated` /
  `service_role` roles, `pgcrypto` in `extensions`, the `supabase_realtime` publication).
  `auth.uid()` reads `request.jwt.claims`, so existing RPCs keep working when the API sets it
  per transaction.
- `supabase/migrations/*.sql` is the legacy schema, applied unchanged.
- `migrations/*.sql` holds new, backend-owned changes (e.g. `0001_tenants.sql`).
- Schema changes are written as SQL migrations; Drizzle is used for typed queries.

## First sign-in

Migration `020` seeds `manager@example.com` / `manager123` in the `default` restaurant. That
password is public: the API logs a warning at startup while it still works. Change it on the
Staff page, or create your own Administrator and remove that account:

```bash
npm run admin:create -- --email=owner@example.com --name="Owner Name"
# after enabling multi-restaurant mode in Platform → Restaurants:
# give the new restaurant a slug and a name
npm run admin:create -- --slug=addis-grill --restaurant="Addis Grill" --email=... --name=...
```

The password comes from `ADMIN_PASSWORD` or a prompt (min 8 characters). The new account signs
in by email + password, or by password alone on the POS screen. Single-restaurant mode
always uses `default`. In multi-restaurant mode, the device remembers its selected
restaurant; `VITE_TENANT_SLUG` can supply the initial choice.

## Platform (many restaurants)

Multi-restaurant mode is **off by default** (migration `0013_multi_restaurant_mode.sql`).
Apply pending migrations before starting the updated API. Only a platform administrator
can enable it under **Platform → Restaurants → Enable multi-restaurant**. Ordinary
restaurant Administrators cannot change this setting.

While disabled, POS sign-in uses the `default` restaurant without asking for a code or
showing a restaurant switch. Other restaurants cannot sign in, use the API, connect to
live updates, or serve guest menus/orders. Turning the mode off revokes their staff
refresh sessions and disconnects their live connections, preserving all restaurant data.
Platform administrators retain email sign-in and console access so they can enable it
again. Creating additional restaurants (including with `admin:create`) requires the mode
to be enabled.

`GET /public/config` exposes the mode and default restaurant code for the login screen.
`GET /platform/settings` reads the saved setting; `PATCH /platform/settings` with
`{ "multiRestaurantEnabled": true }` changes it. Both platform routes require platform
administrator access, checked against the database on each request.

Every restaurant is a row in `tenants` (`slug` is the restaurant code staff enter at
sign-in) and every operational row carries its `tenant_id`. Platform administrators
(`platform_admins`) manage restaurants. They are usually **platform accounts** created
with `npm run platform:create-admin`: members of the internal `platform` tenant
(`kind = 'platform'`, never listed as a restaurant), signing in by email at the app's
`/admin` page, and refused (`403 platform_account`) on every route except `/auth/*` and
`/platform/*`. `npm run platform:grant` can also give the right to a restaurant account.

| Endpoint                                                | Purpose                                                                               |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `GET /platform/restaurants`                             | All restaurants with staff/admin counts and last order time                           |
| `POST /platform/restaurants`                            | `{ slug, name, admin: { email, name, password } }` → new restaurant + its first admin |
| `PATCH /platform/restaurants/:id`                       | `{ name?, active? }`; suspending signs its staff out at once and closes their sockets |
| `GET /platform/restaurants/:id`                         | Open orders, orders and payments of the last 30 days, staff accounts and last sign-in |
| `POST /platform/restaurants/:id/staff/:userId/password` | Reset a staff member's password (`{ password }`); signs them out everywhere           |
| `POST /platform/restaurants/:id/admins`                 | Add an Administrator to a restaurant                                                  |

- A suspended restaurant is refused on every authenticated request (`401
restaurant_suspended`), even with a token issued before; the active flag is cached
  for at most 30 s and updated immediately by the route. Its public menu and sign-in
  return 404. A platform admin cannot suspend their own restaurant.
- Codes are lowercase letters, digits and dashes; `admin`, `api`, `app`, `login`,
  `platform`, `public`, `r`, `m` and `www` are reserved.
- The signed-in user (`/auth/me`, sign-in responses) includes `tenantSlug`,
  `tenantName` and `platformAdmin`. `GET /public/:tenant/profile` also returns
  `restaurant: { slug, name }` for restaurants without a saved profile.

## Auth

Staff accounts are the existing `auth.users` + `public.profiles` rows, so passwords set on
Supabase keep working after the data move.

| Endpoint                    | Purpose                                                             |
| --------------------------- | ------------------------------------------------------------------- |
| `POST /auth/login`          | `{ email, password }` → session                                     |
| `POST /auth/login/password` | `{ password, tenant? }` → session (POS password-only login)         |
| `POST /auth/refresh`        | Uses the `ep_refresh` cookie → new access token, rotates the cookie |
| `POST /auth/logout`         | Revokes the session, clears the cookie                              |
| `GET /auth/me`              | Current user (needs `Authorization: Bearer <accessToken>`)          |

- **Access token**: HS256 JWT, 15 min, claims `sub`, `tid` (tenant), `role`, `branch`, `email`.
  Send it as `Authorization: Bearer …`. Keep it in memory on the client, not in localStorage.
- **Refresh token**: random, stored hashed in `auth_refresh_tokens`, sent as an httpOnly,
  `SameSite=Strict` cookie scoped to `/auth`. Rotated on every refresh; replaying an old one
  revokes the whole session. The frontend should run one refresh at a time.
- Login routes are rate-limited (10/min per IP). Password-only login refuses a password shared
  by two accounts (409) rather than picking one.
- Protect routes with `preHandler: app.authenticate` or `app.requireRole("Administrator", …)`.

## Orders & payments

Wire format is the database row (snake_case), the same shape the frontend's `orderToRow` /
`paymentToRow` already produce, so switching the frontend from Supabase is a transport swap.
All routes require a signed-in user and are scoped to the token's tenant.

| Endpoint             | Purpose                                                                          |
| -------------------- | -------------------------------------------------------------------------------- |
| `GET /orders/live`   | Open orders + orders closed in the last `closedSinceDays` (default 30)           |
| `GET /orders`        | Paged history: `page`, `pageSize` (≤100), `status=A,B`, `from`/`to` (YYYY-MM-DD) |
| `PUT /orders`        | Batch upsert `{ rows }` (≤200) → `{ saved, rejected }`                           |
| `DELETE /orders/:id` | Managers only                                                                    |
| `GET /payments`      | `since` (ISO, default 7 days ago), `page`, `pageSize` (≤1000)                    |
| `PUT /payments`      | Batch upsert `{ rows }` (≤500)                                                   |

- Upserts only touch the columns a row carries; omitted columns are left as they are.
- `tenant_id`, `created_by`, `created_at` and `updated_at` are set by the server.
- A row whose id belongs to another tenant (or a payment pointing at another tenant's order) is
  not written; the response is `409` listing it under `rejected`, other rows are still saved.
- Day ranges are Ethiopia time and padded by one day each side; the frontend narrows them with
  `orderReportDayKey`, exactly as it did with Supabase.

## Stock, inventory and other module documents

**Module records** (`module_records`) are the app's main document store: all stock modules
(items, ledger, lots, vouchers, counts, recipes, ...), daily purchases, petty cash, branches,
receipts and more. Keyed by `(tenant_id, module_key, record_id)`.

| Endpoint                        | Purpose                                                                                      |
| ------------------------------- | -------------------------------------------------------------------------------------------- |
| `GET /modules/records?keys=a,b` | Active rows `{ module_key, record_id, data }` for up to 50 modules                           |
| `GET /modules/:key/records/:id` | One record, active or not (e.g. `__meta__/module_records_wipe`)                              |
| `PUT /modules/:key/records`     | `{ records, removedIds?, deactivateAll? }` — same as `replaceModuleRecords`, one transaction |

Records are soft-deleted (`active = false`). Editing a posted `stock-ledger` entry is refused
with `409 immutable_ledger` and the whole sync is rolled back.

**Normalized inventory** (`inventory_*`, `goat_registrations`) is the reporting copy the
frontend dual-writes. Keys and unique constraints are per tenant.

| Endpoint                                                  | Purpose                                                                       |
| --------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `GET /inventory/snapshot`                                 | Items, settings, policies, lots, ledger, documents, goats                     |
| `PUT /inventory/items` · `POST …/items/deactivate`        | Upsert items / soft-delete by `ids`                                           |
| `PUT /inventory/settings`                                 | `{ row }`, id defaults to `inventory-settings`                                |
| `PUT /inventory/location-policies`                        | Upsert policies                                                               |
| `PUT /inventory/lots`                                     | Full current list; others become inactive (atomic)                            |
| `POST /inventory/ledger`                                  | Append-only: `{ inserted, skipped }`, never updates                           |
| `PUT /inventory/documents`                                | Upsert; a reused type+number merges into the existing document (`mergedInto`) |
| `PUT /inventory/goat-registrations` · `POST …/deactivate` | Upsert / cancel                                                               |

References to unknown items and duplicate policies return `409`, not `500`.
`clear_inventory_ledger(tenant_id)` now clears one tenant only.

## Catalog (menu, floor, suppliers, records, ...)

One table-driven module serves the remaining POS tables; each is keyed by `(tenant_id, key)`.

| Collection                                                            | Table                 | Key    | Notes                                               |
| --------------------------------------------------------------------- | --------------------- | ------ | --------------------------------------------------- |
| `menu-items`                                                          | `menu_items`          | `id`   | `station` must exist (409 otherwise)                |
| `menu-categories`                                                     | `menu_categories`     | `name` | `replace` supported                                 |
| `stations`                                                            | `production_stations` | `name` | `replace` supported                                 |
| `dining-tables`                                                       | `dining_tables`       | `id`   | `replace` supported                                 |
| `stock-items`                                                         | `stock_items`         | `sku`  |                                                     |
| `suppliers`, `reservations`, `customers`                              | same names            | `id`   |                                                     |
| `sales-records`, `expense-records`, `purchase-orders`, `guest-orders` |                       | `id`   | listed as a recent window (`since`, default 7 days) |

- `GET /catalog/:name` — active rows (or the recent window)
- `PUT /catalog/:name` — `{ rows, replace? }` → `{ saved, rejected, deactivated }`; with
  `replace`, active rows not sent are deactivated in the same transaction
- `POST /catalog/:name/deactivate` — `{ keys }` soft delete

## Staff admin

Replaces the Supabase service-role server functions (`staff-admin.server.ts`).

| Endpoint            | Who       | Purpose                                        |
| ------------------- | --------- | ---------------------------------------------- |
| `GET /staff`        | signed in | Active staff of the tenant                     |
| `POST /staff`       | managers  | Create: one password for email and POS sign-in |
| `PUT /staff/:id`    | managers  | Update; empty `password` keeps the current one |
| `DELETE /staff/:id` | managers  | Deactivate and sign out                        |

Same rules as before: POS passwords unique within the tenant, minimum 6 characters, store
roles tied to Store 1/2 (not departments), department roles need a location, a tenant always
keeps one manager, managers cannot remove themselves. New: changing a user's role or password
or removing them ends their sessions immediately, and the plain-text password is never stored
in user metadata.

## Print gateway

Tenant-aware replacement for the print RPCs of migration 035.

| Endpoint                                              | Who       | Purpose                                               |
| ----------------------------------------------------- | --------- | ----------------------------------------------------- |
| `POST /print/jobs`                                    | staff     | Queue a job; idempotent per `idempotencyKey`          |
| `GET /print/jobs?status=&gatewayId=&limit=`           | staff     | List jobs                                             |
| `POST /print/jobs/:id/reprint`                        | staff     | New `REPRINT` job from an existing one                |
| `GET /print/gateways/:code`                           | staff     | Gateway + queue stats                                 |
| `POST /print/jobs/:id/retry`                          | operators | Re-queue (not for printed jobs)                       |
| `POST`/`DELETE /print/jobs/:id/reprint-request`       | operators | Flag / unflag a failed job for reprint                |
| `POST /print/gateways/:code/heartbeat`                | agent     | Gateway + printer status                              |
| `POST /print/gateways/:code/claim`                    | agent     | Oldest queued job, claimed atomically (`SKIP LOCKED`) |
| `POST /print/jobs/:id/printing` · `complete` · `fail` | agent     | `fail` with `requeue` retries until `max_attempts`    |

Operators (and the agent's login) are Administrator, Branch Manager, Supervisor or Cashier.
The default gateway (`CASHIER-LAPTOP-01`) and printer are created on first use.

## Realtime (Socket.IO)

Connect to the API origin with `io(API_URL, { auth: { token: accessToken } })`.

| Event          | Direction       | Payload                                                                                                                                             |
| -------------- | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `db:change`    | server → client | `{ table, event: "UPDATE", row }`, `{ table, event: "DELETE", key }`, `{ table, event: "INVALIDATE" }`, or `{ table: "module_records", moduleKey }` |
| `orders:event` | both            | POS ops bus; relayed to the rest of the tenant with `senderId`                                                                                      |
| `auth:refresh` | client → server | New access token (same user and restaurant) with an ack `{ ok }`; extends the connection instead of dropping it at expiry                           |

- **Rows pushed** (`UPDATE`/`DELETE`): `orders`, `dining_tables`, `menu_items`,
  `menu_categories`, `payments_ledger`, `sales_records`, `print_jobs`, `print_gateways`,
  `guest_order_requests` (QR orders, also when a guest sends or edits one; the guest token hash
  is never sent).
- **`INVALIDATE`**: every other catalog table (suppliers, customers, reservations, stock items,
  expenses, purchase orders, stations, ...). The client refetches just that list, debounced.
- Changes are emitted by the API after each committed write (it is the only writer), only to
  the writer's tenant.
- The handshake checks that the user is still active with the token's role. Removing a staff
  member, or changing their role or password, disconnects their sockets at once.
- The client hands the socket a refreshed token ~25 s before expiry. If it ever reconnects
  anyway (network loss), listeners get `{ table: "*", event: "RESYNC" }` and reload, so changes
  made while offline are not missed.
- For more than one API instance, add `@socket.io/redis-adapter`.

## Public (no sign-in)

Scoped by the restaurant slug, rate-limited.

| Endpoint                            | Purpose                                                               |
| ----------------------------------- | --------------------------------------------------------------------- |
| `GET /public/:tenant/profile`       | Restaurant profile (login screen, guest menu)                         |
| `GET /public/:tenant/menu?table=T1` | Active menu (no costs), categories, stations, the table if found      |
| `POST /public/:tenant/guest-orders` | `{ row }` create → `201 { guestToken }`; update needs `x-guest-token` |

Guests can only order for a table on the floor plan, only set `QR_GENERATED` /
`SENT_TO_WAITER`, and only change their own request until staff take it. (On Supabase any
anonymous caller could update any guest order.)

## Layout

```
src/
  server.ts          entry: env → db → app.listen, graceful shutdown
  app.ts             buildApp(): Fastify + Zod type provider, CORS, plugins, routes
  env.ts             validated environment (zod)
  db/client.ts       postgres-js pool + drizzle
  db/schema/         hand-written Drizzle tables (new backend tables)
  db/migrations.ts   migration runner (used by scripts/migrate.ts and tests)
  plugins/           fastify decorators: db, auth (jwt, authenticate, requireRole)
  db/tenant-upsert.ts tenant-scoped batch upsert (jsonb_populate_recordset), any key column
  modules/auth/      auth routes + SQL repository, role groups
  modules/orders/    orders routes, row schema, queries
  modules/payments/  payments ledger routes, row schema, queries
  modules/module-records/ generic document store (stock, purchases, ...)
  modules/inventory/ normalized inventory tables
  modules/catalog/   table-driven routes for the remaining POS tables
  modules/public/    unauthenticated guest QR menu + profile
  modules/staff/     staff admin + role/location assignment rules (ported from the frontend)
  modules/print/     print gateway queue
  realtime/          Socket.IO server: tenant rooms, live row pushes, ops bus
  routes/            infrastructure routes (health)
  scripts/migrate.ts CLI entry for migrations
test/                integration tests against in-process Postgres (PGlite), no Docker needed
```

## Roadmap

1. ✅ Foundation: API skeleton, Postgres in Docker, legacy schema applied, `tenants` table
2. ✅ Auth: JWT access tokens + rotating refresh cookie, password-only POS login, roles, tenant in claims
3. Domains, one at a time: ✅ POS orders & payments → ✅ stock/inventory → ✅ purchases & petty cash → ✅ staff
4. ✅ Realtime (socket.io) and print gateway queue
5. ✅ Multi-restaurant platform: `tenant_id` on every operational table (the unused legacy `recipe_boms`, `stock_movements`,
   `inventory_document_sequences` excepted); `npm run admin:create` onboards a restaurant
6. ✅ Frontend talks only to this API (`VITE_API_URL`); Supabase is the Postgres host only
7. Production cut-over: baseline migrations on the live Supabase database, revoke `anon`/`authenticated` grants, deploy
