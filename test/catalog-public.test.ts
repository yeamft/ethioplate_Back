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
let tokenA: string;
let tokenB: string;

before(async () => {
  testDb = await startTestDb({ multiRestaurant: true });
  const tenantB = await createTenant(testDb.sql, "tenant-b");
  await createStaff(testDb.sql, {
    email: "boss@b.example",
    password: "b-pass",
    name: "B Boss",
    role: "Administrator",
    tenantId: tenantB,
  });
  app = await buildTestApp(testDb);
  tokenA = await accessTokenFor(app, "manager@example.com", "manager123");
  tokenB = await accessTokenFor(app, "boss@b.example", "b-pass");
});

after(async () => {
  await app?.close();
  await testDb?.stop();
});

const auth = (token: string) => ({ authorization: `Bearer ${token}` });
const put = (token: string, name: string, body: Record<string, unknown>) =>
  app.inject({ method: "PUT", url: `/catalog/${name}`, headers: auth(token), payload: body });
const deactivate = (token: string, name: string, keys: string[]) =>
  app.inject({
    method: "POST",
    url: `/catalog/${name}/deactivate`,
    headers: auth(token),
    payload: { keys },
  });
async function rows(token: string, name: string, query = "") {
  const res = await app.inject({
    method: "GET",
    url: `/catalog/${name}${query}`,
    headers: auth(token),
  });
  assert.equal(res.statusCode, 200, res.body);
  return res.json().rows as Record<string, unknown>[];
}
const keysOf = (list: Record<string, unknown>[], key = "id") => list.map((r) => r[key]);

const menuItem = (id: string, station = "Grill", overrides = {}) => ({
  id,
  name_en: `Dish ${id}`,
  category: "Mains",
  price: 450,
  cost: 200,
  station,
  ...overrides,
});

