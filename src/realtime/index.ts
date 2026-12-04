import type { FastifyInstance } from "fastify";
import { Server, type Socket } from "socket.io";
import type { Queryable } from "../db/client.js";
import { ident } from "../db/tenant-upsert.js";
import { findActiveUserById } from "../modules/auth/repository.js";
import { restaurantEnabled } from "../modules/platform/settings.js";
import type { AccessTokenClaims } from "../plugins/auth.js";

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
// - Sockets whose token expires are disconnected. Clients send `auth:refresh`
//   with a new access token before that, so a live socket is never dropped
//   (and no change is missed) just because the 15-minute token rolled over.
// - Removing a user or changing their role/password disconnects their sockets
//   at once; they cannot get a new token, so they stop receiving updates.
// - Tables that are not pushed row by row send `{ table, event: "INVALIDATE" }`
//   so clients refetch that one list.
//
// One API instance today. To run several, add @socket.io/redis-adapter.

/** Tables whose rows are pushed live: key column, and columns when some must stay server-side. */
const LIVE_TABLES = {
  orders: { key: "id" },
  dining_tables: { key: "id" },
  menu_items: { key: "id" },
  menu_categories: { key: "name" },
  payments_ledger: { key: "id" },
  sales_records: { key: "id" },
  // Clients and the agent only need ids/status from a push (they refetch or
  // claim for details), so ticket text is not broadcast to every device.
  print_jobs: {
    key: "id",
    select:
      "tenant_id, id, order_id, printer_id, gateway_id, job_type, status, attempt_count, max_attempts, requested_by, claimed_by, claimed_at, printed_at, failed_at, error_message, reprint_of, reprint_reason, created_at, updated_at",
  },
  print_gateways: { key: "id" },
  // QR guest orders: staff see them the moment a guest sends one. The guest's
  // token hash never leaves the server.
  guest_order_requests: {
    key: "id",
    select:
      "tenant_id, id, table_number, area, waiter, status, note, created_at_text, total, items, created_at, updated_at",
  },
} as const satisfies Record<string, { key: string; select?: string }>;
export type LiveTable = keyof typeof LIVE_TABLES;
export const isLiveTable = (table: string): table is LiveTable => table in LIVE_TABLES;

const MAX_RELAY_BYTES = 8 * 1024;
const EXPIRY_SWEEP_MS = 30_000;

type SocketData = { user: AccessTokenClaims; exp: number };

declare module "fastify" {
  interface FastifyInstance {
    realtime: {
      /** Re-reads the rows (post-commit) and pushes them to the tenant. */
      rowsChanged: (tenantId: string, table: LiveTable, keys: string[]) => Promise<void>;
      rowsDeleted: (tenantId: string, table: LiveTable, keys: string[]) => void;
      /** Module records are refetched by module key on the client. */
      moduleChanged: (tenantId: string, moduleKey: string) => void;
      /** A table that is not pushed row by row changed; clients refetch it. */
      tableChanged: (tenantId: string, table: string) => void;
      /** Drops a user's live connections (removed, or role/password changed). */
      disconnectUser: (userId: string) => void;
      /** Drops every live connection of a restaurant (suspended). */
      disconnectTenant: (tenantId: string) => void;
    };
  }
}

const roomOf = (tenantId: string) => `tenant:${tenantId}`;
const userRoomOf = (userId: string) => `user:${userId}`;

async function loadRows(sql: Queryable, tenantId: string, table: LiveTable, keys: string[]) {
  const spec: { key: string; select?: string } = LIVE_TABLES[table];
  return sql.unsafe(
    `select ${spec.select ?? "*"} from public.${ident(table)}
     where tenant_id = $1::uuid
       and ${ident(spec.key)} in (select jsonb_array_elements_text($2::jsonb))`,
    [tenantId, JSON.stringify(keys)],
  );
}

