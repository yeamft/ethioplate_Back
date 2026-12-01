import { randomBytes } from "node:crypto";
import type { Queryable } from "../../db/client.js";

// Print queue state machine (was the claim/complete/fail/retry RPCs of
// migration 035), scoped to one tenant:
//   QUEUED → CLAIMED → PRINTING → PRINTED
//                  ↘ FAILED (or back to QUEUED while attempts remain)
//   FAILED / CANCELLED → QUEUED on manual retry

export const DEFAULT_GATEWAY_CODE = "CASHIER-LAPTOP-01";
const REPRINT_META_KEYS = ["reprintRequestedBy", "reprintRequestedAt", "reprintRequestedReason"];

export type PrintJobRow = {
  id: string;
  tenant_id: string;
  order_id: string | null;
  printer_id: string | null;
  gateway_id: string;
  job_type: string;
  status: string;
  payload: Record<string, unknown>;
  attempt_count: number;
  max_attempts: number;
  claimed_by: string | null;
  [column: string]: unknown;
};

const slug = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

/** Same id shape the frontend generated: PJ-YYYYMMDD-BONO-XXXXXXXX. */
function newJobId(jobType: string) {
  const stamp = new Date().toISOString().slice(0, 10).replaceAll("-", "");
  const prefix = jobType === "STATION_BONO" ? "BONO" : "RCPT";
  return `PJ-${stamp}-${prefix}-${randomBytes(5).toString("hex").toUpperCase()}`;
}

async function addEvent(
  sql: Queryable,
  tenantId: string,
  job: Pick<PrintJobRow, "id" | "gateway_id" | "printer_id" | "order_id">,
  eventType: string,
  actor: string | null,
  detail: string | null,
  meta: Record<string, unknown> = {},
) {
  await sql`
    insert into public.print_job_events
      (tenant_id, job_id, gateway_id, printer_id, order_id, event_type, actor, detail, meta)
    values
      (${tenantId}, ${job.id}, ${job.gateway_id}, ${job.printer_id}, ${job.order_id},
       ${eventType}, ${actor}, ${detail}, ${JSON.stringify(meta)}::jsonb)
  `;
}

export async function findGateway(sql: Queryable, tenantId: string, code: string) {
  const [row] = await sql`
    select * from public.print_gateways where tenant_id = ${tenantId} and code = ${code}
  `;
  return row ?? null;
}

/**
 * The gateway for `code` and its first printer, created with defaults on first
 * use (the default code keeps the frontend's original ids).
 */
export async function ensureGatewayAndPrinter(
  sql: Queryable,
  tenantId: string,
  code: string,
  branch: string,
  paperWidth: "58mm" | "80mm",
) {
  const isDefault = code === DEFAULT_GATEWAY_CODE;
  await sql`
    insert into public.print_gateways (tenant_id, id, code, name, branch)
    values (${tenantId}, ${`gw-${slug(code)}`}, ${code},
            ${isDefault ? "Cashier Laptop" : code}, ${branch})
    on conflict (tenant_id, code) do nothing
  `;
  const gateway = (await findGateway(sql, tenantId, code))!;

  const [existing] = await sql<{ id: string; paper_width: string }[]>`
    select id, paper_width from public.printers
    where tenant_id = ${tenantId} and gateway_id = ${gateway.id}
    order by created_at limit 1
  `;
  if (existing) return { gateway, printer: existing };

  const printerId = isDefault ? "prt-main-receipt" : `prt-${slug(code)}`;
  await sql`
    insert into public.printers (tenant_id, id, name, gateway_id, paper_width)
    values (${tenantId}, ${printerId}, 'Main Receipt Printer', ${gateway.id}, ${paperWidth})
    on conflict (tenant_id, id) do nothing
  `;
  const [printer] = await sql<{ id: string; paper_width: string }[]>`
    select id, paper_width from public.printers where tenant_id = ${tenantId} and id = ${printerId}
  `;
  return { gateway, printer: printer! };
}

export type EnqueueInput = {
  gatewayCode: string;
  branch: string;
  jobType: string;
  payload: Record<string, unknown>;
  idempotencyKey: string;
  orderId?: string;
  requestedBy?: string;
  reprintOf?: string;
  reprintReason?: string;
};

