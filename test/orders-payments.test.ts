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

type App = Awaited<ReturnType<typeof buildTestApp>>;

let testDb: TestDb;
let app: App;
let managerToken: string; // default tenant, Administrator (seeded)
let waiterToken: string; // default tenant, Waiter
let otherTenantToken: string; // second tenant, Administrator

before(async () => {
  testDb = await startTestDb();
  await createStaff(testDb.sql, {
    email: "waiter@example.com",
    password: "waiter-pass",
    name: "Waiter",
  });
  const otherTenant = await createTenant(testDb.sql, "other-restaurant");
  await createStaff(testDb.sql, {
    email: "boss@other.example",
    password: "other-pass",
    name: "Other Boss",
    role: "Administrator",
    tenantId: otherTenant,
  });

  // One app for the whole file: login rate limits are per IP, so log in once each.
  app = await buildTestApp(testDb);
  managerToken = await accessTokenFor(app, "manager@example.com", "manager123");
  waiterToken = await accessTokenFor(app, "waiter@example.com", "waiter-pass");
  otherTenantToken = await accessTokenFor(app, "boss@other.example", "other-pass");
});

after(async () => {
  await app?.close();
  await testDb?.stop();
});

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

/** Same shape the frontend's orderToRow produces (incl. a client updated_at the server ignores). */
function orderRow(id: string, overrides: Record<string, unknown> = {}) {
  return {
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
    items: [{ id: "line-1", name: "Tibs", qty: 2, price: 450 }],
    station_tickets: [],
    sent_at: "10:00",
    status: "NEW",
    payment_status: "Unpaid",
    opened_min: 0,
    total: 900,
    payment: null,
    waiter_transfers: [],
    bono_print_count: 0,
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

const putOrders = (token: string, rows: unknown[]) =>
  app.inject({ method: "PUT", url: "/orders", headers: auth(token), payload: { rows } });

const getLive = async (token: string) => {
  const res = await app.inject({ method: "GET", url: "/orders/live", headers: auth(token) });
  assert.equal(res.statusCode, 200);
  return res.json().rows as Record<string, unknown>[];
};

/** The touch trigger overwrites updated_at on UPDATE, so disable it to backdate rows. */
async function backdateOrder(id: string, createdAt: string, updatedAt = createdAt) {
  await testDb.sql.begin(async (tx) => {
    await tx`alter table public.orders disable trigger orders_touch_updated_at`;
    await tx`
      update public.orders
      set created_at = ${createdAt}::timestamptz, updated_at = ${updatedAt}::timestamptz
      where id = ${id}
    `;
    await tx`alter table public.orders enable trigger orders_touch_updated_at`;
  });
}

describe("orders", () => {
  test("require a signed-in user", async () => {
    assert.equal((await app.inject({ method: "GET", url: "/orders/live" })).statusCode, 401);
    const put = await app.inject({
      method: "PUT",
      url: "/orders",
      payload: { rows: [orderRow("o-anon")] },
    });
    assert.equal(put.statusCode, 401);
  });

  test("upsert stores rows for the caller's tenant and the live snapshot returns them", async () => {
    const res = await putOrders(waiterToken, [orderRow("o-1"), orderRow("o-2", { ref: "T2" })]);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { saved: ["o-1", "o-2"], rejected: [] });

    const live = await getLive(waiterToken);
    const o1 = live.find((r) => r.id === "o-1");
    assert.ok(o1);
    assert.equal(o1.tenant_id, DEFAULT_TENANT_ID);
    assert.deepEqual(o1.items, [{ id: "line-1", name: "Tibs", qty: 2, price: 450 }]);
    assert.equal(Number(o1.total), 900);
    assert.ok(o1.created_by, "created_by is set to the writer");
  });

  test("a partial update leaves omitted columns untouched", async () => {
    const res = await putOrders(waiterToken, [
      {
        id: "o-1",
        order_no: "#o-1",
        source: "Dine-in",
        ref: "T1",
        area: "Main",
        table_number: "1",
        status: "READY TO SERVE",
      },
    ]);
    assert.equal(res.statusCode, 200);
    const o1 = (await getLive(waiterToken)).find((r) => r.id === "o-1")!;
    assert.equal(o1.status, "READY TO SERVE");
    assert.deepEqual(o1.items, [{ id: "line-1", name: "Tibs", qty: 2, price: 450 }]);
    assert.equal(Number(o1.total), 900);
  });

  test("duplicate ids in one batch: the last row wins", async () => {
    const res = await putOrders(waiterToken, [
      orderRow("o-dup", { total: 100 }),
      orderRow("o-dup", { total: 200 }),
    ]);
    assert.equal(res.statusCode, 200);
    const row = (await getLive(waiterToken)).find((r) => r.id === "o-dup")!;
    assert.equal(Number(row.total), 200);
  });

  test("closed orders drop out of the live snapshot after the lookback window", async () => {
    await putOrders(waiterToken, [
      orderRow("o-closed-recent", { status: "CLOSED" }),
      orderRow("o-closed-old", { status: "CLOSED" }),
    ]);
    const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
    await backdateOrder("o-closed-old", old);

    const ids = (await getLive(waiterToken)).map((r) => r.id);
    assert.ok(ids.includes("o-closed-recent"));
    assert.ok(!ids.includes("o-closed-old"));
  });

  test("rejects invalid rows with 400", async () => {
    assert.equal(
      (await putOrders(waiterToken, [orderRow("o-bad", { status: "EATEN" })])).statusCode,
      400,
    );
    assert.equal((await putOrders(waiterToken, [{ id: "o-incomplete" }])).statusCode, 400);
    assert.equal((await putOrders(waiterToken, [])).statusCode, 400);
  });

  test("tenants cannot see or overwrite each other's orders", async () => {
    const otherLive = await getLive(otherTenantToken);
    assert.ok(!otherLive.some((r) => r.id === "o-1"));

    const hijack = await putOrders(otherTenantToken, [
      orderRow("o-1", { total: 1 }),
      orderRow("o-other-1"),
    ]);
    assert.equal(hijack.statusCode, 409);
    assert.deepEqual(hijack.json().saved, ["o-other-1"]);
    assert.deepEqual(hijack.json().rejected, ["o-1"]);

    const o1 = (await getLive(waiterToken)).find((r) => r.id === "o-1")!;
    assert.equal(Number(o1.total), 900, "default tenant's order is unchanged");
    assert.ok(!(await getLive(waiterToken)).some((r) => r.id === "o-other-1"));
  });

  test("paged history filters by status and by Ethiopia-time day range", async () => {
    // 22:30 UTC on Mar 10 is 01:30 on Mar 11 in Addis Ababa (UTC+3).
    await putOrders(managerToken, [orderRow("o-hist", { status: "CLOSED" })]);
    await backdateOrder("o-hist", "2026-03-10T22:30:00Z");

    const page = (query: string) =>
      app.inject({ method: "GET", url: `/orders?${query}`, headers: auth(managerToken) });

    // Range is padded by a day each side: 03-12 → [Mar 11 00:00, Mar 14 00:00) EAT.
    const hit = await page("from=2026-03-12&to=2026-03-12&status=CLOSED");
    assert.equal(hit.statusCode, 200);
    assert.deepEqual(
      hit.json().rows.map((r: { id: string }) => r.id),
      ["o-hist"],
    );
    assert.equal(hit.json().total, 1);

    const miss = await page("from=2026-03-13&to=2026-03-13");
    assert.equal(miss.json().total, 0);

    const wrongStatus = await page("from=2026-03-12&to=2026-03-12&status=NEW,CANCELLED");
    assert.equal(wrongStatus.json().total, 0);

    assert.equal((await page("from=2026-03-12")).statusCode, 400);
    assert.equal((await page("status=bad;drop")).statusCode, 400);

    // Legacy status names are accepted and match nothing.
    const legacy = await page("from=2026-03-12&to=2026-03-12&status=CLOSED,SERVED,PREPARING");
    assert.equal(legacy.statusCode, 200);
    assert.equal(legacy.json().total, 1);
  });

  test("pagination returns stable pages and page counts", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/orders?page=1&pageSize=2",
      headers: auth(waiterToken),
    });
    const body = res.json();
    assert.equal(body.rows.length, 2);
    assert.equal(body.pageCount, Math.ceil(body.total / 2));

    const page2 = await app.inject({
      method: "GET",
      url: "/orders?page=2&pageSize=2",
      headers: auth(waiterToken),
    });
    const ids1 = body.rows.map((r: { id: string }) => r.id);
    const ids2 = page2.json().rows.map((r: { id: string }) => r.id);
    assert.equal(ids1.filter((id: string) => ids2.includes(id)).length, 0, "pages do not overlap");
  });

  test("only managers can delete, and only within their tenant", async () => {
    await putOrders(waiterToken, [orderRow("o-del")]);
    const del = (token: string, id: string) =>
      app.inject({ method: "DELETE", url: `/orders/${id}`, headers: auth(token) });

    assert.equal((await del(waiterToken, "o-del")).statusCode, 403);
    assert.equal((await del(otherTenantToken, "o-del")).statusCode, 404);
    assert.equal((await del(managerToken, "o-del")).statusCode, 204);
    assert.equal((await del(managerToken, "o-del")).statusCode, 404);
  });
});

