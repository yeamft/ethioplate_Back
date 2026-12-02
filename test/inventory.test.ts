import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import {
  accessTokenFor,
  buildTestApp,
  createStaff,
  createTenant,
  DEFAULT_TENANT_ID,
  startTestDb,
  type TestDb,
} from "./helpers.js";

let testDb: TestDb;
let app: Awaited<ReturnType<typeof buildTestApp>>;
let tokenA: string;
let tokenB: string;
let tenantB: string;

before(async () => {
  testDb = await startTestDb({ multiRestaurant: true });
  tenantB = await createTenant(testDb.sql, "tenant-b");
  await createStaff(testDb.sql, {
    email: "store@b.example",
    password: "b-pass",
    name: "B Store",
    role: "Storekeeper",
    tenantId: tenantB,
  });
  app = await buildTestApp(testDb);
  tokenA = await accessTokenFor(app, "manager@example.com", "manager123");
  tokenB = await accessTokenFor(app, "store@b.example", "b-pass");
});

after(async () => {
  await app?.close();
  await testDb?.stop();
});

const auth = (token: string) => ({ authorization: `Bearer ${token}` });
const send = (token: string, method: "PUT" | "POST", url: string, payload: unknown) =>
  app.inject({ method, url, headers: auth(token), payload: payload as Record<string, unknown> });

async function snapshot(token: string) {
  const res = await app.inject({
    method: "GET",
    url: "/inventory/snapshot",
    headers: auth(token),
  });
  assert.equal(res.statusCode, 200);
  return res.json();
}

const item = (id: string, overrides = {}) => ({
  id,
  name: `Item ${id}`,
  category: "Beverage",
  base_unit: "bottle",
  purchase_price: 40,
  selling_price: 80,
  conversions: [{ unit: "crate", factor: 24 }],
  ...overrides,
});

describe("inventory items and settings", () => {
  test("requires a signed-in user", async () => {
    assert.equal((await app.inject({ method: "GET", url: "/inventory/snapshot" })).statusCode, 401);
  });

  test("items upsert, show in the snapshot, and deactivate", async () => {
    const res = await send(tokenA, "PUT", "/inventory/items", {
      rows: [item("stk-beer"), item("stk-wine"), item("stk-gone")],
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().saved.length, 3);

    const deact = await send(tokenA, "POST", "/inventory/items/deactivate", { ids: ["stk-gone"] });
    assert.deepEqual(deact.json(), { deactivated: 1 });

    // The default tenant also holds the demo catalog seeded by the migrations.
    const snap = await snapshot(tokenA);
    const ids = snap.items.map((i: { id: string }) => i.id);
    assert.ok(ids.includes("stk-beer") && ids.includes("stk-wine"));
    assert.ok(!ids.includes("stk-gone"));
    const beer = snap.items.find((i: { id: string }) => i.id === "stk-beer");
    assert.deepEqual(beer.conversions, [{ unit: "crate", factor: 24 }]);
  });

  test("the same item id is independent per tenant", async () => {
    const res = await send(tokenB, "PUT", "/inventory/items", {
      rows: [item("stk-beer", { name: "B's beer", selling_price: 95 })],
    });
    assert.equal(res.statusCode, 200);
    const a = (await snapshot(tokenA)).items.find((i: { id: string }) => i.id === "stk-beer");
    const b = (await snapshot(tokenB)).items.find((i: { id: string }) => i.id === "stk-beer");
    assert.equal(a.name, "Item stk-beer");
    assert.equal(b.name, "B's beer");
    assert.equal(a.tenant_id, DEFAULT_TENANT_ID);
    assert.equal(b.tenant_id, tenantB);
  });

  test("settings default to the shared id and update in place, per tenant", async () => {
    const put = (token: string, row: Record<string, unknown>) =>
      send(token, "PUT", "/inventory/settings", { row });
    assert.equal((await put(tokenA, { costing_method: "FIFO" })).statusCode, 200);
    assert.equal((await put(tokenA, { allow_negative_stock: true })).statusCode, 200);

    const s = (await snapshot(tokenA)).settings;
    assert.equal(s.id, "inventory-settings");
    assert.equal(s.costing_method, "FIFO");
    assert.equal(s.allow_negative_stock, true);
    assert.equal((await snapshot(tokenB)).settings, null);
    assert.equal((await put(tokenA, { costing_method: "LIFO" })).statusCode, 400);
  });
});

describe("location policies", () => {
  const policy = (id: string, itemId: string, location = "Store 1") => ({
    id,
    item_id: itemId,
    item_name: itemId,
    location,
    minimum_stock: 5,
    reorder_level: 10,
  });

  test("saves policies for known items", async () => {
    const res = await send(tokenA, "PUT", "/inventory/location-policies", {
      rows: [policy("pol-1", "stk-beer"), policy("pol-2", "stk-beer", "Bar")],
    });
    assert.equal(res.statusCode, 200);
    assert.equal((await snapshot(tokenA)).policies.length, 2);
  });

  test("a policy for an unknown item is a 409, not a server error", async () => {
    const res = await send(tokenA, "PUT", "/inventory/location-policies", {
      rows: [policy("pol-x", "stk-missing")],
    });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error, "unknown_reference");
  });

  test("a policy cannot reference another tenant's item", async () => {
    // stk-wine exists only for tenant A.
    const res = await send(tokenB, "PUT", "/inventory/location-policies", {
      rows: [policy("pol-b", "stk-wine")],
    });
    assert.equal(res.statusCode, 409);
  });

  test("a second policy for the same item and location is a 409", async () => {
    const res = await send(tokenA, "PUT", "/inventory/location-policies", {
      rows: [policy("pol-3", "stk-beer", "Bar")],
    });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error, "duplicate");
  });
});

