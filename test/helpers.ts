import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { buildApp, type BuildAppOptions } from "../src/app.js";
import type { Db, Sql } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";

export const testEnv: BuildAppOptions["env"] = {
  CORS_ORIGIN: "http://localhost:8080",
  LOG_LEVEL: "error",
  NODE_ENV: "test",
  TRUST_PROXY: false,
  JWT_SECRET: "test-secret-that-is-long-enough-for-hs256-signing",
  ACCESS_TOKEN_TTL_SECONDS: 900,
  REFRESH_TOKEN_TTL_DAYS: 30,
  COOKIE_SECURE: false,
  COOKIE_SAME_SITE: "strict",
  COOKIE_PATH_PREFIX: "",
};

/**
 * In-process Postgres (PGlite) exposed over the wire protocol, with every
 * migration applied, so tests exercise the real SQL without Docker.
 */
export async function startTestDb(options: { migrate?: boolean; multiRestaurant?: boolean } = {}) {
  const pg = await PGlite.create({ extensions: { pgcrypto } });
  const server = new PGLiteSocketServer({ db: pg, host: "127.0.0.1", port: 0 });
  await server.start();

  const sql = postgres(`postgres://postgres:postgres@${server.getServerConn()}/postgres`, {
    max: 1,
    onnotice: () => {},
  });
  if (options.migrate !== false) await runMigrations(sql);
  if (options.multiRestaurant) {
    await sql`update public.platform_settings set multi_restaurant_enabled = true where id = true`;
  }

  return {
    sql: sql as Sql,
    db: drizzle(sql) as unknown as Db,
    async stop() {
      await sql.end();
      await server.stop();
      await pg.close();
    },
  };
}

export type TestDb = Awaited<ReturnType<typeof startTestDb>>;

export async function buildTestApp(
  testDb: TestDb,
  overrides: Partial<Omit<BuildAppOptions, "db" | "sql" | "env">> & {
    env?: Partial<BuildAppOptions["env"]>;
  } = {},
) {
  // The app must not close the shared test connection when it shuts down.
  const sql = Object.assign(
    (...args: Parameters<Sql>) => (testDb.sql as unknown as (...a: unknown[]) => unknown)(...args),
    testDb.sql,
    { end: async () => {} },
  ) as unknown as Sql;
  return buildApp({
    logger: false,
    ...overrides,
    env: { ...testEnv, ...overrides.env },
    db: testDb.db,
    sql,
  });
}

/** Creates a staff account the same way Supabase did: insert into auth.users, trigger creates the profile. */
export async function createStaff(
  sql: Sql,
  user: {
    email: string;
    password: string;
    name: string;
    role?: string;
    loginPassword?: string;
    tenantId?: string;
  },
) {
  const meta = {
    name: user.name,
    role: user.role ?? "Waiter",
    branch: "Bole",
    ...(user.loginPassword ? { login_password: user.loginPassword } : {}),
  };
  const [row] = await sql<{ id: string }[]>`
    insert into auth.users (id, aud, role, email, encrypted_password, raw_user_meta_data, created_at, updated_at)
    values (
      gen_random_uuid(), 'authenticated', 'authenticated', ${user.email},
      extensions.crypt(${user.password}, extensions.gen_salt('bf')),
      ${JSON.stringify(meta)}::jsonb, now(), now()
    )
    returning id
  `;
  if (user.tenantId) {
    await sql`update public.profiles set tenant_id = ${user.tenantId} where id = ${row!.id}`;
  }
  return row!.id;
}

export const DEFAULT_TENANT_ID = "00000000-0000-4000-8000-000000000001";

export async function createTenant(sql: Sql, slug: string) {
  const [row] = await sql<{ id: string }[]>`
    insert into public.tenants (slug, name) values (${slug}, ${slug}) returning id
  `;
  return row!.id;
}

export async function accessTokenFor(
  app: Awaited<ReturnType<typeof buildTestApp>>,
  email: string,
  password: string,
) {
  const res = await app.inject({
    method: "POST",
    url: "/auth/login",
    payload: { email, password },
  });
  if (res.statusCode !== 200) throw new Error(`login failed for ${email}: ${res.body}`);
  return res.json().accessToken as string;
}
