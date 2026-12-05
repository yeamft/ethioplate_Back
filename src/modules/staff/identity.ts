import type { Queryable } from "../../db/client.js";

/**
 * Staff identity: records name staff by display name (printed on bills) and by
 * profile id (who it really is). Names are not unique — "Fasika" and "Fasika 1",
 * or two people both called "Eden" — so the server, not the device, decides the id
 * behind each name, and only ever accepts ids of its own restaurant's staff.
 */

export type StaffAccount = { id: string; name: string; role: string; active: boolean };

/** The signed-in user saving the record. */
export type StaffActor = { id: string; role: string };

/** Same normalisation as public.staff_name_key() and the client's normalizePersonKey. */
export function staffNameKey(value: unknown) {
  if (typeof value !== "string") return "";
  return value
    .trim()
    .toLowerCase()
    .replace(/[_./\\-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export async function loadTenantStaff(sql: Queryable, tenantId: string): Promise<StaffAccount[]> {
  return sql<StaffAccount[]>`
    select id, name, role, active from public.profiles where tenant_id = ${tenantId}
  `;
}

export class StaffDirectory {
  private readonly byId: Map<string, StaffAccount>;
  private readonly byName = new Map<string, StaffAccount[]>();

  constructor(accounts: readonly StaffAccount[]) {
    this.byId = new Map(accounts.map((row) => [row.id, row]));
    for (const row of accounts) {
      const key = staffNameKey(row.name);
      if (!key) continue;
      const list = this.byName.get(key) ?? [];
      list.push(row);
      this.byName.set(key, list);
    }
  }

  get(id: string | null | undefined) {
    return id ? this.byId.get(id) : undefined;
  }

  /**
   * Accounts carrying exactly this name (after normalisation). Active staff come first:
   * when a current employee shares a name with a former (deactivated) one, the name means
   * the current one. Former staff are returned only when no active account has the name.
   */
  named(name: unknown) {
    const all = this.byName.get(staffNameKey(name)) ?? [];
    const active = all.filter((row) => row.active);
    return active.length > 0 ? active : all;
  }
}

export type StaffFieldSpec = {
  name: string;
  id: string;
  /**
   * "cashier": set by the signed-in user's own action, so they break ties between
   * same-name accounts. "waiter": names someone picked from a list; only a waiter
   * acting for themselves breaks ties.
   */
  kind: "waiter" | "cashier";
};

export type SettleResult = { ok: true; id: string | null } | { ok: false; reason: string };

/**
 * Decide the profile id stored next to a staff name.
 *
 * - No name: no id.
 * - The device sent an id: it must be one of this restaurant's staff. It is kept
 *   while that account still carries the name (or the name is unchanged since the
 *   id was stored, e.g. the account was renamed later).
 * - Otherwise the name is resolved: unchanged names keep their stored id; a new or
 *   changed name maps to the only account with that name, or — when several share
 *   it — to the acting user if they are one of them. Never a guess between two people.
 */
export function settleStaffId(input: {
  name: unknown;
  sentId: unknown;
  previousName?: unknown;
  previousId?: string | null;
  isNew: boolean;
  directory: StaffDirectory;
  preferred?: StaffActor | null;
}): SettleResult {
  const label = staffNameKey(input.name);
  if (!label) return { ok: true, id: null };
  const previousLabel = staffNameKey(input.previousName);
  const unchanged = !input.isNew && previousLabel === label;

  const sent = typeof input.sentId === "string" && input.sentId ? input.sentId : null;
  if (sent) {
    const account = input.directory.get(sent);
    if (!account) return { ok: false, reason: "unknown_staff" };
    if (staffNameKey(account.name) === label) return { ok: true, id: sent };
    if (unchanged && input.previousId === sent) return { ok: true, id: sent };
    // A stale id from before the name was changed: resolve the new name instead.
  }

  if (unchanged && input.previousId) return { ok: true, id: input.previousId };

  const matches = input.directory.named(label);
  if (matches.length === 1) return { ok: true, id: matches[0]!.id };
  if (matches.length > 1 && input.preferred && matches.some((row) => row.id === input.preferred!.id)) {
    return { ok: true, id: input.preferred.id };
  }
  return { ok: true, id: null };
}

/**
 * Settle every staff id on a row in place. Fields whose name column the row does not
 * carry are left alone (the upsert does not touch columns a row omits).
 */
export function stampStaffIds(input: {
  row: Record<string, unknown>;
  previous: Record<string, unknown> | null;
  specs: readonly StaffFieldSpec[];
  directory: StaffDirectory;
  actor: StaffActor;
}): SettleResult & { row?: Record<string, unknown> } {
  const { row, previous, specs, directory, actor } = input;
  const next = { ...row };
  for (const spec of specs) {
    if (!(spec.name in row)) {
      // Keep the stored id; never trust an id sent without the name it belongs to.
      delete next[spec.id];
      continue;
    }
    const preferred = spec.kind === "cashier" || actor.role === "Waiter" ? actor : null;
    const settled = settleStaffId({
      name: row[spec.name],
      sentId: row[spec.id],
      previousName: previous?.[spec.name],
      previousId: (previous?.[spec.id] as string | null | undefined) ?? null,
      isNew: !previous,
      directory,
      preferred,
    });
    if (!settled.ok) return settled;
    next[spec.id] = settled.id;
  }
  return { ok: true, id: null, row: next };
}

/** True when a stored (id, name) pair refers to this account. Ids win; legacy rows match by exact name. */
export function staffFieldIs(
  id: unknown,
  name: unknown,
  account: { id: string; name: string },
) {
  if (typeof id === "string" && id) return id === account.id;
  const label = staffNameKey(name);
  return Boolean(label) && label === staffNameKey(account.name);
}
