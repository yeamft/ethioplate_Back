import { z } from "zod";
import { createPlatformAdmin, createRestaurantAdmin } from "../../db/bootstrap.js";
import { loginPasswordTaken, revokeSessions } from "../staff/repository.js";
import { DEFAULT_RESTAURANT_SLUG, readPlatformSettings } from "./settings.js";
// Platform administration: the restaurants hosted on this EthioPlate install.
// Only accounts listed in public.platform_admins may use these routes; the
// check reads the database on every call, so revoking access is immediate.
const errorSchema = z.object({ error: z.string(), message: z.string() });
const restaurantSchema = z.object({
    id: z.string(),
    slug: z.string(),
    name: z.string(),
    active: z.boolean(),
    createdAt: z.string(),
    staffCount: z.number(),
    adminCount: z.number(),
    lastOrderAt: z.string().nullable(),
    ordersLast30Days: z.number(),
    paymentsLast30Days: z.number(),
});
const adminInput = z.object({
    email: z.string().trim().toLowerCase().email(),
    name: z.string().trim().min(1).max(200),
    password: z.string().min(8).max(200),
});
const STATUS = {
    invalid_slug: 400,
    invalid_email: 400,
    invalid_name: 400,
    weak_password: 400,
    slug_taken: 409,
    email_in_use: 409,
    password_in_use: 409,
    multi_restaurant_disabled: 409,
};
const iso = (value) => value == null ? null : value instanceof Date ? value.toISOString() : String(value);
export const platformRoutes = async (app) => {
    async function platformAdminsOnly(request, reply) {
        await app.authenticate(request, reply);
        if (reply.sent)
            return reply;
        const [row] = await app.sql `
      select 1 from public.platform_admins pa
      join public.profiles p on p.id = pa.user_id
      where pa.user_id = ${request.user.sub} and p.active
    `;
        if (!row) {
            return reply
                .code(403)
                .send({ error: "forbidden", message: "Only platform administrators can do this" });
        }
    }
    const settingsSchema = z.object({
        multiRestaurantEnabled: z.boolean(),
        defaultRestaurantSlug: z.string(),
    });
    app.get("/platform/settings", {
        preHandler: platformAdminsOnly,
        schema: { response: { 200: settingsSchema } },
    }, async () => readPlatformSettings(app.sql));
    app.patch("/platform/settings", {
        preHandler: platformAdminsOnly,
        schema: {
            body: z.object({ multiRestaurantEnabled: z.boolean() }).strict(),
            response: { 200: settingsSchema },
        },
    }, async (request) => {
        const enabled = request.body.multiRestaurantEnabled;
        await app.sql.begin(async (tx) => {
            await tx `
        update public.platform_settings
        set multi_restaurant_enabled = ${enabled}, updated_at = now() where id = true
      `;
            if (!enabled) {
                await tx `
          update public.auth_refresh_tokens set revoked_at = now()
          where revoked_at is null and tenant_id in (
            select id from public.tenants where kind = 'restaurant' and slug <> ${DEFAULT_RESTAURANT_SLUG}
          ) and user_id not in (select user_id from public.platform_admins)
        `;
            }
        });
        if (!enabled) {
            const tenants = await app.sql `
        select id from public.tenants where kind = 'restaurant' and slug <> ${DEFAULT_RESTAURANT_SLUG}
      `;
            for (const tenant of tenants)
                app.realtime.disconnectTenant(tenant.id);
        }
        return readPlatformSettings(app.sql);
    });
    async function listRestaurants(id) {
        const rows = await app.sql `
      select t.id, t.slug, t.name, t.active, t.created_at,
        (select count(*)::int from public.profiles p where p.tenant_id = t.id and p.active)
          as staff_count,
        (select count(*)::int from public.profiles p
          where p.tenant_id = t.id and p.active and p.role = 'Administrator') as admin_count,
        (select max(o.created_at) from public.orders o where o.tenant_id = t.id) as last_order_at,
        (select count(*)::int from public.orders o
          where o.tenant_id = t.id and o.status <> 'CANCELLED'
            and o.created_at >= now() - interval '30 days') as orders_30d,
        (select coalesce(sum(l.amount), 0)::text from public.payments_ledger l
          where l.tenant_id = t.id and l.created_at >= now() - interval '30 days') as payments_30d
      from public.tenants t
      where t.kind = 'restaurant'
        and (${id ?? null}::uuid is null or t.id = ${id ?? null}::uuid)
      order by t.created_at, t.slug
    `;
        return rows.map((r) => ({
            id: r.id,
            slug: r.slug,
            name: r.name,
            active: r.active,
            createdAt: iso(r.created_at),
            staffCount: r.staff_count,
            adminCount: r.admin_count,
            lastOrderAt: iso(r.last_order_at),
            ordersLast30Days: r.orders_30d,
            paymentsLast30Days: Number(r.payments_30d),
        }));
    }
    app.get("/platform/restaurants", {
        preHandler: platformAdminsOnly,
        schema: { response: { 200: z.object({ restaurants: z.array(restaurantSchema) }) } },
    }, async () => ({ restaurants: await listRestaurants() }));
    app.post("/platform/restaurants", {
        preHandler: platformAdminsOnly,
        schema: {
            body: z.object({
                slug: z.string().trim().toLowerCase().min(1).max(64),
                name: z.string().trim().min(1).max(200),
                admin: adminInput,
            }),
            response: { 201: restaurantSchema, 400: errorSchema, 409: errorSchema },
        },
    }, async (request, reply) => {
        const { slug, name, admin } = request.body;
        const result = await createRestaurantAdmin(app.sql, {
            slug,
            name,
            requireNew: true,
            adminEmail: admin.email,
            adminName: admin.name,
            adminPassword: admin.password,
        });
        if (!result.ok) {
            return reply
                .code(STATUS[result.error] ?? 400)
                .send({ error: result.error, message: result.message });
        }
        const [restaurant] = await listRestaurants(result.tenantId);
        return reply.code(201).send(restaurant);
    });
    app.patch("/platform/restaurants/:id", {
        preHandler: platformAdminsOnly,
        schema: {
            params: z.object({ id: z.string().uuid() }),
            body: z
                .object({
                name: z.string().trim().min(1).max(200).optional(),
                active: z.boolean().optional(),
            })
                .refine((b) => b.name !== undefined || b.active !== undefined, {
                message: "Nothing to change",
            }),
            response: { 200: restaurantSchema, 400: errorSchema, 404: errorSchema },
        },
    }, async (request, reply) => {
        const { id } = request.params;
        const { name, active } = request.body;
        if (active === false && id === request.user.tid) {
            return reply.code(400).send({
                error: "own_restaurant",
                message: "You cannot suspend the restaurant your own account belongs to.",
            });
        }
        const updated = await app.sql.begin(async (tx) => {
            const rows = await tx `
          update public.tenants set
            name = coalesce(${name ?? null}, name),
            active = coalesce(${active ?? null}::boolean, active),
            updated_at = now()
          where id = ${id} and kind = 'restaurant'
          returning id
        `;
            if (rows.length === 0)
                return false;
            // Suspended: every signed-in device must sign in again (and cannot).
            if (active === false) {
                await tx `
            update public.auth_refresh_tokens set revoked_at = now()
            where tenant_id = ${id} and revoked_at is null
          `;
            }
            return true;
        });
        if (!updated) {
            return reply.code(404).send({ error: "not_found", message: "Restaurant not found" });
        }
        if (active !== undefined)
            app.setTenantActive(id, active);
        if (active === false)
            app.realtime.disconnectTenant(id);
        const [restaurant] = await listRestaurants(id);
        return restaurant;
    });
    app.post("/platform/restaurants/:id/admins", {
        preHandler: platformAdminsOnly,
        schema: {
            params: z.object({ id: z.string().uuid() }),
            body: adminInput,
            response: {
                201: z.object({ id: z.string(), email: z.string() }),
                400: errorSchema,
                404: errorSchema,
                409: errorSchema,
            },
        },
    }, async (request, reply) => {
        const [tenant] = await app.sql `
        select slug from public.tenants where id = ${request.params.id} and kind = 'restaurant'
      `;
        if (!tenant) {
            return reply.code(404).send({ error: "not_found", message: "Restaurant not found" });
        }
        const result = await createRestaurantAdmin(app.sql, {
            slug: tenant.slug,
            adminEmail: request.body.email,
            adminName: request.body.name,
            adminPassword: request.body.password,
        });
        if (!result.ok) {
            return reply
                .code(STATUS[result.error] ?? 400)
                .send({ error: result.error, message: result.message });
        }
        return reply.code(201).send({ id: result.userId, email: request.body.email });
    });
    // One restaurant in detail: activity and its staff accounts.
    app.get("/platform/restaurants/:id", {
        preHandler: platformAdminsOnly,
        schema: {
            params: z.object({ id: z.string().uuid() }),
            response: {
                200: z.object({
                    restaurant: restaurantSchema,
                    stats: z.object({
                        openOrders: z.number(),
                        ordersLast30Days: z.number(),
                        paymentsLast30Days: z.number(),
                    }),
                    staff: z.array(z.object({
                        id: z.string(),
                        name: z.string(),
                        email: z.string().nullable(),
                        role: z.string(),
                        active: z.boolean(),
                        lastSignInAt: z.string().nullable(),
                    })),
                }),
                404: errorSchema,
            },
        },
    }, async (request, reply) => {
        const { id } = request.params;
        const [restaurant] = await listRestaurants(id);
        if (!restaurant) {
            return reply.code(404).send({ error: "not_found", message: "Restaurant not found" });
        }
        const [[stats], staff] = await Promise.all([
            app.sql `
          select
            (select count(*)::int from public.orders
              where tenant_id = ${id} and status not in ('CLOSED', 'CANCELLED', 'RETURNED'))
              as open_orders,
            (select count(*)::int from public.orders
              where tenant_id = ${id} and status <> 'CANCELLED'
                and created_at >= now() - interval '30 days') as orders_30d,
            (select coalesce(sum(amount), 0)::text from public.payments_ledger
              where tenant_id = ${id} and created_at >= now() - interval '30 days')
              as payments_30d
        `,
            app.sql `
          select p.id, p.name, coalesce(p.email, u.email) as email, p.role, p.active,
                 u.last_sign_in_at
          from public.profiles p join auth.users u on u.id = p.id
          where p.tenant_id = ${id}
          order by p.active desc, (p.role = 'Administrator') desc, p.name
        `,
        ]);
        return {
            restaurant,
            stats: {
                openOrders: stats.open_orders,
                ordersLast30Days: stats.orders_30d,
                paymentsLast30Days: Number(stats.payments_30d ?? 0),
            },
            staff: staff.map((s) => ({
                id: s.id,
                name: s.name,
                email: s.email,
                role: s.role,
                active: s.active,
                lastSignInAt: iso(s.last_sign_in_at),
            })),
        };
    });
    // A restaurant's staff member (usually its owner) lost their password.
    app.post("/platform/restaurants/:id/staff/:userId/password", {
        preHandler: platformAdminsOnly,
        schema: {
            params: z.object({ id: z.string().uuid(), userId: z.string().uuid() }),
            body: z.object({ password: z.string().min(8).max(200) }),
            response: { 204: z.null(), 404: errorSchema, 409: errorSchema },
        },
    }, async (request, reply) => {
        const { id, userId } = request.params;
        const { password } = request.body;
        const outcome = await app.sql.begin(async (tx) => {
            const [member] = await tx `
          select p.id from public.profiles p
          join public.tenants t on t.id = p.tenant_id and t.kind = 'restaurant'
          where p.id = ${userId} and p.tenant_id = ${id} and p.active
        `;
            if (!member)
                return "not_found";
            // POS sign-in is by password alone, so passwords are unique per restaurant.
            if (await loginPasswordTaken(tx, id, password, userId))
                return "password_in_use";
            await tx `
          update auth.users set
            encrypted_password = extensions.crypt(${password}, extensions.gen_salt('bf', 10)),
            updated_at = now()
          where id = ${userId}
        `;
            await tx `
          update public.profiles set
            login_password_hash = extensions.crypt(${password}, extensions.gen_salt('bf', 10)),
            updated_at = now()
          where id = ${userId}
        `;
            await revokeSessions(tx, userId);
            return "ok";
        });
        if (outcome === "not_found") {
            return reply.code(404).send({ error: "not_found", message: "Staff member not found" });
        }
        if (outcome === "password_in_use") {
            return reply.code(409).send({
                error: "password_in_use",
                message: "Another staff member of this restaurant uses that password.",
            });
        }
        app.realtime.disconnectUser(userId);
        return reply.code(204).send(null);
    });
    // Platform-wide totals, the last 30 days day by day, and which restaurants
    // are busiest or have gone quiet.
    app.get("/platform/overview", {
        preHandler: platformAdminsOnly,
        schema: {
            response: {
                200: z.object({
                    totals: z.object({
                        restaurants: z.number(),
                        active: z.number(),
                        suspended: z.number(),
                        newLast30Days: z.number(),
                        staff: z.number(),
                        openOrders: z.number(),
                        ordersLast30Days: z.number(),
                        paymentsLast30Days: z.number(),
                    }),
                    daily: z.array(z.object({ date: z.string(), orders: z.number(), payments: z.number() })),
                    topRestaurants: z.array(restaurantSchema),
                    quietRestaurants: z.array(restaurantSchema),
                }),
            },
        },
    }, async () => {
        const [restaurants, [totals], daily] = await Promise.all([
            listRestaurants(),
            app.sql `
          select count(*)::int as open_orders
          from public.orders o join public.tenants t on t.id = o.tenant_id and t.kind = 'restaurant'
          where o.status not in ('CLOSED', 'CANCELLED', 'RETURNED')
        `,
            app.sql `
          with days as (
            select generate_series(current_date - 29, current_date, interval '1 day')::date as day
          ),
          o as (
            select o.created_at::date as day, count(*)::int as n
            from public.orders o join public.tenants t on t.id = o.tenant_id and t.kind = 'restaurant'
            where o.status <> 'CANCELLED' and o.created_at >= current_date - 29
            group by 1
          ),
          p as (
            select l.created_at::date as day, sum(l.amount) as amount
            from public.payments_ledger l
            join public.tenants t on t.id = l.tenant_id and t.kind = 'restaurant'
            where l.created_at >= current_date - 29
            group by 1
          )
          select to_char(d.day, 'YYYY-MM-DD') as day, coalesce(o.n, 0)::int as orders,
                 coalesce(p.amount, 0)::text as payments
          from days d left join o on o.day = d.day left join p on p.day = d.day
          order by d.day
        `,
        ]);
        const monthAgo = Date.now() - 30 * 24 * 60 * 60 * 1000;
        const fortnightAgo = Date.now() - 14 * 24 * 60 * 60 * 1000;
        const active = restaurants.filter((r) => r.active);
        return {
            totals: {
                restaurants: restaurants.length,
                active: active.length,
                suspended: restaurants.length - active.length,
                newLast30Days: restaurants.filter((r) => Date.parse(r.createdAt) >= monthAgo).length,
                staff: restaurants.reduce((sum, r) => sum + r.staffCount, 0),
                openOrders: totals.open_orders,
                ordersLast30Days: restaurants.reduce((sum, r) => sum + r.ordersLast30Days, 0),
                paymentsLast30Days: restaurants.reduce((sum, r) => sum + r.paymentsLast30Days, 0),
            },
            daily: daily.map((d) => ({ date: d.day, orders: d.orders, payments: Number(d.payments) })),
            topRestaurants: [...restaurants]
                .filter((r) => r.ordersLast30Days > 0 || r.paymentsLast30Days > 0)
                .sort((a, b) => b.paymentsLast30Days - a.paymentsLast30Days ||
                b.ordersLast30Days - a.ordersLast30Days)
                .slice(0, 5),
            // Active, but no order for two weeks (or never): worth a call.
            quietRestaurants: active
                .filter((r) => !r.lastOrderAt || Date.parse(r.lastOrderAt) < fortnightAgo)
                .slice(0, 10),
        };
    });
    const platformAdminSchema = z.object({
        id: z.string(),
        name: z.string(),
        email: z.string().nullable(),
        active: z.boolean(),
        platformOnly: z.boolean(),
        restaurant: z.object({ slug: z.string(), name: z.string() }).nullable(),
        lastSignInAt: z.string().nullable(),
        grantedAt: z.string(),
    });
    async function listPlatformAdmins() {
        const rows = await app.sql `
      select p.id, p.name, coalesce(p.email, u.email) as email, p.active, t.kind, t.slug,
             t.name as tenant_name, u.last_sign_in_at, pa.created_at as granted_at
      from public.platform_admins pa
      join public.profiles p on p.id = pa.user_id
      join auth.users u on u.id = pa.user_id
      join public.tenants t on t.id = p.tenant_id
      order by p.active desc, pa.created_at
    `;
        return rows.map((r) => ({
            id: r.id,
            name: r.name,
            email: r.email,
            active: r.active,
            platformOnly: r.kind === "platform",
            restaurant: r.kind === "platform" ? null : { slug: r.slug, name: r.tenant_name },
            lastSignInAt: iso(r.last_sign_in_at),
            grantedAt: iso(r.granted_at),
        }));
    }
    app.get("/platform/admins", {
        preHandler: platformAdminsOnly,
        schema: { response: { 200: z.object({ admins: z.array(platformAdminSchema) }) } },
    }, async () => ({ admins: await listPlatformAdmins() }));
    // A new platform-only account (signs in at /admin, belongs to no restaurant).
    app.post("/platform/admins", {
        preHandler: platformAdminsOnly,
        schema: {
            body: adminInput,
            response: { 201: platformAdminSchema, 400: errorSchema, 409: errorSchema },
        },
    }, async (request, reply) => {
        const result = await createPlatformAdmin(app.sql, request.body);
        if (!result.ok) {
            return reply
                .code(STATUS[result.error] ?? 400)
                .send({ error: result.error, message: result.message });
        }
        const admin = (await listPlatformAdmins()).find((a) => a.id === result.userId);
        return reply.code(201).send(admin);
    });
    // Takes platform access away. A platform-only account has nothing else to
    // do, so it is also deactivated and signed out; a restaurant account keeps
    // its restaurant role.
    app.delete("/platform/admins/:userId", {
        preHandler: platformAdminsOnly,
        schema: {
            params: z.object({ userId: z.string().uuid() }),
            response: { 204: z.null(), 400: errorSchema, 404: errorSchema },
        },
    }, async (request, reply) => {
        const { userId } = request.params;
        if (userId === request.user.sub) {
            return reply.code(400).send({
                error: "own_account",
                message: "You cannot remove your own platform access.",
            });
        }
        const outcome = await app.sql.begin(async (tx) => {
            const [target] = await tx `
          select t.kind from public.platform_admins pa
          join public.profiles p on p.id = pa.user_id
          join public.tenants t on t.id = p.tenant_id
          where pa.user_id = ${userId}
          for update of pa
        `;
            if (!target)
                return "not_found";
            await tx `delete from public.platform_admins where user_id = ${userId}`;
            if (target.kind === "platform") {
                await tx `update public.profiles set active = false, updated_at = now() where id = ${userId}`;
                await revokeSessions(tx, userId);
                return "deactivated";
            }
            return "revoked";
        });
        if (outcome === "not_found") {
            return reply
                .code(404)
                .send({ error: "not_found", message: "Platform administrator not found" });
        }
        if (outcome === "deactivated")
            app.realtime.disconnectUser(userId);
        return reply.code(204).send(null);
    });
    // A platform-only account changes its own password (restaurant accounts do
    // it in their restaurant, where the POS password lives too).
    app.post("/platform/me/password", {
        preHandler: platformAdminsOnly,
        schema: {
            body: z.object({
                currentPassword: z.string().min(1).max(200),
                password: z.string().min(8).max(200),
            }),
            response: { 204: z.null(), 400: errorSchema, 403: errorSchema },
        },
    }, async (request, reply) => {
        const { currentPassword, password } = request.body;
        if (password === currentPassword) {
            return reply.code(400).send({
                error: "same_password",
                message: "The new password must differ from the current one.",
            });
        }
        const outcome = await app.sql.begin(async (tx) => {
            const [me] = await tx `
          select t.kind,
                 coalesce(u.encrypted_password = extensions.crypt(${currentPassword}, u.encrypted_password), false) as ok
          from public.profiles p
          join public.tenants t on t.id = p.tenant_id
          join auth.users u on u.id = p.id
          where p.id = ${request.user.sub}
        `;
            if (!me || me.kind !== "platform")
                return "not_platform";
            if (!me.ok)
                return "wrong_password";
            await tx `
          update auth.users set
            encrypted_password = extensions.crypt(${password}, extensions.gen_salt('bf', 10)),
            updated_at = now()
          where id = ${request.user.sub}
        `;
            // Every device signs in again with the new password (the page re-signs in this one).
            await revokeSessions(tx, request.user.sub);
            return "ok";
        });
        if (outcome === "not_platform") {
            return reply.code(403).send({
                error: "restaurant_account",
                message: "Change this account's password from your restaurant's Staff page.",
            });
        }
        if (outcome === "wrong_password") {
            return reply
                .code(400)
                .send({ error: "wrong_password", message: "The current password is incorrect." });
        }
        return reply.code(204).send(null);
    });
};
//# sourceMappingURL=routes.js.map