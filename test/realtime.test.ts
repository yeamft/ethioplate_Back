import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { AddressInfo } from "node:net";
import { io as connect, type Socket } from "socket.io-client";
import {
  accessTokenFor,
  buildTestApp,
  createStaff,
  createTenant,
  startTestDb,
  type TestDb,
} from "./helpers.js";

type App = Awaited<ReturnType<typeof buildTestApp>>;
type Change = {
  table: string;
  event: string;
  row?: Record<string, unknown>;
  key?: string;
  moduleKey?: string;
};

let testDb: TestDb;
let app: App;
let url: string;
let tokenA: string;
let tokenA2: string;
let tokenB: string;
const sockets: Socket[] = [];

before(async () => {
  testDb = await startTestDb({ multiRestaurant: true });
  await createStaff(testDb.sql, {
    email: "waiter@a.example",
    password: "wait-pass",
    name: "Waiter",
  });
  const tenantB = await createTenant(testDb.sql, "tenant-b");
  await createStaff(testDb.sql, {
    email: "boss@b.example",
    password: "b-pass",
    name: "B Boss",
    role: "Administrator",
    tenantId: tenantB,
  });
  app = await buildTestApp(testDb);
  await app.listen({ host: "127.0.0.1", port: 0 });
  url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  tokenA = await accessTokenFor(app, "manager@example.com", "manager123");
  tokenA2 = await accessTokenFor(app, "waiter@a.example", "wait-pass");
  tokenB = await accessTokenFor(app, "boss@b.example", "b-pass");
});

after(async () => {
  for (const s of sockets) s.disconnect();
  await app?.close();
  await testDb?.stop();
});

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

/** Connected client that records every db:change and orders:event it receives. */
async function client(token: string | undefined, target = url) {
  const socket = connect(target, {
    auth: token ? { token } : {},
    transports: ["websocket"],
    reconnection: false,
  });
  sockets.push(socket);
  const changes: Change[] = [];
  const opsEvents: Record<string, unknown>[] = [];
  socket.on("db:change", (c: Change) => changes.push(c));
  socket.on("orders:event", (e: Record<string, unknown>) => opsEvents.push(e));
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", () => resolve());
    socket.once("connect_error", (err) => reject(err));
  });
  return { socket, changes, opsEvents };
}

/** Waits until `predicate` holds (events arrive asynchronously after the HTTP response). */
async function until(predicate: () => boolean, ms = 2000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > ms) throw new Error("timed out waiting for realtime event");
    await new Promise((r) => setTimeout(r, 20));
  }
}
const settle = () => new Promise((r) => setTimeout(r, 250));

const order = (id: string) => ({
  id,
  order_no: `#${id}`,
  source: "Dine-in",
  ref: "T1",
  area: "Main",
  table_number: "1",
  items: [{ id: "l1", name: "Tibs", qty: 1 }],
  total: 450,
});

describe("connecting", () => {
  test("requires a valid access token", async () => {
    await assert.rejects(client(undefined), /unauthorized/);
    await assert.rejects(client("not-a-jwt"), /unauthorized/);
  });
});

