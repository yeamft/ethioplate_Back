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
  testDb = await startTestDb({ multiRestaurant: true });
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
  test("cached order lookup requires authentication and bounds the request size", async () => {
    const anonymous = await app.inject({
      method: "POST", url: "/orders/lookup", payload: { ids: ["cached"] },
    });
    assert.equal(anonymous.statusCode, 401);
    for (const ids of [[], Array.from({ length: 201 }, (_, i) => String(i))]) {
      const response = await app.inject({
        method: "POST", url: "/orders/lookup", headers: auth(waiterToken), payload: { ids },
      });
      assert.equal(response.statusCode, 400);
    }
  });

  test("cached lookup distinguishes direct DB deletion from old history and isolates tenants", async () => {
    await putOrders(waiterToken, [
      orderRow("lookup-deleted"),
      orderRow("lookup-history", { status: "CLOSED", payment_status: "Paid" }),
    ]);
    await putOrders(otherTenantToken, [orderRow("lookup-other-tenant")]);
    await backdateOrder("lookup-history", "2020-01-01T10:00:00.000Z");
    await testDb.sql`delete from public.orders where id = 'lookup-deleted'`;
    const live = await getLive(waiterToken);
    assert.ok(!live.some((row) => row.id === "lookup-history"));
    const response = await app.inject({
      method: "POST",
      url: "/orders/lookup",
      headers: auth(waiterToken),
      payload: { ids: ["lookup-deleted", "lookup-history", "lookup-other-tenant"] },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json().rows.map((row: { id: string }) => row.id), ["lookup-history"]);
    // Leave the shared fixture as it was for the existing list/count tests.
    await testDb.sql`delete from public.orders where id in ('lookup-history', 'lookup-other-tenant')`;
  });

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
    const body = res.json();
    assert.deepEqual(body.saved, ["o-1", "o-2"]);
    assert.deepEqual(body.rejected, []);
    assert.deepEqual(body.conflicts, []);
    assert.deepEqual(body.versions, { "o-1": 1, "o-2": 1 }, "new orders start at version 1");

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
    assert.equal(res.statusCode, 200, res.body);
    const o1 = (await getLive(waiterToken)).find((r) => r.id === "o-1")!;
    assert.equal(o1.status, "READY TO SERVE");
    assert.deepEqual(o1.items, [{ id: "line-1", name: "Tibs", qty: 2, price: 450 }]);
    assert.equal(Number(o1.total), 900);
  });

  test("the stored total is the sum of the lines, whatever the device sends", async () => {
    // Real case: 2,500 + 100 of lines, but a stale device sent 2,900.
    const res = await putOrders(waiterToken, [
      orderRow("o-total", {
        items: [
          { lineId: "a", name: "half gazlayt", qty: 1, unitPrice: 2500 },
          { lineId: "b", name: "1 Liter Water", qty: 1, unitPrice: 100 },
        ],
        total: 2900,
      }),
    ]);
    assert.equal(res.statusCode, 200, res.body);
    const row = (await getLive(waiterToken)).find((r) => r.id === "o-total")!;
    assert.equal(Number(row.total), 2600);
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

  test("the server numbers new orders; concurrent waiters never share a number", async () => {
    // Two phones that both think the next number is ORD-1001.
    const [a, b] = await Promise.all([
      putOrders(waiterToken, [orderRow("num-a", { order_no: "ORD-1001" })]),
      putOrders(managerToken, [orderRow("num-b", { order_no: "ORD-1001" })]),
    ]);
    assert.equal(a.statusCode, 200, a.body);
    assert.equal(b.statusCode, 200, b.body);
    const noA = a.json().orderNos["num-a"];
    const noB = b.json().orderNos["num-b"];
    assert.match(noA, /^ORD-\d{4,}$/);
    assert.match(noB, /^ORD-\d{4,}$/);
    assert.notEqual(noA, noB);

    // Later saves keep the number, whatever the device sends.
    const again = await putOrders(waiterToken, [
      orderRow("num-a", { order_no: "ORD-9999", status: "READY TO SERVE" }),
    ]);
    assert.deepEqual(again.json().orderNos, {});
    const [stored] = await testDb.sql<{ order_no: string; status: string }[]>`
      select order_no, status from public.orders where id = 'num-a'
    `;
    assert.equal(stored!.order_no, noA);
    assert.equal(stored!.status, "READY TO SERVE");
  });

  test("each restaurant has its own order number sequence", async () => {
    const no = (res: { json: () => { orderNos: Record<string, string> } }, id: string) =>
      Number(res.json().orderNos[id]!.slice(4));
    const theirs1 = no(
      await putOrders(otherTenantToken, [orderRow("seq-theirs-1")]),
      "seq-theirs-1",
    );
    // Orders in this restaurant do not consume the other restaurant's numbers.
    await putOrders(managerToken, [orderRow("seq-mine-1"), orderRow("seq-mine-2")]);
    const theirs2 = no(
      await putOrders(otherTenantToken, [orderRow("seq-theirs-2")]),
      "seq-theirs-2",
    );
    assert.equal(theirs2, theirs1 + 1);
    assert.ok(theirs1 < 1010, "a new restaurant starts near 1001");
  });

  test("each update bumps the version; a stale version is returned as a conflict, not written", async () => {
    const created = await putOrders(waiterToken, [orderRow("v-1", { version: 0 })]);
    assert.equal(created.statusCode, 200, created.body);
    assert.equal(created.json().versions["v-1"], 1);

    // Waiter adds a line based on version 1.
    const waiter = await putOrders(waiterToken, [
      orderRow("v-1", {
        version: 1,
        items: [
          { name: "Tibs", qty: 2 },
          { name: "Shiro", qty: 1 },
        ],
        total: 1100,
      }),
    ]);
    assert.equal(waiter.statusCode, 200, waiter.body);
    assert.deepEqual(waiter.json().versions, { "v-1": 2 });

    // Cashier's discount was also based on version 1: refused, current row returned.
    const cashier = await putOrders(managerToken, [orderRow("v-1", { version: 1, total: 800 })]);
    assert.equal(cashier.statusCode, 200, cashier.body);
    const body = cashier.json();
    assert.deepEqual(body.saved, []);
    assert.equal(body.conflicts.length, 1);
    assert.equal(body.conflicts[0].id, "v-1");
    assert.equal(Number(body.conflicts[0].version), 2);
    assert.equal(body.conflicts[0].items.length, 2, "conflict carries the waiter's line");

    const [stored] = await testDb.sql<{ total: string; version: string }[]>`
      select total, version from public.orders where id = 'v-1'
    `;
    assert.equal(Number(stored!.total), 1100, "the waiter's change was not overwritten");
    assert.equal(Number(stored!.version), 2);

    // After merging, the cashier resends on version 2 and it is saved.
    const retry = await putOrders(managerToken, [orderRow("v-1", { version: 2, total: 1000 })]);
    assert.deepEqual(retry.json().versions, { "v-1": 3 });
  });

  test("a new order (version 0) whose id already exists is a conflict", async () => {
    await putOrders(waiterToken, [orderRow("v-new", { version: 0 })]);
    const again = await putOrders(managerToken, [orderRow("v-new", { version: 0, total: 1 })]);
    assert.deepEqual(again.json().saved, []);
    assert.equal(again.json().conflicts[0].id, "v-new");
    assert.deepEqual(again.json().orderNos, {}, "no second number is reserved");
  });

  test("concurrent saves of one order on the same version: exactly one wins", async () => {
    await putOrders(waiterToken, [orderRow("v-race", { version: 0 })]);
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        putOrders(i % 2 ? managerToken : waiterToken, [
          orderRow("v-race", { version: 1, total: 100 + i }),
        ]),
      ),
    );
    const winners = results.filter((r) => r.json().saved.includes("v-race"));
    const losers = results.filter((r) => r.json().conflicts.length === 1);
    assert.equal(winners.length, 1);
    assert.equal(losers.length, 7);
    const [stored] = await testDb.sql<{ version: string }[]>`
      select version from public.orders where id = 'v-race'
    `;
    assert.equal(Number(stored!.version), 2);
  });

  test("an edit to an order that was deleted is reported as gone, not recreated", async () => {
    await putOrders(waiterToken, [orderRow("v-gone", { version: 0 })]);
    await app.inject({ method: "DELETE", url: "/orders/v-gone", headers: auth(managerToken) });
    const stale = await putOrders(waiterToken, [orderRow("v-gone", { version: 1, total: 5 })]);
    assert.deepEqual(stale.json().gone, ["v-gone"]);
    assert.deepEqual(stale.json().saved, []);
    const rows = await testDb.sql`select id from public.orders where id = 'v-gone'`;
    assert.equal(rows.length, 0);
  });

  test("rows without a version are written unconditionally (imports, repair)", async () => {
    await putOrders(waiterToken, [orderRow("v-legacy")]);
    const res = await putOrders(managerToken, [orderRow("v-legacy", { total: 7 })]);
    assert.deepEqual(res.json().saved, ["v-legacy"]);
    assert.equal(res.json().versions["v-legacy"], 2);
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
