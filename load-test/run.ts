/**
 * Realtime load test: starts the real API (src/server.ts) against DATABASE_URL,
 * connects one socket per seeded staff member, and runs restaurants in parallel:
 * waiters open orders and add lines, kitchens mark them ready, cashiers bill and
 * close them with payments, managers read history and payments.
 *
 * Measures HTTP latency per route, socket handshake time, db:change push and
 * orders:event relay latency and delivery, version conflicts and merges, lost
 * updates, cross-restaurant leaks, and how a reconnect storm is absorbed.
 *
 *   npx tsx --env-file=.env load-test/run.ts
 *   LT_ACTIVE=20 LT_DURATION_S=60 LT_POOL_MAX=20 LT_SPEED=2 npx tsx --env-file=.env load-test/run.ts
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { io, type Socket } from "socket.io-client";
import {
  connect,
  LT_EMAIL_DOMAIN,
  LT_PASSWORD,
  LT_PREFIX,
  percentiles,
  signAccessToken,
  sleep,
} from "./common.js";

const env = (k: string, d: number) => (process.env[k] ? Number(process.env[k]) : d);
const ACTIVE = env("LT_ACTIVE", 1000); // restaurants taking part
const DURATION_S = env("LT_DURATION_S", 120);
const POOL_MAX = env("LT_POOL_MAX", 10);
const SPEED = env("LT_SPEED", 1); // >1 = everyone works faster
const PORT = env("LT_PORT", 4100);
const HOT_ORDERS = env("LT_HOT_ORDERS", 20);
const HOT_WRITERS = env("LT_HOT_WRITERS", 8);
const BASE = `http://127.0.0.1:${PORT}`;
const LABEL = process.env.LT_LABEL ?? `a${ACTIVE}-p${POOL_MAX}-s${SPEED}`;

const STATE_FILE = new URL("./.state.json", import.meta.url);
const RESULTS_DIR = new URL("./results/", import.meta.url);

// ---------------------------------------------------------------- metrics
const http = new Map<string, number[]>();
const httpErrors = new Map<string, number>();
const counters: Record<string, number> = {};
const inc = (k: string, n = 1) => (counters[k] = (counters[k] ?? 0) + n);
const writeStart = new Map<string, number>(); // `${orderId}:${version}` -> request start
const pushSeen = new Map<string, number[]>(); // `${orderId}:${version}` -> receive times
const relayLatency: number[] = [];
const handshake: number[] = [];
const reconnectHandshake: number[] = [];
let phase = "setup";

async function call<T = unknown>(
  route: string,
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<{ status: number; json: T }> {
  const t0 = performance.now();
  let status = 0;
  try {
    const res = await fetch(BASE + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    status = res.status;
    const json = (await res.json().catch(() => null)) as T;
    return { status, json };
  } catch (error) {
    status = (error as Error).name === "TimeoutError" ? 599 : 598;
    return { status, json: null as T };
  } finally {
    const key = `${phase} ${route}`;
    const list = http.get(key) ?? [];
    list.push(performance.now() - t0);
    http.set(key, list);
    if (status >= 400 || status === 0) {
      const ek = `${key} -> ${status}`;
      httpErrors.set(ek, (httpErrors.get(ek) ?? 0) + 1);
    }
  }
}

async function pool<T>(items: T[], size: number, fn: (item: T) => Promise<void>) {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (i < items.length) await fn(items[i++]!);
    }),
  );
}

// ---------------------------------------------------------------- setup
const sql = connect(3);
const [settings] = await sql<{ multi_restaurant_enabled: boolean }[]>`
  select multi_restaurant_enabled from public.platform_settings where id = true
`;
if (!existsSync(STATE_FILE)) {
  writeFileSync(
    STATE_FILE,
    JSON.stringify({ multiRestaurantEnabled: settings?.multi_restaurant_enabled ?? false }),
  );
}
if (!settings?.multi_restaurant_enabled) {
  // Non-default restaurants are only reachable in multi-restaurant mode.
  await sql`update public.platform_settings set multi_restaurant_enabled = true where id = true`;
  console.log("Multi-restaurant mode turned on for the test (cleanup.ts restores it)");
}

type Staff = { id: string; tid: string; slug: string; role: string; branch: string; email: string; name: string };
const staffRows = await sql<Staff[]>`
  select p.id, p.tenant_id as tid, t.slug, p.role, p.branch, p.email, p.name
  from public.profiles p join public.tenants t on t.id = p.tenant_id
  where t.slug like ${`${LT_PREFIX}%`} and p.active
  order by t.slug, p.role, p.name
`;
const tableRows = await sql<{ tid: string; id: string; area: string; server: string }[]>`
  select d.tenant_id as tid, d.id, d.area, d.server
  from public.dining_tables d join public.tenants t on t.id = d.tenant_id
  where t.slug like ${`${LT_PREFIX}%`}
`;
const menuRows = await sql<{ tid: string; id: string; name_en: string; price: string; station: string }[]>`
  select m.tenant_id as tid, m.id, m.name_en, m.price, m.station
  from public.menu_items m join public.tenants t on t.id = m.tenant_id
  where t.slug like ${`${LT_PREFIX}%`}
`;
const [pgss] = await sql<{ ok: boolean }[]>`
  select exists (select 1 from pg_extension where extname = 'pg_stat_statements') as ok
`;
type StmtSnap = Map<string, { calls: number; total: number; query: string }>;
async function statements(): Promise<StmtSnap> {
  if (!pgss?.ok) return new Map();
  const rows = await sql<{ queryid: string; calls: string; total: number; query: string }[]>`
    select queryid::text, calls::text, total_exec_time as total, left(query, 160) as query
    from extensions.pg_stat_statements where dbid = (select oid from pg_database where datname = current_database())
  `.catch(() => [] as never[]);
  return new Map(rows.map((r) => [r.queryid, { calls: Number(r.calls), total: r.total, query: r.query }]));
}
const stmtBefore = await statements();

const byTenant = new Map<string, Staff[]>();
for (const s of staffRows) byTenant.set(s.tid, [...(byTenant.get(s.tid) ?? []), s]);
const tenantIds = [...byTenant.keys()].slice(0, ACTIVE);
if (tenantIds.length === 0) throw new Error("No load-test restaurants. Run load-test/seed.ts first.");
const userTenant = new Map(staffRows.map((s) => [s.id, s.tid]));

// ---------------------------------------------------------------- server
mkdirSync(RESULTS_DIR, { recursive: true });
const serverLog: string[] = [];
const server = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
  env: {
    ...process.env,
    PORT: String(PORT),
    HOST: "127.0.0.1",
    NODE_ENV: "production",
    LOG_LEVEL: "warn",
    DATABASE_POOL_MAX: String(POOL_MAX),
    ...(process.env.LT_TX_POOLER === "1"
      ? { DATABASE_URL: process.env.DATABASE_URL!.replace(/:5432\//, ":6543/") }
      : {}),
  },
  stdio: ["ignore", "pipe", "pipe"],
});
server.stdout.on("data", (d: Buffer) => serverLog.push(...d.toString().split("\n").filter(Boolean)));
server.stderr.on("data", (d: Buffer) => serverLog.push(...d.toString().split("\n").filter(Boolean)));
for (let i = 0; ; i++) {
  if (i > 100) throw new Error(`API did not start:\n${serverLog.join("\n")}`);
  try {
    if ((await fetch(`${BASE}/health`)).ok) break;
  } catch {
    /* not up yet */
  }
  await sleep(200);
}
const resource: { t: number; rssMb: number; cpu: number; dbConns: number; phase: string }[] = [];
let lastCpu = 0;
let lastCpuAt = Date.now();
const sampler = setInterval(async () => {
  try {
    const { readFileSync } = await import("node:fs");
    const stat = readFileSync(`/proc/${server.pid}/stat`, "utf8").split(" ");
    const ticks = Number(stat[13]) + Number(stat[14]);
    const rssMb = (Number(stat[23]) * 4096) / 1048576;
    const now = Date.now();
    const cpu = ((ticks - lastCpu) / 100 / ((now - lastCpuAt) / 1000)) * 100;
    lastCpu = ticks;
    lastCpuAt = now;
    const [c] = await sql<{ n: number }[]>`select count(*)::int as n from pg_stat_activity where datname = current_database()`;
    resource.push({ t: now, rssMb: Math.round(rssMb), cpu: Math.round(cpu), dbConns: c?.n ?? 0, phase });
  } catch {
    /* sampling is best effort */
  }
}, 2000);
console.log(
  `API up (pid ${server.pid}, pool ${POOL_MAX}). ${tenantIds.length} restaurants, ` +
    `${tenantIds.reduce((n, t) => n + byTenant.get(t)!.length, 0)} devices, ${DURATION_S}s, speed ×${SPEED}`,
);

