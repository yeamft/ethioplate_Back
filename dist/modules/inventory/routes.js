import { ALL_WRITER_ROLES, canWrite, STOCK_CONFIG_ROLES } from "../auth/permissions.js";
/** Stock settings and location policies are configuration; the rest is written in the background by many roles. */
const CONFIG_ROUTES = new Set(["/inventory/settings", "/inventory/location-policies"]);
import { z } from "zod";
import { appendLedger, deactivateGoats, deactivateItems, isForeignKeyViolation, isUniqueViolation, listDocuments, loadSnapshot, replaceLots, upsertDocuments, upsertGoats, upsertItems, upsertPolicies, upsertSettings, } from "./repository.js";
import { documentRowSchema, goatRowSchema, itemRowSchema, ledgerRowSchema, lotRowSchema, policyRowSchema, settingsRowSchema, } from "./schema.js";
const row = z.record(z.string(), z.unknown());
const savedSchema = z.object({ saved: z.array(z.string()), rejected: z.array(z.string()) });
const errorSchema = z.object({ error: z.string(), message: z.string() });
const idsBody = z.object({ ids: z.array(z.string().min(1).max(200)).min(1).max(5000) });
const BATCH_BODY_LIMIT = 10 * 1024 * 1024;
export const inventoryRoutes = async (app) => {
    app.addHook("preHandler", app.authenticate);
    app.addHook("preHandler", async (request, reply) => {
        if (reply.sent || request.method === "GET")
            return;
        const allowed = CONFIG_ROUTES.has(request.routeOptions.url ?? "")
            ? STOCK_CONFIG_ROLES
            : ALL_WRITER_ROLES;
        if (!canWrite(allowed, request.user.role)) {
            return reply.code(403).send({ error: "forbidden", message: "Not allowed for your role" });
        }
    });
    // Constraint violations are the client's data, not a server fault.
    app.setErrorHandler((error, request, reply) => {
        if (isForeignKeyViolation(error)) {
            return reply.code(409).send({
                error: "unknown_reference",
                message: "A row refers to an inventory item that does not exist.",
            });
        }
        if (error?.code === "23514") {
            return reply
                .code(400)
                .send({ error: "invalid_value", message: "A value is not allowed for this field." });
        }
        if (isUniqueViolation(error)) {
            return reply.code(409).send({
                error: "duplicate",
                message: "A row duplicates an existing one (e.g. a second policy for the same item and location).",
            });
        }
        throw error;
    });
    app.get("/inventory/snapshot", {
        schema: {
            response: {
                200: z.object({
                    items: z.array(row),
                    settings: row.nullable(),
                    policies: z.array(row),
                    lots: z.array(row),
                    ledger: z.array(row),
                    documents: z.array(row),
                    goatRegistrations: z.array(row),
                }),
            },
        },
    }, async (request) => loadSnapshot(app.sql, request.user.tid));
    app.get("/inventory/documents", {
        schema: {
            querystring: z.object({
                // Comma-separated document types, e.g. "Daily Store Purchase,Supplier Purchase Loan"
                types: z
                    .string()
                    .transform((s) => s
                    .split(",")
                    .map((t) => t.trim())
                    .filter(Boolean))
                    .pipe(z.array(z.string().max(200)).min(1).max(20)),
            }),
            response: { 200: z.object({ rows: z.array(row) }) },
        },
    }, async (request) => ({
        rows: await listDocuments(app.sql, request.user.tid, request.query.types),
    }));
    app.put("/inventory/items", {
        bodyLimit: BATCH_BODY_LIMIT,
        schema: {
            body: z.object({ rows: z.array(itemRowSchema).min(1).max(2000) }),
            response: { 200: savedSchema, 409: errorSchema },
        },
    }, async (request) => upsertItems(app.sql, request.user.tid, request.body.rows));
    app.post("/inventory/items/deactivate", { schema: { body: idsBody, response: { 200: z.object({ deactivated: z.number() }) } } }, async (request) => ({
        deactivated: await deactivateItems(app.sql, request.user.tid, request.body.ids),
    }));
    app.put("/inventory/settings", {
        schema: {
            body: z.object({ row: settingsRowSchema }),
            response: { 200: savedSchema },
        },
    }, async (request) => upsertSettings(app.sql, request.user.tid, request.body.row));
    app.put("/inventory/location-policies", {
        bodyLimit: BATCH_BODY_LIMIT,
        schema: {
            body: z.object({ rows: z.array(policyRowSchema).min(1).max(5000) }),
            response: { 200: savedSchema, 409: errorSchema },
        },
    }, async (request) => upsertPolicies(app.sql, request.user.tid, request.body.rows));
    app.put("/inventory/lots", {
        bodyLimit: BATCH_BODY_LIMIT,
        schema: {
            // The full current list; an empty list deactivates every lot.
            body: z.object({ rows: z.array(lotRowSchema).max(10_000) }),
            response: { 200: savedSchema, 409: errorSchema },
        },
    }, async (request) => replaceLots(app.sql, request.user.tid, request.body.rows));
    app.post("/inventory/ledger", {
        bodyLimit: BATCH_BODY_LIMIT,
        schema: {
            body: z.object({ rows: z.array(ledgerRowSchema).min(1).max(5000) }),
            response: {
                200: z.object({ inserted: z.array(z.string()), skipped: z.array(z.string()) }),
            },
        },
    }, async (request) => appendLedger(app.sql, request.user.tid, request.body.rows));
    app.put("/inventory/documents", {
        bodyLimit: BATCH_BODY_LIMIT,
        schema: {
            body: z.object({ rows: z.array(documentRowSchema).min(1).max(500) }),
            response: {
                200: z.object({
                    saved: z.array(z.string()),
                    // Incoming id → existing document id it was merged into (same type + number).
                    mergedInto: z.record(z.string(), z.string()),
                }),
            },
        },
    }, async (request) => upsertDocuments(app.sql, request.user.tid, request.body.rows));
    app.put("/inventory/goat-registrations", {
        schema: {
            body: z.object({ rows: z.array(goatRowSchema).min(1).max(1000) }),
            response: { 200: savedSchema, 409: errorSchema },
        },
    }, async (request) => upsertGoats(app.sql, request.user.tid, request.body.rows));
    app.post("/inventory/goat-registrations/deactivate", { schema: { body: idsBody, response: { 200: z.object({ deactivated: z.number() }) } } }, async (request) => ({
        deactivated: await deactivateGoats(app.sql, request.user.tid, request.body.ids),
    }));
};
//# sourceMappingURL=routes.js.map