describe("catalog", () => {
  test("requires a signed-in user", async () => {
    assert.equal((await app.inject({ method: "GET", url: "/catalog/menu-items" })).statusCode, 401);
  });

  test("menu items need an existing station; then list and soft-delete", async () => {
    const missing = await put(tokenA, "menu-items", { rows: [menuItem("dish-1", "Grill")] });
    assert.equal(missing.statusCode, 409);
    assert.equal(missing.json().error, "unknown_reference");

    assert.equal((await put(tokenA, "stations", { rows: [{ name: "Grill" }] })).statusCode, 200);
    const ok = await put(tokenA, "menu-items", { rows: [menuItem("dish-1"), menuItem("dish-2")] });
    assert.equal(ok.statusCode, 200);
    assert.deepEqual(ok.json().saved.sort(), ["dish-1", "dish-2"]);

    assert.deepEqual((await deactivate(tokenA, "menu-items", ["dish-2"])).json(), {
      deactivated: 1,
    });
    const ids = keysOf(await rows(tokenA, "menu-items"));
    assert.ok(ids.includes("dish-1") && !ids.includes("dish-2"));
  });

  test("re-saving a deactivated row brings it back", async () => {
    await put(tokenA, "menu-items", { rows: [menuItem("dish-2")] });
    assert.ok(keysOf(await rows(tokenA, "menu-items")).includes("dish-2"));
  });

  test("replace makes the sent list the active categories, in order", async () => {
    const res = await put(tokenA, "menu-categories", {
      rows: [
        { name: "Mains", position: 0 },
        { name: "Drinks", position: 1 },
      ],
      replace: true,
    });
    assert.equal(res.statusCode, 200);
    assert.ok(res.json().deactivated > 0, "seeded categories not in the list are deactivated");
    assert.deepEqual(keysOf(await rows(tokenA, "menu-categories"), "name"), ["Mains", "Drinks"]);

    await put(tokenA, "menu-categories", {
      rows: [{ name: "Drinks", position: 0 }],
      replace: true,
    });
    assert.deepEqual(keysOf(await rows(tokenA, "menu-categories"), "name"), ["Drinks"]);
  });

  test("replace on the floor plan deactivates seats that were removed", async () => {
    const table = (id: string, label: string) => ({ id, label, area: "Main", seats: 4 });
    await put(tokenA, "dining-tables", {
      rows: [table("t1", "T1"), table("t2", "T2"), table("t3", "T3")],
      replace: true,
    });
    const res = await put(tokenA, "dining-tables", {
      rows: [table("t1", "T1"), table("t2", "T2")],
      replace: true,
    });
    assert.equal(res.json().deactivated, 1);
    assert.deepEqual(keysOf(await rows(tokenA, "dining-tables")).sort(), ["t1", "t2"]);
  });

  test("replace is refused where the client never sends the full list", async () => {
    const res = await put(tokenA, "suppliers", {
      rows: [{ id: "sup-1", name: "Supplier" }],
      replace: true,
    });
    assert.equal(res.statusCode, 400);
    assert.equal((await put(tokenA, "suppliers", { rows: [] })).statusCode, 400);
  });

  test("stock items are keyed by sku", async () => {
    await put(tokenA, "stock-items", { rows: [{ sku: "SKU-1", name: "Teff", on_hand: 50 }] });
    await put(tokenA, "stock-items", { rows: [{ sku: "SKU-1", name: "Teff", on_hand: 45 }] });
    const teff = (await rows(tokenA, "stock-items")).filter((r) => r.sku === "SKU-1");
    assert.equal(teff.length, 1);
    assert.equal(Number(teff[0]!.on_hand), 45);
  });

  test("invalid values are rejected with 400", async () => {
    const bad = await put(tokenA, "dining-tables", {
      rows: [{ id: "t9", label: "T9", area: "Main", status: "Dirty" }],
    });
    assert.equal(bad.statusCode, 400);
    const badStore = await put(tokenA, "suppliers", {
      rows: [{ id: "s9", name: "S", store: "Store 9" }],
    });
    assert.equal(badStore.statusCode, 400);
  });

  test("tenants have separate catalogs with the same keys", async () => {
    await put(tokenB, "stations", { rows: [{ name: "Grill" }] });
    await put(tokenB, "menu-items", { rows: [menuItem("dish-1", "Grill", { name_en: "B dish" })] });

    const a = (await rows(tokenA, "menu-items")).find((r) => r.id === "dish-1")!;
    const b = await rows(tokenB, "menu-items");
    assert.equal(a.name_en, "Dish dish-1");
    assert.deepEqual(keysOf(b), ["dish-1"]);
    assert.equal(b[0]!.name_en, "B dish");

    // B replacing its categories leaves A's alone.
    await put(tokenB, "menu-categories", { rows: [], replace: true });
    assert.deepEqual(keysOf(await rows(tokenA, "menu-categories"), "name"), ["Drinks"]);
  });

  test("dated collections accept an `until` bound", async () => {
    await put(tokenA, "expense-records", { rows: [{ id: "exp-feb", data: { amount: 10 } }] });
    await testDb.sql`
      update public.expense_records set created_at = '2026-02-10T09:00:00Z' where id = 'exp-feb'
    `;
    const q = (since: string, until: string) =>
      `?since=${encodeURIComponent(since)}&until=${encodeURIComponent(until)}`;
    assert.deepEqual(
      keysOf(
        await rows(tokenA, "expense-records", q("2026-02-01T00:00:00Z", "2026-02-28T00:00:00Z")),
      ),
      ["exp-feb"],
    );
    assert.deepEqual(
      keysOf(
        await rows(tokenA, "expense-records", q("2026-03-01T00:00:00Z", "2026-03-31T00:00:00Z")),
      ),
      [],
    );
  });

  test("dated collections list a recent window, widened with `since`", async () => {
    await put(tokenA, "sales-records", {
      rows: [
        { id: "sale-new", data: { total: 100 } },
        { id: "sale-old", data: { total: 50 } },
      ],
    });
    await testDb.sql`
      update public.sales_records set created_at = now() - interval '10 days' where id = 'sale-old'
    `;
    assert.deepEqual(keysOf(await rows(tokenA, "sales-records")), ["sale-new"]);
    const since = encodeURIComponent(new Date(Date.now() - 30 * 86_400_000).toISOString());
    assert.deepEqual(keysOf(await rows(tokenA, "sales-records", `?since=${since}`)), [
      "sale-new",
      "sale-old",
    ]);
  });
});

