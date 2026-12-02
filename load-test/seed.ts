/**
 * Seeds many load-test restaurants with staff, menus, tables and months of
 * order/payment history. Data is generated inside Postgres (generate_series)
 * so a remote database is filled in a few round trips per restaurant.
 *
 *   npx tsx --env-file=.env load-test/seed.ts
 *   LT_RESTAURANTS=80 LT_ORDERS_PER=3000 npx tsx --env-file=.env load-test/seed.ts
 *
 * Re-running skips restaurants that already have orders. Remove everything
 * with load-test/cleanup.ts.
 */
import {
  config,
  connect,
  dbSizeMb,
  LT_EMAIL_DOMAIN,
  LT_PASSWORD,
  slugOf,
  STAFF_PLAN,
} from "./common.js";

const CATEGORIES = ["Breakfast", "Traditional", "Grill", "Vegetarian", "Drinks", "Coffee", "Beer", "Desserts"];
const BAR_CATEGORIES = ["Drinks", "Coffee", "Beer"];
const AREAS = ["Main Hall", "Garden", "VIP", "Terrace"];
const LIVE_PER_RESTAURANT = 25;

const sql = connect(4);
const started = Date.now();

const sizeBefore = await dbSizeMb(sql);
console.log(
  `DB size before: ${sizeBefore} MB. Seeding ${config.restaurants} restaurants × ` +
    `${config.ordersPer} orders (${config.historyDays} days), cap ${config.maxDbMb} MB`,
);

