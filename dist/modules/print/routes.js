import { z } from "zod";
import { PRINT_OPERATOR_ROLES } from "../auth/roles.js";
import { claimNextJob, completeJob, DEFAULT_GATEWAY_CODE, enqueueJob, failJob, findGateway, getJob, heartbeat, listJobs, markPrinting, queueStats, reprintJob, retryJob, setReprintRequest, } from "./repository.js";
const errorSchema = z.object({ error: z.string(), message: z.string() });
const row = z.record(z.string(), z.unknown());
const jobResponse = z.object({ job: row });
const gatewayCode = z
    .string()
    .trim()
    .min(1)
    .max(100)
    .transform((s) => s.toUpperCase());
const jobParams = z.object({ id: z.string().min(1).max(200) });
const codeParams = z.object({ code: gatewayCode });
const JOB_STATUSES = ["QUEUED", "CLAIMED", "PRINTING", "PRINTED", "FAILED", "CANCELLED"];
const notFound = { error: "not_found", message: "Print job not found." };
const printed = {
    error: "already_printed",
    message: "Printed jobs cannot be retried; request a reprint instead.",
};
export const printRoutes = async (app) => {
    const operators = app.requireRole(...PRINT_OPERATOR_ROLES);
    const actorOf = (user) => user.email ?? user.sub;
    const pushJob = (tenantId, id) => void app.realtime.rowsChanged(tenantId, "print_jobs", [id]);
    // ── Staff: queue, list, reprint ──────────────────────────────────────────
    app.post("/print/jobs", {
        preHandler: app.authenticate,
        schema: {
            body: z.object({
                jobType: z.enum(["STATION_BONO", "CUSTOMER_RECEIPT", "REPRINT", "TEST"]),
                payload: z.record(z.string(), z.unknown()),
                idempotencyKey: z.string().min(1).max(300),
                orderId: z.string().max(200).optional(),
                requestedBy: z.string().max(200).optional(),
                reprintOf: z.string().max(200).optional(),
                reprintReason: z.string().max(500).optional(),
                branch: z.string().trim().max(100).default("Main"),
                gatewayCode: gatewayCode.default(DEFAULT_GATEWAY_CODE),
            }),
            response: {
                200: jobResponse.extend({ created: z.boolean() }),
                201: jobResponse.extend({ created: z.boolean() }),
            },
        },
    }, async (request, reply) => {
        const result = await app.sql.begin((tx) => enqueueJob(tx, request.user.tid, {
            ...request.body,
            branch: request.body.branch || "Main",
        }));
        if (result.created)
            pushJob(request.user.tid, result.job.id);
        return reply.code(result.created ? 201 : 200).send(result);
    });
    app.get("/print/jobs", {
        preHandler: app.authenticate,
        schema: {
            querystring: z.object({
                status: z
                    .string()
                    .transform((s) => s
                    .split(",")
                    .map((v) => v.trim())
                    .filter(Boolean))
                    .pipe(z.array(z.enum(JOB_STATUSES)))
                    .optional(),
                gatewayId: z.string().max(200).optional(),
                limit: z.coerce.number().int().min(1).max(500).default(50),
            }),
            response: { 200: z.object({ jobs: z.array(row) }) },
        },
    }, async (request) => ({
        jobs: await listJobs(app.sql, request.user.tid, {
            statuses: request.query.status,
            gatewayId: request.query.gatewayId,
            limit: request.query.limit,
        }),
    }));
    app.post("/print/jobs/:id/reprint", {
        preHandler: app.authenticate,
        schema: {
            params: jobParams,
            body: z.object({
                reason: z.string().trim().min(1).max(500),
                requestedBy: z.string().max(200).optional(),
                branch: z.string().trim().max(100).default("Main"),
                gatewayCode: gatewayCode.default(DEFAULT_GATEWAY_CODE),
            }),
            response: { 201: jobResponse, 404: errorSchema },
        },
    }, async (request, reply) => {
        const tenantId = request.user.tid;
        const job = await app.sql.begin(async (tx) => {
            const source = await getJob(tx, tenantId, request.params.id);
            if (!source)
                return null;
            return reprintJob(tx, tenantId, source, {
                reason: request.body.reason,
                requestedBy: request.body.requestedBy ?? actorOf(request.user),
                gatewayCode: request.body.gatewayCode,
                branch: request.body.branch || "Main",
            });
        });
        if (!job)
            return reply.code(404).send(notFound);
        pushJob(request.user.tid, job.id);
        return reply.code(201).send({ job });
    });
    app.get("/print/gateways/:code", {
        preHandler: app.authenticate,
        schema: {
            params: codeParams,
            response: {
                200: z.object({
                    gateway: row.nullable(),
                    stats: z.object({
                        queued: z.number(),
                        failed: z.number(),
                        printing: z.number(),
                        lastPrintedAt: z.unknown(),
                    }),
                }),
            },
        },
    }, async (request) => {
        const gateway = await findGateway(app.sql, request.user.tid, request.params.code);
        const stats = gateway
            ? await queueStats(app.sql, request.user.tid, gateway.id)
            : { queued: 0, failed: 0, printing: 0, lastPrintedAt: null };
        return { gateway, stats };
    });
    // ── Operators: retry and reprint requests ────────────────────────────────
    app.post("/print/jobs/:id/retry", {
        preHandler: operators,
        schema: {
            params: jobParams,
            response: { 200: jobResponse, 404: errorSchema, 409: errorSchema },
        },
    }, async (request, reply) => {
        const result = await app.sql.begin((tx) => retryJob(tx, request.user.tid, request.params.id));
        if ("error" in result) {
            return result.error === "not_found"
                ? reply.code(404).send(notFound)
                : reply.code(409).send(printed);
        }
        pushJob(request.user.tid, result.job.id);
        return { job: result.job };
    });
    app.post("/print/jobs/:id/reprint-request", {
        preHandler: operators,
        schema: {
            params: jobParams,
            body: z.object({
                reason: z.string().trim().max(500).optional(),
                requestedBy: z.string().max(200).optional(),
            }),
            response: { 200: jobResponse, 404: errorSchema, 409: errorSchema },
        },
    }, async (request, reply) => {
        const result = await app.sql.begin((tx) => setReprintRequest(tx, request.user.tid, request.params.id, {
            requestedBy: request.body.requestedBy ?? actorOf(request.user),
            reason: request.body.reason || "Reprint requested for failed job",
        }));
        if ("error" in result) {
            return result.error === "not_found"
                ? reply.code(404).send(notFound)
                : reply.code(409).send({
                    error: "already_printed",
                    message: "Printed jobs cannot be requested for reprint.",
                });
        }
        pushJob(request.user.tid, result.job.id);
        return { job: result.job };
    });
    app.delete("/print/jobs/:id/reprint-request", {
        preHandler: operators,
        schema: { params: jobParams, response: { 200: jobResponse, 404: errorSchema } },
    }, async (request, reply) => {
        const result = await app.sql.begin((tx) => setReprintRequest(tx, request.user.tid, request.params.id, null));
        if ("error" in result)
            return reply.code(404).send(notFound);
        pushJob(request.user.tid, result.job.id);
        return { job: result.job };
    });
    // ── Gateway agent (runs as a print operator) ─────────────────────────────
    app.post("/print/gateways/:code/heartbeat", {
        preHandler: operators,
        schema: {
            params: codeParams,
            body: z.object({
                status: z.string().max(20).optional(),
                printerStatus: z.string().max(20).optional(),
            }),
            response: { 200: z.object({ gateway: row }), 404: errorSchema },
        },
    }, async (request, reply) => {
        const result = await app.sql.begin((tx) => heartbeat(tx, request.user.tid, request.params.code, request.user.sub, request.body.status, request.body.printerStatus));
        if (!result) {
            return reply.code(404).send({
                error: "unknown_gateway",
                message: `Unknown gateway code ${request.params.code}`,
            });
        }
        // Routine heartbeats only bump last_seen_at; clients poll for that. Pushing
        // every one would make every device refetch the queue twice a minute.
        const { gateway, changed } = result;
        if (changed) {
            void app.realtime.rowsChanged(request.user.tid, "print_gateways", [gateway.id]);
        }
        return { gateway };
    });
    app.post("/print/gateways/:code/claim", {
        preHandler: operators,
        schema: {
            params: codeParams,
            body: z.object({ workerId: z.string().trim().max(200).optional() }),
            response: { 200: z.object({ job: row.nullable() }), 404: errorSchema },
        },
    }, async (request, reply) => {
        const tenantId = request.user.tid;
        const gateway = await findGateway(app.sql, tenantId, request.params.code);
        if (!gateway) {
            return reply.code(404).send({
                error: "unknown_gateway",
                message: `Unknown gateway code ${request.params.code}`,
            });
        }
        const worker = request.body.workerId || request.user.sub;
        const job = await app.sql.begin((tx) => claimNextJob(tx, tenantId, gateway.id, worker));
        if (job)
            pushJob(tenantId, job.id);
        return { job };
    });
    const transitionBody = z
        .object({
        error: z.string().max(2000).optional(),
        requeue: z.boolean().default(false),
        /** fail: the printer was never reached, so the job is safe to print later. */
        notPrinted: z.boolean().default(false),
    })
        .default({ requeue: false, notPrinted: false });
    const transitionRoute = (path, run) => app.post(`/print/jobs/:id/${path}`, {
        preHandler: operators,
        schema: {
            params: jobParams,
            body: transitionBody,
            response: { 200: jobResponse, 409: errorSchema },
        },
    }, async (request, reply) => {
        const job = await run(request.user.tid, request.params.id, request.body);
        if (!job) {
            return reply.code(409).send({
                error: "invalid_state",
                message: `Job ${request.params.id} cannot be marked ${path} in its current state.`,
            });
        }
        pushJob(request.user.tid, job.id);
        return { job: job };
    });
    transitionRoute("printing", (tenantId, id) => app.sql.begin((tx) => markPrinting(tx, tenantId, id)));
    transitionRoute("fail", (tenantId, id, body) => app.sql.begin((tx) => failJob(tx, tenantId, id, body.error ?? null, body.requeue, body.notPrinted)));
    // Completing also claims the gateway's next job when asked, so a busy agent
    // needs two round trips per ticket (printing, complete+claim) instead of four.
    app.post("/print/jobs/:id/complete", {
        preHandler: operators,
        schema: {
            params: jobParams,
            body: z
                .object({
                claimNext: z.boolean().default(false),
                workerId: z.string().trim().max(200).optional(),
            })
                .default({ claimNext: false }),
            response: {
                200: jobResponse.extend({ next: row.nullable().optional() }),
                409: errorSchema,
            },
        },
    }, async (request, reply) => {
        const tenantId = request.user.tid;
        const job = await app.sql.begin((tx) => completeJob(tx, tenantId, request.params.id));
        if (!job) {
            return reply.code(409).send({
                error: "invalid_state",
                message: `Job ${request.params.id} cannot be marked complete in its current state.`,
            });
        }
        pushJob(tenantId, job.id);
        if (!request.body.claimNext)
            return { job };
        const worker = request.body.workerId || request.user.sub;
        const next = await app.sql.begin((tx) => claimNextJob(tx, tenantId, job.gateway_id, worker));
        if (next)
            pushJob(tenantId, next.id);
        return { job, next };
    });
};
//# sourceMappingURL=routes.js.map