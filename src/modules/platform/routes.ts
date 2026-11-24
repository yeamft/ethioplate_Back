import type { FastifyReply, FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { createRestaurantAdmin } from "../../db/bootstrap.js";
import { loginPasswordTaken, revokeSessions } from "../staff/repository.js";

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
});

const adminInput = z.object({
  email: z.string().trim().toLowerCase().email(),
  name: z.string().trim().min(1).max(200),
  password: z.string().min(8).max(200),
});

const STATUS: Record<string, 400 | 409> = {
  invalid_slug: 400,
  invalid_email: 400,
  invalid_name: 400,
  weak_password: 400,
  slug_taken: 409,
  email_in_use: 409,
  password_in_use: 409,
};

const iso = (value: unknown) =>
  value == null ? null : value instanceof Date ? value.toISOString() : String(value);

export const platformRoutes: FastifyPluginAsyncZod = async (app) => {
  async function platformAdminsOnly(request: FastifyRequest, reply: FastifyReply) {
    await app.authenticate(request, reply);
    if (reply.sent) return reply;
    const [row] = await app.sql`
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

  async function listRestaurants(id?: string) {
    const rows = await app.sql<
      {
        id: string;
        slug: string;
        name: string;
        active: boolean;
        created_at: Date;
        staff_count: number;
        admin_count: number;
        last_order_at: Date | null;
      }[]
    >`
      select t.id, t.slug, t.name, t.active, t.created_at,
        (select count(*)::int from public.profiles p where p.tenant_id = t.id and p.active)
          as staff_count,
        (select count(*)::int from public.profiles p
          where p.tenant_id = t.id and p.active and p.role = 'Administrator') as admin_count,
        (select max(o.created_at) from public.orders o where o.tenant_id = t.id) as last_order_at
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
      createdAt: iso(r.created_at)!,
      staffCount: r.staff_count,
      adminCount: r.admin_count,
      lastOrderAt: iso(r.last_order_at),
    }));
  }

  app.get(
    "/platform/restaurants",
    {
      preHandler: platformAdminsOnly,
      schema: { response: { 200: z.object({ restaurants: z.array(restaurantSchema) }) } },
    },
    async () => ({ restaurants: await listRestaurants() }),
  );

  app.post(
    "/platform/restaurants",
    {
      preHandler: platformAdminsOnly,
      schema: {
        body: z.object({
          slug: z.string().trim().toLowerCase().min(1).max(64),
          name: z.string().trim().min(1).max(200),
          admin: adminInput,
        }),
        response: { 201: restaurantSchema, 400: errorSchema, 409: errorSchema },
      },
    },
    async (request, reply) => {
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
      return reply.code(201).send(restaurant!);
    },
  );

  app.patch(
    "/platform/restaurants/:id",
    {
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
    },
    async (request, reply) => {
      const { id } = request.params;
      const { name, active } = request.body;
      if (active === false && id === request.user.tid) {
        return reply.code(400).send({
          error: "own_restaurant",
          message: "You cannot suspend the restaurant your own account belongs to.",
        });
      }
      const updated = await app.sql.begin(async (tx) => {
        const rows = await tx`
          update public.tenants set
            name = coalesce(${name ?? null}, name),
            active = coalesce(${active ?? null}::boolean, active),
            updated_at = now()
          where id = ${id} and kind = 'restaurant'
          returning id
        `;
        if (rows.length === 0) return false;
        // Suspended: every signed-in device must sign in again (and cannot).
        if (active === false) {
          await tx`
            update public.auth_refresh_tokens set revoked_at = now()
            where tenant_id = ${id} and revoked_at is null
          `;
        }
        return true;
      });
      if (!updated) {
        return reply.code(404).send({ error: "not_found", message: "Restaurant not found" });
      }
      if (active !== undefined) app.setTenantActive(id, active);
      if (active === false) app.realtime.disconnectTenant(id);
      const [restaurant] = await listRestaurants(id);
      return restaurant!;
    },
  );

  app.post(
    "/platform/restaurants/:id/admins",
    {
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
    },
    async (request, reply) => {
      const [tenant] = await app.sql<{ slug: string }[]>`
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
    },
  );

  // One restaurant in detail: activity and its staff accounts.
  app.get(
    "/platform/restaurants/:id",
    {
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
            staff: z.array(
              z.object({
                id: z.string(),
                name: z.string(),
                email: z.string().nullable(),
                role: z.string(),
                active: z.boolean(),
                lastSignInAt: z.string().nullable(),
              }),
            ),
          }),
          404: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const { id } = request.params;
      const [restaurant] = await listRestaurants(id);
      if (!restaurant) {
        return reply.code(404).send({ error: "not_found", message: "Restaurant not found" });
      }
      const [[stats], staff] = await Promise.all([
        app.sql<{ open_orders: number; orders_30d: number; payments_30d: string | null }[]>`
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
        app.sql<
          {
            id: string;
            name: string;
            email: string | null;
            role: string;
            active: boolean;
            last_sign_in_at: Date | null;
          }[]
        >`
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
          openOrders: stats!.open_orders,
          ordersLast30Days: stats!.orders_30d,
          paymentsLast30Days: Number(stats!.payments_30d ?? 0),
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
    },
  );

  // A restaurant's staff member (usually its owner) lost their password.
  app.post(
    "/platform/restaurants/:id/staff/:userId/password",
    {
      preHandler: platformAdminsOnly,
      schema: {
        params: z.object({ id: z.string().uuid(), userId: z.string().uuid() }),
        body: z.object({ password: z.string().min(8).max(200) }),
        response: { 204: z.null(), 404: errorSchema, 409: errorSchema },
      },
    },
    async (request, reply) => {
      const { id, userId } = request.params;
      const { password } = request.body;
      const outcome = await app.sql.begin(async (tx) => {
        const [member] = await tx`
          select p.id from public.profiles p
          join public.tenants t on t.id = p.tenant_id and t.kind = 'restaurant'
          where p.id = ${userId} and p.tenant_id = ${id} and p.active
        `;
        if (!member) return "not_found" as const;
        // POS sign-in is by password alone, so passwords are unique per restaurant.
        if (await loginPasswordTaken(tx, id, password, userId)) return "password_in_use" as const;
        await tx`
          update auth.users set
            encrypted_password = extensions.crypt(${password}, extensions.gen_salt('bf', 10)),
            updated_at = now()
          where id = ${userId}
        `;
        await tx`
          update public.profiles set
            login_password_hash = extensions.crypt(${password}, extensions.gen_salt('bf', 10)),
            updated_at = now()
          where id = ${userId}
        `;
        await revokeSessions(tx, userId);
        return "ok" as const;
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
    },
  );
};
