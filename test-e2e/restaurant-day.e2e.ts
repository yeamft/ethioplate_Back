/**
 * End-to-end: the web app's own API client code (src/lib/backend/*) driving a
 * real API on a throwaway in-process Postgres, through one restaurant day.
 *
 *   npm run test:e2e        (from the repo root or server/)
 */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { buildTestApp, startTestDb, type TestDb } from "../test/helpers.js";

type App = Awaited<ReturnType<typeof buildTestApp>>;

let db: TestDb;
let app: App;
// Frontend modules, loaded after VITE_API_URL points at the test server.
let http: typeof import("../../client/src/lib/backend/http.ts");
let pos: typeof import("../../client/src/lib/backend/pos-backend.ts");
let staff: typeof import("../../client/src/lib/backend/auth.ts");
let realtime: typeof import("../../client/src/lib/backend/realtime.ts");
let print: typeof import("../../client/src/lib/print-jobs.ts");
let merge: typeof import("../../client/src/lib/order-merge.ts");

const today = new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10); // Addis date

before(async () => {
  db = await startTestDb();
  await db.sql`truncate public.menu_items, public.production_stations, public.menu_categories cascade`;
  app = await buildTestApp(db);
  await app.listen({ host: "127.0.0.1", port: 0 });
  process.env.VITE_API_URL = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const g = globalThis as Record<string, unknown>;
  g.window = globalThis;
  const store = new Map<string, string>();
  g.localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };
  http = await import("../../client/src/lib/backend/http.ts");
  pos = await import("../../client/src/lib/backend/pos-backend.ts");
  staff = await import("../../client/src/lib/backend/auth.ts");
  realtime = await import("../../client/src/lib/backend/realtime.ts");
  print = await import("../../client/src/lib/print-jobs.ts");
  merge = await import("../../client/src/lib/order-merge.ts");
});

after(async () => {
  await http?.signOut().catch(() => undefined);
  await app?.close();
  await db?.stop();
});

const until = async (check: () => boolean, ms = 3000) => {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
};

/** An order as the POS builds it, via the same mapper the app uses for rows. */
function newOrder(id: string, status: string, waiter: string) {
  return pos.mapBackendRealtimeChange("orders", "UPDATE", {
    id,
    order_no: `#${id.slice(-3)}`,
    source: "Dine-in",
    ref: "T1",
    area: "Main Hall",
    table_number: "T1",
    ordered_by_waiter: waiter,
    waiter,
    entered_by_cashier: "",
    items: [
      { id: "l1", menuItemId: "tibs", name: "Tibs", qty: 2, price: 450, station: "Kitchen" },
      { id: "l2", menuItemId: "beer", name: "Beer", qty: 2, price: 120, station: "Bar" },
    ],
    station_tickets: [],
    sent_at: "12:00",
    status,
    payment_status: "Unpaid",
    opened_min: 0,
    total: 1140,
    waiter_transfers: [],
    bono_print_count: 0,
    created_at: new Date().toISOString(),
  }).order!;
}

test("manager signs in and sets up the restaurant", async () => {
  const manager = await http.signInWithStaffPassword("manager123");
  assert.equal(manager.role, "Administrator");

  await pos.syncBackendStations(["Kitchen", "Bar"]);
  await pos.syncBackendMenuCategories(["Mains", "Drinks"]);
  await pos.syncBackendMenuItems([
    { id: "tibs", name_en: "Tibs", category: "Mains", price: 450, cost: 200, station: "Kitchen" },
    { id: "beer", name_en: "Beer", category: "Drinks", price: 120, cost: 60, station: "Bar" },
  ] as never);
  await pos.syncBackendTables([
    { id: "t1", label: "T1", seats: 4, area: "Main Hall", status: "Available" },
    { id: "t2", label: "T2", seats: 2, area: "Main Hall", status: "Available" },
  ] as never);

  const snap = await pos.loadBackendSnapshot();
  assert.deepEqual(snap!.stations, ["Kitchen", "Bar"]);
  assert.deepEqual(snap!.menuItems!.map((m) => m.id).sort(), ["beer", "tibs"]);
  assert.equal(snap!.tables!.length, 2);
});