// ---------------------------------------------------------------- devices
type Device = Staff & { token: string; socket?: Socket; connectedAt?: number };
const devices: Device[] = tenantIds.flatMap((tid) =>
  byTenant.get(tid)!.map((s) => ({
    ...s,
    token: signAccessToken(
      { sub: s.id, tid: s.tid, role: s.role, branch: s.branch, email: s.email },
      DURATION_S + 900,
    ),
  })),
);
const tenantSockets = new Map<string, number>();

function openSocket(d: Device, into: number[]) {
  return new Promise<void>((resolve) => {
    const t0 = performance.now();
    const s = io(BASE, {
      path: "/socket.io",
      transports: ["websocket"],
      auth: { token: d.token },
      reconnection: false,
      timeout: 30_000,
    });
    d.socket = s;
    s.on("connect", () => {
      into.push(performance.now() - t0);
      tenantSockets.set(d.tid, (tenantSockets.get(d.tid) ?? 0) + 1);
      resolve();
    });
    s.on("connect_error", (e) => {
      inc(`socket connect_error: ${e.message}`);
      resolve();
    });
    s.on("disconnect", (reason) => {
      if (phase !== "reconnect-storm" && phase !== "teardown") inc(`socket dropped: ${reason}`);
      tenantSockets.set(d.tid, (tenantSockets.get(d.tid) ?? 1) - 1);
    });
    s.on("db:change", (msg: { table: string; event: string; row?: Record<string, unknown> }) => {
      inc("push received");
      const row = msg.row;
      if (row && "tenant_id" in row && row.tenant_id !== d.tid) inc("LEAK: db:change from another restaurant");
      if (msg.table === "orders" && row) {
        const key = `${row.id}:${row.version}`;
        const list = pushSeen.get(key) ?? [];
        list.push(performance.now());
        pushSeen.set(key, list);
      }
    });
    s.on("orders:event", (ev: { sentAt?: number; senderId?: string }) => {
      inc("relay received");
      if (ev.senderId && userTenant.get(ev.senderId) !== d.tid) inc("LEAK: orders:event from another restaurant");
      if (typeof ev.sentAt === "number") relayLatency.push(performance.now() - ev.sentAt);
    });
  });
}

