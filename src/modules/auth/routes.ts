import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Queryable } from "../../db/client.js";
import type { AccessTokenClaims } from "../../plugins/auth.js";
import {
  findActiveTenantIdBySlug,
  findActiveUserById,
  findUserByEmailPassword,
  findUserByLoginPassword,
  insertRefreshToken,
  lockRefreshTokenByHash,
  revokeRefreshFamily,
  revokeRefreshToken,
  touchLastSignIn,
  type StaffUser,
} from "./repository.js";

export const REFRESH_COOKIE = "ep_refresh";
const DEFAULT_TENANT_SLUG = "default";

export type AuthRoutesOptions = {
  accessTokenTtlSeconds: number;
  refreshTokenTtlDays: number;
  cookieSecure: boolean;
  cookieSameSite: "strict" | "lax" | "none";
  cookiePathPrefix: string;
};

const staffUserSchema = z.object({
  id: z.string(),
  tenantId: z.string(),
  tenantSlug: z.string(),
  tenantName: z.string(),
  platformAdmin: z.boolean(),
  platformOnly: z.boolean(),
  email: z.string().nullable(),
  name: z.string(),
  role: z.string(),
  branch: z.string(),
  avatar: z.string(),
  staffSalesAll: z.boolean(),
  assignedStore: z.string().nullable(),
  assignedInventoryLocations: z.array(z.string()),
});

const sessionSchema = z.object({
  accessToken: z.string(),
  tokenType: z.literal("Bearer"),
  expiresIn: z.number(),
  user: staffUserSchema,
});

const errorSchema = z.object({ error: z.string(), message: z.string() });

// Brute-force protection for the sign-in endpoints (per client IP).
const loginRateLimit = { rateLimit: { max: 10, timeWindow: "1 minute" } };

// POS sign-in: a whole restaurant's staff share one IP (the restaurant Wi-Fi),
// so 100 waiters starting a shift must not be refused. Successful sign-ins are
// only capped generously; wrong passwords are what brute force produces, so
// those are limited per IP and restaurant.
const posLoginRateLimit = { rateLimit: { max: 300, timeWindow: "1 minute" } };
const POS_FAILURES_MAX = 20;
const POS_FAILURE_WINDOW_MS = 10 * 60 * 1000;
const posFailures = new Map<string, { count: number; resetAt: number }>();

function posFailureState(key: string) {
  const now = Date.now();
  const state = posFailures.get(key);
  if (state && state.resetAt > now) return state;
  if (posFailures.size > 10_000) {
    for (const [k, v] of posFailures) if (v.resetAt <= now) posFailures.delete(k);
  }
  return null;
}

function recordPosFailure(key: string) {
  const state = posFailureState(key);
  if (state) state.count += 1;
  else posFailures.set(key, { count: 1, resetAt: Date.now() + POS_FAILURE_WINDOW_MS });
}

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

const invalidCredentials = (reply: FastifyReply) =>
  reply.code(401).send({ error: "invalid_credentials", message: "Incorrect sign-in details" });