describe("row changes", () => {
  test("an order write reaches its own restaurant only, with the full row", async () => {
    const a = await client(tokenA2);
    const b = await client(tokenB);

    const res = await app.inject({
      method: "PUT",
      url: "/orders",
      headers: auth(tokenA),
      payload: { rows: [order("o-live-1")] },
    });
    assert.equal(res.statusCode, 200);

    await until(() => a.changes.some((c) => c.row?.id === "o-live-1"));
    const change = a.changes.find((c) => c.row?.id === "o-live-1")!;
    assert.equal(change.table, "orders");
    assert.equal(change.event, "UPDATE");
    assert.deepEqual(change.row!.items, [{ id: "l1", name: "Tibs", qty: 1 }]);

    await settle();
    assert.equal(b.changes.length, 0, "other restaurant hears nothing");
  });

  test("hard deletes are pushed as DELETE with the key", async () => {
    const a = await client(tokenA2);
    await app.inject({
      method: "DELETE",
      url: "/orders/o-live-1",
      headers: auth(tokenA),
    });
    await until(() => a.changes.some((c) => c.event === "DELETE"));
    assert.deepEqual(
      a.changes.find((c) => c.event === "DELETE"),
      { table: "orders", event: "DELETE", key: "o-live-1" },
    );
  });

  test("catalog replace pushes saved and deactivated rows", async () => {
    const a = await client(tokenA2);
    await app.inject({
      method: "PUT",
      url: "/catalog/menu-categories",
      headers: auth(tokenA),
      payload: { rows: [{ name: "Live Mains", position: 0 }], replace: true },
    });
    await until(() =>
      a.changes.some((c) => c.table === "menu_categories" && c.row?.active === false),
    );
    const live = a.changes.find((c) => c.row?.name === "Live Mains");
    assert.equal(live?.row?.active, true);
  });

  test("other catalogs (e.g. suppliers) announce the table so clients refetch it", async () => {
    const a = await client(tokenA2);
    const b = await client(tokenB);
    await app.inject({
      method: "PUT",
      url: "/catalog/suppliers",
      headers: auth(tokenA),
      payload: { rows: [{ id: "sup-live", name: "Supplier" }] },
    });
    await until(() => a.changes.length > 0);
    assert.deepEqual(a.changes, [{ table: "suppliers", event: "INVALIDATE" }]);
    await settle();
    assert.equal(b.changes.length, 0, "other restaurant hears nothing");
  });

  test("a QR guest order reaches staff at once, without the guest's token hash", async () => {
    await app.inject({
      method: "PUT",
      url: "/catalog/dining-tables",
      headers: auth(tokenA),
      payload: { rows: [{ id: "qr-t1", label: "QR1", area: "Main", seats: 2 }] },
    });
    const a = await client(tokenA2);
    const guestOrder = {
      row: {
        id: "g-live",
        table_number: "QR1",
        area: "Main",
        items: [{ id: "d", qty: 1 }],
        total: 90,
      },
    };
    const created = await app.inject({
      method: "POST",
      url: "/public/default/guest-orders",
      payload: guestOrder,
    });
    assert.equal(created.statusCode, 201);
    await until(() => a.changes.some((c) => c.row?.id === "g-live"));
    const change = a.changes.find((c) => c.row?.id === "g-live")!;
    assert.equal(change.table, "guest_order_requests");
    assert.equal(Number(change.row!.total), 90);
    assert.equal("guest_token_hash" in change.row!, false);

    // The guest edits their order: staff see the update too.
    a.changes.length = 0;
    const edited = await app.inject({
      method: "POST",
      url: "/public/default/guest-orders",
      headers: { "x-guest-token": created.json().guestToken },
      payload: { row: { ...guestOrder.row, total: 180 } },
    });
    assert.equal(edited.statusCode, 200);
    await until(() => a.changes.some((c) => c.row?.id === "g-live"));
    assert.equal(Number(a.changes.find((c) => c.row?.id === "g-live")!.row!.total), 180);
  });

  test("module record syncs announce the module key", async () => {
    const a = await client(tokenA2);
    await app.inject({
      method: "PUT",
      url: "/modules/stock-items/records",
      headers: auth(tokenA),
      payload: { records: [{ id: "sku-live" }] },
    });
    await until(() => a.changes.length > 0);
    assert.deepEqual(a.changes[0], {
      table: "module_records",
      event: "UPDATE",
      moduleKey: "stock-items",
    });
  });

  test("print jobs are pushed when queued", async () => {
    const a = await client(tokenA2);
    const res = await app.inject({
      method: "POST",
      url: "/print/jobs",
      headers: auth(tokenA),
      payload: { jobType: "TEST", payload: { text: "hi" }, idempotencyKey: "live-test-1" },
    });
    await until(() => a.changes.some((c) => c.table === "print_jobs"));
    assert.equal(a.changes.find((c) => c.table === "print_jobs")!.row!.id, res.json().job.id);
  });
});