phase = "connect-storm";
console.log(`Connecting ${devices.length} sockets…`);
const connectStart = Date.now();
await pool(devices, 100, (d) => openSocket(d, handshake));
console.log(`  connected in ${((Date.now() - connectStart) / 1000).toFixed(1)}s`);

phase = "initial-load";
console.log("Every device loads the floor (GET /orders/live)…");
const loadStart = Date.now();
await pool(devices, 300, async (d) => {
  await call("GET /orders/live", "GET", "/orders/live?closedSinceDays=1", d.token);
});
console.log(`  done in ${((Date.now() - loadStart) / 1000).toFixed(1)}s`);

// ---------------------------------------------------------------- simulation
type Line = { lineId: string; menuItemId: string; name: string; qty: number; unitPrice: number; station: string; done: boolean; addedAt: string };
type Order = {
  id: string;
  tid: string;
  table: string;
  version: number;
  row: Record<string, unknown> & { items: Line[]; status: string };
  expectedLines: Set<string>;
  busy: boolean;
};

const openOrders = new Map<string, Order[]>(); // tid -> orders
const allRunOrders: Order[] = [];
const freeTables = new Map<string, { id: string; area: string; server: string }[]>();
for (const t of tableRows) if (tenantIds.includes(t.tid)) freeTables.set(t.tid, [...(freeTables.get(t.tid) ?? []), t]);
const menuByTenant = new Map<string, typeof menuRows>();
for (const m of menuRows) menuByTenant.set(m.tid, [...(menuByTenant.get(m.tid) ?? []), m]);

