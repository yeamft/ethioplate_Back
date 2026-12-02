/**
 * Print load test: N waiters, each signed in with their own POS password,
 * send a kitchen ticket at the same moment. The real print agent
 * (client/scripts/pos-print-agent.mjs, network adapter) prints them to a
 * simulated ESC/POS network printer.
 *
 * Measures: waiter sign-in (POS password, all from one restaurant IP),
 * enqueue latency, time until each ticket is on paper, total drain time,
 * lost / duplicated / garbled tickets, and duplicate protection when every
 * waiter's request is sent twice (network retry).
 *
 *   npx tsx --env-file=.env load-test/print.ts
 *   LT_WAITERS=100 LT_TX_POOLER=1 LT_PRINTER_MS=150 npx tsx --env-file=.env load-test/print.ts
 *
 * Data lives in restaurant "lt-print" (staff @loadtest.invalid); remove it
 * with load-test/cleanup.ts.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { connect, LT_EMAIL_DOMAIN, percentiles, signAccessToken, sleep } from "./common.js";

const env = (k: string, d: number) => (process.env[k] ? Number(process.env[k]) : d);
const WAITERS = env("LT_WAITERS", 100);
const API_PORT = env("LT_PORT", 4200);
const POOL_MAX = env("LT_POOL_MAX", 10);
/** Simulated time the printer takes to print one ticket (ms). */
const PRINTER_MS = env("LT_PRINTER_MS", 0);
const DRAIN_TIMEOUT_S = env("LT_DRAIN_TIMEOUT_S", 600);
const SLUG = "lt-print";
const GATEWAY_CODE = "LT-PRINT-GW";
const GATEWAY_EMAIL = `${SLUG}-gateway@${LT_EMAIL_DOMAIN}`;
const GATEWAY_PASSWORD = "LoadTest-Gateway-2026";
const waiterPin = (n: number) => `Waiter-${String(n).padStart(3, "0")}-Pin`;
const BASE = `http://127.0.0.1:${API_PORT}`;
const SERVER_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const CLIENT_DIR = path.resolve(SERVER_DIR, "../client");
const STATE_FILE = new URL("./.state.json", import.meta.url);
const LABEL = process.env.LT_LABEL ?? `print-w${WAITERS}-p${POOL_MAX}${process.env.LT_TX_POOLER === "1" ? "-tx" : ""}`;

const results: Record<string, unknown> = { label: LABEL, at: new Date().toISOString() };
const children: ChildProcess[] = [];
const cleanupChildren = () => children.forEach((c) => c.kill("SIGTERM"));
process.on("exit", cleanupChildren);
process.on("SIGINT", () => process.exit(130));

// ------------------------------------------------------------------ setup
const sql = connect(2);
const [settings] = await sql<{ multi_restaurant_enabled: boolean }[]>`
  select multi_restaurant_enabled from public.platform_settings where id = true
`;
if (!existsSync(STATE_FILE)) {
  writeFileSync(STATE_FILE, JSON.stringify({ multiRestaurantEnabled: settings?.multi_restaurant_enabled ?? false }));
}
await sql`update public.platform_settings set multi_restaurant_enabled = true where id = true`;

const [tenant] = await sql<{ id: string }[]>`
  insert into public.tenants (slug, name, kind) values (${SLUG}, 'LoadTest Print Restaurant', 'restaurant')
  on conflict (slug) do update set updated_at = now() returning id
`;
const tid = tenant!.id;

