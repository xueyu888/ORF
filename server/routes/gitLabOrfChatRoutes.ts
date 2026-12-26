import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { PermissionKey } from "@orf/contracts/config/permissions";
import { requireAdminContext, requireUserScopeContext } from "../auth/accessPolicy";
import { runtimeScopeStorageId } from "../repositories/runtimeScope";
import { changeGitLabIssueRule, gitLabIssueSettings, type GitLabIssueSync } from "../integrations/gitlab-orf-chat/issueRules";
import { listGitLabGroupProjects } from "../integrations/gitlab-orf-chat/api";
import { readGitLabOrfChatConfig } from "../integrations/gitlab-orf-chat/config";
import {
  createGitLabOrfChatSubscription,
  deleteGitLabOrfChatSubscription,
  listVisibleGitLabOrfChatSubscriptions,
  updateGitLabOrfChatSubscription,
} from "../integrations/gitlab-orf-chat/repository";
import {
  gitLabOrfChatConfigStatus,
  type GitLabOrfChatSettingsData,
} from "../integrations/gitlab-orf-chat/settingsModel";
import { gitLabOrfChatEventTypes } from "../integrations/gitlab-orf-chat/model";
import type { ChatActor } from "../modules/chat";
import { getRolePermissionKeysForScope } from "../repositories/permissionRepository";

const channelParamsSchema = z.object({
  channelId: z.string().min(1),
});

const subscriptionParamsSchema = channelParamsSchema.extend({
  subscriptionId: z.string().min(1),
});

const eventTypeSchema = z.enum(gitLabOrfChatEventTypes);

const createSubscriptionBodySchema = z
  .object({
    enabled: z.boolean().optional(),
    eventTypes: z.array(eventTypeSchema).min(1).optional(),
    projectId: z.string().trim().min(1).optional(),
    projectPath: z.string().trim().min(1).optional(),
    projectUrl: z.string().trim().default(""),
    scope: z.enum(["group", "project"]),
  })
  .superRefine((value, context) => {
    if (value.scope === "project" && (!value.projectId || !value.projectPath)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "projectId and projectPath are required for project subscriptions",
        path: ["projectId"],
      });
    }
  });

const updateSubscriptionBodySchema = z.object({
  enabled: z.boolean().optional(),
  eventTypes: z.array(eventTypeSchema).min(1).optional(),
});

async function chatActorFromRequest(request: FastifyRequest, reply: FastifyReply): Promise<ChatActor | null> {
  const context = await requireUserScopeContext(request, reply);
  if (!context) {
    return null;
  }

  const permissions = context.user.role === "admin" ? [] : await getRolePermissionKeysForScope(context.scope, context.user.role);
  const has = (key: PermissionKey) => context.user.role === "admin" || permissions.includes(key);
  return {
    id: context.user.id,
    name: context.user.name,
    role: context.user.role,
    scope: context.scope,
    canRead: has("chat.read"),
    canWrite: has("chat.write"),
    canCreatePrivateChannel: has("chat.channel.create"),
    canCreatePublicChannel: has("chat.channel.manage"),
    canManageAnyChannel: has("chat.channel.manage"),
    canManageAnyMembers: has("chat.member.manage"),
  };
}

async function readChannelGitLabOrfChatSettingsData(input: {
  actor: ChatActor;
  channelId: string;
}): Promise<GitLabOrfChatSettingsData> {
  const config = readGitLabOrfChatConfig();
  const subscriptions = await listVisibleGitLabOrfChatSubscriptions(input);
  let gitlabProjectListError: string | null = null;
  let projects: Awaited<ReturnType<typeof listGitLabGroupProjects>> = [];

  if (config.GITLAB_URL && config.GITLAB_ORF_CHAT_ACCESS_TOKEN) {
    try {
      projects = await listGitLabGroupProjects(config);
    } catch (error) {
      gitlabProjectListError = errorMessage(error);
    }
  }

  return {
    channels: [],
    config: gitLabOrfChatConfigStatus(config),
    eventTypes: [...gitLabOrfChatEventTypes],
    gitlabProjectListError,
    projects,
    subscriptions,
  };
}