const pick = <T>(list: T[]) => list[Math.floor(Math.random() * list.length)]!;
const jitter = (ms: number) => (ms / SPEED) * (0.5 + Math.random());

function newLines(tid: string, n: number): Line[] {
  const menu = menuByTenant.get(tid)!;
  return Array.from({ length: n }, () => {
    const m = pick(menu);
    return {
      lineId: randomUUID(),
      menuItemId: m.id,
      name: m.name_en,
      qty: 1 + Math.floor(Math.random() * 3),
      unitPrice: Number(m.price),
      station: m.station,
      done: false,
      addedAt: new Date().toISOString(),
    };
  });
}
const totalOf = (items: Line[]) => items.reduce((s, l) => s + l.qty * l.unitPrice, 0);

/**
 * Saves an order like a device: send the row with the version it was based on;
 * on conflict, re-apply this device's change to the current row and retry.
 */
async function save(d: Device, order: Order, change: (row: Order["row"]) => void, route: string) {
  let base = order.row;
  let version = order.version;
  for (let attempt = 0; attempt < 6; attempt++) {
    const row = structuredClone(base);
    change(row);
    row.total = totalOf(row.items);
    const t0 = performance.now();
    const res = await call<{
      saved: string[];
      versions: Record<string, number>;
      conflicts: Order["row"][];
      gone: string[];
    }>(route, "PUT", "/orders", d.token, { rows: [{ ...row, version }] });
    if (res.status !== 200 || !res.json) {
      inc(`save failed (${res.status})`);
      return false;
    }
    if (res.json.saved.includes(order.id)) {
      const v = res.json.versions[order.id]!;
      writeStart.set(`${order.id}:${v}`, t0);
      order.version = v;
      order.row = row;
      inc("orders saved");
      return true;
    }
    const current = res.json.conflicts.find((c) => c.id === order.id);
    if (!current) {
      inc("save gone/rejected");
      return false;
    }
    inc("version conflicts (merged + retried)");
    base = { ...current, items: (current.items ?? []) as Line[] } as Order["row"];
    version = Number(current.version);
  }
  inc("save gave up after 6 conflicts");
  return false;
}

async function waiterTick(d: Device) {
  const mine = (openOrders.get(d.tid) ?? []).filter((o) => o.row.waiter === d.name && !o.busy);
  const free = (freeTables.get(d.tid) ?? []).filter((t) => t.server === d.name);
  if (free.length > 0 && (mine.length === 0 || Math.random() < 0.5)) {
    const table = free[0]!;
    freeTables.set(d.tid, freeTables.get(d.tid)!.filter((t) => t !== table));
    const items = newLines(d.tid, 1 + Math.floor(Math.random() * 4));
    const order: Order = {
      id: `lt-run-${randomUUID()}`,
      tid: d.tid,
      table: table.id,
      version: 0,
      expectedLines: new Set(items.map((l) => l.lineId)),
      busy: true,
      row: {
        id: "",
        order_no: "",
        source: "Dine-in",
        ref: table.id,
        area: table.area,
        table_number: table.id,
        waiter: d.name,
        ordered_by_waiter: d.name,
        items: [],
        station_tickets: [],
        sent_at: new Date().toISOString(),
        status: "NEW",
        payment_status: "Unpaid",
        total: 0,
      },
    };
    order.row.id = order.id;
    const ok = await save(d, order, (row) => (row.items = items), "PUT /orders (create)");
    order.busy = false;
    if (ok) {
      allRunOrders.push(order);
      openOrders.set(d.tid, [...(openOrders.get(d.tid) ?? []), order]);
      d.socket?.emit("orders:event", { type: "order:new", message: `New order ${order.table}`, sentAt: performance.now() });
      inc("relay sent");
    } else {
      freeTables.get(d.tid)!.push(table);
    }
  } else if (mine.length > 0) {
    const order = pick(mine);
    if (order.row.status === "RECEIPT_GENERATED") return;
    const add = newLines(d.tid, 1 + Math.floor(Math.random() * 2));
    const ok = await save(d, order, (row) => {
      row.items = [...row.items, ...add];
      if (row.status === "READY TO SERVE") row.status = "PARTIALLY READY";
    }, "PUT /orders (add lines)");
    if (ok) for (const l of add) order.expectedLines.add(l.lineId);
  }
}

