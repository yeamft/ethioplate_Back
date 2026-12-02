import cookie from "@fastify/cookie";
import jwt from "@fastify/jwt";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { configureLoginLookup } from "../modules/auth/login-lookup.js";
import { restaurantEnabled } from "../modules/platform/settings.js";

// Claims carried in every access token. Kept small: anything that can change
// (name, assignments, active flag) is read fresh from the database.
export type AccessTokenClaims = {
  sub: string;
  tid: string;
  role: string;
  branch: string;
  email: string | null;
};

declare module "@fastify/jwt" {
  interface FastifyJWT {
    payload: AccessTokenClaims;
    user: AccessTokenClaims;
  }
}

declare module "fastify" {
  interface FastifyInstance {
    authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    requireRole: (
      ...roles: string[]
    ) => (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    /** Records a restaurant's new active flag so its signed-in staff are let in or out at once. */
    setTenantActive: (tenantId: string, active: boolean) => void;
    /** Forgets cached multi-restaurant decisions (after the platform setting changes). */
    clearRestaurantModeCache: () => void;
  }
}

/** How long a restaurant's active flag is trusted before it is read again. */
const TENANT_ACTIVE_TTL_MS = 30_000;

export type AuthPluginOptions = {
  jwtSecret: string;
  accessTokenTtlSeconds: number;
};

export async function registerAuth(app: FastifyInstance, opts: AuthPluginOptions) {
  configureLoginLookup(opts.jwtSecret);
  await app.register(cookie);
  await app.register(jwt, {
    secret: opts.jwtSecret,
    sign: { algorithm: "HS256", expiresIn: opts.accessTokenTtlSeconds },
    verify: { algorithms: ["HS256"] },
  });

  // A suspended restaurant is shut out even while its staff still hold
  // unexpired access tokens. Cached briefly so this is not a query per request.
  type TenantState = { active: boolean; platform: boolean; at: number };
  const tenantState = new Map<string, TenantState>();
  async function tenantOf(tenantId: string): Promise<TenantState> {
    const cached = tenantState.get(tenantId);
    if (cached && Date.now() - cached.at < TENANT_ACTIVE_TTL_MS) return cached;
    const [row] = await app.sql<{ active: boolean; kind: string }[]>`
      select active, kind from public.tenants where id = ${tenantId}
    `;
    const state = {
      active: Boolean(row?.active),
      platform: row?.kind === "platform",
      at: Date.now(),
    };
    tenantState.set(tenantId, state);
    return state;
  }
  app.decorate("setTenantActive", (tenantId: string, active: boolean) => {
    const known = tenantState.get(tenantId);
    tenantState.set(tenantId, { active, platform: known?.platform ?? false, at: Date.now() });
  });

  // Whether multi-restaurant mode lets this restaurant in. It was one query on
  // every request; cached like the active flag and cleared when the setting changes.
  const modeAllowed = new Map<string, { ok: boolean; at: number }>();
  async function restaurantAllowed(tenantId: string) {
    const cached = modeAllowed.get(tenantId);
    if (cached && Date.now() - cached.at < TENANT_ACTIVE_TTL_MS) return cached.ok;
    const ok = await restaurantEnabled(app.sql, tenantId);
    modeAllowed.set(tenantId, { ok, at: Date.now() });
    return ok;
  }
  app.decorate("clearRestaurantModeCache", () => modeAllowed.clear());

  app.decorate("authenticate", async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      await request.jwtVerify();
    } catch {
      return reply.code(401).send({ error: "unauthorized", message: "Sign in required" });
    }
    const tenant = await tenantOf(request.user.tid);
    if (!tenant.active) {
      return reply
        .code(401)
        .send({ error: "restaurant_suspended", message: "This restaurant is suspended" });
    }
    // Platform accounts manage restaurants; they have no restaurant data of their own.
    const route = request.routeOptions.url ?? request.url;
    if (!route.startsWith("/platform") && !route.startsWith("/auth") &&
        !await restaurantAllowed(request.user.tid)) {
      return reply.code(403).send({
        error: "multi_restaurant_disabled",
        message: "Multi-restaurant mode is disabled. Contact a platform administrator.",
      });
    }
    if (tenant.platform && !route.startsWith("/platform") && !route.startsWith("/auth")) {
      return reply.code(403).send({
        error: "platform_account",
        message: "Platform accounts manage restaurants and cannot use restaurant screens",
      });
    }
  });

  app.decorate("requireRole", (...roles: string[]) => {
    const allowed = new Set(roles);
    return async (request: FastifyRequest, reply: FastifyReply) => {
      await app.authenticate(request, reply);
      if (reply.sent) return reply;
      if (!allowed.has(request.user.role)) {
        return reply.code(403).send({ error: "forbidden", message: "Not allowed for your role" });
      }
    };
  });
}
