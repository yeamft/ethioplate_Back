import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import {
  accessTokenFor,
  buildTestApp,
  createStaff,
  createTenant,
  startTestDb,
  type TestDb,
} from "./helpers.js";

let testDb: TestDb;
let app: Awaited<ReturnType<typeof buildTestApp>>;
let cashier: string; // print operator, tenant A
let waiter: string; // staff, not an operator
let otherCashier: string; // print operator, tenant B

before(async () => {
  testDb = await startTestDb({ multiRestaurant: true });
  await createStaff(testDb.sql, {
    email: "cashier@a.example",
    password: "cash-pass",
    name: "Cashier",
    role: "Cashier",
  });
  await createStaff(testDb.sql, {
    email: "waiter@a.example",
    password: "wait-pass",
    name: "Waiter",
  });
  const tenantB = await createTenant(testDb.sql, "tenant-b");
  await createStaff(testDb.sql, {
    email: "cashier@b.example",
    password: "cash-b",
    name: "B Cashier",
    role: "Cashier",
    tenantId: tenantB,
  });
  app = await buildTestApp(testDb);
  cashier = await accessTokenFor(app, "cashier@a.example", "cash-pass");
  waiter = await accessTokenFor(app, "waiter@a.example", "wait-pass");
  otherCashier = await accessTokenFor(app, "cashier@b.example", "cash-b");
});

after(async () => {
  await app?.close();
  await testDb?.stop();
});

const auth = (token: string) => ({ authorization: `Bearer ${token}` });
const post = (token: string, url: string, payload: Record<string, unknown> = {}) =>
  app.inject({ method: "POST", url, headers: auth(token), payload });

const enqueue = (token: string, key: string, overrides = {}) =>
  post(token, "/print/jobs", {
    jobType: "STATION_BONO",
    payload: { text: `Ticket ${key}`, meta: { station: "Kitchen" } },
    idempotencyKey: key,
    orderId: "o-1",
    requestedBy: "Waiter",
    ...overrides,
  });

const claim = (token = cashier) =>
  post(token, "/print/gateways/CASHIER-LAPTOP-01/claim", { workerId: "laptop" });

/** Claims every queued job so each test starts with an empty queue. */
async function drainQueue(token = cashier) {
  for (;;) {
    const res = await claim(token);
    const job = res.json().job;
    if (!job) return;
    await post(token, `/print/jobs/${job.id}/complete`);
  }
}

describe("queueing", () => {
  test("any staff can queue a job; the default gateway and printer are created", async () => {
    const res = await enqueue(waiter, "bono:o-1:kitchen");
    assert.equal(res.statusCode, 201, res.body);
    const { job, created } = res.json();
    assert.equal(created, true);
    assert.equal(job.status, "QUEUED");
    assert.equal(job.gateway_id, "gw-cashier-laptop-01");
    assert.equal(job.printer_id, "prt-main-receipt");
    assert.equal(job.payload.paperWidth, "80mm");
    assert.match(job.id, /^PJ-\d{8}-BONO-[0-9A-F]{10}$/);
  });

  test("the same idempotency key returns the original job", async () => {
    const again = await enqueue(waiter, "bono:o-1:kitchen", { payload: { text: "different" } });
    assert.equal(again.statusCode, 200);
    assert.equal(again.json().created, false);
    assert.equal(again.json().job.payload.text, "Ticket bono:o-1:kitchen");
  });

  test("lists jobs by status", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/print/jobs?status=QUEUED,FAILED",
      headers: auth(waiter),
    });
    assert.equal(res.statusCode, 200);
    assert.ok(
      res.json().jobs.every((j: { status: string }) => ["QUEUED", "FAILED"].includes(j.status)),
    );
    assert.ok(res.json().jobs.length >= 1);
  });
});

