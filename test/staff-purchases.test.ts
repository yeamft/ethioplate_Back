import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { REFRESH_COOKIE } from "../src/modules/auth/routes.js";
import {
  accessTokenFor,
  buildTestApp,
  createStaff,
  createTenant,
  DEFAULT_TENANT_ID,
  startTestDb,
  type TestDb,
} from "./helpers.js";

type App = Awaited<ReturnType<typeof buildTestApp>>;

let testDb: TestDb;
let tenantB: string;

before(async () => {
  testDb = await startTestDb({ multiRestaurant: true });
  tenantB = await createTenant(testDb.sql, "tenant-b");
  await createStaff(testDb.sql, {
    email: "boss@b.example",
    password: "b-pass-1",
    name: "B Boss",
    role: "Administrator",
    tenantId: tenantB,
  });
  await createStaff(testDb.sql, {
    email: "cashier@a.example",
    password: "cash-pass",
    name: "A Cashier",
    role: "Cashier",
  });
});

after(async () => {
  await testDb?.stop();
});

// Login is rate-limited per app instance, so each test gets its own app.
async function withApp(fn: (app: App) => Promise<void>) {
  const app = await buildTestApp(testDb);
  try {
    await fn(app);
  } finally {
    await app.close();
  }
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });
const managerToken = (app: App) => accessTokenFor(app, "manager@example.com", "manager123");

const waiter = (overrides = {}) => ({
  name: "Abebe Kebede",
  role: "Waiter",
  branch: "Bole",
  password: "abebe-7788",
  ...overrides,
});