function routeErrorStatus(error: unknown) {
  if (typeof error === "object" && error !== null) {
    if ("statusCode" in error && typeof error.statusCode === "number") {
      return error.statusCode;
    }
    if ("code" in error && error.code === "23505") {
      return 409;
    }
  }
  return 500;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

const issueRulePath = "/api/settings/gitlab/issue-sync-rules";
const metadataMode = z.enum(["minimal", "full"]);
const createRule = z.discriminatedUnion("scope", [
  z.object({ scope: z.literal("group"), enabled: z.boolean().default(true), metadataMode: metadataMode.default("minimal") }).strict(),
  z.object({ scope: z.literal("project"), projectId: z.string().trim().min(1), enabled: z.boolean().default(true), metadataMode: metadataMode.default("minimal") }).strict(),
]);
const updateRule = z.object({ enabled: z.boolean().optional(), metadataMode: metadataMode.optional() })
  .strict().refine(data => data.enabled !== undefined || data.metadataMode !== undefined);
const ruleParams = z.object({ id: z.string().min(1) });

export function registerGitLabOrfChatRoutes(app: FastifyInstance, issueSync: GitLabIssueSync) {
  app.get(issueRulePath, async (request, reply) => {
    const context = await requireAdminContext(request, reply);
    if (!context) return reply;
    const data = await gitLabIssueSettings(runtimeScopeStorageId(context.scope), readGitLabOrfChatConfig());
    return { code: 0, message: "ok", data };
  });
  async function writeRule(request: FastifyRequest, reply: FastifyReply) {
    const context = await requireAdminContext(request, reply);
    if (!context) return reply;
    const change = request.method === "POST" ? { kind: "create" as const, ...createRule.parse(request.body) }
      : request.method === "PATCH" ? { kind: "edit" as const, ...ruleParams.parse(request.params), ...updateRule.parse(request.body) }
      : { kind: "delete" as const, ...ruleParams.parse(request.params) };
    const data = await changeGitLabIssueRule(issueSync, runtimeScopeStorageId(context.scope), context.user.id,
      readGitLabOrfChatConfig(), change);
    return { code: 0, message: "ok", data };
  }
  app.post(issueRulePath, writeRule);
  app.patch(issueRulePath + "/:id", writeRule);
  app.delete(issueRulePath + "/:id", writeRule);

  app.get("/api/chat/channels/:channelId/gitlab-subscriptions", async (request, reply) => {
    const actor = await chatActorFromRequest(request, reply);
    if (!actor) return reply;

    try {
      const params = channelParamsSchema.parse(request.params);
      return {
        code: 0,
        message: "ok",
        data: await readChannelGitLabOrfChatSettingsData({ actor, channelId: params.channelId }),
      };
    } catch (error) {
      const status = routeErrorStatus(error);
      return reply.code(status).send({ code: status, message: errorMessage(error), data: null });
    }
  });

  app.post("/api/chat/channels/:channelId/gitlab-subscriptions", async (request, reply) => {
    const actor = await chatActorFromRequest(request, reply);
    if (!actor) return reply;

    try {
      const params = channelParamsSchema.parse(request.params);
      const body = createSubscriptionBodySchema.parse(request.body);
      const config = readGitLabOrfChatConfig();
      await createGitLabOrfChatSubscription({
        actor,
        channelId: params.channelId,
        config,
        enabled: body.enabled,
        eventTypes: body.eventTypes,
        project: body.scope === "project"
          ? {
              id: body.projectId ?? "",
              path: body.projectPath ?? "",
              url: body.projectUrl,
            }
          : null,
        scope: body.scope,
      });
      return {
        code: 0,
        message: "ok",
        data: await readChannelGitLabOrfChatSettingsData({ actor, channelId: params.channelId }),
      };
    } catch (error) {
      const status = routeErrorStatus(error);
      return reply.code(status).send({ code: status, message: errorMessage(error), data: null });
    }
  });

  app.patch("/api/chat/channels/:channelId/gitlab-subscriptions/:subscriptionId", async (request, reply) => {
    const actor = await chatActorFromRequest(request, reply);
    if (!actor) return reply;

    try {
      const params = subscriptionParamsSchema.parse(request.params);
      const body = updateSubscriptionBodySchema.parse(request.body);
      await updateGitLabOrfChatSubscription({
        actor,
        channelId: params.channelId,
        enabled: body.enabled,
        eventTypes: body.eventTypes,
        subscriptionId: params.subscriptionId,
      });
      return {
        code: 0,
        message: "ok",
        data: await readChannelGitLabOrfChatSettingsData({ actor, channelId: params.channelId }),
      };
    } catch (error) {
      const status = routeErrorStatus(error);
      return reply.code(status).send({ code: status, message: errorMessage(error), data: null });
    }
  });

  app.delete("/api/chat/channels/:channelId/gitlab-subscriptions/:subscriptionId", async (request, reply) => {
    const actor = await chatActorFromRequest(request, reply);
    if (!actor) return reply;

    try {
      const params = subscriptionParamsSchema.parse(request.params);
      await deleteGitLabOrfChatSubscription({
        actor,
        channelId: params.channelId,
        subscriptionId: params.subscriptionId,
      });
      return {
        code: 0,
        message: "ok",
        data: await readChannelGitLabOrfChatSettingsData({ actor, channelId: params.channelId }),
      };
    } catch (error) {
      const status = routeErrorStatus(error);
      return reply.code(status).send({ code: status, message: errorMessage(error), data: null });
    }
  });
}