const [{ n: haveStaff } = { n: 0 }] = await sql<{ n: number }[]>`
  select count(*)::int as n from public.profiles where tenant_id = ${tid}
`;
if (haveStaff < WAITERS + 1) {
  console.log(`Creating ${WAITERS} waiters with their own POS passwords + a gateway account…`);
  const staff = [
    { email: GATEWAY_EMAIL, name: "Print Gateway", role: "Cashier", pin: null as string | null },
    ...Array.from({ length: WAITERS }, (_, i) => ({
      email: `${SLUG}-waiter${String(i + 1).padStart(3, "0")}@${LT_EMAIL_DOMAIN}`,
      name: `Waiter ${i + 1}`,
      role: "Waiter",
      pin: waiterPin(i + 1),
    })),
  ];
  await sql.begin(async (tx) => {
    await tx`
      insert into auth.users
        (id, aud, role, email, encrypted_password, email_confirmed_at,
         raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
      select gen_random_uuid(), 'authenticated', 'authenticated', s.email,
             extensions.crypt(${GATEWAY_PASSWORD}, extensions.gen_salt('bf', 10)), now(),
             '{"provider":"email","providers":["email"]}'::jsonb,
             jsonb_build_object('name', s.name, 'role', s.role, 'branch', 'Bole'), now(), now()
      from jsonb_to_recordset(${tx.json(staff)}::jsonb) as s(email text, name text, role text)
      on conflict do nothing
    `;
    // POS passwords hashed like the Staff page does (bcrypt cost 10).
    await tx`
      update public.profiles p
      set tenant_id = ${tid},
          login_password_hash = case when s.pin is null then null
                                     else extensions.crypt(s.pin, extensions.gen_salt('bf', 10)) end
      from jsonb_to_recordset(${tx.json(staff)}::jsonb) as s(email text, pin text)
      where p.email = s.email
    `;
  });
}
const waiters = await sql<{ id: string; email: string; name: string; branch: string }[]>`
  select id, email, name, branch from public.profiles
  where tenant_id = ${tid} and role = 'Waiter' order by email limit ${WAITERS}
`;

// Fresh queue for each run, with the gateway and its printer in place.
await sql`delete from public.print_job_events where tenant_id = ${tid}`;
await sql`delete from public.print_jobs where tenant_id = ${tid}`;
await sql`
  insert into public.print_gateways (tenant_id, id, code, name, branch)
  values (${tid}, 'gw-lt-print-gw', ${GATEWAY_CODE}, 'Load test gateway', 'Main')
  on conflict (tenant_id, code) do nothing
`;
await sql`
  insert into public.printers (tenant_id, id, name, gateway_id, paper_width)
  values (${tid}, 'prt-lt-print-gw', 'Kitchen printer', 'gw-lt-print-gw', '80mm')
  on conflict (tenant_id, id) do nothing
`;