export function registerRealtime(
  app: FastifyInstance,
  /** `true` accepts any origin (CORS_ORIGIN=*). */
  opts: { origins: string[] | true; expirySweepMs?: number },
) {
  const io = new Server<
    Record<string, never>,
    Record<string, (...args: unknown[]) => void>,
    Record<string, never>,
    SocketData
  >(app.server, {
    path: "/socket.io",
    cors: { origin: opts.origins, credentials: true },
    // Rows can be large (orders with lines); keep a ceiling on client messages.
    maxHttpBufferSize: 1024 * 1024,
  });

  io.use((socket, next) => {
    const token = (socket.handshake.auth as { token?: unknown } | undefined)?.token;
    if (typeof token !== "string" || !token) return next(new Error("unauthorized"));
    let claims: AccessTokenClaims & { exp: number };
    try {
      claims = app.jwt.verify<AccessTokenClaims & { exp: number }>(token);
    } catch {
      return next(new Error("unauthorized"));
    }
    // The token alone is not enough: a user removed (or moved to another role)
    // after it was issued must not reconnect with it.
    void stillAllowed(app.sql, claims).then(
      (ok) => {
        if (!ok) return next(new Error("unauthorized"));
        socket.data.user = claims;
        socket.data.exp = claims.exp;
        next();
      },
      (error: unknown) => {
        app.log.error({ err: error }, "realtime handshake check failed");
        next(new Error("unavailable"));
      },
    );
  });

  io.on("connection", (socket: Socket) => {
    const { user } = socket.data as SocketData;
    void socket.join(roomOf(user.tid));
    void socket.join(userRoomOf(user.sub));

    // A refreshed access token extends this connection instead of dropping it.
    // It must belong to the same user and restaurant.
    socket.on("auth:refresh", (token: unknown, ack?: unknown) => {
      const reply = typeof ack === "function" ? (ack as (r: { ok: boolean }) => void) : () => {};
      if (typeof token !== "string" || !token) return reply({ ok: false });
      try {
        const claims = app.jwt.verify<AccessTokenClaims & { exp: number }>(token);
        const data = socket.data as SocketData;
        if (claims.sub !== data.user.sub || claims.tid !== data.user.tid)
          return reply({ ok: false });
        data.user = claims;
        data.exp = claims.exp;
        reply({ ok: true });
      } catch {
        reply({ ok: false });
      }
    });

    socket.on("orders:event", (payload: unknown) => {
      if (!isOpsEvent(payload)) return;
      if (Buffer.byteLength(JSON.stringify(payload)) > MAX_RELAY_BYTES) return;
      // senderId comes from the token so it cannot be spoofed.
      socket.to(roomOf(user.tid)).emit("orders:event", { ...payload, senderId: user.sub });
    });
  });

  const sweep = setInterval(() => {
    const now = Math.floor(Date.now() / 1000);
    for (const socket of io.sockets.sockets.values()) {
      if ((socket.data as SocketData).exp <= now) socket.disconnect(true);
    }
  }, opts.expirySweepMs ?? EXPIRY_SWEEP_MS);
  sweep.unref();

  app.decorate("realtime", {
    async rowsChanged(tenantId, table, keys) {
      if (keys.length === 0) return;
      try {
        const rows = await loadRows(app.sql, tenantId, table, keys);
        const room = io.to(roomOf(tenantId));
        for (const row of rows) room.emit("db:change", { table, event: "UPDATE", row });
      } catch (error) {
        // A failed push must never fail the write that already committed.
        app.log.error({ err: error, table }, "realtime push failed");
      }
    },
    rowsDeleted(tenantId, table, keys) {
      const room = io.to(roomOf(tenantId));
      for (const key of keys) room.emit("db:change", { table, event: "DELETE", key });
    },
    tableChanged(tenantId, table) {
      io.to(roomOf(tenantId)).emit("db:change", { table, event: "INVALIDATE" });
    },
    disconnectUser(userId) {
      io.in(userRoomOf(userId)).disconnectSockets(true);
    },
    disconnectTenant(tenantId) {
      io.in(roomOf(tenantId)).disconnectSockets(true);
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

async function stillAllowed(sql: Queryable, claims: AccessTokenClaims) {
  const user = await findActiveUserById(sql, claims.sub);
  return Boolean(user && user.tenantId === claims.tid && user.role === claims.role &&
    await restaurantEnabled(sql, claims.tid));
}

function isOpsEvent(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.type === "string" &&
    v.type.length <= 64 &&
    typeof v.message === "string" &&
    v.message.length <= 1000
  );
}
