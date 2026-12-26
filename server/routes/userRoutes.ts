import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdminContext, requireAdminScope, requireUserScopeContext } from "../auth/accessPolicy";
import {
  approveRegistrationRequest,
  createScopedUser,
  deleteScopedUser,
  disableScopedUser,
  enableScopedUser,
  getRegistrationRequests,
  getScopedUsers,
  type HasUserReference,
  recordUserOnlineActivity,
  rejectRegistrationRequest,
  resetScopedUserPassword,
  updateScopedUser,
} from "../repositories/userRepository";
import { runtimeScopeStorageId } from "../repositories/runtimeScope";
import { publishPresenceInvalidation, publishRealtimeReadModelInvalidation } from "../realtime/realtimeEventBus";
import { recordRealtimePresenceActivity } from "../realtime/presenceRegistry";
import { activeDirectoryMembers } from "@orf/contracts/domain/userDisplayProfile";
import type { UserPresenceActivityInput } from "@orf/contracts/types/orf";

const userRoleSchema = z.enum(["admin", "member"]);
const userBodySchema = z.object({
  name: z.string().trim().min(1),
  email: z.string().trim().email().transform((value) => value.toLowerCase()),
  role: userRoleSchema,
});
const userPasswordBodySchema = z.object({
  password: z.string(),
});
const userParamsSchema = z.object({ userId: z.string().min(1) });
const clientPresenceSourceSchema = z.enum(["android", "browser", "desktop", "unknown"]);
const clientSystemIdleStateSchema = z.enum(["active", "idle", "locked", "unknown"]);
const userActivityBodySchema = z.object({
  clientId: z.string().trim().min(1).max(128).optional(),
  documentFocused: z.boolean().optional(),
  documentVisible: z.boolean().optional(),
  lastInteractionAt: z.string().datetime().nullable().optional(),
  occurredAt: z.string().datetime().optional(),
  source: clientPresenceSourceSchema.optional(),
  systemIdleSeconds: z.number().finite().nonnegative().nullable().optional(),
  systemIdleState: clientSystemIdleStateSchema.optional(),
  windowFocused: z.boolean().optional(),
  windowMinimized: z.boolean().optional(),
  windowVisible: z.boolean().optional(),
}).optional();

function publishUsersInvalidation(scope: Parameters<typeof runtimeScopeStorageId>[0], actorUserId?: string | null, targetUserId = "users") {
  publishRealtimeReadModelInvalidation(runtimeScopeStorageId(scope), {
    actorUserId,
    models: ["users"],
    reason: "user.changed",
    target: { id: targetUserId, type: "user" },
  });
}

export function registerUserRoutes(app: FastifyInstance, hasExternalReference: HasUserReference) {
  app.get("/api/users/directory", async (request, reply) => {
    const context = await requireUserScopeContext(request, reply);
    if (!context) return reply;

    return { users: activeDirectoryMembers(await getScopedUsers(context.scope)) };
  });

  app.get("/api/users", async (request, reply) => {
    const scope = await requireAdminScope(request, reply);
    if (!scope) {
      return reply;
    }

    return { users: await getScopedUsers(scope) };
  });

  app.get("/api/registration-requests", async (request, reply) => {
    const scope = await requireAdminScope(request, reply);
    if (!scope) {
      return reply;
    }

    return { users: await getRegistrationRequests(scope) };
  });

  app.post("/api/users/me/activity", async (request, reply) => {
    const context = await requireUserScopeContext(request, reply);
    if (!context) {
      return reply;
    }

    const body = userActivityBodySchema.parse(request.body) as UserPresenceActivityInput | undefined;
    const presence = recordRealtimePresenceActivity({
      activity: body,
      clientId: body?.clientId,
      teamId: runtimeScopeStorageId(context.scope),
      userId: context.user.id,
    });
    const activity = presence.active ? await recordUserOnlineActivity(context.user.id) : null;
    if (activity?.updated || presence.changed) {
      publishPresenceInvalidation(runtimeScopeStorageId(context.scope), context.user.id);
    }
    return { ok: true, lastOnlineAt: activity?.lastOnlineAt ?? context.user.lastOnlineAt };
  });

  app.post("/api/users", async (request, reply) => {
    const context = await requireAdminContext(request, reply);
    if (!context) {
      return reply;
    }

    const body = userBodySchema.parse(request.body);
    const users = await createScopedUser(context.scope, context.user.id, body);
    publishUsersInvalidation(context.scope, context.user.id);
    return { users };
  });

  app.patch("/api/users/:userId", async (request, reply) => {
    const context = await requireAdminContext(request, reply);
    if (!context) {
      return reply;
    }

    const params = userParamsSchema.parse(request.params);
    const body = userBodySchema.parse(request.body);
    const users = await updateScopedUser(context.scope, context.user.id, params.userId, body);
    publishUsersInvalidation(context.scope, context.user.id, params.userId);
    return { users };
  });

  app.patch("/api/users/:userId/disable", async (request, reply) => {
    const context = await requireAdminContext(request, reply);
    if (!context) {
      return reply;
    }

    const params = userParamsSchema.parse(request.params);
    const users = await disableScopedUser(context.scope, context.user.id, params.userId);
    publishUsersInvalidation(context.scope, context.user.id, params.userId);
    return { users };
  });

  app.patch("/api/users/:userId/enable", async (request, reply) => {
    const context = await requireAdminContext(request, reply);
    if (!context) {
      return reply;
    }

    const params = userParamsSchema.parse(request.params);
    const users = await enableScopedUser(context.scope, params.userId);
    publishUsersInvalidation(context.scope, context.user.id, params.userId);
    return { users };
  });

  app.patch("/api/users/:userId/password", async (request, reply) => {
    const context = await requireAdminContext(request, reply);
    if (!context) {
      return reply;
    }

    const params = userParamsSchema.parse(request.params);
    const body = userPasswordBodySchema.parse(request.body);
    const users = await resetScopedUserPassword(context.scope, params.userId, body.password);
    return { users };
  });

  app.patch("/api/registration-requests/:userId/approve", async (request, reply) => {
    const context = await requireAdminContext(request, reply);
    if (!context) {
      return reply;
    }

    const params = userParamsSchema.parse(request.params);
    const users = await approveRegistrationRequest(context.scope, params.userId);
    publishUsersInvalidation(context.scope, context.user.id, params.userId);
    return { users };
  });

  app.patch("/api/registration-requests/:userId/reject", async (request, reply) => {
    const context = await requireAdminContext(request, reply);
    if (!context) {
      return reply;
    }

    const params = userParamsSchema.parse(request.params);
    const users = await rejectRegistrationRequest(context.scope, params.userId);
    publishUsersInvalidation(context.scope, context.user.id, params.userId);
    return { users };
  });

  app.delete("/api/users/:userId", async (request, reply) => {
    const context = await requireAdminContext(request, reply);
    if (!context) {
      return reply;
    }

    const params = userParamsSchema.parse(request.params);
    const users = await deleteScopedUser(context.scope, context.user.id, params.userId, hasExternalReference);
    publishUsersInvalidation(context.scope, context.user.id, params.userId);
    return { users };
  });
}
