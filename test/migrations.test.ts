import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { objectsCreatedBy, runMigrations } from "../src/db/migrations.js";
import { startTestDb, type TestDb } from "./helpers.js";

const legacyDir = fileURLToPath(new URL("../supabase/migrations", import.meta.url));
const compat = fileURLToPath(new URL("../db/supabase-compat.sql", import.meta.url));

describe("objectsCreatedBy", () => {
  test("reads tables, added columns and public functions; ignores platform schemas", () => {
    const found = objectsCreatedBy(`
      create table if not exists public.things (id text);
      alter table public.orders
        add column if not exists a text,
        add column if not exists b int;
      -- create table if not exists commented_out (x int);
      create or replace function public.do_it() returns void language sql as $$ select 1 $$;
      create function helper() returns void language sql as $$ select 1 $$;
      create or replace function auth.uid() returns uuid language sql as $$ select null $$;
    `);
    assert.deepEqual([...found.tables], ["things"]);
    assert.deepEqual([...found.columns].sort(), ["orders.a", "orders.b"]);
    assert.deepEqual([...found.functions].sort(), ["do_it", "helper"]);
  });
});

describe("adopting an existing Supabase database", () => {
  let db: TestDb;
  const logs: string[] = [];

  before(async () => {
    // Emulate the live project: Supabase roles + auth schema, legacy migrations
    // applied by hand (without this runner) up to 045, and real data edited.
    db = await startTestDb({ migrate: false });
    await db.sql.unsafe(await readFile(compat, "utf8"));
    await db.sql`create role supabase_auth_admin nologin`;
    const files = (await readdir(legacyDir)).filter((f) => f.endsWith(".sql")).sort();
    for (const file of files) {
      if (file >= "046") continue;
      await db.sql.unsafe(await readFile(`${legacyDir}/${file}`, "utf8"));
    }
    await db.sql`update public.menu_items set price = 1234 where id = 'tri-sga'`;
  });

  after(async () => {
    await db?.stop();
  });

  test("a dry run reports the plan and changes nothing", async () => {
    const result = await runMigrations(db.sql, { dryRun: true, log: (l) => logs.push(l) });
    const byFile = new Map(result.plan.map((s) => [s.file, s]));

    assert.ok(logs.some((l) => l.includes("Supabase-hosted database")));
    assert.equal(byFile.get("001_core_pos.sql")?.action, "baseline");
    assert.equal(byFile.get("024_seed_stock_then_menu_demo_catalog.sql")?.action, "baseline");
    assert.equal(byFile.get("046_orders_lines_updated_at.sql")?.action, "apply");
    assert.match(
      byFile.get("046_orders_lines_updated_at.sql")!.reason!,
      /column orders\.lines_updated_at/,
    );
    assert.equal(byFile.get("047_petty_cash.sql")?.action, "apply");
    assert.equal(byFile.get("0001_tenants.sql")?.action, "apply");

    const [tracking] = await db.sql<{ v: boolean }[]>`
      select to_regclass('public.schema_migrations') is not null as v
    `;
    assert.equal(tracking!.v, false, "dry run created nothing");
  });

  test("the real run applies only what is missing and keeps live data", async () => {
    const result = await runMigrations(db.sql);
    assert.equal(result.applied, 2 + result.plan.filter((s) => s.source === "api").length);

    const [price] = await db.sql<{ price: string }[]>`
      select price from public.menu_items where id = 'tri-sga'
    `;
    assert.equal(Number(price!.price), 1234, "seed migrations were not re-run");

    const [petty] = await db.sql<{ v: boolean }[]>`
      select to_regclass('public.petty_cash_ledger') is not null as v
    `;
    assert.equal(petty!.v, true);
    const [tenant] = await db.sql<{ n: number }[]>`
      select count(*)::int as n from public.orders where tenant_id is not null
    `;
    assert.ok(tenant!.n >= 0, "API migrations ran (tenant_id exists)");
  });

  test("a second run has nothing to do", async () => {
    const result = await runMigrations(db.sql);
    assert.deepEqual(result.plan, []);
  });
});
