// Applies, in order:
//   1. server/db/supabase-compat.sql   (idempotent; skipped on a Supabase-hosted
//      database, which already has its own auth schema and roles)
//   2. server/supabase/migrations/*.sql (legacy schema, unchanged)
//   3. server/migrations/*.sql          (backend-owned migrations)
// Each file runs in its own transaction and is recorded in public.schema_migrations.
//
// Adopting an existing database (the live Supabase project, where the legacy
// migrations were applied by hand): legacy files are not re-run blindly, since
// several of them seed demo data. A legacy file is recorded as already applied
// ("baseline") when every table, column and function it creates already exists,
// or when it creates none (data-only seeds). Only files whose objects are
// missing are run. Use `dryRun` to see the plan without changing anything.

import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Sql } from "./client.js";

// Same depth from src/db and dist/db, so this resolves in dev and in the build.
const apiRoot = fileURLToPath(new URL("../../", import.meta.url));

const compatFile = `${apiRoot}db/supabase-compat.sql`;
const sources = [
  { name: "supabase", dir: `${apiRoot}supabase/migrations` },
  { name: "api", dir: `${apiRoot}migrations` },
] as const;

async function listSqlFiles(dir: string) {
  const entries = await readdir(dir);
  return entries.filter((f) => f.endsWith(".sql")).sort();
}

const checksum = (text: string) => createHash("sha256").update(text).digest("hex");

export type PlanStep = {
  source: "supabase" | "api";
  file: string;
  action: "apply" | "baseline";
  reason?: string;
};

export type MigrationOptions = {
  log?: (line: string) => void;
  /** Report the plan only; nothing is executed or recorded. */
  dryRun?: boolean;
};

/** Objects a legacy migration creates, as far as can be read from its SQL. */
export function objectsCreatedBy(sqlText: string) {
  const text = sqlText.replace(/--[^\n]*/g, "");
  const tables = new Set<string>();
  const columns = new Set<string>(); // "table.column"
  const functions = new Set<string>();

  for (const m of text.matchAll(/create\s+table\s+if\s+not\s+exists\s+(?:public\.)?"?(\w+)"?/gi)) {
    tables.add(m[1]!.toLowerCase());
  }
  for (const stmt of text.matchAll(
    /alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?(?:public\.)?"?(\w+)"?([^;]*);/gi,
  )) {
    for (const col of stmt[2]!.matchAll(/add\s+column\s+if\s+not\s+exists\s+"?(\w+)"?/gi)) {
      columns.add(`${stmt[1]!.toLowerCase()}.${col[1]!.toLowerCase()}`);
    }
  }
  for (const m of text.matchAll(
    /create\s+(?:or\s+replace\s+)?function\s+(?:"?(\w+)"?\.)?"?(\w+)"?/gi,
  )) {
    // Only public functions are ours; auth.* / extensions.* belong to the platform.
    const schema = m[1]?.toLowerCase();
    if (!schema || schema === "public") functions.add(m[2]!.toLowerCase());
  }
  return { tables, columns, functions };
}

async function missingObjects(sql: Sql, sqlText: string) {
  const { tables, columns, functions } = objectsCreatedBy(sqlText);
  const missing: string[] = [];
  for (const table of tables) {
    const [row] = await sql<{ ok: boolean }[]>`
      select to_regclass(${`public.${table}`}) is not null as ok
    `;
    if (!row?.ok) missing.push(`table ${table}`);
  }
  for (const key of columns) {
    const [table, column] = key.split(".");
    const [row] = await sql<{ ok: boolean }[]>`
      select exists (
        select 1 from information_schema.columns
        where table_schema = 'public' and table_name = ${table!} and column_name = ${column!}
      ) as ok
    `;
    if (!row?.ok) missing.push(`column ${key}`);
  }
  for (const fn of functions) {
    const [row] = await sql<{ ok: boolean }[]>`
      select exists (
        select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = ${fn}
      ) as ok
    `;
    if (!row?.ok) missing.push(`function ${fn}`);
  }
  const detectable = tables.size + columns.size + functions.size;
  return { missing, detectable };
}