// ------------------------------------------------------------------ fake printer
type Printed = { ticket: string; at: number; bytes: number; ok: boolean };
const printed: Printed[] = [];
let printerBusyUntil = 0;
const printer = net.createServer((socket) => {
  const chunks: Buffer[] = [];
  socket.on("data", (c) => chunks.push(c));
  socket.on("end", () => {
    const buf = Buffer.concat(chunks);
    const text = buf.toString("latin1");
    const tickets = [...text.matchAll(/TICKET#([\w-]+)#END/g)].map((m) => m[1]!);
    // One physical printer: tickets come out one after another.
    const start = Math.max(Date.now(), printerBusyUntil);
    printerBusyUntil = start + PRINTER_MS;
    const at = printerBusyUntil;
    if (tickets.length === 0) printed.push({ ticket: "?", at, bytes: buf.length, ok: false });
    for (const ticket of tickets) printed.push({ ticket, at, bytes: buf.length, ok: true });
  });
  socket.on("error", () => {});
});
await new Promise<void>((r) => printer.listen(0, "127.0.0.1", r));
const printerPort = (printer.address() as net.AddressInfo).port;

// ------------------------------------------------------------------ API + agent
const apiLog: string[] = [];
const api = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
  cwd: SERVER_DIR,
  env: {
    ...process.env,
    PORT: String(API_PORT),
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
children.push(api);
api.stdout!.on("data", (d: Buffer) => apiLog.push(...d.toString().split("\n").filter(Boolean)));
api.stderr!.on("data", (d: Buffer) => apiLog.push(...d.toString().split("\n").filter(Boolean)));
for (let i = 0; ; i++) {
  if (i > 150) throw new Error(`API did not start:\n${apiLog.join("\n")}`);
  try {
    if ((await fetch(`${BASE}/health`)).ok) break;
  } catch {
    /* starting */
  }
  await sleep(200);
}

const agentLog: { at: number; line: string }[] = [];
let agentOnline = false;
const agentState = mkdtempSync(path.join(os.tmpdir(), "lt-print-agent-"));
const agent = spawn(process.execPath, ["scripts/pos-print-agent.mjs"], {
  cwd: CLIENT_DIR,
  env: {
    ...process.env,
    PRINT_API_URL: BASE,
    VITE_API_URL: BASE,
    PRINT_GATEWAY_EMAIL: GATEWAY_EMAIL,
    PRINT_GATEWAY_PASSWORD: GATEWAY_PASSWORD,
    PRINT_GATEWAY_CODE: GATEWAY_CODE,
    PRINT_ADAPTER: "network",
    POS_PRINTER_HOST: "127.0.0.1",
    POS_PRINTER_PORT: String(printerPort),
    POS_PRINT_AGENT_PORT: String(API_PORT + 1),
    PRINT_WORKER_ID: "lt-print-worker",
    APPDATA: agentState,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
children.push(agent);
const onAgent = (d: Buffer) => {
  for (const line of d.toString().split("\n").filter(Boolean)) {
    agentLog.push({ at: Date.now(), line });
    if (line.includes("[gateway] ONLINE")) agentOnline = true;
  }
};
agent.stdout!.on("data", onAgent);
agent.stderr!.on("data", onAgent);
for (let i = 0; !agentOnline; i++) {
  if (i > 300) throw new Error(`Agent did not come online:\n${agentLog.map((l) => l.line).join("\n")}`);
  await sleep(100);
}
await sleep(1500); // live push connects
console.log(`API :${API_PORT} (pool ${POOL_MAX}${process.env.LT_TX_POOLER === "1" ? ", transaction pooler" : ""}), agent online, printer :${printerPort} (${PRINTER_MS} ms/ticket)`);

// ------------------------------------------------------------------ 1. waiter sign-in
const SKIP_LOGIN = process.env.LT_SKIP_LOGIN === "1";
console.log(
  SKIP_LOGIN
    ? "\n1) Sign-in skipped (LT_SKIP_LOGIN=1): sessions issued directly"
    : `\n1) ${waiters.length} waiters sign in at once with their own POS password (one restaurant IP)…`,
);
const loginMs: number[] = [];
const loginStatus: Record<string, number> = {};
const tokens = new Map<string, string>();
if (!SKIP_LOGIN) await Promise.all(
  waiters.map(async (w, i) => {
    const t0 = performance.now();
    const res = await fetch(`${BASE}/auth/login/password`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tenant: SLUG, password: waiterPin(i + 1) }),
      signal: AbortSignal.timeout(120_000),
    }).catch(() => null);
    loginMs.push(performance.now() - t0);
    const status = String(res?.status ?? "network-error");
    loginStatus[status] = (loginStatus[status] ?? 0) + 1;
    if (res?.ok) {
      const body = (await res.json()) as { accessToken: string; user: { id: string } };
      if (body.user.id !== w.id) loginStatus["WRONG ACCOUNT"] = (loginStatus["WRONG ACCOUNT"] ?? 0) + 1;
      tokens.set(w.id, body.accessToken);
    }
  }),
);
results.login = SKIP_LOGIN ? "skipped" : { status: loginStatus, latencyMs: percentiles(loginMs) };
if (!SKIP_LOGIN) console.log("  ", results.login);
// Waiters the API refused still need a session for the print test.
let minted = 0;
for (const w of waiters) {
  if (!tokens.has(w.id)) {
    tokens.set(w.id, signAccessToken({ sub: w.id, tid, role: "Waiter", branch: w.branch, email: w.email }));
    minted++;
  }
}
if (minted && !SKIP_LOGIN) console.log(`   (${minted} refused waiters get a session issued directly so the print test can run)`);

// ------------------------------------------------------------------ helpers
type Sent = { ticket: string; waiter: string; t0: number; enqueuedAt?: number; status?: number; jobId?: string };
const ticketText = (ticket: string, waiter: string, n: number) =>
  [
    "        KITCHEN BONO",
    `Table T${String((n % 40) + 1).padStart(2, "0")}   Waiter: ${waiter}`,
    `Order ORD-${ticket}`,
    "--------------------------------",
    "2 x Special Tibs",
    "1 x Shiro Wat",
    "1 x Kitfo (lebleb)",
    "  note: less spicy",
    "--------------------------------",
    `TICKET#${ticket}#END`,
    "",
  ].join("\n");

async function send(w: (typeof waiters)[number], n: number, ticket: string, key: string): Promise<Sent> {
  const sent: Sent = { ticket, waiter: w.name, t0: performance.now() };
  const res = await fetch(`${BASE}/print/jobs`, {
    method: "POST",
    headers: { authorization: `Bearer ${tokens.get(w.id)}`, "content-type": "application/json" },
    body: JSON.stringify({
      jobType: "STATION_BONO",
      orderId: `lt-order-${ticket}`,
      requestedBy: w.name,
      idempotencyKey: key,
      gatewayCode: GATEWAY_CODE,
      payload: {
        text: ticketText(ticket, w.name, n),
        station: "Kitchen",
        orderNo: `ORD-${ticket}`,
        tableNumber: `T${(n % 40) + 1}`,
        meta: { ticketId: ticket },
      },
    }),
    signal: AbortSignal.timeout(60_000),
  }).catch(() => null);
  sent.enqueuedAt = performance.now();
  sent.status = res?.status ?? 0;
  if (res?.ok) sent.jobId = ((await res.json()) as { job: { id: string } }).job.id;
  return sent;
}

async function waitPrinted(expected: Set<string>, sinceIndex: number) {
  const deadline = Date.now() + DRAIN_TIMEOUT_S * 1000;
  while (Date.now() < deadline) {
    const got = new Set(printed.slice(sinceIndex).map((p) => p.ticket));
    if ([...expected].every((t) => got.has(t))) return true;
    await sleep(100);
  }
  return false;
}

function analyse(name: string, sent: Sent[], startedAt: number, sinceIndex: number, drained: boolean) {
  const mine = printed.slice(sinceIndex);
  const counts = new Map<string, number>();
  for (const p of mine) counts.set(p.ticket, (counts.get(p.ticket) ?? 0) + 1);
  const expected = new Set(sent.filter((s) => s.status === 200 || s.status === 201).map((s) => s.ticket));
  const firstAt = new Map<string, number>();
  for (const p of mine) if (!firstAt.has(p.ticket)) firstAt.set(p.ticket, p.at);
  // performance.now() → epoch ms for comparison with printer timestamps
  const offset = Date.now() - performance.now();
  const onPaper = sent
    .filter((s) => firstAt.has(s.ticket))
    .map((s) => firstAt.get(s.ticket)! - (s.t0 + offset));
  const lastAt = Math.max(0, ...mine.map((p) => p.at));
  const r = {
    sent: sent.length,
    accepted: expected.size,
    rejected: Object.fromEntries(
      Object.entries(
        sent.filter((s) => !(s.status === 200 || s.status === 201)).reduce<Record<string, number>>((m, s) => {
          m[String(s.status)] = (m[String(s.status)] ?? 0) + 1;
          return m;
        }, {}),
      ),
    ),
    enqueueMs: percentiles(sent.map((s) => (s.enqueuedAt ?? s.t0) - s.t0)),
    allQueuedAfterMs: Math.round(Math.max(...sent.map((s) => s.enqueuedAt ?? 0)) - startedAt),
    onPaperMs: percentiles(onPaper),
    lastTicketOnPaperAfterMs: lastAt ? Math.round(lastAt - (startedAt + offset)) : null,
    ticketsPerSecond: lastAt ? +((expected.size / ((lastAt - (startedAt + offset)) / 1000)).toFixed(2)) : 0,
    printedAll: drained,
    missing: [...expected].filter((t) => !counts.has(t)).length,
    duplicates: [...counts.values()].filter((c) => c > 1).length,
    garbled: mine.filter((p) => !p.ok).length,
  };
  results[name] = r;
  console.log(`   ${JSON.stringify(r)}`);
  return r;
}

// ------------------------------------------------------------------ 2. burst
console.log(`\n2) Every waiter sends a kitchen ticket at the same moment (${waiters.length} tickets)…`);
let sinceIndex = printed.length;
let startedAt = performance.now();
const burst = await Promise.all(waiters.map((w, i) => send(w, i, `B1-${i + 1}`, `bono:lt-order-B1-${i + 1}:k:1`)));
let drained = await waitPrinted(new Set(burst.filter((s) => s.jobId).map((s) => s.ticket)), sinceIndex);
analyse("burst", burst, startedAt, sinceIndex, drained);

// ------------------------------------------------------------------ 3. double send
console.log("\n3) Same again, but every request is sent twice (flaky Wi-Fi retry) — each ticket must print once…");
sinceIndex = printed.length;
startedAt = performance.now();
const doubled = (
  await Promise.all(
    waiters.flatMap((w, i) => [
      send(w, i, `B2-${i + 1}`, `bono:lt-order-B2-${i + 1}:k:1`),
      send(w, i, `B2-${i + 1}`, `bono:lt-order-B2-${i + 1}:k:1`),
    ]),
  )
);
drained = await waitPrinted(new Set(doubled.filter((s) => s.jobId).map((s) => s.ticket)), sinceIndex);
await sleep(3000); // anything printed twice would show up now
const dedup = new Map<string, Sent>();
for (const s of doubled) if (!dedup.has(s.ticket) || s.jobId) dedup.set(s.ticket, s);
analyse("doubleSend", [...dedup.values()], startedAt, sinceIndex, drained);
const sameJob = waiters.every((_, i) => {
  const pair = doubled.filter((s) => s.ticket === `B2-${i + 1}` && s.jobId);
  return pair.length < 2 || pair[0]!.jobId === pair[1]!.jobId;
});
(results.doubleSend as Record<string, unknown>).bothRequestsGotSameJob = sameJob;

// ------------------------------------------------------------------ 4. kitchen + bar
console.log(`\n4) Every waiter sends kitchen + bar tickets at once (${waiters.length * 2} tickets)…`);
sinceIndex = printed.length;
startedAt = performance.now();
const pairBurst = await Promise.all(
  waiters.flatMap((w, i) => [
    send(w, i, `B3-${i + 1}-K`, `bono:lt-order-B3-${i + 1}:k:1`),
    send(w, i, `B3-${i + 1}-B`, `bono:lt-order-B3-${i + 1}:b:1`),
  ]),
);
drained = await waitPrinted(new Set(pairBurst.filter((s) => s.jobId).map((s) => s.ticket)), sinceIndex);
analyse("kitchenAndBar", pairBurst, startedAt, sinceIndex, drained);

// ------------------------------------------------------------------ queue state
const states = await sql<{ status: string; n: number }[]>`
  select status, count(*)::int as n from public.print_jobs where tenant_id = ${tid} group by 1
`;
results.queueStates = Object.fromEntries(states.map((s) => [s.status, s.n]));
results.agentErrors = agentLog.filter((l) => /fail|error|unreachable|uncertain/i.test(l.line)).slice(0, 10).map((l) => l.line);
results.apiErrors = apiLog.filter((l) => /"level":(50|60)/.test(l)).slice(0, 5).map((l) => l.slice(0, 300));
results.config = { waiters: waiters.length, poolMax: POOL_MAX, txPooler: process.env.LT_TX_POOLER === "1", printerMsPerTicket: PRINTER_MS };

await sql.end();
printer.close();
cleanupChildren();
const dir = new URL("./results/", import.meta.url);
mkdirSync(dir, { recursive: true });
const file = new URL(`./${LABEL}-${Date.now()}.json`, dir);
writeFileSync(file, JSON.stringify(results, null, 2));
console.log(`\nQueue: ${JSON.stringify(results.queueStates)}`);
console.log(`Agent errors: ${(results.agentErrors as string[]).length}, API errors: ${(results.apiErrors as string[]).length}`);
console.log(`Saved ${file.pathname}`);
process.exit(0);