describe("lots", () => {
  const lot = (id: string, itemId = "stk-beer") => ({
    id,
    item_id: itemId,
    item_name: itemId,
    location: "Store 1",
    batch_number: `B-${id}`,
    expiry_date: "2027-01-31",
    quantity: 24,
    unit: "bottle",
    unit_cost: 40,
  });
  const activeLotIds = async () =>
    (await snapshot(tokenA)).lots.map((l: { id: string }) => l.id).sort();

  test("each sync replaces the active lot list", async () => {
    await send(tokenA, "PUT", "/inventory/lots", { rows: [lot("lot-1"), lot("lot-2")] });
    assert.deepEqual(await activeLotIds(), ["lot-1", "lot-2"]);
    await send(tokenA, "PUT", "/inventory/lots", { rows: [lot("lot-2")] });
    assert.deepEqual(await activeLotIds(), ["lot-2"]);
  });

  test("a failed sync leaves the previous lots active (atomic)", async () => {
    const res = await send(tokenA, "PUT", "/inventory/lots", {
      rows: [lot("lot-3"), lot("lot-bad", "stk-missing")],
    });
    assert.equal(res.statusCode, 409);
    assert.deepEqual(await activeLotIds(), ["lot-2"]);
  });

  test("another tenant's lot sync does not touch these lots", async () => {
    await send(tokenB, "PUT", "/inventory/lots", { rows: [] });
    assert.deepEqual(await activeLotIds(), ["lot-2"]);
  });
});

describe("ledger", () => {
  const entry = (id: string, quantity: number) => ({
    id,
    entry_type: "Receiving",
    entry_date: "2026-11-01",
    item_id: "stk-beer",
    item_name: "Beer",
    location: "Store 1",
    quantity,
    unit: "bottle",
    quantity_in: quantity,
    entered_by: "Storekeeper",
    transaction_at: "2026-11-01T08:00:00Z",
  });

  test("appends new entries and skips ones already posted, without changing them", async () => {
    const first = await send(tokenA, "POST", "/inventory/ledger", { rows: [entry("led-1", 24)] });
    assert.deepEqual(first.json(), { inserted: ["led-1"], skipped: [] });

    const again = await send(tokenA, "POST", "/inventory/ledger", {
      rows: [entry("led-1", 999), entry("led-2", 12)],
    });
    assert.deepEqual(again.json(), { inserted: ["led-2"], skipped: ["led-1"] });

    const ledger = (await snapshot(tokenA)).ledger;
    const led1 = ledger.find((l: { id: string }) => l.id === "led-1");
    assert.equal(Number(led1.quantity), 24);
  });

  test("the same entry id can be posted by another tenant", async () => {
    const res = await send(tokenB, "POST", "/inventory/ledger", {
      rows: [{ ...entry("led-1", 3), item_id: null }],
    });
    assert.deepEqual(res.json(), { inserted: ["led-1"], skipped: [] });
  });

  test("zero quantities are rejected", async () => {
    const res = await send(tokenA, "POST", "/inventory/ledger", { rows: [entry("led-0", 0)] });
    assert.equal(res.statusCode, 400);
  });

  test("clear_inventory_ledger only clears the given tenant", async () => {
    const ledgerBeforeA = (await snapshot(tokenA)).ledger.length;
    const [res] = await testDb.sql<{ removed: string }[]>`
      select public.clear_inventory_ledger(${tenantB}::uuid) as removed
    `;
    assert.equal(Number(res!.removed), 1);
    assert.equal((await snapshot(tokenA)).ledger.length, ledgerBeforeA);
    assert.equal((await snapshot(tokenB)).ledger.length, 0);
  });
});

