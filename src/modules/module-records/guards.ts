import type { Queryable } from "../../db/client.js";
import { ADMIN_ROLES } from "../auth/permissions.js";
import type { ModuleRecordInput } from "./repository.js";

type WriteBody = { records: ModuleRecordInput[]; removedIds: string[]; deactivateAll: boolean };

const SETTINGS_KEY = "system-settings";
const SETTINGS_ID = "settings";
const LEDGER_KEY = "stock-ledger";

type AuditEntry = { id?: unknown; changedAtIso?: unknown };
type SectionMeta = Record<string, { updatedAt?: unknown } | undefined>;

async function readRecord(sql: Queryable, tenantId: string, moduleKey: string, recordId: string) {
  const rows = await sql<{ data: Record<string, unknown>; active: boolean }[]>`
    select data, active from public.module_records
    where tenant_id = ${tenantId} and module_key = ${moduleKey} and record_id = ${recordId}
  `;
  const row = rows[0];
  return row?.active ? row.data : null;
}

function unionAudit(a: unknown, b: unknown) {
  const byId = new Map<string, AuditEntry>();
  for (const entry of [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])] as AuditEntry[]) {
    if (entry && typeof entry.id === "string") byId.set(entry.id, entry);
  }
  return [...byId.values()]
    .sort((x, y) => String(y.changedAtIso ?? "").localeCompare(String(x.changedAtIso ?? "")))
    .slice(0, 500);
}

function newerMeta(current: unknown, incoming: unknown) {
  const out: SectionMeta = { ...((current as SectionMeta) ?? {}) };
  for (const [section, value] of Object.entries((incoming as SectionMeta) ?? {})) {
    const existing = out[section];
    if (value && (!existing || String(value.updatedAt ?? "") > String(existing.updatedAt ?? ""))) {
      out[section] = value;
    }
  }
  return out;
}

/**
 * System settings are one shared record that every role's device writes (a
 * waiter's printer test adds a change-log entry). Older app versions send the
 * device's whole copy, so a device that never got the latest settings turned
 * POS stock deduction back on for everyone and wiped the change log.
 *
 * Here: only managers (ADMIN_ROLES) may change settings; other roles may only
 * add change-log entries and "last updated" stamps. The change log is always
 * combined, never replaced.
 */
async function guardSystemSettings(sql: Queryable, tenantId: string, body: WriteBody, role: string) {
  const existing = await readRecord(sql, tenantId, SETTINGS_KEY, SETTINGS_ID);
  const isManager = (ADMIN_ROLES as readonly string[]).includes(role);
  const records = body.records.map((record) => {
    if (record.id !== SETTINGS_ID || !existing) return record;
    const base: Record<string, unknown> = isManager ? { ...record } : { ...existing, id: SETTINGS_ID };
    base.auditLog = unionAudit(existing.auditLog, record.auditLog);
    base.sectionMeta = newerMeta(existing.sectionMeta, record.sectionMeta);
    return base as ModuleRecordInput;
  });
  if (isManager) return { ...body, records };
  return { records, removedIds: [], deactivateAll: false };
}

/**
 * Stock ledger entries are immutable, and a cancelled (deactivated) entry
 * stays cancelled: devices holding an old copy kept re-sending cancelled POS
 * deductions. While the restaurant has POS disconnected from stock, new POS
 * deductions from devices that missed that setting are dropped too.
 */
async function guardStockLedger(sql: Queryable, tenantId: string, body: WriteBody) {
  if (body.records.length === 0) return body;
  const ids = [...new Set(body.records.map((record) => record.id))];
  const known = await sql<{ record_id: string; active: boolean }[]>`
    select record_id, active from public.module_records
    where tenant_id = ${tenantId} and module_key = ${LEDGER_KEY} and record_id in ${sql(ids)}
  `;
  const activeById = new Map(known.map((row) => [row.record_id, row.active]));
  const settings = await readRecord(sql, tenantId, SETTINGS_KEY, SETTINGS_ID);
  const posDisconnected =
    (settings?.pos as { disconnectPosMenuFromStock?: unknown } | undefined)?.disconnectPosMenuFromStock === true;

  const records = body.records.filter((record) => {
    const active = activeById.get(record.id);
    if (active === false) return false; // cancelled: never revive
    if (active === undefined && posDisconnected && record.type === "POS_CONSUMPTION") return false;
    return true;
  });
  return { ...body, records };
}

/** Adjusts a module write before it is saved; see the guards above. */
export async function guardModuleWrite(
  sql: Queryable,
  tenantId: string,
  moduleKey: string,
  body: WriteBody,
  role: string,
): Promise<WriteBody> {
  if (moduleKey === SETTINGS_KEY) return guardSystemSettings(sql, tenantId, body, role);
  if (moduleKey === LEDGER_KEY) return guardStockLedger(sql, tenantId, body);
  return body;
}