async function kitchenTick(d: Device) {
  const candidates = (openOrders.get(d.tid) ?? []).filter(
    (o) => !o.busy && (o.row.status === "NEW" || o.row.status === "PARTIALLY READY"),
  );
  if (candidates.length === 0) return;
  const order = pick(candidates);
  await save(d, order, (row) => {
    row.items = row.items.map((l) => ({ ...l, done: true }));
    row.status = "READY TO SERVE";
  }, "PUT /orders (kitchen ready)");
}

async function cashierTick(d: Device) {
  const list = openOrders.get(d.tid) ?? [];
  const toClose = list.find((o) => !o.busy && o.row.status === "RECEIPT_GENERATED");
  if (toClose) {
    toClose.busy = true;
    const ok = await save(d, toClose, (row) => {
      row.status = "CLOSED";
      row.payment_status = "Paid";
      row.closed_by_cashier = d.name;
      row.payment_received_at = new Date().toISOString();
    }, "PUT /orders (close)");
    if (ok) {
      const pay = await call("PUT /payments", "PUT", "/payments", d.token, {
        rows: [{
          id: `pay-${toClose.id}`,
          order_id: toClose.id,
          ref: toClose.id.slice(-8),
          method: pick(["Cash", "Telebirr", "CBE Birr", "Card"]),
          amount: toClose.row.total as number,
          table_ref: toClose.table,
          cashier: d.name,
          status: "Settled",
        }],
      });
      if (pay.status === 200) inc("payments saved");
      openOrders.set(d.tid, list.filter((o) => o !== toClose));
      freeTables.get(d.tid)!.push({ id: toClose.table, area: String(toClose.row.area), server: String(toClose.row.waiter) });
    }
    toClose.busy = false;
    return;
  }
  const ready = list.find((o) => !o.busy && o.row.status === "READY TO SERVE");
  if (ready) {
    await save(d, ready, (row) => {
      row.status = "RECEIPT_GENERATED";
      row.receipt_number = String(Date.now()).slice(-8);
      row.receipt_generated_by = d.name;
    }, "PUT /orders (bill)");
  }
}

const today = new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
const weekAgo = new Date(Date.now() - 7 * 86400_000 + 3 * 3600_000).toISOString().slice(0, 10);
async function managerTick(d: Device) {
  const r = Math.random();
  if (r < 0.4) await call("GET /orders (history page)", "GET", `/orders?page=${1 + Math.floor(Math.random() * 5)}&pageSize=50&from=${weekAgo}&to=${today}`, d.token);
  else if (r < 0.7) await call("GET /payments (7 days)", "GET", "/payments", d.token);
  else await call("GET /orders/live", "GET", "/orders/live?closedSinceDays=1", d.token);
}

const ROLE_LOOP: Record<string, { every: number; tick: (d: Device) => Promise<void> }> = {
  Waiter: { every: 20_000, tick: waiterTick },
  "Kitchen Staff": { every: 8_000, tick: kitchenTick },
  Bartender: { every: 30_000, tick: async (d) => void (await call("GET /orders/live", "GET", "/orders/live?closedSinceDays=1", d.token)) },
  Cashier: { every: 5_000, tick: cashierTick },
  "Branch Manager": { every: 10_000, tick: managerTick },
};

