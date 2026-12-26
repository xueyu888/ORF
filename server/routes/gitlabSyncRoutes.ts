import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdminContext, requireUserScopeContext } from "../auth/accessPolicy";
import { readGitLabOrfChatConfig } from "../integrations/gitlab-orf-chat/config";
import { gitLabInstanceKey } from "../integrations/gitlab/api";
import {
  listGitLabUserMappings,
  refreshGitLabUserMappingsFromGroup,
  setManualGitLabUserMapping,
} from "../integrations/gitlab/identity";
import {
  batchOnboardGitLabRepositories,
  bindGitLabRepositoryToProject,
  listDiscoverableGitLabRepositories,
  unbindGitLabRepository,
} from "../integrations/gitlab/repositories";
import type { GitLabBidirectionalSyncService } from "../integrations/gitlab/syncService";
import { publishOrfDataInvalidation } from "../realtime/orfReadModelInvalidations";
import { runtimeScopeStorageId } from "../repositories/runtimeScope";
import { getScopedUsers } from "../repositories/userRepository";

const projectParamsSchema = z.object({ projectId: z.string().trim().min(1) });
const unbindParamsSchema = projectParamsSchema.extend({ gitlabProjectId: z.string().trim().min(1) });
const unbindQuerySchema = z.object({ instanceKey: z.string().trim().min(1).optional() });
const bindBodySchema = z.object({
  gitlabProjectId: z.string().trim().min(1),
  instanceKey: z.string().trim().min(1).optional(),
  importOpenIssues: z.boolean().optional().default(false),
}).strict();

const batchOnboardSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("existing"),
    projectId: z.string().trim().min(1),
    instanceKey: z.string().trim().min(1).optional(),
    gitlabProjectIds: z.array(z.string().trim().min(1)).min(1),
    importOpenIssues: z.boolean().optional().default(true),
  }).strict(),
  z.object({
    mode: z.literal("create_each"),
    instanceKey: z.string().trim().min(1).optional(),
    gitlabProjectIds: z.array(z.string().trim().min(1)).min(1),
    importOpenIssues: z.boolean().optional().default(true),
  }).strict(),
  z.object({
    mode: z.literal("create_one"),
    projectName: z.string().trim().min(1),
    instanceKey: z.string().trim().min(1).optional(),
    gitlabProjectIds: z.array(z.string().trim().min(1)).min(1),
    importOpenIssues: z.boolean().optional().default(true),
  }).strict(),
]);

const importBodySchema = z.object({
  projectId: z.string().trim().min(1).optional(),
  instanceKey: z.string().trim().min(1).optional(),
  gitlabProjectIds: z.array(z.string().trim().min(1)).optional(),
  includeClosed: z.boolean().optional().default(false),
  includeNotes: z.boolean().optional().default(true),
}).strict().default({ includeClosed: false, includeNotes: true });

const mappingParamsSchema = z.object({
  gitlabUserId: z.coerce.number().int().positive(),
});
const mappingBodySchema = z.object({
  orfUserId: z.string().uuid().nullable(),
  instanceKey: z.string().trim().min(1),
}).strict();

const issueParamsSchema = z.object({ idOrKey: z.string().trim().min(1) });
const issueNoteParamsSchema = issueParamsSchema.extend({ noteId: z.string().trim().min(1) });
const createNoteBodySchema = z.object({
  body: z.string().trim().min(1).max(20_000),
  clientRequestId: z.string().trim().min(8).max(128).optional(),
}).strict();
const resolveConflictBodySchema = z.object({
  field: z.enum(["title", "description", "state", "assignee"]),
  resolution: z.enum(["keep_orf", "use_gitlab"]),
  expectedDetectedAt: z.string().trim().min(1),
}).strict();