/** Idempotent per (tenant, idempotency key): repeating a request returns the first job. */
export async function enqueueJob(sql: Queryable, tenantId: string, input: EnqueueInput) {
  const { gateway, printer } = await ensureGatewayAndPrinter(
    sql,
    tenantId,
    input.gatewayCode,
    input.branch,
    input.payload.paperWidth === "58mm" ? "58mm" : "80mm",
  );
  const payload = { ...input.payload, paperWidth: input.payload.paperWidth ?? printer.paper_width };

  const [created] = await sql<PrintJobRow[]>`
    insert into public.print_jobs
      (tenant_id, id, order_id, printer_id, gateway_id, job_type, status, payload,
       requested_by, reprint_of, reprint_reason, idempotency_key)
    values
      (${tenantId}, ${newJobId(input.jobType)}, ${input.orderId ?? null}, ${printer.id},
       ${gateway.id as string}, ${input.jobType}, 'QUEUED', ${JSON.stringify(payload)}::jsonb,
       ${input.requestedBy ?? null}, ${input.reprintOf ?? null}, ${input.reprintReason ?? null},
       ${input.idempotencyKey})
    on conflict (tenant_id, idempotency_key) do nothing
    returning *
  `;
  if (created) {
    await addEvent(
      sql,
      tenantId,
      created,
      "PRINT_JOB_CREATED",
      input.requestedBy ?? null,
      input.jobType,
      {
        idempotency_key: input.idempotencyKey,
      },
    );
    return { job: created, created: true };
  }
  const [existing] = await sql<PrintJobRow[]>`
    select * from public.print_jobs
    where tenant_id = ${tenantId} and idempotency_key = ${input.idempotencyKey}
  `;
  return { job: existing!, created: false };
}

export async function getJob(sql: Queryable, tenantId: string, id: string, lock = false) {
  const [row] = lock
    ? await sql<PrintJobRow[]>`
        select * from public.print_jobs where tenant_id = ${tenantId} and id = ${id} for update`
    : await sql<PrintJobRow[]>`
        select * from public.print_jobs where tenant_id = ${tenantId} and id = ${id}`;
  return row ?? null;
}

export async function listJobs(
  sql: Queryable,
  tenantId: string,
  q: { statuses?: string[]; gatewayId?: string; limit: number },
) {
  return sql<PrintJobRow[]>`
    select * from public.print_jobs
    where tenant_id = ${tenantId}
      ${q.gatewayId ? sql`and gateway_id = ${q.gatewayId}` : sql``}
      ${q.statuses?.length ? sql`and status in ${sql(q.statuses)}` : sql``}
    order by created_at desc
    limit ${q.limit}
  `;
}

export async function reprintJob(
  sql: Queryable,
  tenantId: string,
  source: PrintJobRow,
  input: { reason: string; requestedBy: string; gatewayCode: string; branch: string },
) {
  const result = await enqueueJob(sql, tenantId, {
    gatewayCode: input.gatewayCode,
    branch: input.branch,
    jobType: "REPRINT",
    payload: source.payload,
    orderId: source.order_id ?? undefined,
    requestedBy: input.requestedBy,
    reprintOf: source.id,
    reprintReason: input.reason,
    idempotencyKey: `reprint:${source.id}:${Date.now()}`,
  });
  await addEvent(sql, tenantId, result.job, "REPRINT_REQUESTED", input.requestedBy, input.reason, {
    reprint_of: source.id,
  });
  return result.job;
}

/** A claim whose response never reached the agent (it never started printing). */
export const STALE_CLAIM_SECONDS = 60;
/** A job left PRINTING this long is assumed abandoned mid-print (agent crashed). */
export const STALE_PRINTING_SECONDS = 180;
export const UNCERTAIN_ERROR = "UNCERTAIN_STATE_NEEDS_REVIEW";

/**
 * Jobs abandoned by a crashed or disconnected agent would otherwise sit in
 * CLAIMED/PRINTING forever. CLAIMED jobs never reached the printer, so they go
 * back to the queue (the lost attempt is refunded). PRINTING jobs may have
 * printed, so they are FAILED for the cashier to review instead of reprinted blindly.
 */
async function recoverStaleJobs(sql: Queryable, tenantId: string, gatewayId: string) {
  const requeued = await sql<PrintJobRow[]>`
    update public.print_jobs set
      status = 'QUEUED', claimed_by = null, claimed_at = null,
      attempt_count = greatest(attempt_count - 1, 0), updated_at = now()
    where tenant_id = ${tenantId} and gateway_id = ${gatewayId} and status = 'CLAIMED'
      and claimed_at < now() - make_interval(secs => ${STALE_CLAIM_SECONDS})
    returning *
  `;
  for (const job of requeued) {
    await addEvent(sql, tenantId, job, "PRINT_CLAIM_EXPIRED", null, "Claim expired; requeued");
  }
  const abandoned = await sql<PrintJobRow[]>`
    update public.print_jobs set
      status = 'FAILED', failed_at = now(), error_message = ${UNCERTAIN_ERROR}, updated_at = now()
    where tenant_id = ${tenantId} and gateway_id = ${gatewayId} and status = 'PRINTING'
      and updated_at < now() - make_interval(secs => ${STALE_PRINTING_SECONDS})
    returning *
  `;
  for (const job of abandoned) {
    await addEvent(sql, tenantId, job, "PRINT_FAILED", null, "Abandoned while printing");
  }
}

