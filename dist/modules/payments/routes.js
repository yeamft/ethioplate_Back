import { z } from "zod";
import { POS_ROLES } from "../auth/permissions.js";
import { upsertResultSchema } from "../orders/schema.js";
import { listPayments, upsertPayments } from "./repository.js";
import { paymentRowSchema } from "./schema.js";
const DEFAULT_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
export const paymentRoutes = async (app) => {
    app.addHook("preHandler", app.authenticate);
    app.get("/payments", {
        schema: {
            querystring: z.object({
                // ISO timestamp; defaults to the last 7 days (dashboard / POS window).
                since: z.iso.datetime({ offset: true }).optional(),
                until: z.iso.datetime({ offset: true }).optional(),
                page: z.coerce.number().int().min(1).default(1),
                pageSize: z.coerce.number().int().min(1).max(1000).default(1000),
            }),
            response: {
                200: z.object({
                    rows: z.array(z.record(z.string(), z.unknown())),
                    page: z.number(),
                    pageSize: z.number(),
                    total: z.number(),
                    pageCount: z.number(),
                }),
            },
        },
    }, async (request) => {
        const { page, pageSize } = request.query;
        const since = request.query.since ?? new Date(Date.now() - DEFAULT_LOOKBACK_MS).toISOString();
        const { rows, total } = await listPayments(app.sql, request.user.tid, {
            since,
            until: request.query.until,
            page,
            pageSize,
        });
        return { rows, page, pageSize, total, pageCount: Math.max(1, Math.ceil(total / pageSize)) };
    });
    app.put("/payments", {
        preHandler: app.requireRole(...POS_ROLES),
        schema: {
            body: z.object({ rows: z.array(paymentRowSchema).min(1).max(500) }),
            response: {
                200: upsertResultSchema,
                409: upsertResultSchema.extend({ error: z.string(), message: z.string() }),
            },
        },
    }, async (request, reply) => {
        const result = await upsertPayments(app.sql, request.user.tid, request.body.rows);
        void app.realtime.rowsChanged(request.user.tid, "payments_ledger", result.saved);
        if (result.rejected.length > 0) {
            request.log.warn({ rejected: result.rejected }, "payments rejected (other tenant's payment id or order)");
            return reply.code(409).send({
                ...result,
                error: "conflict",
                message: "Some payments could not be saved.",
            });
        }
        return result;
    });
};
//# sourceMappingURL=routes.js.map