function routeErrorStatus(error: unknown) {
  if (typeof error === "object" && error !== null) {
    if ("statusCode" in error && typeof error.statusCode === "number") return error.statusCode;
    if ("code" in error && error.code === "23505") return 409;
  }
  return 500;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function registerGitLabSyncRoutes(app: FastifyInstance, syncService: GitLabBidirectionalSyncService) {
  async function buildSyncOverview(teamId: string, scope: Parameters<typeof getScopedUsers>[0]) {
    const config = readGitLabOrfChatConfig();
    const instanceKey = gitLabInstanceKey(config);
    const [discovery, userMappings, scopedUsers, diagnostics] = await Promise.all([
      listDiscoverableGitLabRepositories(teamId, config),
      listGitLabUserMappings(teamId, instanceKey),
      getScopedUsers(scope),
      syncService.commands.listGitLabSyncDiagnostics(teamId),
    ]);
    const teamMembers = scopedUsers
      .filter((user) => user.status === "active" && user.authLinked)
      .map((user) => ({ id: user.id, name: user.name, email: user.email ?? "", avatarUrl: user.avatarUrl ?? null }));

    return {
      configured: Boolean(instanceKey && config.GITLAB_ORF_CHAT_ACCESS_TOKEN),
      instanceKey: discovery.instanceKey,
      groupPath: discovery.groupPath,
      repositories: discovery.repositories,
      unboundCount: discovery.unboundCount,
      discoveryError: discovery.error,
      userMappings,
      teamMembers,
      diagnostics,
    };
  }

  // Discoverable GitLab repositories (for Projects page onboarding & new-repo prompt)
  app.get("/api/gitlab/repositories", async (request, reply) => {
    const context = await requireUserScopeContext(request, reply);
    if (!context) return reply;
    const teamId = runtimeScopeStorageId(context.scope);
    const data = await listDiscoverableGitLabRepositories(teamId, readGitLabOrfChatConfig());
    return { code: 0, message: "ok", data };
  });

  // Bind single GitLab repo to an ORF project
  app.post("/api/projects/:projectId/gitlab-repositories", async (request, reply) => {
    const context = await requireAdminContext(request, reply);
    if (!context) return reply;
    try {
      const { projectId } = projectParamsSchema.parse(request.params);
      const body = bindBodySchema.parse(request.body);
      const teamId = runtimeScopeStorageId(context.scope);
      const config = readGitLabOrfChatConfig();
      const bound = await bindGitLabRepositoryToProject(teamId, context.user.id, config, {
        projectId,
        gitlabProjectId: body.gitlabProjectId,
        expectedInstanceKey: body.instanceKey,
      });
      try {
        await syncService.resumeSyncForBoundRepositories(teamId, bound.binding.instanceKey, [bound.gitlabProjectId]);
      } catch (resumeError) {
        request.log.warn({ err: resumeError, teamId, gitlabProjectId: bound.gitlabProjectId }, "Failed to immediately resume unbind-paused GitLab issues after bind");
        syncService.wakeOutbound();
      }
      publishOrfDataInvalidation({
        actorUserId: context.user.id,
        models: ["projects", "feedback"],
        reason: "project.changed",
        target: { id: projectId, type: "project" },
        teamId,
      });
      const importResult = body.importOpenIssues
        ? await syncService.importHistoricalIssues(teamId, {
            expectedBindings: [bound.binding],
            includeClosed: false,
          })
        : null;
      return { code: 0, message: "ok", data: { repositories: bound.repositories, importResult } };
    } catch (error) {
      const status = routeErrorStatus(error);
      return reply.code(status).send({ code: status, message: errorMessage(error), data: null });
    }
  });

  // Unbind a GitLab repo from an ORF project
  app.delete("/api/projects/:projectId/gitlab-repositories/:gitlabProjectId", async (request, reply) => {
    const context = await requireAdminContext(request, reply);
    if (!context) return reply;
    try {
      const { projectId, gitlabProjectId } = unbindParamsSchema.parse(request.params);
      const { instanceKey: expectedInstanceKey } = unbindQuerySchema.parse(request.query ?? {});
      const teamId = runtimeScopeStorageId(context.scope);
      const instanceKey = gitLabInstanceKey(readGitLabOrfChatConfig());
      const repositories = await unbindGitLabRepository(teamId, instanceKey, projectId, gitlabProjectId, expectedInstanceKey);
      publishOrfDataInvalidation({
        actorUserId: context.user.id,
        models: ["projects", "feedback"],
        reason: "project.changed",
        target: { id: projectId, type: "project" },
        teamId,
      });
      return { code: 0, message: "ok", data: { repositories } };
    } catch (error) {
      const status = routeErrorStatus(error);
      return reply.code(status).send({ code: status, message: errorMessage(error), data: null });
    }
  });

  // Batch onboard repos from GitLab group into ORF projects (+ optional 1-click import opened issues)
  app.post("/api/gitlab/repositories/batch-onboard", async (request, reply) => {
    const context = await requireAdminContext(request, reply);
    if (!context) return reply;
    try {
      const body = batchOnboardSchema.parse(request.body);
      const teamId = runtimeScopeStorageId(context.scope);
      const config = readGitLabOrfChatConfig();
      const onboarded = await batchOnboardGitLabRepositories(teamId, context.user.id, config, {
        ...body,
        expectedInstanceKey: body.instanceKey,
      });
      if (onboarded.boundGitLabProjectIds.length > 0) {
        try {
          await syncService.resumeSyncForBoundRepositories(
            teamId,
            onboarded.boundBindings[0]?.instanceKey || gitLabInstanceKey(config),
            onboarded.boundGitLabProjectIds,
          );
        } catch (resumeError) {
          request.log.warn({ err: resumeError, teamId, count: onboarded.boundGitLabProjectIds.length }, "Failed to immediately resume unbind-paused GitLab issues after batch onboard");
          syncService.wakeOutbound();
        }
      }
      publishOrfDataInvalidation({
        actorUserId: context.user.id,
        models: ["projects", "feedback"],
        reason: "project.changed",
        teamId,
      });
      const importResult = body.importOpenIssues
        ? await syncService.importHistoricalIssues(teamId, {
            expectedBindings: onboarded.boundBindings,
            includeClosed: false,
          })
        : null;
      return { code: 0, message: "ok", data: { ...onboarded, importResult } };
    } catch (error) {
      const status = routeErrorStatus(error);
      return reply.code(status).send({ code: status, message: errorMessage(error), data: null });
    }
  });

  // Trigger historical import of opened (or all) GitLab issues for bound repos
  app.post("/api/gitlab/issues/import", async (request, reply) => {
    const context = await requireAdminContext(request, reply);
    if (!context) return reply;
    try {
      const body = importBodySchema.parse(request.body ?? {});
      const teamId = runtimeScopeStorageId(context.scope);
      const importResult = await syncService.importHistoricalIssues(teamId, body);
      publishOrfDataInvalidation({
        actorUserId: context.user.id,
        models: ["projects", "feedback"],
        reason: "feedback.changed",
        teamId,
      });
      return { code: 0, message: "ok", data: importResult };
    } catch (error) {
      const status = routeErrorStatus(error);
      return reply.code(status).send({ code: status, message: errorMessage(error), data: null });
    }
  });

  // Settings overview: bound repos, member mappings, sync diagnostics
  app.get("/api/settings/gitlab/sync-overview", async (request, reply) => {
    const context = await requireAdminContext(request, reply);
    if (!context) return reply;
    const teamId = runtimeScopeStorageId(context.scope);
    const data = await buildSyncOverview(teamId, context.scope);
    return { code: 0, message: "ok", data };
  });

  // Refresh GitLab group members for auto-matching
  app.post("/api/settings/gitlab/user-mappings/refresh", async (request, reply) => {
    const context = await requireAdminContext(request, reply);
    if (!context) return reply;
    try {
      const teamId = runtimeScopeStorageId(context.scope);
      await refreshGitLabUserMappingsFromGroup(teamId, readGitLabOrfChatConfig());
      const data = await buildSyncOverview(teamId, context.scope);
      return { code: 0, message: "ok", data };
    } catch (error) {
      const status = routeErrorStatus(error);
      return reply.code(status).send({ code: status, message: errorMessage(error), data: null });
    }
  });

  // Manual member identity mapping override
  app.put("/api/settings/gitlab/user-mappings/:gitlabUserId", async (request, reply) => {
    const context = await requireAdminContext(request, reply);
    if (!context) return reply;
    try {
      const { gitlabUserId } = mappingParamsSchema.parse(request.params);
      const { orfUserId, instanceKey: expectedInstanceKey } = mappingBodySchema.parse(request.body);
      const teamId = runtimeScopeStorageId(context.scope);
      const instanceKey = gitLabInstanceKey(readGitLabOrfChatConfig());
      const userMappings = await setManualGitLabUserMapping(teamId, instanceKey, {
        gitlabUserId,
        orfUserId,
        expectedInstanceKey,
      });
      return { code: 0, message: "ok", data: { userMappings } };
    } catch (error) {
      const status = routeErrorStatus(error);
      return reply.code(status).send({ code: status, message: errorMessage(error), data: null });
    }
  });

  // Issue-level: post synced comment to GitLab
  app.post("/api/issues/:idOrKey/gitlab-notes", async (request, reply) => {
    const context = await requireUserScopeContext(request, reply);
    if (!context) return reply;
    const { idOrKey } = issueParamsSchema.parse(request.params);
    const { body, clientRequestId } = createNoteBodySchema.parse(request.body);
    const teamId = runtimeScopeStorageId(context.scope);
    const result = await syncService.commands.queueOutboundGitLabNote({
      teamId,
      idOrKey,
      actor: { id: context.user.id, name: context.user.name },
      body,
      clientRequestId,
    });
    if (result.status !== "ok") {
      if (result.status === "notFound") return reply.code(404).send({ error: "问题不存在" });
      if (result.status === "notSynced") return reply.code(400).send({ error: "该问题未关联 GitLab Issue" });
      if (result.status === "unbound") return reply.code(409).send({ error: "该仓库已解除绑定，同步已暂停，无法向 GitLab 发送评论" });
      return reply.code(400).send({ error: "评论内容不能为空" });
    }
    return { code: 0, message: "ok", data: { note: result.note } };
  });

  // Issue-level: retry failed/uncertain synced note
  app.post("/api/issues/:idOrKey/gitlab-notes/:noteId/retry", async (request, reply) => {
    const context = await requireUserScopeContext(request, reply);
    if (!context) return reply;
    const { idOrKey, noteId } = issueNoteParamsSchema.parse(request.params);
    const teamId = runtimeScopeStorageId(context.scope);
    const result = await syncService.commands.retryGitLabNoteDelivery(teamId, idOrKey, noteId);
    if (result.status === "notFound") return reply.code(404).send({ error: "未找到对应的 GitLab 同步评论" });
    if (result.status === "unbound") return reply.code(409).send({ error: "该仓库已解除绑定，同步已暂停" });
    if (result.status === "inProgress") return reply.code(409).send({ error: "该评论正在同步处理中，请稍候" });
    return { code: 0, message: "ok", data: result };
  });

  // Issue-level: retry failed issue sync
  app.post("/api/issues/:idOrKey/gitlab-sync/retry", async (request, reply) => {
    const context = await requireUserScopeContext(request, reply);
    if (!context) return reply;
    const { idOrKey } = issueParamsSchema.parse(request.params);
    const teamId = runtimeScopeStorageId(context.scope);
    const result = await syncService.commands.retryGitLabIssueSync(teamId, idOrKey);
    if (result.status === "notFound") return reply.code(404).send({ error: "该问题未关联 GitLab Issue" });
    if (result.status === "unbound") return reply.code(409).send({ error: "该仓库已解除绑定，同步已暂停" });
    if (result.status === "inProgress") return reply.code(409).send({ error: "该问题正在同步处理中，请稍候" });
    return { code: 0, message: "ok", data: result };
  });

  // Issue-level: resolve field conflict (keep_orf or use_gitlab)
  app.post("/api/issues/:idOrKey/gitlab-sync/resolve", async (request, reply) => {
    const context = await requireUserScopeContext(request, reply);
    if (!context) return reply;
    const { idOrKey } = issueParamsSchema.parse(request.params);
    const { field, resolution, expectedDetectedAt } = resolveConflictBodySchema.parse(request.body);
    const teamId = runtimeScopeStorageId(context.scope);
    const result = await syncService.commands.resolveGitLabIssueConflict({
      teamId,
      idOrKey,
      field,
      resolution,
      expectedDetectedAt,
      actorUserId: context.user.id,
    });
    if (result.status === "notFound") return reply.code(404).send({ error: "该问题未关联 GitLab Issue" });
    if (result.status === "noConflict") return reply.code(409).send({ error: "该字段当前没有冲突" });
    if (result.status === "staleConflict") return reply.code(409).send({ error: "远端内容在操作期间已再次更新，请刷新查看最新对比后再决定" });
    if (result.status === "unbound") return reply.code(409).send({ error: "该仓库已解除绑定，无法将 ORF 版本写回 GitLab" });
    if (result.status === "frozen") return reply.code(409).send({ error: "当前问题处于已关闭或待验证阶段，不可直接采用远端负责人" });
    if (result.status === "invalidAssignee") return reply.code(409).send({ error: "远端映射的目标负责人已停用或不在当前团队中，请先在成员映射中核对后再处理冲突" });
    return { code: 0, message: "ok", data: result };
  });
}