describe("payments", () => {
  const paymentRow = (id: string, orderId: string | null, overrides = {}) => ({
    id,
    order_id: orderId,
    ref: "T1",
    method: "Cash",
    amount: 900,
    table_ref: "1",
    cashier: "Cashier",
    time: "10:30",
    status: "Settled",
    amount_received: 1000,
    change_amount: 100,
    raw_payment: { id, method: "Cash" },
    ...overrides,
  });
  const putPayments = (token: string, rows: unknown[]) =>
    app.inject({ method: "PUT", url: "/payments", headers: auth(token), payload: { rows } });
  const getPayments = (token: string, query = "") =>
    app.inject({ method: "GET", url: `/payments${query}`, headers: auth(token) });

  test("records payments and lists them for the tenant", async () => {
    const res = await putPayments(waiterToken, [paymentRow("p-1", "o-1")]);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { saved: ["p-1"], rejected: [] });

    const list = await getPayments(waiterToken);
    assert.equal(list.statusCode, 200);
    const p1 = list.json().rows.find((r: { id: string }) => r.id === "p-1");
    assert.equal(Number(p1.amount), 900);
    assert.deepEqual(p1.raw_payment, { id: "p-1", method: "Cash" });

    assert.ok(
      !(await getPayments(otherTenantToken))
        .json()
        .rows.some((r: { id: string }) => r.id === "p-1"),
    );
  });

  test("a payment cannot point at another tenant's order", async () => {
    const res = await putPayments(otherTenantToken, [
      paymentRow("p-x", "o-1"),
      paymentRow("p-ok", null),
    ]);
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json().saved, ["p-ok"]);
    assert.deepEqual(res.json().rejected, ["p-x"]);
  });

  test("`until` caps the window for date-range reports", async () => {
    await putPayments(waiterToken, [paymentRow("p-range", null)]);
    await testDb.sql`
      update public.payments_ledger set created_at = '2026-02-15T10:00:00Z' where id = 'p-range'
    `;
    const ids = (q: string) =>
      getPayments(waiterToken, q).then((r) => r.json().rows.map((x: { id: string }) => x.id));
    const inFeb = await ids(
      `?since=${encodeURIComponent("2026-02-01T00:00:00+03:00")}&until=${encodeURIComponent("2026-02-28T23:59:59+03:00")}`,
    );
    assert.deepEqual(inFeb, ["p-range"]);
    const inJan = await ids(
      `?since=${encodeURIComponent("2026-01-01T00:00:00+03:00")}&until=${encodeURIComponent("2026-01-31T23:59:59+03:00")}`,
    );
    assert.deepEqual(inJan, []);
  });

  test("defaults to the last 7 days; `since` widens the window", async () => {
    await putPayments(waiterToken, [paymentRow("p-old", null)]);
    await testDb.sql`
      update public.payments_ledger set created_at = now() - interval '20 days' where id = 'p-old'
    `;
    const ids = (q = "") =>
      getPayments(waiterToken, q).then((r) => r.json().rows.map((x: { id: string }) => x.id));

    assert.ok(!(await ids()).includes("p-old"));
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    assert.ok((await ids(`?since=${encodeURIComponent(since)}`)).includes("p-old"));
    assert.equal((await getPayments(waiterToken, "?since=yesterday")).statusCode, 400);
  });
});