for (let i = 1; i <= config.restaurants; i++) {
  const slug = slugOf(i);
  const t0 = Date.now();

  const [tenant] = await sql<{ id: string }[]>`
    insert into public.tenants (slug, name, kind)
    values (${slug}, ${`LoadTest Restaurant ${String(i).padStart(3, "0")}`}, 'restaurant')
    on conflict (slug) do update set updated_at = now()
    returning id
  `;
  const tid = tenant!.id;

  const [{ n: existing } = { n: 0 }] = await sql<{ n: number }[]>`
    select count(*)::int as n from public.orders where tenant_id = ${tid}
  `;
  if (existing > 0) {
    console.log(`${slug}: already seeded (${existing} orders), skipping`);
    continue;
  }

  const size = await dbSizeMb(sql);
  if (size >= config.maxDbMb) {
    console.log(`Stopping: database is ${size} MB (cap ${config.maxDbMb} MB).`);
    break;
  }

  await sql.begin(async (tx) => {
    // ---- staff (one bcrypt hash shared by all, computed once) ----
    const staff = STAFF_PLAN.flatMap(({ role, key, count }) =>
      Array.from({ length: count }, (_, k) => ({
        email: `${slug}-${key}${String(k + 1).padStart(2, "0")}@${LT_EMAIL_DOMAIN}`,
        name: `${slug.toUpperCase()} ${key[0]!.toUpperCase()}${key.slice(1)} ${k + 1}`,
        role,
      })),
    );
    const [{ n: existingStaff } = { n: 0 }] = await tx<{ n: number }[]>`
      select count(*)::int as n from auth.users where email like ${`${slug}-%@${LT_EMAIL_DOMAIN}`}
    `;
    if (existingStaff === 0) {
      await tx`
        with h as materialized (select extensions.crypt(${LT_PASSWORD}, extensions.gen_salt('bf', 10)) as hash)
        insert into auth.users
          (id, aud, role, email, encrypted_password, email_confirmed_at,
           raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
        select gen_random_uuid(), 'authenticated', 'authenticated', s.email, h.hash, now(),
               '{"provider":"email","providers":["email"]}'::jsonb,
               jsonb_build_object('name', s.name, 'role', s.role, 'branch', 'Bole'),
               now(), now()
        from h, jsonb_to_recordset(${tx.json(staff)}::jsonb) as s(email text, name text, role text)
      `;
    }
    await tx`
      update public.profiles set tenant_id = ${tid}
      where email like ${`${slug}-%@${LT_EMAIL_DOMAIN}`}
    `;

    // ---- menu ----
    await tx`
      insert into public.production_stations (tenant_id, name, position)
      values (${tid}, 'Kitchen', 1), (${tid}, 'Main Bar', 2)
      on conflict do nothing
    `;
    await tx`
      insert into public.menu_categories (tenant_id, name, position)
      select ${tid}, c, ord::int from unnest(${CATEGORIES}::text[]) with ordinality as x(c, ord)
      on conflict do nothing
    `;
    await tx`
      insert into public.menu_items (tenant_id, id, name_en, category, price, cost, station)
      select ${tid}, 'm' || lpad(g::text, 3, '0'), 'Dish ' || g,
             (${CATEGORIES}::text[])[1 + (g % ${CATEGORIES.length})],
             50 + ((g * 37) % 600), 20 + ((g * 17) % 200),
             case when (${CATEGORIES}::text[])[1 + (g % ${CATEGORIES.length})] = any(${BAR_CATEGORIES}::text[])
                  then 'Main Bar' else 'Kitchen' end
      from generate_series(1, ${config.menuPer}) g
      on conflict do nothing
    `;

    // ---- tables, each with its waiter ----
    await tx`
      with w as (
        select array_agg(name order by name) arr, count(*)::int n
        from public.profiles where tenant_id = ${tid} and role = 'Waiter'
      )
      insert into public.dining_tables (tenant_id, id, label, seats, area, status, server)
      select ${tid}, 'T' || lpad(g::text, 2, '0'), 'Table ' || g, 2 + (g % 4) * 2,
             (${AREAS}::text[])[1 + (g % ${AREAS.length})], 'Available',
             w.arr[1 + (g % w.n)]
      from generate_series(1, ${config.tablesPer}) g, w
      on conflict do nothing
    `;

    // ---- orders: history + a few live ones on the floor ----
    await tx`
      with menu as (
        select array_agg(jsonb_build_object('id', id, 'name', name_en, 'price', price, 'station', station) order by id) arr,
               count(*)::int n
        from public.menu_items where tenant_id = ${tid}
      ),
      w as (
        select array_agg(name order by name) arr, count(*)::int n
        from public.profiles where tenant_id = ${tid} and role = 'Waiter'
      ),
      c as (
        select array_agg(name order by name) arr, count(*)::int n
        from public.profiles where tenant_id = ${tid} and role = 'Cashier'
      ),
      src as (
        select g,
               g > ${config.ordersPer - LIVE_PER_RESTAURANT} as live,
               case when g > ${config.ordersPer - LIVE_PER_RESTAURANT}
                    then now() - random() * interval '2 hours'
                    else now() - interval '6 hours' - random() * ${config.historyDays} * interval '1 day'
               end as ts,
               case when g > ${config.ordersPer - LIVE_PER_RESTAURANT}
                    then 1 + (g % ${config.tablesPer})
                    else 1 + floor(random() * ${config.tablesPer})::int
               end as tbl,
               random() as r
        from generate_series(1, ${config.ordersPer}) g
      ),
      lines as (
        select s.g,
               jsonb_agg(jsonb_build_object(
                 'qty', l.qty, 'done', not s.live, 'name', l.m->>'name', 'lineId', gen_random_uuid(),
                 'station', l.m->>'station', 'unitPrice', (l.m->>'price')::numeric,
                 'menuItemId', l.m->>'id', 'addedAt', s.ts, 'finalStation', l.m->>'station',
                 'stockDeducted', true)) as items,
               sum(l.qty * (l.m->>'price')::numeric) as total
        from src s
        cross join lateral (
          select 1 + floor(random() * 3)::int as qty,
                 (select arr from menu)[1 + floor(random() * (select n from menu))::int + 0 * s.g] as m
          from generate_series(1, 1 + (s.g % 5)) k
        ) l
        group by s.g
      )
      insert into public.orders (
        tenant_id, id, order_no, source, ref, area, table_number, ordered_by_waiter, waiter,
        items, station_tickets, sent_at, status, payment_status, total, receipt_number,
        receipt, payment, payment_received_at, closed_by_cashier, created_at, updated_at, version
      )
      select ${tid},
             'lt-o-' || ${slug}::text || '-' || s.g,
             'ORD-' || (1000 + s.g),
             'Dine-in',
             'T' || lpad(s.tbl::text, 2, '0'),
             (${AREAS}::text[])[1 + (s.tbl % ${AREAS.length})],
             'T' || lpad(s.tbl::text, 2, '0'),
             w.arr[1 + (s.tbl % w.n)],
             w.arr[1 + (s.tbl % w.n)],
             l.items,
             jsonb_build_array(jsonb_build_object('id', 'o-' || s.g || '-kitchen', 'items', l.items,
                                                  'status', case when s.live then 'NEW' else 'READY' end,
                                                  'station', 'Kitchen', 'sentAt', to_char(s.ts, 'HH12:MI AM'))),
             to_char(s.ts, 'HH12:MI AM'),
             st.status,
             st.payment_status,
             l.total,
             case when st.status = 'CLOSED' then (13000000 + s.g)::text end,
             case when st.status = 'CLOSED' then jsonb_build_object(
               'currency', 'Ethiopian Birr (ETB)', 'subtotal', l.total, 'grandTotal', l.total,
               'receiptNumber', (13000000 + s.g)::text, 'restaurantName', ${slug}::text,
               'paymentStatus', 'Paid', 'generatedBy', c.arr[1 + (s.g % c.n)]) end,
             case when st.status = 'CLOSED' then jsonb_build_object(
               'method', (array['Cash','Telebirr','CBE Birr','Card'])[1 + (s.g % 4)],
               'totalAmount', l.total, 'amountReceived', l.total, 'changeAmount', 0,
               'reportDate', to_char(s.ts at time zone 'Africa/Addis_Ababa', 'YYYY-MM-DD'),
               'receiptNumber', (13000000 + s.g)::text,
               'closedByCashier', c.arr[1 + (s.g % c.n)],
               'collectedByWaiter', w.arr[1 + (s.tbl % w.n)]) end,
             case when st.status = 'CLOSED' then to_char(s.ts, 'DD Mon YYYY HH12:MI AM') end,
             case when st.status = 'CLOSED' then c.arr[1 + (s.g % c.n)] end,
             s.ts,
             case when s.live then s.ts else s.ts + random() * interval '90 minutes' end,
             1
      from src s
      join lines l on l.g = s.g
      cross join w cross join c
      cross join lateral (
        select case
                 when s.live then (array['NEW','PARTIALLY READY','READY TO SERVE','RECEIPT_GENERATED','PENDING_CASHIER'])[1 + (s.g % 5)]
                 when s.r < 0.92 then 'CLOSED'
                 when s.r < 0.97 then 'CANCELLED'
                 else 'RETURNED'
               end as status,
               case
                 when s.live then 'Unpaid'
                 when s.r < 0.92 then 'Paid'
                 when s.r < 0.97 then 'Unpaid'
                 else 'Refunded'
               end as payment_status
      ) st
    `;

    await tx`
      insert into public.order_counters (tenant_id, last_no) values (${tid}, ${1000 + config.ordersPer})
      on conflict (tenant_id) do update set last_no = excluded.last_no
    `;

    // ---- payments for every closed order ----
    await tx`
      insert into public.payments_ledger (
        tenant_id, id, order_id, ref, method, amount, table_ref, cashier, time, status,
        collected_by_waiter, received_by_cashier, amount_received, change_amount,
        receipt_number, payment_received_at, closed_by_cashier, raw_payment, created_at
      )
      select o.tenant_id, 'pay-' || o.id, o.id, o.receipt_number, o.payment->>'method', o.total,
             o.area || ' ' || o.table_number, o.closed_by_cashier, o.payment_received_at, 'Settled',
             o.waiter, o.closed_by_cashier, o.total, 0, o.receipt_number, o.payment_received_at,
             o.closed_by_cashier, o.payment, o.updated_at
      from public.orders o
      where o.tenant_id = ${tid} and o.status = 'CLOSED'
    `;
  });

  console.log(`${slug}: seeded in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
}

console.log("Analyzing tables…");
await sql`analyze public.orders`;
await sql`analyze public.payments_ledger`;
await sql`analyze public.profiles`;
await sql`analyze public.dining_tables`;
await sql`analyze public.menu_items`;

const [totals] = await sql`
  select
    (select count(*) from public.tenants where slug like 'lt-%')::int as restaurants,
    (select count(*) from public.profiles p join public.tenants t on t.id = p.tenant_id where t.slug like 'lt-%')::int as staff,
    (select count(*) from public.orders o join public.tenants t on t.id = o.tenant_id where t.slug like 'lt-%')::int as orders,
    (select count(*) from public.payments_ledger p join public.tenants t on t.id = p.tenant_id where t.slug like 'lt-%')::int as payments,
    pg_size_pretty(pg_total_relation_size('public.orders')) as orders_size,
    pg_size_pretty(pg_total_relation_size('public.payments_ledger')) as payments_size
`;
console.log(totals);
console.log(
  `DB size: ${sizeBefore} MB -> ${await dbSizeMb(sql)} MB. Took ${((Date.now() - started) / 1000).toFixed(0)} s`,
);
await sql.end();
