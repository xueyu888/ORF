import type { FastifyReply, FastifyRequest } from "fastify";
import type { PermissionKey } from "@orf/contracts/config/permissions";
import {
  authResolutionLogContext,
  authResolutionShouldLog,
  resolveAuthenticatedOrfUser,
  sendAuthResolutionFailure,
} from "./sessionResolution";
import {
  getRolePermissionKeysForScope,
  getPermissionRulesForScope,
  hasRolePermission,
} from "../repositories/permissionRepository";
import { getDefaultRuntimeScopeForUser } from "../repositories/runtimeScope";

export type AuthenticatedOrfUser = Extract<Awaited<ReturnType<typeof resolveAuthenticatedOrfUser>>, { status: "authenticated" }>["user"];
type RequestWithOrfUser = FastifyRequest & { orfUser?: AuthenticatedOrfUser | null };

async function getRequestOrfUser(request: FastifyRequest, reply: FastifyReply, logMessage: string) {
  const requestWithUser = request as RequestWithOrfUser;
  if (requestWithUser.orfUser !== undefined) {
    return requestWithUser.orfUser;
  }

  const resolution = await resolveAuthenticatedOrfUser(request.headers.cookie);
  if (resolution.status === "authenticated") {
    requestWithUser.orfUser = resolution.user;
    return resolution.user;
  }

  if (resolution.status === "anonymous") {
    requestWithUser.orfUser = null;
    return null;
  }

  if (authResolutionShouldLog(resolution)) {
    request.log.warn(authResolutionLogContext(resolution), logMessage);
  }
  sendAuthResolutionFailure(reply, resolution);
  return undefined;
}

export async function requireApiUser(request: FastifyRequest, reply: FastifyReply) {
  const user = await getRequestOrfUser(request, reply, "Ory API session check failed");

  if (user === undefined) {
    return null;
  }

  if (!user) {
    reply.code(401).send({ error: "Unauthorized" });
    return null;
  }

  if (user.status !== "active") {
    reply.code(403).send({ error: "User is not approved", status: user.status });
    return null;
  }

  return user;
}

export async function requireAdminUser(request: FastifyRequest, reply: FastifyReply) {
  const user = await requireApiUser(request, reply);
  if (!user) {
    return null;
  }

  if (user.role !== "admin") {
    reply.code(403).send({ error: "Forbidden" });
    return null;
  }

  return user;
}

export async function requireUserScopeContext(request: FastifyRequest, reply: FastifyReply) {
  const user = await requireApiUser(request, reply);
  if (!user) {
    return null;
  }

  const scope = await getDefaultRuntimeScopeForUser(user.id);
  if (!scope) {
    reply.code(404).send({ error: "Runtime scope not found" });
    return null;
  }

  return { user, scope };
}

export async function requireAdminScope(request: FastifyRequest, reply: FastifyReply) {
  const user = await requireAdminUser(request, reply);
  if (!user) {
    return null;
  }

  const scope = await getDefaultRuntimeScopeForUser(user.id);
  if (!scope) {
    reply.code(404).send({ error: "Runtime scope not found" });
    return null;
  }

  return scope;
}

export async function requireAdminContext(request: FastifyRequest, reply: FastifyReply) {
  const user = await requireAdminUser(request, reply);
  if (!user) {
    return null;
  }

  const scope = await getDefaultRuntimeScopeForUser(user.id);
  if (!scope) {
    reply.code(404).send({ error: "Runtime scope not found" });
    return null;
  }

  return { user, scope };
}

export async function requireWriteContext(
  request: FastifyRequest,
  reply: FastifyReply,
  permission: PermissionKey,
) {
  const context = await requireUserScopeContext(request, reply);
  if (!context) {
    return null;
  }
  const { user, scope } = context;

  if (user.role === "admin") {
    return context;
  }

  const permissionRules = await getPermissionRulesForScope(scope);
  const allowed = hasRolePermission(user.role, permissionRules, permission);

  if (!allowed) {
    reply.code(403).send({ error: "Forbidden" });
    return null;
  }

  return context;
}

export async function commentActorWithPermissions(request: FastifyRequest, reply: FastifyReply) {
  const context = await requireUserScopeContext(request, reply);
  if (!context) {
    return null;
  }
  const { user, scope } = context;

  if (user.role === "admin") {
    return { ...user, scope, canManageAllComments: true };
  }

  const permissions = await getRolePermissionKeysForScope(scope, user.role);
  return { ...user, scope, canManageAllComments: permissions.includes("comment.manage") };
}
