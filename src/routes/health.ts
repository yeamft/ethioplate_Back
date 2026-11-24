import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";

export const healthRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    "/health",
    { schema: { response: { 200: z.object({ status: z.literal("ok") }) } } },
    async () => ({ status: "ok" as const }),
  );

  app.get(
    "/health/db",
    {
      schema: {
        response: {
          200: z.object({ status: z.literal("ok"), latencyMs: z.number() }),
          503: z.object({ status: z.literal("error"), message: z.string() }),
        },
      },
    },
    async (_req, reply) => {
      const started = performance.now();
      try {
        await app.sql`select 1`;
        return { status: "ok" as const, latencyMs: Math.round(performance.now() - started) };
      } catch (error) {
        app.log.error({ err: error }, "database health check failed");
        return reply.code(503).send({ status: "error" as const, message: "database unavailable" });
      }
    },
  );
};