const steadySockets = new Map(tenantSockets);
const connectedCount = [...tenantSockets.values()].reduce((a, b) => a + b, 0);
console.log(`  ${connectedCount}/${devices.length} sockets connected`);
phase = "steady";
console.log(`Steady state for ${DURATION_S}s…`);
const stopAt = Date.now() + DURATION_S * 1000;
const progress = setInterval(() => {
  const saved = counters["orders saved"] ?? 0;
  const left = Math.max(0, Math.round((stopAt - Date.now()) / 1000));
  console.log(`  ${left}s left · saves ${saved} · conflicts ${counters["version conflicts (merged + retried)"] ?? 0} · pushes ${counters["push received"] ?? 0} · last cpu ${resource.at(-1)?.cpu ?? "?"}% rss ${resource.at(-1)?.rssMb ?? "?"}MB db conns ${resource.at(-1)?.dbConns ?? "?"}`);
}, 15_000);
await Promise.all(
  devices.map(async (d) => {
    const loop = ROLE_LOOP[d.role];
    if (!loop) return;
    await sleep(Math.random() * (loop.every / SPEED));
    while (Date.now() < stopAt) {
      await loop.tick(d);
      await sleep(jitter(loop.every));
    }
  }),
);
clearInterval(progress);

// ---------------------------------------------------------------- hot-order contention
phase = "hot-orders";
console.log(`Hot orders: ${HOT_WRITERS} devices append to the same order at once (${HOT_ORDERS} orders)…`);
const hot = tenantIds.slice(0, HOT_ORDERS).map((tid) => (openOrders.get(tid) ?? []).find((o) => o.row.status !== "RECEIPT_GENERATED")).filter(Boolean) as Order[];
await Promise.all(
  hot.map(async (order) => {
    const writers = devices.filter((d) => d.tid === order.tid && d.role !== "Bartender").slice(0, HOT_WRITERS);
    await Promise.all(
      writers.map(async (d) => {
        // Every writer starts from the same (soon stale) version.
        const local: Order = { ...order, row: structuredClone(order.row) };
        const add = newLines(d.tid, 1);
        const ok = await save(d, local, (row) => (row.items = [...row.items, ...add]), "PUT /orders (hot)");
        if (ok) for (const l of add) order.expectedLines.add(l.lineId);
      }),
    );
  }),
);

// ---------------------------------------------------------------- reconnect storm
phase = "reconnect-storm";
console.log("Reconnect storm: every socket drops and reconnects, then reloads the floor…");
for (const d of devices) d.socket?.disconnect();
await sleep(500);
const stormStart = Date.now();
await Promise.all(devices.map((d) => openSocket(d, reconnectHandshake)));
const stormConnected = Date.now() - stormStart;
await Promise.all(devices.map((d) => call("GET /orders/live", "GET", "/orders/live?closedSinceDays=1", d.token)));
const stormTotal = Date.now() - stormStart;
console.log(`  sockets back in ${(stormConnected / 1000).toFixed(1)}s, floor reloaded in ${(stormTotal / 1000).toFixed(1)}s`);

