/**
 * Database power, measured inside Postgres so network latency does not hide it.
 *
 * 1. Query plans + timings (EXPLAIN ANALYZE) of the API's hot reads on the
 *    largest load-test restaurant and a platform-wide report.
 * 2. Write throughput: N parallel sessions each run one DO block that saves
 *    orders the way PUT /orders does (lock, counter, upsert, version bump),
 *    across many restaurants and all on one restaurant (hot counter row).
 * 3. Read throughput: N parallel sessions running the live-floor query.
 *
 *   npx tsx --env-file=.env load-test/bench.ts
 */
import { mkdirSync, writeFileSync } from "node:fs";
import postgres from "postgres";
import { connectionOptions } from "../src/db/client.js";
import { LT_PREFIX } from "./common.js";

const url = process.env.DATABASE_URL!;
const txUrl = url.replace(/:5432\//, ":6543/"); // many sessions: use the transaction pooler
const sql = postgres(url, { max: 1, onnotice: () => {}, ...connectionOptions(url) });
const out: Record<string, unknown> = { at: new Date().toISOString() };

const tenants = await sql<{ id: string; slug: string; n: number }[]>`
  select t.id, t.slug, count(o.id)::int as n
  from public.tenants t join public.orders o on o.tenant_id = t.id
  where t.slug like ${`${LT_PREFIX}%`}
  group by t.id, t.slug order by n desc
`;
const big = tenants[0]!;
console.log(`Largest restaurant ${big.slug}: ${big.n} orders; ${tenants.length} restaurants`);

// ------------------------------------------------------------ 1. plans
async function explain(name: string, query: string, params: unknown[]) {
  const rows = await sql.unsafe(`explain (analyze, buffers, format json) ${query}`, params as never[]);
  const plan = (rows[0] as Record<string, unknown>)["QUERY PLAN"] as { "Execution Time": number; Plan: Record<string, unknown> }[];
  const p = plan[0]!;
  const nodes: string[] = [];
  const walk = (n: Record<string, unknown>) => {
    nodes.push(`${n["Node Type"]}${n["Index Name"] ? ` (${n["Index Name"]})` : ""}${n["Relation Name"] ? ` on ${n["Relation Name"]}` : ""}`);
    for (const c of (n.Plans as Record<string, unknown>[] | undefined) ?? []) walk(c);
  };
  walk(p.Plan);
  const r = { ms: +p["Execution Time"].toFixed(2), plan: nodes.slice(0, 6).join(" > ") };
  console.log(`  ${name.padEnd(42)} ${String(r.ms).padStart(8)} ms  ${r.plan}`);
  return r;
}

console.log("\nQuery plans (largest restaurant):");
const today = new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
const d = (days: number) => new Date(Date.now() - days * 86400_000 + 3 * 3600_000).toISOString().slice(0, 10);
const range = (from: string, to: string) => `(
  (o.created_at >= (($2::date - 1)::timestamp at time zone 'Africa/Addis_Ababa') and o.created_at < (($3::date + 2)::timestamp at time zone 'Africa/Addis_Ababa'))
  or (o.updated_at >= (($2::date - 1)::timestamp at time zone 'Africa/Addis_Ababa') and o.updated_at < (($3::date + 2)::timestamp at time zone 'Africa/Addis_Ababa'))) /* ${from}..${to} */`;
out.plans = {
  liveFloor30d: await explain(
    "GET /orders/live (closed 30 days)",
    `select o.* from public.orders o where o.tenant_id = $1 and (o.status in ('PENDING_CASHIER','NEW','PARTIALLY READY','READY TO SERVE','RECEIPT_GENERATED')
     or (o.status in ('CLOSED','CANCELLED','RETURNED') and o.updated_at >= now() - make_interval(days => 30))) order by o.created_at desc`,
    [big.id],
  ),
  liveFloor1d: await explain(
    "GET /orders/live (closed 1 day)",
    `select o.* from public.orders o where o.tenant_id = $1 and (o.status in ('PENDING_CASHIER','NEW','PARTIALLY READY','READY TO SERVE','RECEIPT_GENERATED')
     or (o.status in ('CLOSED','CANCELLED','RETURNED') and o.updated_at >= now() - make_interval(days => 1))) order by o.created_at desc`,
    [big.id],
  ),
  historyCount7d: await explain("GET /orders count (7 days)", `select count(*) from public.orders o where o.tenant_id = $1 and ${range("7d", "today")}`, [big.id, d(7), today]),
  historyPage7d: await explain("GET /orders page 1 (7 days)", `select o.* from public.orders o where o.tenant_id = $1 and ${range("7d", "today")} order by o.updated_at desc, o.id limit 50 offset 0`, [big.id, d(7), today]),
  historyCount90d: await explain("GET /orders count (90 days)", `select count(*) from public.orders o where o.tenant_id = $1 and ${range("90d", "today")}`, [big.id, d(90), today]),
  historyDeepPage: await explain("GET /orders page 30 (no filter)", `select o.* from public.orders o where o.tenant_id = $1 order by o.updated_at desc, o.id limit 50 offset 1450`, [big.id]),
  payments7d: await explain("GET /payments (7 days, 1000 rows)", `select p.* from public.payments_ledger p where p.tenant_id = $1 and p.created_at >= now() - interval '7 days' order by p.created_at desc, p.id limit 1000`, [big.id]),
  salesByDay90d: await explain(
    "Report: sales per day (90 days, 1 rest.)",
    `select date_trunc('day', created_at at time zone 'Africa/Addis_Ababa') d, sum(amount), count(*) from public.payments_ledger where tenant_id = $1 and created_at >= now() - interval '90 days' group by 1`,
    [big.id],
  ),
  platformSales30d: await explain(
    "Platform: sales per restaurant (30 days)",
    `select tenant_id, sum(amount), count(*) from public.payments_ledger where created_at >= now() - interval '30 days' group by 1`,
    [],
  ),
  topItems30d: await explain(
    "Report: top menu items (30 days, jsonb)",
    `select l->>'menuItemId' id, sum((l->>'qty')::int) qty from public.orders o, jsonb_array_elements(o.items) l
     where o.tenant_id = $1 and o.status = 'CLOSED' and o.created_at >= now() - interval '30 days' group by 1 order by 2 desc limit 10`,
    [big.id],
  ),
};

// ------------------------------------------------------------ 2/3. throughput
const writeBlock = (tenantId: string, tag: string, n: number) => `
do $$
declare
  i int; no bigint; oid text; v bigint;
begin
  for i in 1..${n} loop
    oid := 'lt-bench-${tag}-' || i || '-' || gen_random_uuid();
    perform 1 from public.orders where id = oid for update;
    insert into public.order_counters (tenant_id, last_no) values ('${tenantId}', 1001)
      on conflict (tenant_id) do update set last_no = public.order_counters.last_no + 1
      returning last_no into no;
    insert into public.orders (tenant_id, id, order_no, source, ref, area, table_number, items, status, total)
      values ('${tenantId}', oid, 'ORD-' || no, 'Dine-in', 'T01', 'Main Hall', 'T01',
              '[{"qty":2,"name":"Dish 1","unitPrice":120,"menuItemId":"m001","station":"Kitchen"},{"qty":1,"name":"Dish 9","unitPrice":80,"menuItemId":"m009","station":"Kitchen"}]', 'NEW', 320);
    -- then two edits (add line, kitchen ready), each bumping the version
    update public.orders set items = items || '[{"qty":1,"name":"Dish 3","unitPrice":60}]'::jsonb, total = total + 60 where id = oid;
    update public.orders set status = 'READY TO SERVE' where id = oid returning version into v;
  end loop;
end $$`;

async function parallel(label: string, sessions: number, work: (i: number) => string, opsPerSession: number) {
  const pool = postgres(txUrl, { max: sessions, onnotice: () => {}, ...connectionOptions(txUrl) });
  await Promise.all(Array.from({ length: sessions }, () => pool`select 1`)); // warm connections
  const t0 = performance.now();
  await Promise.all(Array.from({ length: sessions }, (_, i) => pool.unsafe(work(i))));
  const secs = (performance.now() - t0) / 1000;
  await pool.end();
  const ops = sessions * opsPerSession;
  const r = { sessions, ops, secs: +secs.toFixed(2), perSec: Math.round(ops / secs) };
  console.log(`  ${label.padEnd(44)} ${String(r.perSec).padStart(6)} /s  (${ops} in ${r.secs}s, ${sessions} sessions)`);
  return r;
}

const PER = 150;
console.log(`\nWrite throughput (each op = create + 2 edits, like a real order; ${PER} per session):`);
const writes: Record<string, unknown> = {};
for (const n of [1, 4, 8, 12]) {
  writes[`spread-${n}`] = await parallel(`${n} sessions, different restaurants`, n, (i) => writeBlock(tenants[i % tenants.length]!.id, `s${n}-${i}`, PER), PER);
}
for (const n of [4, 12]) {
  writes[`hot-${n}`] = await parallel(`${n} sessions, ONE restaurant (hot counter)`, n, (i) => writeBlock(big.id, `h${n}-${i}`, PER), PER);
}
out.writes = writes;

console.log("\nRead throughput (live floor query, 30-day window, largest restaurants):");
const readBlock = (tenantId: string, n: number) => `
do $$ declare i int; begin for i in 1..${n} loop
  perform count(*) from (select o.* from public.orders o where o.tenant_id = '${tenantId}' and (o.status in ('PENDING_CASHIER','NEW','PARTIALLY READY','READY TO SERVE','RECEIPT_GENERATED')
     or (o.status in ('CLOSED','CANCELLED','RETURNED') and o.updated_at >= now() - make_interval(days => 30))) order by o.created_at desc) x;
end loop; end $$`;
const reads: Record<string, unknown> = {};
for (const n of [1, 4, 12]) reads[`live30d-${n}`] = await parallel(`${n} sessions`, n, (i) => readBlock(tenants[i % tenants.length]!.id, 40), 40);
out.reads = reads;

await sql`delete from public.orders where id like 'lt-bench-%'`;
await sql.end();
mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
const file = new URL(`./results/bench-${Date.now()}.json`, import.meta.url);
writeFileSync(file, JSON.stringify(out, null, 2));
console.log(`\nSaved ${file.pathname}`);