test("manager creates a waiter and a cashier", async () => {
  await staff.createStaff({
    name: "Abebe",
    role: "Waiter",
    branch: "Bole",
    password: "waiter-111",
  } as never);
  await staff.createStaff({
    name: "Selam",
    role: "Cashier",
    branch: "Bole",
    password: "cashier-222",
  } as never);
  const names = (await staff.listStaff()).map((u) => u.name).sort();
  assert.deepEqual(names, ["Abebe", "Selam", "System Administrator"]);
});

test("a waiter places an order and it is pushed live", async () => {
  const waiter = await http.signInWithStaffPassword("waiter-111");
  assert.equal(waiter.role, "Waiter");

  const changes: string[] = [];
  const off = realtime.subscribeDbChanges((c) => {
    if (c.table === "orders" && c.row) changes.push(`${c.row.id}:${c.row.status}`);
  });
  await until(() => realtime.subscribeRealtimeStatus(() => undefined) !== undefined);
  await new Promise((r) => setTimeout(r, 300)); // socket handshake

  await pos.syncBackendOrders([newOrder("o-day-001", "NEW", "Abebe")]);
  await until(() => changes.includes("o-day-001:NEW"));

  // The kitchen marks it ready (same client path as the KDS).
  await pos.syncBackendOrders([newOrder("o-day-001", "READY TO SERVE", "Abebe")]);
  await until(() => changes.includes("o-day-001:READY TO SERVE"));
  off();

  // Waiters cannot delete orders or manage staff.
  await assert.rejects(
    pos.deleteBackendOrder("o-day-001"),
    (e: Error & { status?: number }) => e.status === 403,
  );
  await assert.rejects(
    staff.deactivateStaff("00000000-0000-4000-8000-000000000999"),
    (e: Error & { status?: number }) => e.status === 403,
  );
});

test("two devices edit one order at once: both edits are kept and pushed live", async () => {
  await http.signInWithStaffPassword("waiter-111");
  const seen: Record<string, unknown>[] = [];
  const off = realtime.subscribeDbChanges((c) => {
    if (c.table === "orders" && c.row?.id === "o-day-001") seen.push(c.row);
  });
  await new Promise((r) => setTimeout(r, 300)); // socket handshake

  const base = (await pos.loadBackendSnapshot({ only: ["orders"] }))!.orders!.find(
    (o) => o.id === "o-day-001",
  )!;
  assert.ok(base.version && base.version > 0, "orders carry their server version");
  const onBase = () => base.version;

  // Waiter's phone adds a line; the cashier's till sets the guest name. Both
  // started from the same copy.
  const waiterEdit = {
    ...base,
    items: [
      ...base.items,
      {
        lineId: "shiro-1",
        menuItemId: "shiro",
        name: "Shiro",
        qty: 1,
        unitPrice: 200,
        station: "Kitchen",
      },
    ],
    total: base.total + 200,
  } as typeof base;
  const cashierEdit = { ...base, customerName: "Hana" };

  const first = await pos.syncBackendOrders([waiterEdit], onBase);
  assert.deepEqual(first.saved, ["o-day-001"]);

  const second = await pos.syncBackendOrders([cashierEdit], onBase);
  assert.deepEqual(second.saved, [], "a stale edit is not written over the waiter's");
  assert.equal(second.conflicts.length, 1);

  // The till merges its edit onto the current copy and saves again.
  const current = second.conflicts[0]!;
  const merged = merge.mergeOrder3(base, cashierEdit, current);
  const third = await pos.syncBackendOrders([merged], () => current.version);
  assert.deepEqual(third.saved, ["o-day-001"]);

  const final = (await pos.loadBackendSnapshot({ only: ["orders"] }))!.orders!.find(
    (o) => o.id === "o-day-001",
  )!;
  assert.equal(final.customerName, "Hana");
  assert.ok(final.items.some((l) => l.lineId === "shiro-1"));
  assert.equal(final.total, base.total + 200);
  assert.equal(final.version, base.version! + 2);

  // Every other device got the final copy live.
  await until(() =>
    seen.some((row) => Number(row.version) === final.version && row.customer_name === "Hana"),
  );
  off();
});

