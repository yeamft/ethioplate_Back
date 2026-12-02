import cookie from "@fastify/cookie";
import jwt from "@fastify/jwt";
import { restaurantEnabled } from "../modules/platform/settings.js";
/** How long a restaurant's active flag is trusted before it is read again. */
const TENANT_ACTIVE_TTL_MS = 30_000;
export async function registerAuth(app, opts) {
    await app.register(cookie);
    await app.register(jwt, {
        secret: opts.jwtSecret,
        sign: { algorithm: "HS256", expiresIn: opts.accessTokenTtlSeconds },
        verify: { algorithms: ["HS256"] },
    });
    const tenantState = new Map();
    async function tenantOf(tenantId) {
        const cached = tenantState.get(tenantId);
        if (cached && Date.now() - cached.at < TENANT_ACTIVE_TTL_MS)
            return cached;
        const [row] = await app.sql `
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
    app.decorate("setTenantActive", (tenantId, active) => {
        const known = tenantState.get(tenantId);
        tenantState.set(tenantId, { active, platform: known?.platform ?? false, at: Date.now() });
    });
    app.decorate("authenticate", async (request, reply) => {
        try {
            await request.jwtVerify();
        }
        catch {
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
            !await restaurantEnabled(app.sql, request.user.tid)) {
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
    app.decorate("requireRole", (...roles) => {
        const allowed = new Set(roles);
        return async (request, reply) => {
            await app.authenticate(request, reply);
            if (reply.sent)
                return reply;
            if (!allowed.has(request.user.role)) {
                return reply.code(403).send({ error: "forbidden", message: "Not allowed for your role" });
            }
        };
    });
}
//# sourceMappingURL=auth.js.map