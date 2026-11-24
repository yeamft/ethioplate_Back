import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { applyReset, planReset } from "../src/db/reset-data.js";
import { accessTokenFor, buildTestApp, createStaff, startTestDb, type TestDb } from "./helpers.js";

let db: TestDb;

before(async () => {
  db = await startTestDb();
  await createStaff(db.sql, { email: "waiter@a.example", password: "wait-pass", name: "Waiter" });
  await db.sql`
    insert into public.orders (id, order_no, source, ref, area, table_number)
    values ('o-1', '#1', 'Dine-in', 'T1', 'Main', '1')
  `;
});

after(async () => {
  await db?.stop();
});

test("plan lists what will be emptied and refuses an unknown account", async () => {
  await assert.rejects(planReset(db.sql, "nobody@example.com"), /exactly one account/);
  const plan = await planReset(db.sql, "MANAGER@example.com");
  assert.equal(plan.keep.email, "manager@example.com");
  const tables = new Map(plan.truncate.map((t) => [t.table, t.rows]));
  assert.ok((tables.get("menu_items") ?? 0) > 0, "demo menu is listed");
  assert.equal(tables.get("orders"), 1);
  assert.ok(!tables.has("profiles") && !tables.has("tenants") && !tables.has("schema_migrations"));
  assert.deepEqual(
    plan.removeUsers.map((u) => u.email),
    ["waiter@a.example"],
  );
});

test("reset empties every data table, keeps one account that can still sign in", async () => {
  await applyReset(db.sql, await planReset(db.sql, "manager@example.com"));

  for (const table of [
    "menu_items",
    "inventory_items",
    "inventory_ledger",
    "orders",
    "module_records",
  ]) {
    const [row] = await db.sql.unsafe<{ n: number }[]>(
      `select count(*)::int as n from public.${table}`,
    );
    assert.equal(row!.n, 0, `${table} is empty`);
  }
  const users = await db.sql<{ email: string }[]>`select email from auth.users`;
  assert.deepEqual(
    users.map((u) => u.email),
    ["manager@example.com"],
  );
  const [migrations] = await db.sql<
    { n: number }[]
  >`select count(*)::int as n from public.schema_migrations`;
  assert.ok(migrations!.n > 0, "migration history kept");

  const app = await buildTestApp(db);
  const token = await accessTokenFor(app, "manager@example.com", "manager123");
  const menu = await app.inject({
    method: "GET",
    url: "/catalog/menu-items",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.deepEqual(menu.json().rows, []);
  await app.close();
});
