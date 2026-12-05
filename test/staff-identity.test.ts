import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { settleStaffId, StaffDirectory, staffNameKey } from "../src/modules/staff/identity.js";
import {
  accessTokenFor,
  buildTestApp,
  createStaff,
  createTenant,
  startTestDb,
  type TestDb,
} from "./helpers.js";

type App = Awaited<ReturnType<typeof buildTestApp>>;

let testDb: TestDb;
let app: App;
let managerToken: string;
let fasikaToken: string;
let fasika1Token: string;
let edenAToken: string;
const ids: Record<string, string> = {};

before(async () => {
  testDb = await startTestDb({ multiRestaurant: true });
  ids.fasika = await createStaff(testDb.sql, { email: "fasika@example.com", password: "pw-fasika", name: "Fasika" });
  ids.fasika1 = await createStaff(testDb.sql, { email: "fasika1@example.com", password: "pw-fasika1", name: "Fasika 1" });
  ids.edenA = await createStaff(testDb.sql, { email: "eden-a@example.com", password: "pw-eden-a", name: "Eden" });
  ids.edenB = await createStaff(testDb.sql, { email: "eden-b@example.com", password: "pw-eden-b", name: "Eden" });
  const otherTenant = await createTenant(testDb.sql, "other-place");
  ids.outsider = await createStaff(testDb.sql, {
    email: "outsider@example.com",
    password: "pw-outsider",
    name: "Outsider",
    tenantId: otherTenant,
  });

  app = await buildTestApp(testDb);
  managerToken = await accessTokenFor(app, "manager@example.com", "manager123");
  fasikaToken = await accessTokenFor(app, "fasika@example.com", "pw-fasika");
  fasika1Token = await accessTokenFor(app, "fasika1@example.com", "pw-fasika1");
  edenAToken = await accessTokenFor(app, "eden-a@example.com", "pw-eden-a");
});

after(async () => {
  await app?.close();
  await testDb?.stop();
});

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

function orderRow(id: string, waiter: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    order_no: `#${id}`,
    source: "Dine-in",
    ref: "T1",
    area: "Main",
    table_number: "1",
    ordered_by_waiter: waiter,
    waiter,
    entered_by_cashier: "",
    items: [{ id: "line-1", name: "Tibs", qty: 1, price: 450 }],
    station_tickets: [],
    sent_at: "10:00",
    status: "NEW",
    payment_status: "Unpaid",
    total: 450,
    waiter_transfers: [],
    ...overrides,
  };
}

async function putOrders(token: string, rows: unknown[]) {
  const res = await app.inject({ method: "PUT", url: "/orders", headers: auth(token), payload: { rows } });
  assert.equal(res.statusCode, 200, res.body);
  return res.json() as {
    saved: string[];
    versions: Record<string, number>;
    forbidden: Record<string, unknown>[];
    staffIds: Record<string, Record<string, string | null>>;
  };
}

async function storedOrder(id: string) {
  const [row] = await testDb.sql<Record<string, unknown>[]>`select * from public.orders where id = ${id}`;
  return row;
}

describe("staff names", () => {
  test("normalise like the database and the client", async () => {
    assert.equal(staffNameKey("  Fasika_1 "), "fasika 1");
    const [row] = await testDb.sql<{ key: string }[]>`select public.staff_name_key(${"  Fasika_1 "}) as key`;
    assert.equal(row!.key, "fasika 1");
  });

  test("an ambiguous name is never guessed, unless the acting user is one of them", () => {
    const directory = new StaffDirectory([
      { id: "a", name: "Eden", role: "Waiter", active: true },
      { id: "b", name: "Eden", role: "Waiter", active: true },
    ]);
    const base = { name: "Eden", sentId: undefined, isNew: true, directory };
    assert.deepEqual(settleStaffId(base), { ok: true, id: null });
    assert.deepEqual(settleStaffId({ ...base, preferred: { id: "b", role: "Waiter" } }), { ok: true, id: "b" });
  });
});