// ---------------------------------------------------------------- real logins
phase = "login";
const loginTimes: number[] = [];
const loginStatus: Record<string, number> = {};
for (const d of devices.slice(0, 14)) {
  const t0 = performance.now();
  const res = await fetch(`${BASE}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: d.email, password: LT_PASSWORD }),
  });
  loginTimes.push(performance.now() - t0);
  loginStatus[res.status] = (loginStatus[res.status] ?? 0) + 1;
}

// ---------------------------------------------------------------- verification
phase = "teardown";
await sleep(2000); // let the last pushes land
const ids = allRunOrders.map((o) => o.id);
const finalRows = ids.length
  ? await sql<{ id: string; items: Line[] }[]>`select id, items from public.orders where id = any(${ids})`
  : [];
const finalById = new Map(finalRows.map((r) => [r.id, new Set(r.items.map((l) => l.lineId))]));
let lostLines = 0;
let ordersWithLoss = 0;
for (const o of allRunOrders) {
  const have = finalById.get(o.id);
  if (!have) continue;
  let lost = 0;
  for (const l of o.expectedLines) if (!have.has(l)) lost++;
  if (lost) ordersWithLoss++;
  lostLines += lost;
}

// Push delivery and latency
const pushLatency: number[] = [];
let expectedPushes = 0;
let deliveredPushes = 0;
const tenantOfOrder = new Map(allRunOrders.map((o) => [o.id, o.tid]));
for (const [key, t0] of writeStart) {
  const tid = tenantOfOrder.get(key.slice(0, key.lastIndexOf(":")));
  expectedPushes += steadySockets.get(tid ?? "") ?? 0;
  const seen = pushSeen.get(key) ?? [];
  deliveredPushes += seen.length;
  for (const t of seen) pushLatency.push(t - t0);
}

for (const d of devices) d.socket?.disconnect();
clearInterval(sampler);
server.kill("SIGTERM");
const stmtAfter = await statements();
const topStatements = [...stmtAfter.entries()]
  .map(([id, a]) => {
    const b = stmtBefore.get(id);
    const calls = a.calls - (b?.calls ?? 0);
    const total = a.total - (b?.total ?? 0);
    return { calls, totalMs: Math.round(total), meanMs: calls ? +(total / calls).toFixed(2) : 0, query: a.query.replace(/\s+/g, " ") };
  })
  .filter((s) => s.calls > 0)
  .sort((x, y) => y.totalMs - x.totalMs)
  .slice(0, 15);
await sql.end();

const routeStats = Object.fromEntries([...http.entries()].map(([k, v]) => [k, percentiles(v)]));
const peak = (k: "cpu" | "rssMb" | "dbConns") => Math.max(0, ...resource.map((r) => r[k]));
const steady = resource.filter((r) => r.phase === "steady");
const result = {
  label: LABEL,
  at: new Date().toISOString(),
  config: { txPooler: process.env.LT_TX_POOLER === "1", restaurants: tenantIds.length, devices: devices.length, durationS: DURATION_S, poolMax: POOL_MAX, speed: SPEED },
  handshakeMs: percentiles(handshake),
  reconnectStorm: { handshakeMs: percentiles(reconnectHandshake), socketsBackMs: stormConnected, floorReloadedMs: stormTotal },
  http: routeStats,
  httpErrors: Object.fromEntries(httpErrors),
  throughput: {
    ordersSavedPerSec: +((counters["orders saved"] ?? 0) / DURATION_S).toFixed(1),
    requestsPerSec: +([...http.entries()].filter(([k]) => k.startsWith("steady")).reduce((n, [, v]) => n + v.length, 0) / DURATION_S).toFixed(1),
  },
  realtime: {
    pushLatencyMs: percentiles(pushLatency),
    pushDelivery: `${deliveredPushes}/${Math.round(expectedPushes)} (${((deliveredPushes / Math.max(1, expectedPushes)) * 100).toFixed(2)}%)`,
    relayLatencyMs: percentiles(relayLatency),
  },
  correctness: {
    runOrders: allRunOrders.length,
    lostLines,
    ordersWithLoss,
    leaks: Object.entries(counters).filter(([k]) => k.startsWith("LEAK")),
  },
  login: { status: loginStatus, latencyMs: percentiles(loginTimes) },
  counters,
  server: {
    peakCpuPct: peak("cpu"),
    avgSteadyCpuPct: steady.length ? Math.round(steady.reduce((s, r) => s + r.cpu, 0) / steady.length) : 0,
    peakRssMb: peak("rssMb"),
    peakDbConnections: peak("dbConns"),
    errorLogLines: serverLog.filter((l) => /"level":(50|60)/.test(l)).length,
    sampleErrors: serverLog.filter((l) => /"level":(50|60)/.test(l)).slice(0, 5).map((l) => l.slice(0, 400)),
  },
  topStatements,
};
const file = new URL(`./run-${LABEL}-${Date.now()}.json`, RESULTS_DIR);
writeFileSync(file, JSON.stringify(result, null, 2));
console.log(JSON.stringify({ ...result, topStatements: result.topStatements.slice(0, 8) }, null, 2));
console.log(`\nSaved ${file.pathname}`);
console.log(`Staff accounts are @${LT_EMAIL_DOMAIN}; remove everything with load-test/cleanup.ts`);
process.exit(0);
