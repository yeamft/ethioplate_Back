import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { accessTokenFor, buildTestApp, createStaff, startTestDb, type TestDb } from "./helpers.js";

// Who may write what (src/modules/auth/permissions.ts). Reads are not covered here.

let testDb: TestDb;
let app: Awaited<ReturnType<typeof buildTestApp>>;
const tokens: Record<string, string> = {};

const STAFF = [
  { key: "waiter", role: "Waiter" },
  { key: "cashier", role: "Cashier" },
  { key: "kitchen", role: "Kitchen Staff" },
  { key: "storekeeper", role: "Storekeeper" },
  { key: "auditor", role: "Auditor" },
] as const;

before(async () => {
  testDb = await startTestDb();
  for (const s of STAFF) {
    await createStaff(testDb.sql, {
      email: `${s.key}@perm.test`,
      password: `${s.key}-pass-1`,
      name: s.role,
      role: s.role,
    });
  }
  app = await buildTestApp(testDb);
  tokens.manager = await accessTokenFor(app, "manager@example.com", "manager123");
  for (const s of STAFF)
    tokens[s.key] = await accessTokenFor(app, `${s.key}@perm.test`, `${s.key}-pass-1`);
});

after(async () => {
  await app?.close();
  await testDb?.stop();
});

const send = (who: string, method: "PUT" | "POST", url: string, payload: unknown) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, payload });

async function firstRow(name: string) {
  const res = await app.inject({
    method: "GET",
    url: `/catalog/${name}`,
    headers: { authorization: `Bearer ${tokens.manager}` },
  });
  const row = res.json().rows[0];
  assert.ok(row, `a ${name} row to test with`);
  return row as Record<string, unknown>;
}

const moduleWrite = (who: string, key: string) =>
  send(who, "PUT", `/modules/${key}/records`, { records: [{ id: `${who}-1`, note: "x" }] });

const paymentRow = (id: string) => ({
  id,
  order_id: null,
  ref: "T1",
  method: "Cash",
  amount: 100,
  table_ref: "1",
  cashier: "Cashier",
  time: "10:30",
  status: "Settled",
  amount_received: 100,
  change_amount: 0,
  raw_payment: { id, method: "Cash" },
});

const orderRow = (id: string) => ({
  id,
  order_no: `#${id}`,
  source: "Dine-in",
  ref: "T1",
  customer_name: null,
  area: "Main",
  table_number: "1",
  ordered_by_waiter: "Waiter",
  waiter: "Waiter",
  entered_by_cashier: "",
  server: null,
  items: [{ id: "line-1", name: "Tibs", qty: 1, price: 450 }],
  station_tickets: [],
  sent_at: "10:00",
  status: "NEW",
  payment_status: "Unpaid",
  opened_min: 0,
  total: 450,
  payment: null,
  waiter_transfers: [],
  bono_print_count: 0,
});

describe("menu and floor", () => {
  test("only managers change menu items (no more 1 ETB prices from a waiter)", async () => {
    const item = await firstRow("menu-items");
    for (const who of ["waiter", "cashier", "kitchen", "auditor"]) {
      const res = await send(who, "PUT", "/catalog/menu-items", { rows: [{ ...item, price: 1 }] });
      assert.equal(res.statusCode, 403, who);
    }
    const ok = await send("manager", "PUT", "/catalog/menu-items", { rows: [item] });
    assert.equal(ok.statusCode, 200, ok.body);
  });

  test("the POS updates tables, but only managers remove them", async () => {
    const table = { id: "perm-t1", label: "P1", area: "Main", seats: 4 };
    assert.equal(
      (await send("manager", "PUT", "/catalog/dining-tables", { rows: [table] })).statusCode,
      200,
    );
    const status = await send("waiter", "PUT", "/catalog/dining-tables", {
      rows: [{ ...table, status: "Occupied" }],
    });
    assert.equal(status.statusCode, 200, status.body);
    const key = table.id;
    assert.equal(
      (await send("waiter", "POST", "/catalog/dining-tables/deactivate", { keys: [key] }))
        .statusCode,
      403,
    );
    // replace drops the tables left out, so it counts as removing them.
    assert.equal(
      (await send("waiter", "PUT", "/catalog/dining-tables", { rows: [table], replace: true }))
        .statusCode,
      403,
    );
    assert.equal(
      (await send("kitchen", "PUT", "/catalog/dining-tables", { rows: [table] })).statusCode,
      403,
    );
  });
});