describe("documents", () => {
  const doc = (id: string, number: string, status: string) => ({
    id,
    document_type: "GRV",
    document_number: number,
    status,
    created_by: "Storekeeper",
    payload: { lines: [{ sku: "stk-beer", qty: 24 }], status },
    approval_history: [],
  });

  test("upserts by id", async () => {
    const res = await send(tokenA, "PUT", "/inventory/documents", {
      rows: [doc("doc-1", "GRV-0001", "Draft")],
    });
    assert.deepEqual(res.json(), { saved: ["doc-1"], mergedInto: {} });
  });

  test("a new id reusing an existing type + number updates that document instead", async () => {
    const res = await send(tokenA, "PUT", "/inventory/documents", {
      rows: [doc("doc-legacy", "GRV-0001", "Posted"), doc("doc-2", "GRV-0002", "Draft")],
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { saved: ["doc-2"], mergedInto: { "doc-legacy": "doc-1" } });

    const docs = (await snapshot(tokenA)).documents;
    assert.equal(docs.length, 2);
    const doc1 = docs.find((d: { id: string }) => d.id === "doc-1");
    assert.equal(doc1.payload.status, "Posted");
  });

  test("documents can be listed by type", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/inventory/documents?types=GRV,Nope",
      headers: auth(tokenA),
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(
      res
        .json()
        .rows.map((d: { id: string }) => d.id)
        .sort(),
      ["doc-1", "doc-2"],
    );
    const other = await app.inject({
      method: "GET",
      url: "/inventory/documents?types=GRV",
      headers: auth(tokenB),
    });
    assert.deepEqual(other.json().rows, [], "B has none yet");
  });

  test("document numbers are per tenant", async () => {
    const res = await send(tokenB, "PUT", "/inventory/documents", {
      rows: [doc("doc-b1", "GRV-0001", "Draft")],
    });
    assert.deepEqual(res.json(), { saved: ["doc-b1"], mergedInto: {} });
  });
});

describe("goat registrations", () => {
  test("register and cancel", async () => {
    const goat = {
      id: "goat-1",
      document_no: "GT-0001",
      registered_by: "Butcher",
      goat_type: "Afar",
      purchase_price: 9500,
      front_leg_kg: 3.5,
      back_leg_kg: 4.2,
      bone_kg: 1.1,
      waste_kg: 0.4,
      reference_no: "REF-1",
    };
    const goatIds = async () =>
      (await snapshot(tokenA)).goatRegistrations.map((g: { id: string }) => g.id);
    assert.equal(
      (await send(tokenA, "PUT", "/inventory/goat-registrations", { rows: [goat] })).statusCode,
      200,
    );
    assert.ok((await goatIds()).includes("goat-1"));
    const saved = (await snapshot(tokenA)).goatRegistrations.find(
      (g: { id: string }) => g.id === "goat-1",
    );
    assert.equal(Number(saved.bone_kg), 1.1);
    assert.equal(Number(saved.waste_kg), 0.4);
    const negative = await send(tokenA, "PUT", "/inventory/goat-registrations", {
      rows: [
        { ...goat, id: "goat-neg", document_no: "GT-NEG", reference_no: "REF-NEG", waste_kg: -1 },
      ],
    });
    assert.equal(negative.statusCode, 400);

    const res = await send(tokenA, "POST", "/inventory/goat-registrations/deactivate", {
      ids: ["goat-1"],
    });
    assert.deepEqual(res.json(), { deactivated: 1 });
    assert.ok(!(await goatIds()).includes("goat-1"));

    const [row] = await testDb.sql<{ status: string }[]>`
      select status from public.goat_registrations where id = 'goat-1'
    `;
    assert.equal(row!.status, "cancelled");
  });
});