describe("ops bus (orders:event)", () => {
  test("relays to the rest of the restaurant, stamped with the sender", async () => {
    const sender = await client(tokenA);
    const colleague = await client(tokenA2);
    const other = await client(tokenB);

    sender.socket.emit("orders:event", {
      type: "ticket:ready",
      message: "Order #12 is ready",
      orderNo: "#12",
      senderId: "spoofed",
    });
    await until(() => colleague.opsEvents.length > 0);
    assert.equal(colleague.opsEvents[0]!.message, "Order #12 is ready");
    assert.notEqual(colleague.opsEvents[0]!.senderId, "spoofed");

    await settle();
    assert.equal(sender.opsEvents.length, 0, "sender does not get its own event back");
    assert.equal(other.opsEvents.length, 0, "other restaurant hears nothing");
  });

  test("drops malformed or oversized events", async () => {
    const sender = await client(tokenA);
    const colleague = await client(tokenA2);
    sender.socket.emit("orders:event", { message: "no type" });
    sender.socket.emit("orders:event", "just a string");
    sender.socket.emit("orders:event", {
      type: "sync",
      message: "x",
      meta: { blob: "y".repeat(9000) },
    });
    await settle();
    assert.equal(colleague.opsEvents.length, 0);
  });
});

describe("token expiry", () => {
  test("a socket is dropped once its access token expires", async () => {
    const shortApp = await buildTestApp(testDb, {
      env: { ACCESS_TOKEN_TTL_SECONDS: 1 },
      realtimeExpirySweepMs: 100,
    });
    await shortApp.listen({ host: "127.0.0.1", port: 0 });
    try {
      const shortUrl = `http://127.0.0.1:${(shortApp.server.address() as AddressInfo).port}`;
      const token = await accessTokenFor(shortApp, "waiter@a.example", "wait-pass");
      const { socket } = await client(token, shortUrl);
      const reason = await new Promise<string>((resolve) => socket.once("disconnect", resolve));
      assert.equal(reason, "io server disconnect");
    } finally {
      await shortApp.close();
    }
  });
});

describe("staying connected", () => {
  test("auth:refresh with a new token keeps the socket past the old token's expiry", async () => {
    const shortApp = await buildTestApp(testDb, {
      env: { ACCESS_TOKEN_TTL_SECONDS: 2 },
      realtimeExpirySweepMs: 100,
    });
    await shortApp.listen({ host: "127.0.0.1", port: 0 });
    try {
      const shortUrl = `http://127.0.0.1:${(shortApp.server.address() as AddressInfo).port}`;
      const first = await accessTokenFor(shortApp, "waiter@a.example", "wait-pass");
      const { socket } = await client(first, shortUrl);
      let dropped = false;
      socket.on("disconnect", () => (dropped = true));

      // Hand over a fresh token every second, as the client does before expiry.
      for (let i = 0; i < 3; i += 1) {
        await new Promise((r) => setTimeout(r, 1000));
        const next = await accessTokenFor(shortApp, "waiter@a.example", "wait-pass");
        const reply = await socket.timeout(2000).emitWithAck("auth:refresh", next);
        assert.deepEqual(reply, { ok: true });
      }
      assert.equal(dropped, false, "still connected after 3 s with 2 s tokens");
    } finally {
      await shortApp.close();
    }
  });

  test("auth:refresh refuses another user's token or garbage", async () => {
    const { socket } = await client(tokenA2);
    assert.deepEqual(await socket.timeout(2000).emitWithAck("auth:refresh", tokenA), { ok: false });
    assert.deepEqual(await socket.timeout(2000).emitWithAck("auth:refresh", "nope"), { ok: false });
    assert.equal(socket.connected, true);
  });

  test("removed staff are disconnected and cannot reconnect with their old token", async () => {
    await createStaff(testDb.sql, {
      email: "leaver@a.example",
      password: "leave-pass",
      name: "Leaver",
    });
    const leaverToken = await accessTokenFor(app, "leaver@a.example", "leave-pass");
    const me = await app.inject({ method: "GET", url: "/auth/me", headers: auth(leaverToken) });
    const { socket } = await client(leaverToken);
    const gone = new Promise<string>((resolve) => socket.once("disconnect", resolve));

    const removed = await app.inject({
      method: "DELETE",
      url: `/staff/${me.json().id}`,
      headers: auth(tokenA),
    });
    assert.equal(removed.statusCode, 204);
    assert.equal(await gone, "io server disconnect");
    await assert.rejects(client(leaverToken), /unauthorized/);
  });
});
