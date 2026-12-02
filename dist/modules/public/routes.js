import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { findActiveTenantIdBySlug } from "../auth/repository.js";
import { guestOrderRow } from "../catalog/collections.js";
import { readPlatformSettings } from "../platform/settings.js";
// Unauthenticated endpoints for the guest QR menu (/m/:table) and the login
// screen. Everything is scoped by the restaurant's slug and rate-limited.
const errorSchema = z.object({ error: z.string(), message: z.string() });
const row = z.record(z.string(), z.unknown());
const tenantParams = z.object({ tenant: z.string().trim().min(1).max(100) });
const publicRateLimit = { rateLimit: { max: 120, timeWindow: "1 minute" } };
const guestWriteRateLimit = { rateLimit: { max: 20, timeWindow: "1 minute" } };
/** Statuses a guest may set; later ones belong to staff. */
const GUEST_STATUSES = ["QR_GENERATED", "SENT_TO_WAITER"];
const GUEST_TOKEN_HEADER = "x-guest-token";
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const sameHash = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
export const publicRoutes = async (app) => {
    const notFound = { error: "not_found", message: "Restaurant not found" };
    app.get("/public/config", {
        config: publicRateLimit,
        schema: { response: { 200: z.object({
                    multiRestaurantEnabled: z.boolean(),
                    defaultRestaurantSlug: z.string(),
                }) } },
    }, async () => readPlatformSettings(app.sql));
    app.get("/public/:tenant/profile", {
        config: publicRateLimit,
        schema: {
            params: tenantParams,
            response: {
                200: z.object({
                    profile: z.unknown(),
                    // The platform's record of the restaurant, shown when it has no profile yet.
                    restaurant: z.object({ slug: z.string(), name: z.string() }),
                }),
                404: errorSchema,
            },
        },
    }, async (request, reply) => {
        const tenantId = await findActiveTenantIdBySlug(app.sql, request.params.tenant);
        if (!tenantId)
            return reply.code(404).send(notFound);
        const [[record], [tenant]] = await Promise.all([
            app.sql `
          select data from public.module_records
          where tenant_id = ${tenantId} and module_key = 'settings'
            and record_id = 'restaurant_profile' and active
        `,
            app.sql `
          select slug, name from public.tenants where id = ${tenantId}
        `,
        ]);
        return { profile: record?.data ?? null, restaurant: tenant };
    });
    app.get("/public/:tenant/menu", {
        config: publicRateLimit,
        schema: {
            params: tenantParams,
            querystring: z.object({ table: z.string().trim().min(1).max(100).optional() }),
            response: {
                200: z.object({
                    menuItems: z.array(row),
                    categories: z.array(z.string()),
                    stations: z.array(z.string()),
                    table: row.nullable(),
                }),
                404: errorSchema,
            },
        },
    }, async (request, reply) => {
        const tenantId = await findActiveTenantIdBySlug(app.sql, request.params.tenant);
        if (!tenantId)
            return reply.code(404).send(notFound);
        const label = request.query.table;
        const [menuItems, categories, stations, tables] = await Promise.all([
            // Guests see what is on sale, not costs.
            app.sql `
          select id, name_en, name_am, category, price, station, emoji, veg, active,
                 pricing_mode, default_qty, qty_step, vip_price, unit_label,
                 single_price, double_price, half_bottle_price
          from public.menu_items where tenant_id = ${tenantId} and active
          order by category, name_en
        `,
            app.sql `
          select name from public.menu_categories where tenant_id = ${tenantId} and active
          order by position, name
        `,
            app.sql `
          select name from public.production_stations where tenant_id = ${tenantId} and active
          order by position, name
        `,
            label
                ? app.sql `
              select id, label, seats, area, status from public.dining_tables
              where tenant_id = ${tenantId} and active and lower(label) = lower(${label})
              limit 1
            `
                : Promise.resolve([]),
        ]);
        return {
            menuItems,
            categories: categories.map((c) => c.name),
            stations: stations.map((s) => s.name),
            table: tables[0] ?? null,
        };
    });
    app.post("/public/:tenant/guest-orders", {
        config: guestWriteRateLimit,
        schema: {
            params: tenantParams,
            body: z.object({
                row: guestOrderRow.extend({
                    table_number: z.string().trim().min(1).max(100),
                    status: z.enum(GUEST_STATUSES).default("QR_GENERATED"),
                    items: z.array(z.unknown()).max(200).optional(),
                }),
            }),
            response: {
                200: z.object({ id: z.string(), status: z.string() }),
                201: z.object({ id: z.string(), status: z.string(), guestToken: z.string() }),
                403: errorSchema,
                404: errorSchema,
                409: errorSchema,
                422: errorSchema,
            },
        },
    }, async (request, reply) => {
        const tenantId = await findActiveTenantIdBySlug(app.sql, request.params.tenant);
        if (!tenantId)
            return reply.code(404).send(notFound);
        const order = request.body.row;
        const [table] = await app.sql `
        select 1 from public.dining_tables
        where tenant_id = ${tenantId} and active and lower(label) = lower(${order.table_number})
      `;
        if (!table) {
            return reply
                .code(422)
                .send({ error: "unknown_table", message: "This table is not on the floor plan." });
        }
        const fields = {
            table_number: order.table_number,
            area: order.area ?? "",
            waiter: order.waiter ?? "",
            status: order.status,
            note: order.note ?? null,
            created_at_text: order.created_at_text ?? "",
            total: order.total ?? 0,
            items: order.items ?? [],
        };
        const [existing] = await app.sql `
        select status, guest_token_hash from public.guest_order_requests
        where tenant_id = ${tenantId} and id = ${order.id}
      `;
        if (!existing) {
            const guestToken = randomBytes(24).toString("base64url");
            const inserted = await app.sql `
          insert into public.guest_order_requests
            (tenant_id, id, table_number, area, waiter, status, note, created_at_text,
             total, items, guest_token_hash)
          values
            (${tenantId}, ${order.id}, ${fields.table_number}, ${fields.area}, ${fields.waiter},
             ${fields.status}, ${fields.note}, ${fields.created_at_text}, ${fields.total},
             ${JSON.stringify(fields.items)}::jsonb, ${sha256(guestToken)})
          on conflict (tenant_id, id) do nothing
          returning id
        `;
            if (inserted.length === 0) {
                return reply.code(409).send({ error: "conflict", message: "Order id already in use." });
            }
            void app.realtime.rowsChanged(tenantId, "guest_order_requests", [order.id]);
            return reply.code(201).send({ id: order.id, status: fields.status, guestToken });
        }
        const presented = request.headers[GUEST_TOKEN_HEADER];
        if (typeof presented !== "string" ||
            !existing.guest_token_hash ||
            !sameHash(sha256(presented), existing.guest_token_hash)) {
            return reply
                .code(403)
                .send({ error: "forbidden", message: "You can only change your own order." });
        }
        if (!GUEST_STATUSES.includes(existing.status)) {
            return reply.code(409).send({
                error: "already_taken",
                message: "Staff have already taken this order; ask your waiter for changes.",
            });
        }
        await app.sql `
        update public.guest_order_requests set
          table_number = ${fields.table_number}, area = ${fields.area}, waiter = ${fields.waiter},
          status = ${fields.status}, note = ${fields.note},
          created_at_text = ${fields.created_at_text}, total = ${fields.total},
          items = ${JSON.stringify(fields.items)}::jsonb
        where tenant_id = ${tenantId} and id = ${order.id}
      `;
        void app.realtime.rowsChanged(tenantId, "guest_order_requests", [order.id]);
        return { id: order.id, status: fields.status };
    });
};
//# sourceMappingURL=routes.js.map