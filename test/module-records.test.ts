import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import {
  accessTokenFor,
  buildTestApp,
  createStaff,
  createTenant,
  startTestDb,
  type TestDb,
} from "./helpers.js";

let testDb: TestDb;
let app: Awaited<ReturnType<typeof buildTestApp>>;
let tokenA: string; // default tenant
let tokenB: string; // second tenant

before(async () => {
  testDb = await startTestDb({ multiRestaurant: true });
  const tenantB = await createTenant(testDb.sql, "tenant-b");
  await createStaff(testDb.sql, {
    email: "store@b.example",
    password: "b-pass",
    name: "B Storekeeper",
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

const put = (token: string, key: string, body: Record<string, unknown>) =>
  app.inject({
    method: "PUT",
    url: `/modules/${key}/records`,
    headers: auth(token),
    payload: body,
  });

async function list(token: string, keys: string) {
  const res = await app.inject({
    method: "GET",
    url: `/modules/records?keys=${keys}`,
    headers: auth(token),
  });
  assert.equal(res.statusCode, 200);
  return res.json().rows as {
    module_key: string;
    record_id: string;
    data: Record<string, unknown>;
  }[];
}

describe("module records", () => {
  test("require a signed-in user", async () => {
    assert.equal(
      (await app.inject({ method: "GET", url: "/modules/records?keys=stock-items" })).statusCode,
      401,
    );
    const res = await app.inject({
      method: "PUT",
      url: "/modules/stock-items/records",
      payload: { records: [] },
    });
    assert.equal(res.statusCode, 401);
  });

  test("saves a module list in order and returns it as stored", async () => {
    const records = [
      { id: "sku-beer", name: "Beer", qty: 24 },
      { id: "sku-tibs", name: "Tibs", qty: 5, unit: "kg" },
    ];
    const res = await put(tokenA, "test-items", { records });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { saved: 2, deactivated: 0 });

    const rows = await list(tokenA, "test-items");
    assert.deepEqual(
      rows.map((r) => r.record_id),
      ["sku-beer", "sku-tibs"],
    );
    assert.deepEqual(rows[1]!.data, records[1]);
    assert.equal(rows[0]!.module_key, "test-items");
  });

  test("reordering and editing updates position and data", async () => {
    await put(tokenA, "test-items", {
      records: [
        { id: "sku-tibs", name: "Tibs", qty: 3, unit: "kg" },
        { id: "sku-beer", name: "Beer", qty: 24 },
      ],
    });
    const rows = await list(tokenA, "test-items");
    assert.deepEqual(
      rows.map((r) => r.record_id),
      ["sku-tibs", "sku-beer"],
    );
    assert.equal(rows[0]!.data.qty, 3);
  });

  test("removedIds soft-deletes; the record still exists but is inactive", async () => {
    const res = await put(tokenA, "test-items", {
      records: [{ id: "sku-tibs", name: "Tibs", qty: 3, unit: "kg" }],
      removedIds: ["sku-beer"],
    });
    assert.deepEqual(res.json(), { saved: 1, deactivated: 1 });
    assert.deepEqual(
      (await list(tokenA, "test-items")).map((r) => r.record_id),
      ["sku-tibs"],
    );

    const one = await app.inject({
      method: "GET",
      url: "/modules/test-items/records/sku-beer",
      headers: auth(tokenA),
    });
    assert.equal(one.statusCode, 200);
    assert.equal(one.json().active, false);
  });

  test("an id both sent and listed as removed stays active", async () => {
    const res = await put(tokenA, "test-items", {
      records: [{ id: "sku-tibs", qty: 1 }],
      removedIds: ["sku-tibs"],
    });
    assert.deepEqual(res.json(), { saved: 1, deactivated: 0 });
    assert.equal((await list(tokenA, "test-items")).length, 1);
  });

  test("deactivateAll with an empty list clears the module", async () => {
    await put(tokenA, "test-clear", { records: [{ id: "a" }, { id: "b" }] });
    const res = await put(tokenA, "test-clear", { records: [], deactivateAll: true });
    assert.deepEqual(res.json(), { saved: 0, deactivated: 2 });
    assert.equal((await list(tokenA, "test-clear")).length, 0);
  });

  test("an empty list without deactivateAll changes nothing", async () => {
    await put(tokenA, "test-keep", { records: [{ id: "a" }] });
    const res = await put(tokenA, "test-keep", { records: [] });
    assert.deepEqual(res.json(), { saved: 0, deactivated: 0 });
    assert.equal((await list(tokenA, "test-keep")).length, 1);
  });

  test("tenants have separate copies of the same module and record id", async () => {
    await put(tokenA, "settings", { records: [{ id: "default", restaurantName: "Habesha A" }] });
    await put(tokenB, "settings", { records: [{ id: "default", restaurantName: "Habesha B" }] });

    const a = await list(tokenA, "settings");
    const b = await list(tokenB, "settings");
    assert.equal(a.find((r) => r.record_id === "default")!.data.restaurantName, "Habesha A");
    assert.equal(b.find((r) => r.record_id === "default")!.data.restaurantName, "Habesha B");
    assert.ok(!(await list(tokenB, "test-items")).length, "B does not see A's modules");

    // B clearing its module does not touch A's.
    await put(tokenB, "settings", { records: [], deactivateAll: true });
    assert.ok((await list(tokenA, "settings")).some((r) => r.record_id === "default"));
  });

  test("lists several modules in one call", async () => {
    const rows = await list(tokenA, "test-items,settings,missing-module");
    assert.deepEqual([...new Set(rows.map((r) => r.module_key))].sort(), [
      "settings",
      "test-items",
    ]);
  });

  test("duplicate ids in one sync: the last one wins", async () => {
    await put(tokenA, "test-dup", { records: [{ id: "x", v: 1 }, { id: "y" }, { id: "x", v: 2 }] });
    const rows = await list(tokenA, "test-dup");
    assert.deepEqual(
      rows.map((r) => r.record_id),
      ["y", "x"],
    );
    assert.equal(rows[1]!.data.v, 2);
  });

  test("the wipe epoch record can be written and read back", async () => {
    await put(tokenA, "__meta__", { records: [{ id: "module_records_wipe", epoch: 1700000000 }] });
    const res = await app.inject({
      method: "GET",
      url: "/modules/__meta__/records/module_records_wipe",
      headers: auth(tokenA),
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().data.epoch, 1700000000);
    const missing = await app.inject({
      method: "GET",
      url: "/modules/__meta__/records/nope",
      headers: auth(tokenA),
    });
    assert.equal(missing.statusCode, 404);
  });

  test("rejects bad input with 400", async () => {
    assert.equal((await put(tokenA, "bad key!", { records: [] })).statusCode, 400);
    assert.equal(
      (await put(tokenA, "test-items", { records: [{ name: "no id" }] })).statusCode,
      400,
    );
    const tooMany = Array.from({ length: 51 }, (_, i) => `k${i}`).join(",");
    const res = await app.inject({
      method: "GET",
      url: `/modules/records?keys=${tooMany}`,
      headers: auth(tokenA),
    });
    assert.equal(res.statusCode, 400);
  });
});

describe("immutable stock ledger", () => {
  const entry = { id: "led-1", immutable: true, sku: "sku-beer", qty: -2, type: "sale" };

  test("posting and re-syncing unchanged entries is allowed", async () => {
    assert.equal((await put(tokenA, "stock-ledger", { records: [entry] })).statusCode, 200);
    assert.equal((await put(tokenA, "stock-ledger", { records: [entry] })).statusCode, 200);
  });

  test("editing a posted entry is refused with 409 and nothing in the sync is saved", async () => {
    const res = await put(tokenA, "stock-ledger", {
      records: [
        { id: "led-2", immutable: true, sku: "sku-tibs", qty: -1, type: "sale" },
        { ...entry, qty: -20 },
      ],
    });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error, "immutable_ledger");

    const rows = await list(tokenA, "stock-ledger");
    assert.deepEqual(
      rows.map((r) => r.record_id),
      ["led-1"],
      "led-2 rolled back with the failed sync",
    );
    assert.equal(rows[0]!.data.qty, -2);
  });

  test("a posted entry can still be deactivated (soft delete)", async () => {
    const res = await put(tokenA, "stock-ledger", { records: [], removedIds: ["led-1"] });
    assert.equal(res.statusCode, 200);
    assert.equal((await list(tokenA, "stock-ledger")).length, 0);
  });
});

describe("shared settings and ledger guards", () => {
  let waiterToken: string;
  const settings = (disconnect: boolean, audit: { id: string; changedAtIso: string }[]) => ({
    id: "settings",
    pos: { disconnectPosMenuFromStock: disconnect, showMenuImages: true },
    auditLog: audit,
    sectionMeta: {},
  });
  const managerAudit = { id: "audit-m", changedAtIso: "2026-12-23T05:28:00.000Z" };
  const waiterAudit = { id: "audit-w", changedAtIso: "2026-12-23T12:58:00.000Z" };

  before(async () => {
    await createStaff(testDb.sql, { email: "waiter@example.com", password: "waiter-pass", name: "Eden", role: "Waiter" });
    waiterToken = await accessTokenFor(app, "waiter@example.com", "waiter-pass");
  });

  test("a waiter's old settings copy cannot reconnect POS to stock or wipe the change log", async () => {
    assert.equal((await put(tokenA, "system-settings", { records: [settings(true, [managerAudit])] })).statusCode, 200);
    // Printer test from a device that never got the change.
    const res = await put(waiterToken, "system-settings", { records: [settings(false, [waiterAudit])] });
    assert.equal(res.statusCode, 200);
    const [row] = await list(tokenA, "system-settings");
    const data = row!.data as { pos: { disconnectPosMenuFromStock: boolean }; auditLog: { id: string }[] };
    assert.equal(data.pos.disconnectPosMenuFromStock, true);
    assert.deepEqual(data.auditLog.map((a) => a.id).sort(), ["audit-m", "audit-w"]);
  });

  test("a waiter cannot delete the settings record", async () => {
    assert.equal((await put(waiterToken, "system-settings", { records: [], removedIds: ["settings"] })).statusCode, 200);
    assert.equal((await list(tokenA, "system-settings")).length, 1);
  });

  test("a manager can still change settings and keeps the whole change log", async () => {
    assert.equal((await put(tokenA, "system-settings", { records: [settings(false, [])] })).statusCode, 200);
    const [row] = await list(tokenA, "system-settings");
    const data = row!.data as { pos: { disconnectPosMenuFromStock: boolean }; auditLog: unknown[] };
    assert.equal(data.pos.disconnectPosMenuFromStock, false);
    assert.equal(data.auditLog.length, 2);
  });

  test("while POS is disconnected, new POS deductions are dropped; other entries are saved", async () => {
    await put(tokenA, "system-settings", { records: [settings(true, [])] });
    const posEntry = { id: "led-pos-1", immutable: true, type: "POS_CONSUMPTION", quantity: 1 };
    const purchase = { id: "led-buy-1", immutable: true, type: "PURCHASE", quantity: 5 };
    assert.equal((await put(waiterToken, "stock-ledger", { records: [posEntry, purchase] })).statusCode, 200);
    const ids = (await list(tokenA, "stock-ledger")).map((r) => r.record_id);
    assert.ok(ids.includes("led-buy-1"));
    assert.ok(!ids.includes("led-pos-1"));
  });

  test("a cancelled ledger entry re-sent by an old device stays cancelled", async () => {
    await put(tokenA, "system-settings", { records: [settings(false, [])] });
    const posEntry = { id: "led-pos-2", immutable: true, type: "POS_CONSUMPTION", quantity: 1 };
    assert.equal((await put(waiterToken, "stock-ledger", { records: [posEntry] })).statusCode, 200);
    assert.ok((await list(tokenA, "stock-ledger")).some((r) => r.record_id === "led-pos-2"), "saved while connected");
    await put(tokenA, "stock-ledger", { records: [], removedIds: ["led-pos-2"] });
    assert.equal((await put(waiterToken, "stock-ledger", { records: [posEntry] })).statusCode, 200);
    assert.ok(!(await list(tokenA, "stock-ledger")).some((r) => r.record_id === "led-pos-2"));
  });
});
