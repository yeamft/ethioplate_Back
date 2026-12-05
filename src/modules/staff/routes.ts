import { randomUUID } from "node:crypto";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { MANAGER_ROLES } from "../auth/roles.js";
import { staffNameKey } from "./identity.js";
import {
  CENTRAL_STOCK_LOCATIONS,
  generatedStaffEmail,
  makeAvatar,
  resolveAssignment,
  STAFF_ROLES,
  STOCK_LOCATIONS,
} from "./assignment.js";
import {
  countOtherManagers,
  deactivateStaff,
  emailInUse,
  findActiveUserById,
  findStaffInTenant,
  insertStaff,
  listActiveStaff,
  loginPasswordTaken,
  revokeSessions,
  staffNameTaken,
  updateStaff,
} from "./repository.js";

const errorSchema = z.object({ error: z.string(), message: z.string() });
const staffUserSchema = z.object({
  id: z.string(),
  tenantId: z.string().optional(),
  email: z.string().nullable(),
  name: z.string(),
  role: z.string(),
  branch: z.string(),
  avatar: z.string(),
  staffSalesAll: z.boolean(),
  assignedStore: z.string().nullable(),
  assignedInventoryLocations: z.array(z.string()),
});

const staffBody = z.object({
  email: z
    .string()
    .trim()
    .toLowerCase()
    .email()
    .optional()
    .or(z.literal("").transform(() => undefined)),
  name: z.string().trim().min(1).max(200),
  role: z.enum(STAFF_ROLES),
  branch: z.string().trim().max(200).default("Bole"),
  staffSalesAll: z.boolean().default(false),
  assignedStore: z.enum(CENTRAL_STOCK_LOCATIONS).optional(),
  assignedInventoryLocations: z.array(z.enum(STOCK_LOCATIONS)).optional(),
  // Optional on update: empty keeps the current password.
  password: z.string().trim().max(200).default(""),
});

const isManager = (role: string) => (MANAGER_ROLES as readonly string[]).includes(role);
const nameInUseMessage = (taken: string) =>
  `A staff member named "${taken}" already exists. Use a different name, e.g. "${taken} 2" or add a surname.`;
const MIN_PASSWORD = 6;

