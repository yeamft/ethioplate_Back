import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyError, type FastifyServerOptions } from "fastify";
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import type { Db, Sql } from "./db/client.js";
import type { Env } from "./env.js";
import { authRoutes } from "./modules/auth/routes.js";
import { catalogRoutes } from "./modules/catalog/routes.js";
import { inventoryRoutes } from "./modules/inventory/routes.js";
import { moduleRecordRoutes } from "./modules/module-records/routes.js";
import { orderRoutes } from "./modules/orders/routes.js";
import { paymentRoutes } from "./modules/payments/routes.js";
import { platformRoutes } from "./modules/platform/routes.js";
import { printRoutes } from "./modules/print/routes.js";
import { publicRoutes } from "./modules/public/routes.js";
import { pwaRoutes } from "./modules/public/pwa-routes.js";
import { staffRoutes } from "./modules/staff/routes.js";
import { registerAuth } from "./plugins/auth.js";
import { registerDb } from "./plugins/db.js";
import { healthRoutes } from "./routes/health.js";
import { registerRealtime } from "./realtime/index.js";
import { createRequire } from "node:module";

/** pino-pretty is a devDependency; production images prune it. */
function hasPinoPretty(): boolean {
  try {
    createRequire(import.meta.url).resolve("pino-pretty");
    return true;
  } catch {
    return false;
  }
}

export type BuildAppOptions = {
  env: Pick<
    Env,
    | "CORS_ORIGIN"
    | "LOG_LEVEL"
    | "NODE_ENV"
    | "TRUST_PROXY"
    | "JWT_SECRET"
    | "ACCESS_TOKEN_TTL_SECONDS"
    | "REFRESH_TOKEN_TTL_DAYS"
    | "COOKIE_SECURE"
    | "COOKIE_SAME_SITE"
    | "COOKIE_PATH_PREFIX"
  >;
  db: Db;
  sql: Sql;
  logger?: FastifyServerOptions["logger"];
  /** How often sockets with expired tokens are dropped (default 30 s). */
  realtimeExpirySweepMs?: number;
};

export async function buildApp({ env, db, sql, logger, realtimeExpirySweepMs }: BuildAppOptions) {
  const app = Fastify({
    trustProxy: env.TRUST_PROXY,
    logger: logger ?? {
      level: env.LOG_LEVEL,
      transport:
        env.NODE_ENV === "development" && hasPinoPretty()
          ? { target: "pino-pretty", options: { singleLine: true } }
          : undefined,
      redact: ["req.headers.authorization", "req.headers.cookie", 'res.headers["set-cookie"]'],
    },
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // Client errors (validation, 4xx) pass through; unexpected failures are logged
  // in full but never leak internals (SQL, stack details) to the caller.
  app.setErrorHandler<FastifyError>((error, request, reply) => {
    const statusCode = error.statusCode ?? 500;
    if (statusCode < 500) return reply.send(error);
    request.log.error({ err: error }, "unhandled error");
    return reply
      .code(statusCode)
      .send({ error: "internal_error", message: "Something went wrong. Please try again." });
  });

  const corsOrigins = env.CORS_ORIGIN.split(",")
    .map((o) => o.trim())
    .filter(Boolean);
  // CORS_ORIGIN=* accepts any browser origin (the request's origin is echoed
  // back, as credentials rule out a literal "*").
  const allowAnyOrigin = corsOrigins.includes("*");
  await app.register(cors, {
    origin: allowAnyOrigin ? true : corsOrigins,
    credentials: true,
    // @fastify/cors only allows GET/HEAD/POST by default; browsers would then
    // refuse every PUT/DELETE (saving menus, tables, orders, staff, stock...).
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
  });

  // Opt-in per route via `config.rateLimit`.
  await app.register(rateLimit, { global: false });

  registerDb(app, db, sql);
  await registerAuth(app, {
    jwtSecret: env.JWT_SECRET,
    accessTokenTtlSeconds: env.ACCESS_TOKEN_TTL_SECONDS,
  });

  registerRealtime(app, {
    origins: allowAnyOrigin ? true : corsOrigins,
    expirySweepMs: realtimeExpirySweepMs,
  });

  await app.register(healthRoutes);
  await app.register(authRoutes, {
    accessTokenTtlSeconds: env.ACCESS_TOKEN_TTL_SECONDS,
    refreshTokenTtlDays: env.REFRESH_TOKEN_TTL_DAYS,
    // SameSite=None is only accepted on Secure cookies.
    cookieSecure:
      env.COOKIE_SAME_SITE === "none" || (env.COOKIE_SECURE ?? env.NODE_ENV === "production"),
    cookieSameSite: env.COOKIE_SAME_SITE,
    cookiePathPrefix: env.COOKIE_PATH_PREFIX,
  });
  await app.register(orderRoutes);
  await app.register(paymentRoutes);
  await app.register(moduleRecordRoutes);
  await app.register(inventoryRoutes);
  await app.register(catalogRoutes);
  await app.register(publicRoutes);
  await app.register(pwaRoutes, { appOrigins: corsOrigins, allowAnyOrigin });
  await app.register(staffRoutes);
  await app.register(printRoutes);
  await app.register(platformRoutes);

  return app;
}
