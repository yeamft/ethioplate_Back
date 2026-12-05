import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { ALL_WRITER_ROLES } from "../auth/permissions.js";
import { MANAGER_ROLES } from "../auth/roles.js";
import { deleteOrder, listLiveOrders, listOrdersByIds, listOrdersPage, upsertOrders } from "./repository.js";
import { orderRowOutput, orderSaveResultSchema, orderSaveRowSchema } from "./schema.js";

const errorSchema = z.object({ error: z.string(), message: z.string() });
const dateKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD");

// Order batches carry line items, tickets and receipts as JSON.
const BATCH_BODY_LIMIT = 5 * 1024 * 1024;

export const orderRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook("preHandler", app.authenticate);

  app.post(
    "/orders/lookup",
    {
      schema: {
        body: z.object({ ids: z.array(z.string().min(1).max(200)).min(1).max(200) }),
        response: { 200: z.object({ rows: z.array(orderRowOutput) }) },
      },
    },
    async (request) => ({
      rows: await listOrdersByIds(app.sql, request.user.tid, request.body.ids),
    }),
  );

  app.get(
    "/orders/live",
    {
      schema: {
        querystring: z.object({
          closedSinceDays: z.coerce.number().int().min(0).max(365).default(30),
        }),
        response: { 200: z.object({ rows: z.array(orderRowOutput) }) },
      },
    },
    async (request) => {
      const rows = await listLiveOrders(app.sql, request.user.tid, request.query.closedSinceDays);
      return { rows };
    },
  );

  app.get(
    "/orders",
    {
      schema: {
        querystring: z
          .object({
            page: z.coerce.number().int().min(1).default(1),
            pageSize: z.coerce.number().int().min(1).max(500).default(50),
            // Comma-separated, e.g. "CLOSED,CANCELLED"
            status: z
              .string()
              .transform((s) =>
                s
                  .split(",")
                  .map((v) => v.trim())
                  .filter(Boolean),
              )
              // Any status name: older clients also ask for legacy names (ACCEPTED,
              // PREPARING, SERVED) that no stored order has; those just match nothing.
              .pipe(z.array(z.string().regex(/^[A-Z_ ]{1,40}$/)).max(20))
              .optional(),
            from: dateKey.optional(),
            to: dateKey.optional(),
          })
          .refine((q) => Boolean(q.from) === Boolean(q.to), {
            message: "from and to must be given together",
          })
          .refine((q) => !q.from || !q.to || q.from <= q.to, { message: "from must be <= to" }),
        response: {
          200: z.object({
            rows: z.array(orderRowOutput),
            page: z.number(),
            pageSize: z.number(),
            total: z.number(),
            pageCount: z.number(),
          }),
        },
      },
    },
    async (request) => {
      const { page, pageSize, status, from, to } = request.query;
      const { rows, total } = await listOrdersPage(app.sql, request.user.tid, {
        page,
        pageSize,
        statuses: status,
        fromDate: from,
        toDate: to,
      });
      return { rows, page, pageSize, total, pageCount: Math.max(1, Math.ceil(total / pageSize)) };
    },
  );

  app.put(
    "/orders",
    {
      preHandler: app.requireRole(...ALL_WRITER_ROLES),
      bodyLimit: BATCH_BODY_LIMIT,
      schema: {
        body: z.object({ rows: z.array(orderSaveRowSchema).min(1).max(200) }),
        response: {
          200: orderSaveResultSchema,
          409: orderSaveResultSchema.extend(errorSchema.shape),
        },
      },
    },
    async (request, reply) => {
      const result = await app.sql.begin((tx) =>
        upsertOrders(
          tx,
          request.user.tid,
          { id: request.user.sub, role: request.user.role },
          request.body.rows,
        ),
      );
      void app.realtime.rowsChanged(request.user.tid, "orders", result.saved);
      if (result.conflicts.length > 0) {
        request.log.info(
          { conflicts: result.conflicts.map((row) => row.id) },
          "orders changed on another device; returned for merge",
        );
      }
      if (result.forbidden.length > 0) {
        request.log.warn(
          { forbidden: result.forbidden.map((row) => row.id) },
          "orders refused for this user (not theirs, or unknown staff); not written",
        );
      }
      if (result.rejected.length > 0) {
        request.log.warn(
          { rejected: result.rejected },
          "order ids belong to another tenant; not written",
        );
        return reply.code(409).send({
          ...result,
          error: "conflict",
          message: "Some orders could not be saved.",
        });
      }
      return result;
    },
  );

  app.delete(
    "/orders/:id",
    {
      preHandler: app.requireRole(...MANAGER_ROLES),
      schema: {
        params: z.object({ id: z.string().min(1).max(100) }),
        response: { 204: z.null(), 404: errorSchema },
      },
    },
    async (request, reply) => {
      const deleted = await deleteOrder(app.sql, request.user.tid, request.params.id);
      if (!deleted) return reply.code(404).send({ error: "not_found", message: "Order not found" });
      app.realtime.rowsDeleted(request.user.tid, "orders", [request.params.id]);
      return reply.code(204).send(null);
    },
  );
};