export const staffRoutes: FastifyPluginAsyncZod = async (app) => {
  const managersOnly = app.requireRole(...MANAGER_ROLES);
  const fail = <C extends 400 | 404 | 409>(code: C, error: string, message: string) => ({
    code,
    body: { error, message },
  });

  /** Shared validation for create and update; returns profile fields or an error. */
  function prepare(body: z.infer<typeof staffBody>) {
    const assignment = resolveAssignment(body);
    if ("error" in assignment) return fail(400, "invalid_assignment", assignment.error);
    return {
      fields: {
        name: body.name,
        role: body.role,
        branch: body.branch || "Bole",
        avatar: makeAvatar(body.name),
        staffSalesAll: body.staffSalesAll,
        assignedStore: assignment.assigned_store,
        assignedInventoryLocations: assignment.assigned_inventory_locations,
      },
    };
  }

  app.get(
    "/staff",
    {
      preHandler: app.authenticate,
      schema: { response: { 200: z.object({ staff: z.array(staffUserSchema) }) } },
    },
    async (request) => ({ staff: await listActiveStaff(app.sql, request.user.tid) }),
  );

  app.post(
    "/staff",
    {
      preHandler: managersOnly,
      schema: {
        body: staffBody,
        response: { 201: staffUserSchema, 400: errorSchema, 409: errorSchema },
      },
    },
    async (request, reply) => {
      const tenantId = request.user.tid;
      const body = request.body;
      const prepared = prepare(body);
      if ("code" in prepared) return reply.code(prepared.code).send(prepared.body);

      if (body.password.length < MIN_PASSWORD) {
        return reply
          .code(400)
          .send({ error: "weak_password", message: "Password must be at least 6 characters." });
      }
      const email = body.email ?? generatedStaffEmail(body.name, randomUUID().slice(0, 8));

      const outcome = await app.sql.begin(async (tx) => {
        const takenName = await staffNameTaken(tx, tenantId, body.name);
        if (takenName) return fail(409, "name_in_use", nameInUseMessage(takenName));
        if (await loginPasswordTaken(tx, tenantId, body.password)) {
          return fail(409, "password_in_use", "That password is already in use.");
        }
        if (await emailInUse(tx, email)) {
          return fail(409, "email_in_use", "That email is already in use.");
        }
        const id = await insertStaff(tx, tenantId, {
          email,
          password: body.password,
          ...prepared.fields,
        });
        return { id };
      });
      if ("code" in outcome) return reply.code(outcome.code).send(outcome.body);

      const user = await findActiveUserById(app.sql, outcome.id);
      return reply.code(201).send(user!);
    },
  );

  app.put(
    "/staff/:id",
    {
      preHandler: managersOnly,
      schema: {
        params: z.object({ id: z.string().uuid() }),
        body: staffBody,
        response: { 200: staffUserSchema, 400: errorSchema, 404: errorSchema, 409: errorSchema },
      },
    },
    async (request, reply) => {
      const tenantId = request.user.tid;
      const { id } = request.params;
      const body = request.body;
      const prepared = prepare(body);
      if ("code" in prepared) return reply.code(prepared.code).send(prepared.body);
      if (body.password && body.password.length < MIN_PASSWORD) {
        return reply
          .code(400)
          .send({ error: "weak_password", message: "Password must be at least 6 characters." });
      }

      const outcome = await app.sql.begin(async (tx) => {
        const target = await findStaffInTenant(tx, tenantId, id);
        if (!target) return fail(404, "not_found", "User not found.");
        if (
          target.active &&
          isManager(target.role) &&
          !isManager(body.role) &&
          (await countOtherManagers(tx, tenantId, id)) === 0
        ) {
          return fail(409, "last_manager", "At least one manager account is required.");
        }
        // Only a new name is checked: accounts that already share a name (from before
        // this rule) can still be edited, e.g. to change a password.
        if (staffNameKey(body.name) !== staffNameKey(target.name)) {
          const takenName = await staffNameTaken(tx, tenantId, body.name, id);
          if (takenName) return fail(409, "name_in_use", nameInUseMessage(takenName));
        }
        if (body.password && (await loginPasswordTaken(tx, tenantId, body.password, id))) {
          return fail(409, "password_in_use", "That password is already in use.");
        }
        const emailChanged = body.email && body.email !== target.email;
        if (emailChanged && (await emailInUse(tx, body.email!, id))) {
          return fail(409, "email_in_use", "That email is already in use.");
        }

        await updateStaff(tx, tenantId, id, {
          email: emailChanged ? body.email : undefined,
          password: body.password || undefined,
          ...prepared.fields,
        });
        // A new role or password must not ride on old sessions; managers editing
        // themselves keep theirs (their next token refresh picks up the change).
        const roleChanged = target.role !== body.role;
        const signOut = (roleChanged || Boolean(body.password)) && id !== request.user.sub;
        if (signOut) await revokeSessions(tx, id);
        return { ok: true as const, signOut };
      });
      if ("code" in outcome) return reply.code(outcome.code).send(outcome.body);
      if (outcome.signOut) app.realtime.disconnectUser(id);

      return (await findActiveUserById(app.sql, id))!;
    },
  );

  app.delete(
    "/staff/:id",
    {
      preHandler: managersOnly,
      schema: {
        params: z.object({ id: z.string().uuid() }),
        response: { 204: z.null(), 400: errorSchema, 404: errorSchema, 409: errorSchema },
      },
    },
    async (request, reply) => {
      const tenantId = request.user.tid;
      const { id } = request.params;
      if (id === request.user.sub) {
        return reply
          .code(400)
          .send({ error: "self", message: "You cannot remove your own account." });
      }

      const outcome = await app.sql.begin(async (tx) => {
        const target = await findStaffInTenant(tx, tenantId, id);
        if (!target || !target.active) return fail(404, "not_found", "User not found.");
        if (isManager(target.role) && (await countOtherManagers(tx, tenantId, id)) === 0) {
          return fail(409, "last_manager", "At least one manager account is required.");
        }
        await deactivateStaff(tx, id);
        await revokeSessions(tx, id);
        return { ok: true as const };
      });
      if ("code" in outcome) return reply.code(outcome.code).send(outcome.body);
      app.realtime.disconnectUser(id);
      return reply.code(204).send(null);
    },
  );
};