describe("orders carry staff ids", () => {
  test("a waiter's own new order is stamped with their profile id", async () => {
    const result = await putOrders(fasika1Token, [orderRow("sid-own", "Fasika 1", { version: 0 })]);
    assert.deepEqual(result.saved, ["sid-own"]);
    assert.equal(result.staffIds["sid-own"]!.waiter_id, ids.fasika1);
    const row = await storedOrder("sid-own");
    assert.equal(row!.waiter_id, ids.fasika1);
    assert.equal(row!.ordered_by_waiter_id, ids.fasika1);
  });

  test("'Fasika' cannot edit 'Fasika 1''s bill", async () => {
    const before = await storedOrder("sid-own");
    const result = await putOrders(fasikaToken, [
      orderRow("sid-own", "Fasika 1", { total: 1, version: Number(before!.version) }),
    ]);
    assert.deepEqual(result.saved, []);
    assert.deepEqual(result.forbidden.map((row) => row.id), ["sid-own"]);
    assert.equal(Number((await storedOrder("sid-own"))!.total), 450);
  });

  test("a waiter cannot open an order in someone else's name", async () => {
    const result = await putOrders(fasikaToken, [orderRow("sid-other", "Fasika 1", { version: 0 })]);
    assert.deepEqual(result.saved, []);
    assert.deepEqual(result.forbidden, [{ id: "sid-other" }]);
    assert.equal(await storedOrder("sid-other"), undefined);
  });

  test("a waiter cannot hand their bill to another waiter directly", async () => {
    const before = await storedOrder("sid-own");
    const result = await putOrders(fasika1Token, [
      orderRow("sid-own", "Fasika", { version: Number(before!.version) }),
    ]);
    assert.deepEqual(result.forbidden.map((row) => row.id), ["sid-own"]);
    assert.equal((await storedOrder("sid-own"))!.waiter_id, ids.fasika1);
  });

  test("a cashier/manager order resolves the exact waiter, not a similar name", async () => {
    const result = await putOrders(managerToken, [orderRow("sid-mgr", "Fasika 1", { version: 0 })]);
    assert.equal(result.staffIds["sid-mgr"]!.waiter_id, ids.fasika1);
    // The transfer is approved by changing the waiter: the id follows the new name.
    const row = await storedOrder("sid-mgr");
    const moved = await putOrders(managerToken, [
      orderRow("sid-mgr", "Fasika", { version: Number(row!.version) }),
    ]);
    assert.equal(moved.staffIds["sid-mgr"]!.waiter_id, ids.fasika);
  });

  test("two staff with the same name: the waiter's own order is theirs, a manager's stays unresolved", async () => {
    const own = await putOrders(edenAToken, [orderRow("sid-eden-own", "Eden", { version: 0 })]);
    assert.equal(own.staffIds["sid-eden-own"]!.waiter_id, ids.edenA);
    const mgr = await putOrders(managerToken, [orderRow("sid-eden-mgr", "Eden", { version: 0 })]);
    assert.equal(mgr.staffIds["sid-eden-mgr"]!.waiter_id, null);
    // A device that picked the account from the staff list sends its id: kept.
    const picked = await putOrders(managerToken, [
      orderRow("sid-eden-picked", "Eden", { waiter_id: ids.edenB, version: 0 }),
    ]);
    assert.equal(picked.staffIds["sid-eden-picked"]!.waiter_id, ids.edenB);
  });

  test("ids of another restaurant's staff, or of no one, are refused", async () => {
    const outsider = await putOrders(managerToken, [
      orderRow("sid-outsider", "Outsider", { waiter_id: ids.outsider, version: 0 }),
    ]);
    assert.deepEqual(outsider.forbidden, [{ id: "sid-outsider" }]);
    const nobody = await putOrders(managerToken, [
      orderRow("sid-nobody", "Fasika", { waiter_id: "8f1d2c3b-4a5e-4f60-9a1b-2c3d4e5f6a7b", version: 0 }),
    ]);
    assert.deepEqual(nobody.forbidden, [{ id: "sid-nobody" }]);
  });

  test("the cashier who closes a bill is stamped as the signed-in user", async () => {
    const row = await storedOrder("sid-mgr");
    const [manager] = await testDb.sql<{ id: string; name: string }[]>`
      select p.id, p.name from public.profiles p join auth.users u on u.id = p.id
      where u.email = 'manager@example.com'
    `;
    const result = await putOrders(managerToken, [
      orderRow("sid-mgr", "Fasika", { closed_by_cashier: manager!.name, version: Number(row!.version) }),
    ]);
    assert.equal(result.staffIds["sid-mgr"]!.closed_by_cashier_id, manager!.id);
  });
});