async function scalar(sql: Sql, query: Promise<{ v: boolean }[]>) {
  const [row] = await query;
  return Boolean(row?.v);
}

export async function runMigrations(sql: Sql, options: MigrationOptions = {}) {
  const log = options.log ?? (() => {});
  const dryRun = options.dryRun ?? false;

  const supabaseHosted = await scalar(
    sql,
    sql<
      { v: boolean }[]
    >`select exists (select 1 from pg_roles where rolname = 'supabase_auth_admin') as v`,
  );
  if (supabaseHosted) {
    log("Supabase-hosted database: using its auth schema (compatibility layer skipped).");
  } else if (!dryRun) {
    await sql.unsafe(await readFile(compatFile, "utf8"));
  }

  const trackingExists = await scalar(
    sql,
    sql<{ v: boolean }[]>`select to_regclass('public.schema_migrations') is not null as v`,
  );
  if (!trackingExists && !dryRun) {
    await sql`
      create table public.schema_migrations (
        source text not null,
        name text not null,
        checksum text not null,
        applied_at timestamptz not null default now(),
        primary key (source, name)
      )
    `;
  }

  const applied = new Map<string, string>();
  if (trackingExists) {
    for (const row of await sql<{ source: string; name: string; checksum: string }[]>`
      select source, name, checksum from public.schema_migrations
    `) {
      applied.set(`${row.source}/${row.name}`, row.checksum);
    }
  }

  // An existing schema with no legacy history recorded means the legacy
  // migrations were applied outside this runner: inspect instead of re-running.
  const legacyRecorded = [...applied.keys()].some((key) => key.startsWith("supabase/"));
  const adopting =
    !legacyRecorded &&
    (await scalar(
      sql,
      sql<{ v: boolean }[]>`select to_regclass('public.orders') is not null as v`,
    ));
  if (adopting) log("Existing schema found: checking which legacy migrations are already applied.");

  const plan: (PlanStep & { body: string; sum: string })[] = [];
  for (const source of sources) {
    for (const file of await listSqlFiles(source.dir)) {
      const key = `${source.name}/${file}`;
      const body = await readFile(`${source.dir}/${file}`, "utf8");
      const sum = checksum(body);

      const previous = applied.get(key);
      if (previous) {
        if (previous !== sum) log(`! ${key} changed after it was applied (not re-run)`);
        continue;
      }

      if (adopting && source.name === "supabase") {
        const { missing, detectable } = await missingObjects(sql, body);
        if (missing.length === 0) {
          plan.push({
            source: source.name,
            file,
            action: "baseline",
            reason: detectable === 0 ? "data-only, assumed applied" : "all objects present",
            body,
            sum,
          });
        } else {
          plan.push({
            source: source.name,
            file,
            action: "apply",
            reason: `missing ${missing.join(", ")}`,
            body,
            sum,
          });
        }
        continue;
      }
      plan.push({ source: source.name, file, action: "apply", body, sum });
    }
  }

  for (const step of plan) {
    const label = `${step.source}/${step.file}`;
    const verb = step.action === "apply" ? "apply   " : "baseline";
    log(`${dryRun ? "[dry-run] " : ""}${verb} ${label}${step.reason ? ` (${step.reason})` : ""}`);
    if (dryRun) continue;
    await sql.begin(async (tx) => {
      if (step.action === "apply") await tx.unsafe(step.body);
      await tx`
        insert into public.schema_migrations (source, name, checksum)
        values (${step.source}, ${step.file}, ${step.sum})
      `;
    });
  }

  return {
    applied: plan.filter((s) => s.action === "apply").length,
    baselined: plan.filter((s) => s.action === "baseline").length,
    plan: plan.map(({ source, file, action, reason }) => ({ source, file, action, reason })),
  };
}
