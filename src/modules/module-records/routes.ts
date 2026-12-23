import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  getRecord,
  isImmutableLedgerError,
  listActiveRecords,
  replaceRecords,
} from "./repository.js";
import { canWrite, moduleWriteRoles } from "../auth/permissions.js";
import { guardModuleWrite } from "./guards.js";

const errorSchema = z.object({ error: z.string(), message: z.string() });

// e.g. "stock-items", "daily-purchases", "__meta__"
const moduleKey = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "invalid module key");
const recordId = z.string().min(1).max(200);

// Modules are synced as whole lists (the stock ledger can be large).
const SYNC_BODY_LIMIT = 20 * 1024 * 1024;

export const moduleRecordRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook("preHandler", app.authenticate);

  app.get(
    "/modules/records",
    {
      schema: {
        querystring: z.object({
          keys: z
            .string()
            .transform((s) => [
              ...new Set(
                s
                  .split(",")
                  .map((k) => k.trim())
                  .filter(Boolean),
              ),
            ])
            .pipe(z.array(moduleKey).min(1).max(50)),
        }),
        response: {
          200: z.object({
            rows: z.array(
              z.object({ module_key: z.string(), record_id: z.string(), data: z.unknown() }),
            ),
          }),
        },
      },
    },
    async (request) => {
      const rows = await listActiveRecords(app.sql, request.user.tid, request.query.keys);
      return { rows };
    },
  );

  app.get(
    "/modules/:key/records/:id",
    {
      schema: {
        params: z.object({ key: moduleKey, id: recordId }),
        response: {
          200: z.object({ record_id: z.string(), data: z.unknown(), active: z.boolean() }),
          404: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const record = await getRecord(
        app.sql,
        request.user.tid,
        request.params.key,
        request.params.id,
      );
      if (!record) return reply.code(404).send({ error: "not_found", message: "Record not found" });
      return record;
    },
  );

  app.put(
    "/modules/:key/records",
    {
      bodyLimit: SYNC_BODY_LIMIT,
      schema: {
        params: z.object({ key: moduleKey }),
        body: z.object({
          records: z.array(z.looseObject({ id: recordId })).max(10_000),
          removedIds: z.array(recordId).max(10_000).default([]),
          deactivateAll: z.boolean().default(false),
        }),
        response: {
          200: z.object({ saved: z.number(), deactivated: z.number() }),
          403: errorSchema,
          409: errorSchema,
        },
      },
    },
    async (request, reply) => {
      if (!canWrite(moduleWriteRoles(request.params.key), request.user.role)) {
        return reply.code(403).send({ error: "forbidden", message: "Not allowed for your role" });
      }
      try {
        const body = await guardModuleWrite(
          app.sql,
          request.user.tid,
          request.params.key,
          request.body,
          request.user.role,
        );
        const result = await replaceRecords(app.sql, request.user.tid, request.params.key, body);
        app.realtime.moduleChanged(request.user.tid, request.params.key);
        return result;
      } catch (error) {
        if (isImmutableLedgerError(error)) {
          return reply.code(409).send({
            error: "immutable_ledger",
            message:
              "Posted stock ledger entries cannot be edited or deleted. Post a cancellation reversal voucher instead.",
          });
        }
        throw error;
      }
    },
  );
};
