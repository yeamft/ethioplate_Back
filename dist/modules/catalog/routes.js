import { z } from "zod";
import { isLiveTable } from "../../realtime/index.js";
import { COLLECTIONS } from "./collections.js";
import { deactivateRows, listRows, saveRows } from "./repository.js";
const DEFAULT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const BATCH_BODY_LIMIT = 10 * 1024 * 1024;
const errorSchema = z.object({ error: z.string(), message: z.string() });
const pgCode = (error) => error?.code;
export const catalogRoutes = async (app) => {
    app.addHook("preHandler", app.authenticate);
    app.setErrorHandler((error, _request, reply) => {
        if (pgCode(error) === "23503") {
            return reply.code(409).send({
                error: "unknown_reference",
                message: "A row refers to something that does not exist (e.g. a menu item's station).",
            });
        }
        if (pgCode(error) === "23505") {
            return reply.code(409).send({
                error: "duplicate",
                message: "A row duplicates an existing one (e.g. a document number already in use).",
            });
        }
        if (pgCode(error) === "23502") {
            return reply.code(400).send({
                error: "missing_value",
                message: "A required field is missing (new rows need every required field).",
            });
        }
        if (pgCode(error) === "23514") {
            return reply.code(400).send({
                error: "invalid_value",
                message: "A value is not allowed for this field.",
            });
        }
        throw error;
    });
    for (const [name, collection] of Object.entries(COLLECTIONS)) {
        const c = collection;
        const base = `/catalog/${name}`;
        const live = isLiveTable(c.table) ? c.table : null;
        app.get(base, {
            schema: {
                querystring: c.windowed
                    ? z.object({
                        since: z.iso.datetime({ offset: true }).optional(),
                        until: z.iso.datetime({ offset: true }).optional(),
                    })
                    : z.object({}),
                response: { 200: z.object({ rows: z.array(z.record(z.string(), z.unknown())) }) },
            },
        }, async (request) => {
            const query = request.query;
            const window = c.windowed
                ? {
                    since: query.since ?? new Date(Date.now() - DEFAULT_WINDOW_MS).toISOString(),
                    until: query.until,
                }
                : null;
            return { rows: await listRows(app.sql, c, request.user.tid, window) };
        });
        app.put(base, {
            bodyLimit: BATCH_BODY_LIMIT,
            schema: {
                body: z
                    .object({
                    rows: z.array(c.schema).max(5000),
                    replace: z.boolean().default(false),
                })
                    .refine((b) => !b.replace || c.replaceable, {
                    message: `replace is not supported for ${name}`,
                })
                    .refine((b) => b.replace || b.rows.length > 0, { message: "rows must not be empty" }),
                response: {
                    200: z.object({
                        saved: z.array(z.string()),
                        rejected: z.array(z.string()),
                        deactivated: z.number(),
                    }),
                    409: errorSchema,
                },
            },
        }, async (request) => {
            const body = request.body;
            const { deactivatedKeys, ...result } = await saveRows(app.sql, c, request.user.tid, body.rows, body.replace);
            if (live)
                void app.realtime.rowsChanged(request.user.tid, live, [
                    ...result.saved,
                    ...deactivatedKeys,
                ]);
            return result;
        });
        if (c.softDelete) {
            app.post(`${base}/deactivate`, {
                schema: {
                    body: z.object({ keys: z.array(z.string().min(1).max(200)).min(1).max(5000) }),
                    response: { 200: z.object({ deactivated: z.number() }) },
                },
            }, async (request) => {
                const keys = await deactivateRows(app.sql, c, request.user.tid, request.body.keys);
                if (live)
                    void app.realtime.rowsChanged(request.user.tid, live, keys);
                return { deactivated: keys.length };
            });
        }
    }
};
//# sourceMappingURL=routes.js.map