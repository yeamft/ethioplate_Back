import cookie from "@fastify/cookie";
import jwt from "@fastify/jwt";
export async function registerAuth(app, opts) {
    await app.register(cookie);
    await app.register(jwt, {
        secret: opts.jwtSecret,
        sign: { algorithm: "HS256", expiresIn: opts.accessTokenTtlSeconds },
        verify: { algorithms: ["HS256"] },
    });
    app.decorate("authenticate", async (request, reply) => {
        try {
            await request.jwtVerify();
        }
        catch {
            return reply.code(401).send({ error: "unauthorized", message: "Sign in required" });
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