describe("tables carry the assigned waiter's id", () => {
  const table = (server: string | null, extra: Record<string, unknown> = {}) => ({
    id: "sid-t1",
    label: "T1",
    area: "Main",
    seats: 4,
    server,
    ...extra,
  });
  const putTables = (token: string, rows: unknown[]) =>
    app.inject({ method: "PUT", url: "/catalog/dining-tables", headers: auth(token), payload: { rows } });
  const stored = async () =>
    (await testDb.sql<{ server: string | null; server_id: string | null; status: string }[]>`
      select server, server_id, status from public.dining_tables where id = 'sid-t1'
    `)[0];

  test("assigning a table stores the exact waiter's id", async () => {
    const res = await putTables(managerToken, [table("Fasika 1")]);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal((await stored())!.server_id, ids.fasika1);
  });

  test("a waiter updating a seat cannot reassign it", async () => {
    const res = await putTables(fasika1Token, [table("Fasika", { status: "Occupied" })]);
    assert.equal(res.statusCode, 200, res.body);
    const row = await stored();
    assert.equal(row!.status, "Occupied");
    assert.equal(row!.server, "Fasika 1");
    assert.equal(row!.server_id, ids.fasika1);
  });

  test("an id from another restaurant is refused", async () => {
    const res = await putTables(managerToken, [table("Outsider", { server_id: ids.outsider })]);
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json().rejected, ["sid-t1"]);
    assert.equal((await stored())!.server_id, ids.fasika1);
  });
});

describe("staff names must be unique", () => {
  const createStaffViaApi = (name: string, password: string) =>
    app.inject({
      method: "POST",
      url: "/staff",
      headers: auth(managerToken),
      payload: { name, role: "Waiter", password },
    });
  const updateStaff = (id: string, name: string) =>
    app.inject({
      method: "PUT",
      url: `/staff/${id}`,
      headers: auth(managerToken),
      payload: { name, role: "Waiter" },
    });

  test("the same name cannot be created twice, whatever the case or spacing", async () => {
    for (const name of ["Fasika", "fasika", "  FASIKA  ", "Fasika_1"]) {
      const res = await createStaffViaApi(name, `pw-dup-${name.trim()}`);
      assert.equal(res.statusCode, 409, `${name}: ${res.body}`);
      assert.equal(res.json().error, "name_in_use");
      assert.match(res.json().message, /already exists/);
    }
  });

  test("a different name is fine", async () => {
    const res = await createStaffViaApi("Fasika 2", "pw-fasika-2");
    assert.equal(res.statusCode, 201, res.body);
  });

  test("renaming onto another staff member's name is refused", async () => {
    const res = await updateStaff(ids.fasika1!, "Fasika");
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(res.json().error, "name_in_use");
    const [row] = await testDb.sql<{ name: string }[]>`select name from public.profiles where id = ${ids.fasika1!}`;
    assert.equal(row!.name, "Fasika 1");
  });

  test("saving an account under its own name works", async () => {
    const res = await updateStaff(ids.fasika1!, "Fasika 1");
    assert.equal(res.statusCode, 200, res.body);
  });

  test("accounts that already shared a name stay editable", async () => {
    // edenA and edenB were both "Eden" before the rule existed.
    const res = await updateStaff(ids.edenA!, "Eden");
    assert.equal(res.statusCode, 200, res.body);
  });

  test("a former (removed) staff member's name can be reused", async () => {
    const created = await createStaffViaApi("Selam", "pw-selam-1");
    assert.equal(created.statusCode, 201, created.body);
    const removed = await app.inject({
      method: "DELETE",
      url: `/staff/${created.json().id}`,
      headers: auth(managerToken),
    });
    assert.equal(removed.statusCode, 204, removed.body);
    const again = await createStaffViaApi("Selam", "pw-selam-2");
    assert.equal(again.statusCode, 201, again.body);
  });
});
