/**
 * Shared config for the load test (seed, run, bench, cleanup).
 *
 * Every row this suite creates belongs to a restaurant whose slug starts with
 * LT_PREFIX ("lt-"), and every staff email ends in @loadtest.invalid, so
 * cleanup.ts can remove exactly what was added and nothing else.
 */
import { createHmac } from "node:crypto";
import postgres from "postgres";
import { connectionOptions } from "../src/db/client.js";

export const LT_PREFIX = "lt-";
export const LT_EMAIL_DOMAIN = "loadtest.invalid";
export const LT_PASSWORD = "LoadTest-Pass-2026";

const num = (name: string, fallback: number) => {
  const v = process.env[name];
  return v ? Number(v) : fallback;
};

export const config = {
  restaurants: num("LT_RESTAURANTS", 50),
  tablesPer: num("LT_TABLES", 40),
  menuPer: num("LT_MENU_ITEMS", 80),
  ordersPer: num("LT_ORDERS_PER", 1600),
  historyDays: num("LT_HISTORY_DAYS", 90),
  /** Seed refuses to grow the database past this (Supabase free tier is 500 MB). */
  maxDbMb: num("LT_MAX_DB_MB", 350),
};

/** Staff per restaurant, by role (21 devices per restaurant by default). */
export const STAFF_PLAN: { role: string; key: string; count: number }[] = [
  { role: "Branch Manager", key: "manager", count: 1 },
  { role: "Cashier", key: "cashier", count: num("LT_CASHIERS", 2) },
  { role: "Waiter", key: "waiter", count: num("LT_WAITERS", 12) },
  { role: "Kitchen Staff", key: "kitchen", count: num("LT_KITCHEN", 4) },
  { role: "Bartender", key: "bar", count: num("LT_BAR", 2) },
];

export const slugOf = (i: number) => `${LT_PREFIX}r${String(i).padStart(3, "0")}`;

export function connect(max = 5) {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set (run with --env-file=.env)");
  return postgres(url, {
    max,
    idle_timeout: 20,
    connect_timeout: 30,
    onnotice: () => {},
    ...connectionOptions(url),
  });
}
export type Sql = ReturnType<typeof connect>;

/** HS256 access token with the same claims the API signs at /auth/login. */
export function signAccessToken(
  claims: { sub: string; tid: string; role: string; branch: string; email: string | null },
  ttlSeconds = 3600,
) {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("JWT_SECRET is not set");
  const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: "HS256", typ: "JWT" });
  const body = b64({ ...claims, iat: now, exp: now + ttlSeconds });
  const sig = createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${sig}`;
}

export async function dbSizeMb(sql: Sql) {
  const [row] = await sql<{ mb: number }[]>`
    select round(pg_database_size(current_database()) / 1048576.0)::int as mb
  `;
  return row!.mb;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function percentiles(values: number[]) {
  if (values.length === 0) return { n: 0, p50: 0, p95: 0, p99: 0, max: 0, avg: 0 };
  const s = [...values].sort((a, b) => a - b);
  const at = (p: number) => s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
  const avg = s.reduce((a, b) => a + b, 0) / s.length;
  return {
    n: s.length,
    p50: Math.round(at(50)),
    p95: Math.round(at(95)),
    p99: Math.round(at(99)),
    max: Math.round(s[s.length - 1]!),
    avg: Math.round(avg),
  };
}