test("the cashier takes payment, closes the order and prints the receipt", async () => {
  const cashier = await http.signInWithStaffPassword("cashier-222");
  assert.equal(cashier.role, "Cashier");

  const closed = newOrder("o-day-001", "CLOSED", "Abebe");
  closed.paymentStatus = "Paid";
  await pos.syncBackendOrders([closed]);
  await pos.syncBackendPayments([
    {
      id: "pay-day-001",
      orderId: "o-day-001",
      ref: "R-001",
      method: "Cash",
      amount: 1140,
      table: "Main Hall T1",
      cashier: "Selam",
      time: "13:05",
      status: "Settled",
      amountReceived: 1200,
      changeAmount: 60,
      // The cashier flow stamps the business day and receipt time.
      reportDate: today,
      paymentReceivedAt: new Date().toISOString(),
    } as never,
  ]);
  const receipt = await print.enqueueCustomerReceiptJob({
    orderId: "o-day-001",
    orderNo: "#001",
    text: "RECEIPT\nTibs x2 900\nBeer x2 240\nTOTAL 1140",
    printCount: 1,
    requestedBy: "Selam",
  });
  assert.ok(receipt.ok, receipt.ok ? "" : receipt.error);
  assert.equal(receipt.ok && receipt.job.status, "QUEUED");

  const live = (await pos.loadBackendSnapshot({ only: ["orders", "payments_ledger"] }))!;
  const order = live.orders!.find((o) => o.id === "o-day-001")!;
  assert.equal(order.status, "CLOSED");
  assert.equal(live.payments!.find((p) => p.id === "pay-day-001")!.amount, 1140);
});

test("the sale shows up in reports and order history", async () => {
  await http.signInWithStaffPassword("manager123");
  const report = await pos.fetchReportHistory(today, today);
  assert.equal(report.payments.find((p) => p.id === "pay-day-001")?.amount, 1140);
  assert.ok(report.orders.some((o) => o.id === "o-day-001"));

  const page = await pos.fetchOrdersPage({
    page: 1,
    pageSize: 50,
    statuses: ["CLOSED"],
    fromDate: today,
    toDate: today,
  });
  assert.deepEqual(
    page.rows.map((o) => o.id),
    ["o-day-001"],
  );
});

test("a guest orders by QR while signed out; staff see it", async () => {
  await http.signOut();
  const menu = await pos.loadGuestOrderingSnapshot("t2");
  assert.equal(menu!.table?.label, "T2");
  assert.deepEqual(menu!.menuItems.map((m) => m.id).sort(), ["beer", "tibs"]);

  const request = {
    id: "g-day-1",
    tableNumber: "T2",
    area: "Main Hall",
    waiter: "",
    status: "QR_GENERATED",
    items: [{ menuItemId: "beer", qty: 1 }],
    total: 120,
    createdAt: "13:30",
  } as never;
  await pos.upsertBackendGuestOrder(request);
  await pos.upsertBackendGuestOrder({ ...(request as object), status: "SENT_TO_WAITER" } as never);

  await http.signInWithStaffPassword("waiter-111");
  const snap = await pos.loadBackendSnapshot({ only: ["guest_order_requests"] });
  assert.equal(snap!.guestOrderRequests!.find((g) => g.id === "g-day-1")?.status, "SENT_TO_WAITER");
});

test("after sign-out the API refuses requests and the session is gone", async () => {
  await http.signOut();
  assert.equal(await http.restoreSession(), null);
  await assert.rejects(
    pos.loadBackendSnapshot({ only: ["orders"] }).then((s) => {
      if (!s?.orders) throw new Error("401");
    }),
  );
});