describe("staff admin", () => {
  test("only managers can create staff; everyone signed in can list", async () => {
    await withApp(async (app) => {
      const cashier = await accessTokenFor(app, "cashier@a.example", "cash-pass");
      const res = await app.inject({
        method: "POST",
        url: "/staff",
        headers: auth(cashier),
        payload: waiter(),
      });
      assert.equal(res.statusCode, 403);
      assert.equal((await app.inject({ method: "GET", url: "/staff" })).statusCode, 401);
      const list = await app.inject({ method: "GET", url: "/staff", headers: auth(cashier) });
      assert.equal(list.statusCode, 200);
    });
  });

  test("a created staff member can sign in by email and by POS password", async () => {
    await withApp(async (app) => {
      const token = await managerToken(app);
      const res = await app.inject({
        method: "POST",
        url: "/staff",
        headers: auth(token),
        payload: waiter({ email: "abebe@a.example" }),
      });
      assert.equal(res.statusCode, 201, res.body);
      const user = res.json();
      assert.equal(user.tenantId, DEFAULT_TENANT_ID);
      assert.equal(user.avatar, "AK");

      const byEmail = await app.inject({
        method: "POST",
        url: "/auth/login",
        payload: { email: "abebe@a.example", password: "abebe-7788" },
      });
      assert.equal(byEmail.statusCode, 200);
      const byPin = await app.inject({
        method: "POST",
        url: "/auth/login/password",
        payload: { password: "abebe-7788" },
      });
      assert.equal(byPin.statusCode, 200);
      assert.equal(byPin.json().user.id, user.id);

      const [meta] = await testDb.sql<{ m: Record<string, unknown> }[]>`
        select raw_user_meta_data as m from auth.users where id = ${user.id}
      `;
      assert.equal(meta!.m.login_password, undefined, "plain-text password is never stored");
    });
  });

  test("staff without an email get a generated internal address", async () => {
    await withApp(async (app) => {
      const res = await app.inject({
        method: "POST",
        url: "/staff",
        headers: auth(await managerToken(app)),
        payload: waiter({ name: "Tigist Alemu", password: "tigist-1122" }),
      });
      assert.equal(res.statusCode, 201);
      assert.match(res.json().email, /^tigist\.alemu\.[0-9a-f]{8}@staff\.ethio-plate\.local$/);
    });
  });

  test("POS passwords and emails must be unique", async () => {
    await withApp(async (app) => {
      const token = await managerToken(app);
      const samePin = await app.inject({
        method: "POST",
        url: "/staff",
        headers: auth(token),
        payload: waiter({ name: "Other", password: "abebe-7788" }),
      });
      assert.equal(samePin.statusCode, 409);
      assert.equal(samePin.json().error, "password_in_use");

      const sameEmail = await app.inject({
        method: "POST",
        url: "/staff",
        headers: auth(token),
        payload: waiter({ name: "Other", email: "ABEBE@a.example", password: "other-9900" }),
      });
      assert.equal(sameEmail.statusCode, 409);
      assert.equal(sameEmail.json().error, "email_in_use");
    });
  });

  test("the same POS password may be used in another restaurant", async () => {
    await withApp(async (app) => {
      const bToken = await accessTokenFor(app, "boss@b.example", "b-pass-1");
      const res = await app.inject({
        method: "POST",
        url: "/staff",
        headers: auth(bToken),
        payload: waiter({ password: "abebe-7788" }),
      });
      assert.equal(res.statusCode, 201);
      assert.equal(res.json().tenantId, tenantB);
    });
  });

  test("validates passwords and role/location assignments", async () => {
    await withApp(async (app) => {
      const token = await managerToken(app);
      const post = (payload: object) =>
        app.inject({ method: "POST", url: "/staff", headers: auth(token), payload });

      assert.equal((await post(waiter({ password: "123" }))).json().error, "weak_password");

      const noStore = await post(waiter({ role: "Storekeeper", password: "store-1111" }));
      assert.equal(noStore.statusCode, 400);
      assert.equal(noStore.json().message, "Store roles must be assigned to Store 1 or Store 2.");

      const kitchenStore = await post(
        waiter({
          role: "Storekeeper",
          password: "store-2222",
          assignedInventoryLocations: ["Store 1", "Kitchen"],
        }),
      );
      assert.equal(
        kitchenStore.json().message,
        "Store roles cannot be assigned to operational departments.",
      );

      const bartender = await post(waiter({ role: "Bartender", password: "bar-3333" }));
      assert.equal(
        bartender.json().message,
        "This role requires at least one inventory location assignment.",
      );

      const storekeeper = await post(
        waiter({
          name: "Store Keeper",
          role: "Storekeeper",
          password: "store-4444",
          assignedStore: "Store 2",
        }),
      );
      assert.equal(storekeeper.statusCode, 201);
      assert.equal(storekeeper.json().assignedStore, "Store 2");
      assert.deepEqual(storekeeper.json().assignedInventoryLocations, ["Store 2"]);
    });
  });

  test("changing a role or password ends that user's sessions; new password works", async () => {
    await withApp(async (app) => {
      const token = await managerToken(app);
      const created = await app.inject({
        method: "POST",
        url: "/staff",
        headers: auth(token),
        payload: waiter({ name: "Dawit", email: "dawit@a.example", password: "dawit-5566" }),
      });
      const id = created.json().id;
      const login = await app.inject({
        method: "POST",
        url: "/auth/login",
        payload: { email: "dawit@a.example", password: "dawit-5566" },
      });
      const refresh = login.cookies.find((c) => c.name === REFRESH_COOKIE)!.value;

      const updated = await app.inject({
        method: "PUT",
        url: `/staff/${id}`,
        headers: auth(token),
        payload: waiter({ name: "Dawit", role: "Cashier", password: "dawit-new-1" }),
      });
      assert.equal(updated.statusCode, 200, updated.body);
      assert.equal(updated.json().role, "Cashier");

      const reuse = await app.inject({
        method: "POST",
        url: "/auth/refresh",
        cookies: { [REFRESH_COOKIE]: refresh },
      });
      assert.equal(reuse.statusCode, 401);

      const oldPw = await app.inject({
        method: "POST",
        url: "/auth/login/password",
        payload: { password: "dawit-5566" },
      });
      assert.equal(oldPw.statusCode, 401);
      const newPw = await app.inject({
        method: "POST",
        url: "/auth/login/password",
        payload: { password: "dawit-new-1" },
      });
      assert.equal(newPw.statusCode, 200);
    });
  });

  test("an empty password on update keeps the current one", async () => {
    await withApp(async (app) => {
      const token = await managerToken(app);
      const [row] = await testDb.sql<{ id: string }[]>`
        select id from public.profiles where email = 'abebe@a.example'
      `;
      const res = await app.inject({
        method: "PUT",
        url: `/staff/${row!.id}`,
        headers: auth(token),
        payload: waiter({ branch: "Piassa", password: "" }),
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().branch, "Piassa");
      const pin = await app.inject({
        method: "POST",
        url: "/auth/login/password",
        payload: { password: "abebe-7788" },
      });
      assert.equal(pin.statusCode, 200);
    });
  });

  test("a restaurant always keeps one manager, and managers cannot remove themselves", async () => {
    await withApp(async (app) => {
      const bToken = await accessTokenFor(app, "boss@b.example", "b-pass-1");
      const [boss] = await testDb.sql<{ id: string }[]>`
        select id from public.profiles where email = 'boss@b.example'
      `;
      const demote = await app.inject({
        method: "PUT",
        url: `/staff/${boss!.id}`,
        headers: auth(bToken),
        payload: waiter({ name: "B Boss", role: "Waiter", password: "" }),
      });
      assert.equal(demote.statusCode, 409);
      assert.equal(demote.json().error, "last_manager");

      const self = await app.inject({
        method: "DELETE",
        url: `/staff/${boss!.id}`,
        headers: auth(bToken),
      });
      assert.equal(self.statusCode, 400);
    });
  });

  test("removing staff signs them out and blocks sign-in; other tenants get 404", async () => {
    await withApp(async (app) => {
      const token = await managerToken(app);
      const created = await app.inject({
        method: "POST",
        url: "/staff",
        headers: auth(token),
        payload: waiter({ name: "Leaving", email: "leaving@a.example", password: "leave-7777" }),
      });
      const id = created.json().id;

      const bToken = await accessTokenFor(app, "boss@b.example", "b-pass-1");
      const cross = await app.inject({
        method: "DELETE",
        url: `/staff/${id}`,
        headers: auth(bToken),
      });
      assert.equal(cross.statusCode, 404);

      const del = await app.inject({ method: "DELETE", url: `/staff/${id}`, headers: auth(token) });
      assert.equal(del.statusCode, 204);

      const login = await app.inject({
        method: "POST",
        url: "/auth/login/password",
        payload: { password: "leave-7777" },
      });
      assert.equal(login.statusCode, 401);
      const list = await app.inject({ method: "GET", url: "/staff", headers: auth(token) });
      assert.ok(!list.json().staff.some((s: { id: string }) => s.id === id));
    });
  });
});

describe("daily purchases and petty cash", () => {
  const purchase = (id: string, number: string) => ({
    id,
    document_number: number,
    purchase_date: "2026-11-02",
    purchased_by: "Storekeeper",
    destination_store: "Store 1",
    payment_method: "Cash",
    funding_source: "Petty cash",
    status: "Draft",
    subtotal: 1250,
    payload: { id, lines: [{ item: "Onion", qty: 10 }] },
  });
  const put = (app: App, token: string, name: string, rows: unknown[]) =>
    app.inject({ method: "PUT", url: `/catalog/${name}`, headers: auth(token), payload: { rows } });

  test("purchases are saved and listed; document numbers are unique per restaurant", async () => {
    await withApp(async (app) => {
      const token = await managerToken(app);
      assert.equal(
        (await put(app, token, "daily-purchases", [purchase("dp-1", "DP-0001")])).statusCode,
        200,
      );

      const dup = await put(app, token, "daily-purchases", [purchase("dp-2", "DP-0001")]);
      assert.equal(dup.statusCode, 409);
      assert.equal(dup.json().error, "duplicate");

      const bToken = await accessTokenFor(app, "boss@b.example", "b-pass-1");
      assert.equal(
        (await put(app, bToken, "daily-purchases", [purchase("dp-1", "DP-0001")])).statusCode,
        200,
      );

      const list = await app.inject({
        method: "GET",
        url: "/catalog/daily-purchases",
        headers: auth(token),
      });
      const rows = list.json().rows;
      assert.equal(rows.length, 1);
      assert.deepEqual(rows[0].payload.lines, [{ item: "Onion", qty: 10 }]);
    });
  });

  test("petty cash: one active fund per purchaser and store; ledger needs a real fund", async () => {
    await withApp(async (app) => {
      const token = await managerToken(app);
      const fund = (id: string) => ({
        id,
        destination_store: "Store 1",
        purchaser: "Almaz",
        started_on: "2026-11-01",
        balance: 5000,
        payload: {},
        created_by: "Manager",
      });
      assert.equal((await put(app, token, "petty-cash-funds", [fund("pcf-1")])).statusCode, 200);
      const second = await put(app, token, "petty-cash-funds", [fund("pcf-2")]);
      assert.equal(second.statusCode, 409);

      const entry = (id: string, fundId: string) => ({
        id,
        fund_id: fundId,
        entry_type: "top_up",
        amount: 1000,
        balance_after: 6000,
        entry_date: "2026-11-02",
        payload: {},
        created_by: "Manager",
      });
      assert.equal(
        (await put(app, token, "petty-cash-ledger", [entry("pcl-1", "pcf-1")])).statusCode,
        200,
      );
      const orphan = await put(app, token, "petty-cash-ledger", [entry("pcl-2", "pcf-missing")]);
      assert.equal(orphan.statusCode, 409);
      assert.equal(orphan.json().error, "unknown_reference");
    });
  });

  test("purchase settings use the shared id", async () => {
    await withApp(async (app) => {
      const token = await managerToken(app);
      const res = await put(app, token, "daily-purchase-settings", [
        { require_approval: false, approver_roles: ["Branch Manager"] },
      ]);
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json().saved, ["daily-purchase-settings"]);
    });
  });
});