describe("public guest endpoints", () => {
  const order = (id: string, overrides = {}) => ({
    row: {
      id,
      table_number: "t1",
      area: "Main",
      items: [{ id: "dish-1", qty: 2 }],
      total: 900,
      ...overrides,
    },
  });
  const postOrder = (body: unknown, token?: string, tenant = "default") =>
    app.inject({
      method: "POST",
      url: `/public/${tenant}/guest-orders`,
      headers: token ? { "x-guest-token": token } : {},
      payload: body as Record<string, unknown>,
    });

  test("restaurant profile is public, per tenant", async () => {
    assert.equal(
      (await app.inject({ method: "GET", url: "/public/nope/profile" })).statusCode,
      404,
    );
    const logoUrl = "https://res.cloudinary.com/djwboszae/image/upload/v1782221636/TA_qrmf8d.png";
    const saved = await app.inject({
      method: "PUT",
      url: "/modules/settings/records",
      headers: auth(tokenA),
      payload: { records: [{ id: "restaurant_profile", name: "Habesha House", logoUrl }] },
    });
    assert.equal(saved.statusCode, 200, saved.body);
    const res = await app.inject({ method: "GET", url: "/public/default/profile" });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().profile.name, "Habesha House");
    assert.equal(res.json().profile.logoUrl, logoUrl);
    assert.equal(res.headers["cache-control"], "no-store");
    const b = await app.inject({ method: "GET", url: "/public/tenant-b/profile" });
    assert.equal(b.json().profile, null);

    for (const nextLogo of ["https://example.com/updated-logo.png", ""]) {
      const update = await app.inject({
        method: "PUT",
        url: "/modules/settings/records",
        headers: auth(tokenA),
        payload: { records: [{ id: "restaurant_profile", name: "Habesha House", logoUrl: nextLogo }] },
      });
      assert.equal(update.statusCode, 200, update.body);
      const loginProfile = await app.inject({ method: "GET", url: "/public/default/profile" });
      assert.equal(loginProfile.json().profile.logoUrl, nextLogo);
      const otherRestaurant = await app.inject({ method: "GET", url: "/public/tenant-b/profile" });
      assert.equal(otherRestaurant.json().profile, null);
    }
  });

  test("the guest menu shows what is on sale, without costs", async () => {
    const res = await app.inject({ method: "GET", url: "/public/default/menu?table=T1" });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    const dish = body.menuItems.find((m: { id: string }) => m.id === "dish-1");
    assert.ok(dish);
    assert.equal(dish.cost, undefined);
    assert.equal(body.table.label, "T1");
    assert.ok(body.stations.includes("Grill"));

    const noTable = await app.inject({ method: "GET", url: "/public/default/menu?table=Z99" });
    assert.equal(noTable.json().table, null);
  });

  test("guests can only order for a table on the floor plan", async () => {
    const res = await postOrder(order("g-0", { table_number: "Z99" }));
    assert.equal(res.statusCode, 422);
  });

  test("a guest creates an order and can update it with their token only", async () => {
    const created = await postOrder(order("g-1"));
    assert.equal(created.statusCode, 201);
    const { guestToken } = created.json();
    assert.ok(guestToken);

    const stranger = await postOrder(order("g-1", { total: 1 }));
    assert.equal(stranger.statusCode, 403);
    const wrongToken = await postOrder(order("g-1", { total: 1 }), "not-the-token");
    assert.equal(wrongToken.statusCode, 403);

    const mine = await postOrder(
      order("g-1", { status: "SENT_TO_WAITER", total: 1350 }),
      guestToken,
    );
    assert.equal(mine.statusCode, 200);
    assert.equal(mine.json().status, "SENT_TO_WAITER");

    const staffView = (await rows(tokenA, "guest-orders")).find((r) => r.id === "g-1")!;
    assert.equal(Number(staffView.total), 1350);
    assert.equal(staffView.guest_token_hash, undefined, "token hash never leaves the server");
  });

  test("a new row missing a required column is a 400, not a 500", async () => {
    // Postgres checks NOT NULL on the insert tuple before ON CONFLICT, so upserts
    // always need every required column; the frontend sends whole rows.
    const res = await put(tokenA, "reservations", {
      rows: [{ id: "r-x", name: "Guest", party: 2 }],
    });
    assert.equal(res.statusCode, 200);
    await testDb.sql`alter table public.reservations alter column phone drop default`;
    const missing = await put(tokenA, "reservations", { rows: [{ id: "r-y", name: "Guest" }] });
    assert.equal(missing.statusCode, 400);
    assert.equal(missing.json().error, "missing_value");
  });

  test("once staff take the order, the guest can no longer change it", async () => {
    const created = await postOrder(order("g-2"));
    const { guestToken } = created.json();
    const staff = await put(tokenA, "guest-orders", {
      rows: [{ id: "g-2", table_number: "t1", status: "IMPORTED" }],
    });
    assert.equal(staff.statusCode, 200);

    const late = await postOrder(order("g-2", { total: 5 }), guestToken);
    assert.equal(late.statusCode, 409);
  });

  test("guests cannot set staff statuses", async () => {
    const res = await postOrder(order("g-3", { status: "SENT_TO_CASHIER" }));
    assert.equal(res.statusCode, 400);
  });

  test("an order goes to the restaurant named in the URL", async () => {
    // tenant-b has no table t1, so the order is refused rather than landing in A.
    const res = await postOrder(order("g-4"), undefined, "tenant-b");
    assert.equal(res.statusCode, 422);
    assert.equal((await postOrder(order("g-5"), undefined, "nope")).statusCode, 404);
  });
});
