import { Server } from "socket.io";
import { ident } from "../db/tenant-upsert.js";
// Live updates for signed-in staff, replacing Supabase Realtime.
//
// - Clients connect with `auth: { token: <access token> }` and join their
//   tenant's room; nothing ever crosses tenants.
// - Routes call app.realtime.* after a write commits. The API is the only
//   writer, so it knows exactly which rows changed.
// - `db:change` mirrors Supabase postgres_changes: { table, event, row } for
//   inserts/updates (soft deletes are updates with active = false) and
//   { table, event: "DELETE", key } for hard deletes.
// - Clients relay `orders:event` (the POS ops bus) to the rest of the tenant.
// - Sockets whose token expires are disconnected; the client reconnects with
//   a refreshed token, so a deactivated user stops receiving updates.
//
// One API instance today. To run several, add @socket.io/redis-adapter.
/** Tables whose rows are pushed live, with their key column. */
const LIVE_TABLES = {
    orders: "id",
    dining_tables: "id",
    menu_items: "id",
    menu_categories: "name",
    payments_ledger: "id",
    sales_records: "id",
    print_jobs: "id",
    print_gateways: "id",
};
export const isLiveTable = (table) => table in LIVE_TABLES;
const MAX_RELAY_BYTES = 8 * 1024;
const EXPIRY_SWEEP_MS = 30_000;
const roomOf = (tenantId) => `tenant:${tenantId}`;
async function loadRows(sql, tenantId, table, keys) {
    return sql.unsafe(`select * from public.${ident(table)}
     where tenant_id = $1::uuid
       and ${ident(LIVE_TABLES[table])} in (select jsonb_array_elements_text($2::jsonb))`, [tenantId, JSON.stringify(keys)]);
}
export function registerRealtime(app, opts) {
    const io = new Server(app.server, {
        path: "/socket.io",
        cors: { origin: opts.origins, credentials: true },
        // Rows can be large (orders with lines); keep a ceiling on client messages.
        maxHttpBufferSize: 1024 * 1024,
    });
    io.use((socket, next) => {
        const token = socket.handshake.auth?.token;
        if (typeof token !== "string" || !token)
            return next(new Error("unauthorized"));
        try {
            const claims = app.jwt.verify(token);
            socket.data.user = claims;
            socket.data.exp = claims.exp;
            next();
        }
        catch {
            next(new Error("unauthorized"));
        }
    });
    io.on("connection", (socket) => {
        const { user } = socket.data;
        void socket.join(roomOf(user.tid));
        socket.on("orders:event", (payload) => {
            if (!isOpsEvent(payload))
                return;
            if (Buffer.byteLength(JSON.stringify(payload)) > MAX_RELAY_BYTES)
                return;
            // senderId comes from the token so it cannot be spoofed.
            socket.to(roomOf(user.tid)).emit("orders:event", { ...payload, senderId: user.sub });
        });
    });
    const sweep = setInterval(() => {
        const now = Math.floor(Date.now() / 1000);
        for (const socket of io.sockets.sockets.values()) {
            if (socket.data.exp <= now)
                socket.disconnect(true);
        }
    }, opts.expirySweepMs ?? EXPIRY_SWEEP_MS);
    sweep.unref();
    app.decorate("realtime", {
        async rowsChanged(tenantId, table, keys) {
            if (keys.length === 0)
                return;
            try {
                const rows = await loadRows(app.sql, tenantId, table, keys);
                const room = io.to(roomOf(tenantId));
                for (const row of rows)
                    room.emit("db:change", { table, event: "UPDATE", row });
            }
            catch (error) {
                // A failed push must never fail the write that already committed.
                app.log.error({ err: error, table }, "realtime push failed");
            }
        },
        rowsDeleted(tenantId, table, keys) {
            const room = io.to(roomOf(tenantId));
            for (const key of keys)
                room.emit("db:change", { table, event: "DELETE", key });
        },
        moduleChanged(tenantId, moduleKey) {
            io.to(roomOf(tenantId)).emit("db:change", {
                table: "module_records",
                event: "UPDATE",
                moduleKey,
            });
        },
    });
    // Disconnect clients before Fastify closes the HTTP server (io.close() would
    // close the server a second time).
    app.addHook("preClose", async () => {
        clearInterval(sweep);
        io.disconnectSockets(true);
        io.engine.close();
    });
    return io;
}
function isOpsEvent(value) {
    if (!value || typeof value !== "object" || Array.isArray(value))
        return false;
    const v = value;
    return (typeof v.type === "string" &&
        v.type.length <= 64 &&
        typeof v.message === "string" &&
        v.message.length <= 1000);
}
//# sourceMappingURL=index.js.map