export const authRoutes: FastifyPluginAsyncZod<AuthRoutesOptions> = async (app, opts) => {
  const refreshTtlMs = opts.refreshTokenTtlDays * 24 * 60 * 60 * 1000;
  const cookiePath = `${opts.cookiePathPrefix}/auth`;

  const setRefreshCookie = (reply: FastifyReply, token: string) =>
    reply.setCookie(REFRESH_COOKIE, token, {
      httpOnly: true,
      secure: opts.cookieSecure,
      sameSite: opts.cookieSameSite,
      path: cookiePath,
      maxAge: Math.floor(refreshTtlMs / 1000),
    });
    // new

  const clearRefreshCookie = (reply: FastifyReply) =>
    // Same attributes as when set: a cross-site (SameSite=None) cookie can only be
    // cleared by a Set-Cookie that is itself SameSite=None; Secure.
    reply.clearCookie(REFRESH_COOKIE, {
      httpOnly: true,
      secure: opts.cookieSecure,
      sameSite: opts.cookieSameSite,
      path: cookiePath,
    });

  async function issueRefreshToken(
    sql: Queryable,
    request: FastifyRequest,
    user: StaffUser,
    familyId: string,
  ) {
    const token = randomBytes(32).toString("base64url");
    await insertRefreshToken(sql, {
      familyId,
      userId: user.id,
      tenantId: user.tenantId,
      tokenHash: hashToken(token),
      expiresAt: new Date(Date.now() + refreshTtlMs),
      userAgent: request.headers["user-agent"]?.slice(0, 512) ?? null,
      ip: request.ip ?? null,
    });
    return token;
  }

  function sessionBody(user: StaffUser) {
    const claims: AccessTokenClaims = {
      sub: user.id,
      tid: user.tenantId,
      role: user.role,
      branch: user.branch,
      email: user.email,
    };
    return {
      accessToken: app.jwt.sign(claims),
      tokenType: "Bearer" as const,
      expiresIn: opts.accessTokenTtlSeconds,
      user,
    };
  }

  async function startSession(request: FastifyRequest, reply: FastifyReply, user: StaffUser) {
    const refreshToken = await issueRefreshToken(app.sql, request, user, randomUUID());
    await touchLastSignIn(app.sql, user.id);
    setRefreshCookie(reply, refreshToken);
    return sessionBody(user);
  }

  app.post(
    "/auth/login",
    {
      config: loginRateLimit,
      schema: {
        body: z.object({ email: z.string().trim().email(), password: z.string().min(1).max(200) }),
        response: { 200: sessionSchema, 401: errorSchema },
      },
    },
    async (request, reply) => {
      const user = await findUserByEmailPassword(
        app.sql,
        request.body.email,
        request.body.password,
      );
      if (!user) return invalidCredentials(reply);
      return startSession(request, reply, user);
    },
  );

  app.post(
    "/auth/login/password",
    {
      config: posLoginRateLimit,
      schema: {
        body: z.object({
          password: z.string().min(1).max(200),
          tenant: z.string().trim().min(1).max(100).default(DEFAULT_TENANT_SLUG),
        }),
        response: { 200: sessionSchema, 401: errorSchema, 409: errorSchema, 429: errorSchema },
      },
    },
    async (request, reply) => {
      const failureKey = `${request.ip}|${request.body.tenant.toLowerCase()}`;
      const failures = posFailureState(failureKey);
      if (failures && failures.count >= POS_FAILURES_MAX) {
        reply.header("retry-after", Math.ceil((failures.resetAt - Date.now()) / 1000));
        return reply.code(429).send({
          error: "too_many_attempts",
          message: "Too many wrong passwords from this device. Try again in a few minutes.",
        });
      }

      const tenantId = await findActiveTenantIdBySlug(app.sql, request.body.tenant);
      if (!tenantId) {
        recordPosFailure(failureKey);
        return invalidCredentials(reply);
      }

      const result = await findUserByLoginPassword(app.sql, tenantId, request.body.password);
      if (result.kind === "none") {
        recordPosFailure(failureKey);
        return invalidCredentials(reply);
      }
      if (result.kind === "ambiguous") {
        request.log.warn({ tenantId }, "password-only login matched more than one staff account");
        return reply.code(409).send({
          error: "ambiguous_password",
          message: "This password is used by more than one account. Ask a manager to reset it.",
        });
      }
      return startSession(request, reply, result.user);
    },
  );

  app.post(
    "/auth/refresh",
    { schema: { response: { 200: sessionSchema, 401: errorSchema } } },
    async (request, reply) => {
      const presented = request.cookies[REFRESH_COOKIE];
      if (!presented) {
        return reply.code(401).send({ error: "no_session", message: "Sign in required" });
      }

      const outcome = await app.sql.begin(async (tx) => {
        const row = await lockRefreshTokenByHash(tx, hashToken(presented));
        if (!row) return { kind: "invalid" as const };

        if (row.revoked) {
          // An already-rotated token came back: it was copied. End the whole session.
          await revokeRefreshFamily(tx, row.family_id);
          return { kind: "reused" as const, userId: row.user_id };
        }
        if (row.expired) return { kind: "invalid" as const };

        const user = await findActiveUserById(tx, row.user_id);
        if (!user) {
          await revokeRefreshFamily(tx, row.family_id);
          return { kind: "invalid" as const };
        }

        await revokeRefreshToken(tx, row.id);
        const token = await issueRefreshToken(tx, request, user, row.family_id);
        return { kind: "ok" as const, user, token };
      });

      if (outcome.kind !== "ok") {
        if (outcome.kind === "reused") {
          request.log.warn(
            { userId: outcome.userId },
            "refresh token reuse detected; session revoked",
          );
        }
        clearRefreshCookie(reply);
        return reply.code(401).send({ error: "session_expired", message: "Please sign in again" });
      }

      setRefreshCookie(reply, outcome.token);
      return sessionBody(outcome.user);
    },
  );

  app.post("/auth/logout", async (request, reply) => {
    const presented = request.cookies[REFRESH_COOKIE];
    if (presented) {
      await app.sql.begin(async (tx) => {
        const row = await lockRefreshTokenByHash(tx, hashToken(presented));
        if (row) await revokeRefreshFamily(tx, row.family_id);
      });
    }
    clearRefreshCookie(reply);
    return reply.code(204).send();
  });

  app.get(
    "/auth/me",
    {
      preHandler: app.authenticate,
      schema: { response: { 200: staffUserSchema, 401: errorSchema } },
    },
    async (request, reply) => {
      const user = await findActiveUserById(app.sql, request.user.sub);
      if (!user) {
        return reply.code(401).send({ error: "inactive", message: "Account is no longer active" });
      }
      return user;
    },
  );
};