describe("orders and payments", () => {
  test("POS roles record payments; kitchen and auditors cannot", async () => {
    assert.equal(
      (await send("cashier", "PUT", "/payments", { rows: [paymentRow("perm-p1")] })).statusCode,
      200,
    );
    assert.equal(
      (await send("waiter", "PUT", "/payments", { rows: [paymentRow("perm-p2")] })).statusCode,
      200,
    );
    assert.equal(
      (await send("kitchen", "PUT", "/payments", { rows: [paymentRow("perm-p3")] })).statusCode,
      403,
    );
    assert.equal(
      (await send("auditor", "PUT", "/payments", { rows: [paymentRow("perm-p4")] })).statusCode,
      403,
    );
  });

  test("any staff member saves orders (staff consumption), except the read-only auditor", async () => {
    assert.equal(
      (await send("kitchen", "PUT", "/orders", { rows: [orderRow("perm-o1")] })).statusCode,
      200,
    );
    assert.equal(
      (await send("auditor", "PUT", "/orders", { rows: [orderRow("perm-o2")] })).statusCode,
      403,
    );
  });
});

describe("back office", () => {
  test("suppliers and purchases are back office, not the POS", async () => {
    const supplier = { rows: [{ id: "perm-sup", name: "Perm Supplier" }] };
    assert.equal((await send("waiter", "PUT", "/catalog/suppliers", supplier)).statusCode, 403);
    assert.equal((await send("cashier", "PUT", "/catalog/suppliers", supplier)).statusCode, 403);
    assert.equal(
      (await send("storekeeper", "PUT", "/catalog/suppliers", supplier)).statusCode,
      200,
    );
  });

  test("stock settings are configuration; stock items are written by everyone working stock", async () => {
    const settings = { row: { costing_method: "FIFO" } };
    assert.equal((await send("waiter", "PUT", "/inventory/settings", settings)).statusCode, 403);
    assert.equal((await send("kitchen", "PUT", "/inventory/settings", settings)).statusCode, 403);
    assert.equal(
      (await send("storekeeper", "PUT", "/inventory/settings", settings)).statusCode,
      200,
    );
    assert.equal((await send("auditor", "PUT", "/inventory/settings", settings)).statusCode, 403);
  });
});

describe("module records", () => {
  test("branches, staff schedules and stock configuration are limited", async () => {
    for (const key of ["restaurant-branches", "staff-shift-templates", "staff-audit", "__meta__"]) {
      assert.equal((await moduleWrite("waiter", key)).statusCode, 403, key);
      assert.equal((await moduleWrite("manager", key)).statusCode, 200, key);
    }
    assert.equal((await moduleWrite("waiter", "stock-inventory-settings")).statusCode, 403);
    assert.equal((await moduleWrite("storekeeper", "stock-inventory-settings")).statusCode, 200);
    assert.equal((await moduleWrite("kitchen", "waiter-closings")).statusCode, 403);
  });

  test("the POS still writes the stock ledger it deducts from; the auditor writes nothing", async () => {
    assert.equal((await moduleWrite("waiter", "stock-pos-reservations")).statusCode, 200);
    assert.equal((await moduleWrite("auditor", "stock-pos-reservations")).statusCode, 403);
    assert.equal((await moduleWrite("auditor", "system-settings")).statusCode, 403);
  });
});