/** Oldest queued job for the gateway, claimed atomically (concurrent workers never share a job). */
export async function claimNextJob(
  sql: Queryable,
  tenantId: string,
  gatewayId: string,
  worker: string,
) {
  await recoverStaleJobs(sql, tenantId, gatewayId);
  const [next] = await sql<{ id: string }[]>`
    select id from public.print_jobs
    where tenant_id = ${tenantId} and gateway_id = ${gatewayId} and status = 'QUEUED'
    order by created_at, id
    for update skip locked
    limit 1
  `;
  if (!next) return null;
  const [job] = await sql<PrintJobRow[]>`
    update public.print_jobs set
      status = 'CLAIMED', claimed_by = ${worker}, claimed_at = now(),
      attempt_count = attempt_count + 1, updated_at = now()
    where tenant_id = ${tenantId} and id = ${next.id}
    returning *
  `;
  await addEvent(sql, tenantId, job!, "PRINT_JOB_CLAIMED", worker, "Claimed by gateway worker", {
    gateway_id: gatewayId,
    worker_id: worker,
  });
  return job!;
}

/** Moves a job between states; null when it is not in one of `from`. */
async function transition(
  sql: Queryable,
  tenantId: string,
  id: string,
  from: string[],
  set: ReturnType<Queryable>,
) {
  const [job] = await sql<PrintJobRow[]>`
    update public.print_jobs set ${set}, updated_at = now()
    where tenant_id = ${tenantId} and id = ${id} and status in ${sql(from)}
    returning *
  `;
  return job ?? null;
}

export async function markPrinting(sql: Queryable, tenantId: string, id: string) {
  const job = await transition(
    sql,
    tenantId,
    id,
    ["CLAIMED", "PRINTING"],
    sql`status = 'PRINTING'`,
  );
  if (job) await addEvent(sql, tenantId, job, "PRINT_STARTED", job.claimed_by, null);
  return job;
}

export async function completeJob(sql: Queryable, tenantId: string, id: string) {
  const job = await transition(
    sql,
    tenantId,
    id,
    ["CLAIMED", "PRINTING"],
    sql`status = 'PRINTED', printed_at = now(), error_message = null`,
  );
  if (job) await addEvent(sql, tenantId, job, "PRINT_COMPLETED", job.claimed_by, null);
  return job;
}

/**
 * With `requeue`, the job goes back to the queue until it has used all its attempts.
 * With `notPrinted` (the agent never reached the printer, e.g. it is switched
 * off), the job goes back to the queue and the attempt is refunded, so an outage
 * never burns through attempts or fails tickets that can still print.
 */
export async function failJob(
  sql: Queryable,
  tenantId: string,
  id: string,
  error: string | null,
  requeue: boolean,
  notPrinted = false,
) {
  const current = await getJob(sql, tenantId, id, true);
  if (!current) return null;
  if (!["CLAIMED", "PRINTING"].includes(current.status)) return null;
  const next =
    notPrinted || (requeue && current.attempt_count < current.max_attempts) ? "QUEUED" : "FAILED";
  const refund = notPrinted ? 1 : 0;
  const message = error?.trim() || null;
  const [job] = await sql<PrintJobRow[]>`
    update public.print_jobs set
      status = ${next},
      failed_at = case when ${next} = 'FAILED' then now() else failed_at end,
      error_message = coalesce(${message}, error_message),
      claimed_by = case when ${next} = 'QUEUED' then null else claimed_by end,
      claimed_at = case when ${next} = 'QUEUED' then null else claimed_at end,
      attempt_count = greatest(attempt_count - ${refund}, 0),
      updated_at = now()
    where tenant_id = ${tenantId} and id = ${id}
    returning *
  `;
  await addEvent(
    sql,
    tenantId,
    job!,
    notPrinted ? "PRINT_DEFERRED" : next === "QUEUED" ? "PRINT_RETRIED" : "PRINT_FAILED",
    current.claimed_by,
    message,
    { requeue, not_printed: notPrinted, attempt_count: current.attempt_count },
  );
  return job!;
}

const withoutReprintRequest = (payload: Record<string, unknown>) => {
  const meta = { ...((payload.meta as Record<string, unknown> | undefined) ?? {}) };
  for (const key of REPRINT_META_KEYS) delete meta[key];
  return { ...payload, meta };
};