describe("gateway agent", () => {
  test("non-operators cannot run a gateway", async () => {
    assert.equal((await claim(waiter)).statusCode, 403);
    const hb = await post(waiter, "/print/gateways/CASHIER-LAPTOP-01/heartbeat", {});
    assert.equal(hb.statusCode, 403);
  });

  test("heartbeat marks the gateway online; unknown gateways are 404", async () => {
    const res = await post(cashier, "/print/gateways/cashier-laptop-01/heartbeat", {
      status: "ONLINE",
      printerStatus: "DEGRADED",
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().gateway.status, "ONLINE");
    assert.ok(res.json().gateway.last_seen_at);
    const unknown = await post(cashier, "/print/gateways/NOPE/heartbeat", {});
    assert.equal(unknown.statusCode, 404);
  });

  test("claims oldest first, then printing → printed; a printed job cannot be completed again", async () => {
    await drainQueue();
    const first = (await enqueue(waiter, "fifo-1")).json().job;
    const second = (await enqueue(waiter, "fifo-2")).json().job;

    const c1 = (await claim()).json().job;
    const c2 = (await claim()).json().job;
    assert.equal(c1.id, first.id);
    assert.equal(c2.id, second.id);
    assert.equal(c1.status, "CLAIMED");
    assert.equal(c1.claimed_by, "laptop");
    assert.equal(c1.attempt_count, 1);
    assert.equal((await claim()).json().job, null, "queue is empty");

    assert.equal(
      (await post(cashier, `/print/jobs/${c1.id}/printing`)).json().job.status,
      "PRINTING",
    );
    const done = await post(cashier, `/print/jobs/${c1.id}/complete`);
    assert.equal(done.json().job.status, "PRINTED");
    assert.ok(done.json().job.printed_at);
    assert.equal((await post(cashier, `/print/jobs/${c1.id}/complete`)).statusCode, 409);

    const stats = await app.inject({
      method: "GET",
      url: "/print/gateways/CASHIER-LAPTOP-01",
      headers: auth(waiter),
    });
    assert.equal(stats.json().stats.printing, 1);
    assert.ok(stats.json().stats.lastPrintedAt);
  });

  test("failing with requeue retries until max attempts, then the job is FAILED", async () => {
    await drainQueue();
    const job = (await enqueue(waiter, "flaky")).json().job;
    await testDb.sql`update public.print_jobs set max_attempts = 2 where id = ${job.id}`;

    await claim();
    const retry = await post(cashier, `/print/jobs/${job.id}/fail`, {
      error: "Paper jam",
      requeue: true,
    });
    assert.equal(retry.json().job.status, "QUEUED");
    assert.equal(retry.json().job.claimed_by, null);

    await claim();
    const failed = await post(cashier, `/print/jobs/${job.id}/fail`, {
      error: "Still jammed",
      requeue: true,
    });
    assert.equal(failed.json().job.status, "FAILED");
    assert.equal(failed.json().job.error_message, "Still jammed");

    const events = await testDb.sql<{ event_type: string }[]>`
      select event_type from public.print_job_events where job_id = ${job.id} order by id
    `;
    assert.deepEqual(
      events.map((e) => e.event_type),
      [
        "PRINT_JOB_CREATED",
        "PRINT_JOB_CLAIMED",
        "PRINT_RETRIED",
        "PRINT_JOB_CLAIMED",
        "PRINT_FAILED",
      ],
    );
  });

  test("completing can claim the next job in the same call", async () => {
    await drainQueue();
    const first = (await enqueue(waiter, "batch-1")).json().job;
    const second = (await enqueue(waiter, "batch-2")).json().job;

    await claim();
    await post(cashier, `/print/jobs/${first.id}/printing`);
    const done = await post(cashier, `/print/jobs/${first.id}/complete`, {
      claimNext: true,
      workerId: "laptop",
    });
    assert.equal(done.statusCode, 200, done.body);
    assert.equal(done.json().job.status, "PRINTED");
    assert.equal(done.json().next.id, second.id);
    assert.equal(done.json().next.status, "CLAIMED");

    await post(cashier, `/print/jobs/${second.id}/printing`);
    const last = await post(cashier, `/print/jobs/${second.id}/complete`, { claimNext: true });
    assert.equal(last.json().next, null, "queue is empty");
  });

  test("a job that never reached the printer goes back to the queue without using an attempt", async () => {
    await drainQueue();
    const job = (await enqueue(waiter, "printer-off")).json().job;
    await testDb.sql`update public.print_jobs set max_attempts = 1 where id = ${job.id}`;

    for (let i = 0; i < 3; i++) {
      assert.equal((await claim()).json().job.id, job.id);
      const res = await post(cashier, `/print/jobs/${job.id}/fail`, {
        error: "Printer offline",
        notPrinted: true,
      });
      assert.equal(res.json().job.status, "QUEUED", "an outage never fails the ticket");
      assert.equal(res.json().job.attempt_count, 0);
    }
    assert.equal((await post(cashier, `/print/jobs/${job.id}/fail`, {})).statusCode, 409);
  });

  test("abandoned claims are requeued; abandoned prints are failed for review", async () => {
    await drainQueue();
    const lost = (await enqueue(waiter, "lost-claim")).json().job;
    const midPrint = (await enqueue(waiter, "mid-print")).json().job;
    await claim();
    await claim();
    await post(cashier, `/print/jobs/${midPrint.id}/printing`);
    await testDb.sql`
      update public.print_jobs
      set claimed_at = now() - interval '10 minutes', updated_at = now() - interval '10 minutes'
      where id in ${testDb.sql([lost.id, midPrint.id])}
    `;

    const reclaimed = (await claim()).json().job;
    assert.equal(reclaimed.id, lost.id, "the lost claim is handed out again");
    assert.equal(reclaimed.attempt_count, 1, "the lost attempt was refunded");

    const [abandoned] = await testDb.sql<{ status: string; error_message: string }[]>`
      select status, error_message from public.print_jobs where id = ${midPrint.id}
    `;
    assert.equal(abandoned!.status, "FAILED");
    assert.equal(abandoned!.error_message, "UNCERTAIN_STATE_NEEDS_REVIEW");
    await post(cashier, `/print/jobs/${lost.id}/complete`);
  });
});

describe("retries and reprints", () => {
  test("operators can request and clear a reprint on a failed job", async () => {
    const [failed] = await testDb.sql<{ id: string }[]>`
      select id from public.print_jobs where idempotency_key = 'flaky'
    `;
    const id = failed!.id;
    assert.equal((await post(waiter, `/print/jobs/${id}/reprint-request`, {})).statusCode, 403);

    const req = await post(cashier, `/print/jobs/${id}/reprint-request`, {
      reason: "Customer asked",
    });
    assert.equal(req.statusCode, 200);
    assert.equal(req.json().job.payload.meta.reprintRequestedReason, "Customer asked");
    assert.equal(req.json().job.payload.meta.station, "Kitchen", "existing meta is kept");

    const cleared = await app.inject({
      method: "DELETE",
      url: `/print/jobs/${id}/reprint-request`,
      headers: auth(cashier),
    });
    assert.equal(cleared.json().job.payload.meta.reprintRequestedBy, undefined);
  });

  test("retry puts a failed job back in the queue and clears its error", async () => {
    const [failed] = await testDb.sql<{ id: string }[]>`
      select id from public.print_jobs where idempotency_key = 'flaky'
    `;
    await post(cashier, `/print/jobs/${failed!.id}/reprint-request`, { reason: "again" });
    const res = await post(cashier, `/print/jobs/${failed!.id}/retry`);
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().job.status, "QUEUED");
    assert.equal(res.json().job.error_message, null);
    assert.equal(res.json().job.payload.meta.reprintRequestedBy, undefined);
  });

  test("printed jobs cannot be retried, but can be reprinted as a new job", async () => {
    const [printedJob] = await testDb.sql<{ id: string }[]>`
      select id from public.print_jobs where status = 'PRINTED' limit 1
    `;
    const id = printedJob!.id;
    assert.equal((await post(cashier, `/print/jobs/${id}/retry`)).statusCode, 409);
    assert.equal(
      (await post(cashier, `/print/jobs/${id}/reprint-request`, { reason: "x" })).statusCode,
      409,
    );

    const reprint = await post(waiter, `/print/jobs/${id}/reprint`, { reason: "Lost ticket" });
    assert.equal(reprint.statusCode, 201);
    const job = reprint.json().job;
    assert.equal(job.job_type, "REPRINT");
    assert.equal(job.reprint_of, id);
    assert.equal(job.reprint_reason, "Lost ticket");
    assert.equal(job.status, "QUEUED");
  });

  test("unknown jobs are 404", async () => {
    assert.equal((await post(cashier, "/print/jobs/PJ-NOPE/retry")).statusCode, 404);
    assert.equal(
      (await post(waiter, "/print/jobs/PJ-NOPE/reprint", { reason: "x" })).statusCode,
      404,
    );
  });
});

describe("tenant isolation", () => {
  test("restaurants share gateway codes and keys but never each other's jobs", async () => {
    const mine = await enqueue(otherCashier, "bono:o-1:kitchen");
    assert.equal(mine.statusCode, 201, "same idempotency key is new in another tenant");

    const bJobs = await app.inject({
      method: "GET",
      url: "/print/jobs",
      headers: auth(otherCashier),
    });
    assert.deepEqual(
      bJobs.json().jobs.map((j: { id: string }) => j.id),
      [mine.json().job.id],
    );

    const claimed = (await claim(otherCashier)).json().job;
    assert.equal(claimed.id, mine.json().job.id);
    assert.equal(
      (await claim(otherCashier)).json().job,
      null,
      "A's queued jobs are invisible to B",
    );

    const [aJob] = await testDb.sql<{ id: string }[]>`
      select id from public.print_jobs where tenant_id <> ${claimed.tenant_id} limit 1
    `;
    assert.equal((await post(otherCashier, `/print/jobs/${aJob!.id}/retry`)).statusCode, 404);
  });
});
