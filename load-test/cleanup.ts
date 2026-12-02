/**
 * Removes everything the load test created: restaurants whose slug starts
 * with "lt-", their rows in every tenant-scoped table, and staff accounts at
 * @loadtest.invalid. Restores multi-restaurant mode if run.ts changed it.
 *
 *   npx tsx --env-file=.env load-test/cleanup.ts
 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { connect, dbSizeMb, LT_EMAIL_DOMAIN, LT_PREFIX } from "./common.js";

const STATE_FILE = new URL("./.state.json", import.meta.url);
const sql = connect(2);
const before = await dbSizeMb(sql);

const tenants = await sql<{ id: string }[]>`
  select id from public.tenants where slug like ${`${LT_PREFIX}%`} and kind = 'restaurant'
`;
const ids = tenants.map((t) => t.id);
console.log(`Removing ${ids.length} load-test restaurants…`);

// The stock ledger is append-only (trigger); the API's own helper clears a tenant's ledger.
for (const id of ids) await sql`select public.clear_inventory_ledger(${id}::uuid)`;

// Stock seeded into the default restaurant by seed-stock.ts: only rows it wrote
// (ledger references SEED-*, its policies and settings row). Stock items and
// menu links created from the app are kept.
const DEFAULT_TENANT_ID = "00000000-0000-4000-8000-000000000001";
const [{ n: otherLedger } = { n: 0 }] = await sql<{ n: number }[]>`
  select count(*)::int as n from public.inventory_ledger
  where tenant_id = ${DEFAULT_TENANT_ID} and coalesce(reference_no, '') not like 'SEED-%'
`;
if (otherLedger === 0) {
  // Every ledger row there is seeded, so the whole-tenant clear removes only seed rows.
  const [r] = await sql`select public.clear_inventory_ledger(${DEFAULT_TENANT_ID}::uuid) as removed`;
  console.log(`  default inventory_ledger (seed): ${r!.removed}`);
} else {
  console.log(`  default inventory_ledger has ${otherLedger} real rows; seeded rows left in place`);
}
// module_records also guards posted ledger entries with a trigger. Like
// clear_inventory_ledger, switch it off only inside this transaction (other
// sessions keep it) and only for load-test restaurants' and seeded entries.
const ledgerRecords = await sql.begin(async (tx) => {
  await tx`alter table public.module_records disable trigger module_records_immutable_stock_ledger`;
  const res = await tx`
    delete from public.module_records
    where module_key = 'stock-ledger'
      and (tenant_id = any(${ids}::uuid[])
        or (tenant_id = ${DEFAULT_TENANT_ID} and record_id like 'seed-%'))
  `;
  await tx`alter table public.module_records enable trigger module_records_immutable_stock_ledger`;
  return res.count;
});
console.log(`  stock-ledger module records (load-test + seed): ${ledgerRecords}`);
const seededModules = await sql`
  delete from public.module_records
  where tenant_id = ${DEFAULT_TENANT_ID}
    and module_key = 'stock-location-policies' and record_id like 'pol-stk-%'
`;
console.log(`  default module_records (seed): ${seededModules.count}`);
const seededPolicies = await sql`
  delete from public.inventory_location_policies where tenant_id = ${DEFAULT_TENANT_ID} and id like 'pol-stk-%'
`;
const seededSettings = await sql`
  delete from public.inventory_settings where tenant_id = ${DEFAULT_TENANT_ID} and updated_by = 'Stock seed'
`;
console.log(`  default policies/settings (seed): ${seededPolicies.count}/${seededSettings.count}`);

if (ids.length > 0) {
  const tables = await sql<{ table_name: string }[]>`
    select c.table_name from information_schema.columns c
    join information_schema.tables t using (table_schema, table_name)
    where c.table_schema = 'public' and c.column_name = 'tenant_id'
      and t.table_type = 'BASE TABLE' and c.table_name not in ('tenants', 'profiles')
  `;
  // Foreign keys between tenant tables: retry until a pass deletes cleanly.
  let pending = tables.map((t) => t.table_name);
  for (let pass = 0; pass < 6 && pending.length > 0; pass++) {
    const failed: string[] = [];
    for (const table of pending) {
      try {
        const res = await sql.unsafe(
          `delete from public."${table}" where tenant_id = any($1::uuid[])`,
          [ids],
        );
        if (res.count > 0) console.log(`  ${table}: ${res.count}`);
      } catch {
        failed.push(table);
      }
    }
    pending = failed;
  }
  if (pending.length > 0) throw new Error(`Could not clear: ${pending.join(", ")}`);
}

// Deleting a profile checks orders.created_by (no index): compact orders first,
// or each of the ~1,300 checks scans the space the deleted test orders left.
await sql`vacuum full analyze public.orders`;
await sql`vacuum full analyze public.payments_ledger`;
const users = await sql`delete from auth.users where email like ${`%@${LT_EMAIL_DOMAIN}`}`;
console.log(`  auth.users: ${users.count}`);
await sql`delete from public.profiles where email like ${`%@${LT_EMAIL_DOMAIN}`}`;
if (ids.length > 0) {
  // A restaurant that still has a staff account not made by the load test is kept.
  const kept = await sql<{ slug: string; email: string | null }[]>`
    select t.slug, p.email from public.profiles p join public.tenants t on t.id = p.tenant_id
    where t.id = any(${ids}::uuid[])
  `;
  for (const k of kept) console.log(`  kept restaurant ${k.slug}: it has a non-test account (${k.email})`);
  const removed = await sql`
    delete from public.tenants t where t.id = any(${ids}::uuid[])
      and not exists (select 1 from public.profiles p where p.tenant_id = t.id)
  `;
  console.log(`  tenants: ${removed.count}`);
}

if (existsSync(STATE_FILE)) {
  const state = JSON.parse(readFileSync(STATE_FILE, "utf8")) as { multiRestaurantEnabled: boolean };
  await sql`
    update public.platform_settings set multi_restaurant_enabled = ${state.multiRestaurantEnabled}, updated_at = now()
    where id = true
  `;
  console.log(`Multi-restaurant mode restored to ${state.multiRestaurantEnabled}`);
  rmSync(STATE_FILE);
}

// Return the space to Supabase (its plan limit counts file size, not live rows).
for (const table of ["orders", "payments_ledger", "module_records", "inventory_ledger", "inventory_location_policies", "inventory_items", "auth_refresh_tokens", "menu_items", "dining_tables"]) {
  await sql.unsafe(`vacuum full analyze public."${table}"`);
}
console.log(`DB size: ${before} MB -> ${await dbSizeMb(sql)} MB`);
await sql.end();