/**
 * Puts a job back in the queue. Failed/cancelled jobs are retried; jobs still in
 * flight are reset. Printed jobs are never re-queued (request a reprint instead).
 * Any pending reprint request is cleared.
 */
export async function retryJob(sql: Queryable, tenantId: string, id: string) {
  const current = await getJob(sql, tenantId, id, true);
  if (!current) return { error: "not_found" as const };
  if (current.status === "PRINTED") return { error: "printed" as const };
  const [job] = await sql<PrintJobRow[]>`
    update public.print_jobs set
      status = 'QUEUED', error_message = null, claimed_by = null, claimed_at = null,
      failed_at = null, payload = ${JSON.stringify(withoutReprintRequest(current.payload))}::jsonb,
      updated_at = now()
    where tenant_id = ${tenantId} and id = ${id}
    returning *
  `;
  await addEvent(sql, tenantId, job!, "PRINT_RETRIED", null, "Manual retry");
  return { job: job! };
}

export async function setReprintRequest(
  sql: Queryable,
  tenantId: string,
  id: string,
  input: { requestedBy: string; reason: string } | null,
) {
  const current = await getJob(sql, tenantId, id, true);
  if (!current) return { error: "not_found" as const };
  if (input && current.status === "PRINTED") return { error: "printed" as const };

  const meta = (current.payload.meta as Record<string, unknown> | undefined) ?? {};
  if (input && typeof meta.reprintRequestedBy === "string" && meta.reprintRequestedBy.trim()) {
    return { job: current }; // already requested
  }
  const payload = input
    ? {
        ...current.payload,
        meta: {
          ...meta,
          reprintRequestedBy: input.requestedBy,
          reprintRequestedAt: new Date().toISOString(),
          reprintRequestedReason: input.reason,
        },
      }
    : withoutReprintRequest(current.payload);

  const [job] = await sql<PrintJobRow[]>`
    update public.print_jobs set payload = ${JSON.stringify(payload)}::jsonb, updated_at = now()
    where tenant_id = ${tenantId} and id = ${id}
    returning *
  `;
  if (input) {
    await addEvent(sql, tenantId, job!, "REPRINT_REQUESTED", input.requestedBy, input.reason, {
      reprint_of: id,
    });
  }
  return { job: job! };
}

const GATEWAY_STATUSES = ["ONLINE", "OFFLINE", "DEGRADED"];
const normalizeStatus = (value: string | undefined) =>
  GATEWAY_STATUSES.includes(value?.trim() ?? "") ? value!.trim() : "ONLINE";

export async function heartbeat(
  sql: Queryable,
  tenantId: string,
  code: string,
  userId: string,
  status?: string,
  printerStatus?: string,
) {
  const [before] = await sql<{ status: string }[]>`
    select status from public.print_gateways where tenant_id = ${tenantId} and code = ${code}
  `;
  const [gateway] = await sql`
    update public.print_gateways set
      status = ${normalizeStatus(status)}, last_seen_at = now(),
      claimed_by_user_id = ${userId}, updated_at = now()
    where tenant_id = ${tenantId} and code = ${code}
    returning *
  `;
  if (!gateway) return null;
  const [printerBefore] = await sql<{ status: string }[]>`
    select status from public.printers
    where tenant_id = ${tenantId} and gateway_id = ${gateway.id as string}
    order by created_at limit 1
  `;
  await sql`
    update public.printers set
      status = ${normalizeStatus(printerStatus)}, last_seen_at = now(), updated_at = now()
    where tenant_id = ${tenantId} and gateway_id = ${gateway.id as string}
  `;
  const changed =
    before?.status !== gateway.status ||
    (printerBefore !== undefined && printerBefore.status !== normalizeStatus(printerStatus));
  return { gateway, changed };
}

export async function queueStats(sql: Queryable, tenantId: string, gatewayId: string) {
  const [row] = await sql<
    { queued: number; failed: number; printing: number; last_printed_at: string | null }[]
  >`
    select
      count(*) filter (where status = 'QUEUED')::int as queued,
      count(*) filter (where status = 'FAILED')::int as failed,
      count(*) filter (where status in ('CLAIMED', 'PRINTING'))::int as printing,
      max(printed_at) filter (where status = 'PRINTED') as last_printed_at
    from public.print_jobs
    where tenant_id = ${tenantId} and gateway_id = ${gatewayId}
  `;
  return {
    queued: row?.queued ?? 0,
    failed: row?.failed ?? 0,
    printing: row?.printing ?? 0,
    lastPrintedAt: row?.last_printed_at ?? null,
  };
}
