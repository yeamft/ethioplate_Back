import type { Sql } from "./client.js";

// Empties a tenant database back to "fresh restaurant": every app data table is
// truncated, and every staff account except the one kept is removed. Schema,
// migration history, tenants and the kept account (auth user + profile) stay.

/** Tables that are never emptied. */
const KEEP_TABLES = new Set(["schema_migrations", "tenants", "profiles"]);

export type ResetPlan = {
  keep: { id: string; email: string; name: string; role: string };
  truncate: { table: string; rows: number }[];
  removeUsers: { email: string | null; name: string }[];
};

export async function planReset(sql: Sql, keepEmail: string): Promise<ResetPlan> {
  const keep = await sql<{ id: string; email: string; name: string; role: string }[]>`
    select p.id, u.email, p.name, p.role
    from auth.users u join public.profiles p on p.id = u.id
    where lower(u.email) = lower(${keepEmail})
  `;
  if (keep.length !== 1) {
    throw new Error(`Expected exactly one account with email ${keepEmail}, found ${keep.length}.`);
  }

  const tables = await sql<{ table: string }[]>`
    select tablename as table from pg_tables where schemaname = 'public' order by tablename
  `;
  const truncate: ResetPlan["truncate"] = [];
  for (const { table } of tables) {
    if (KEEP_TABLES.has(table)) continue;
    const [row] = await sql.unsafe<{ n: number }[]>(
      `select count(*)::int as n from public."${table.replaceAll('"', '""')}"`,
    );
    truncate.push({ table, rows: row?.n ?? 0 });
  }

  const removeUsers = await sql<{ email: string | null; name: string }[]>`
    select u.email, coalesce(p.name, '') as name
    from auth.users u left join public.profiles p on p.id = u.id
    where u.id <> ${keep[0]!.id}
    order by u.email
  `;

  return { keep: keep[0]!, truncate, removeUsers: [...removeUsers] };
}

/** Applies a plan in one transaction: all of it happens, or none of it. */
export async function applyReset(sql: Sql, plan: ResetPlan) {
  await sql.begin(async (tx) => {
    const tables = plan.truncate.map((t) => `public."${t.table.replaceAll('"', '""')}"`);
    // TRUNCATE skips row triggers (the immutable-ledger guards) by design: this
    // is a deliberate wipe, not an edit of posted entries.
    if (tables.length)
      await tx.unsafe(`truncate table ${tables.join(", ")} restart identity cascade`);
    // Profiles cascade from auth.users.
    await tx`delete from auth.users where id <> ${plan.keep.id}`;
    await tx`delete from public.profiles where id <> ${plan.keep.id}`;
  });
}
