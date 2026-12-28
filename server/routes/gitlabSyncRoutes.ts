import { Readable } from "node:stream";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdminContext, requireUserScopeContext } from "../auth/accessPolicy";
import { feedbackGitLabStorage } from "../feedback/gitlabStorage";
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
  previewGitLabRepositoryCleanup,
  unbindGitLabRepository,
} from "../integrations/gitlab/repositories";
import type { GitLabBidirectionalSyncService } from "../integrations/gitlab/syncService";
import { publishOrfDataInvalidation } from "../realtime/orfReadModelInvalidations";
import { runtimeScopeStorageId } from "../repositories/runtimeScope";
import { getScopedUsers } from "../repositories/userRepository";

const projectParamsSchema = z.object({ projectId: z.string().trim().min(1) });
const repositoryParamsSchema = projectParamsSchema.extend({ gitlabProjectId: z.string().trim().min(1) });
const instanceKeySchema = z.string().trim().min(1).optional();
const expectedBindingCreatedAt = z.string().trim().min(1).optional();
const unbindQuerySchema = z.object({
  instanceKey: instanceKeySchema,
  expectedBindingCreatedAt,
  cleanupUneditedIssues: z.enum(["true", "false"]).optional(),
});
const unbindBodySchema = z.strictObject({ cleanupUneditedIssues: z.boolean().optional(), expectedBindingCreatedAt });
const bindingOptions = z.strictObject({
  instanceKey: instanceKeySchema,
  importOpenIssues: z.boolean().default(false),
});
const bindBodySchema = bindingOptions.extend({ gitlabProjectId: repositoryParamsSchema.shape.gitlabProjectId });
const batchOptions = bindingOptions.extend({
  gitlabProjectIds: z.array(repositoryParamsSchema.shape.gitlabProjectId).min(1),
});
const batchOnboardSchema = z.discriminatedUnion("mode", [
  batchOptions.extend({ mode: z.literal("existing"), projectId: projectParamsSchema.shape.projectId }),
  batchOptions.extend({ mode: z.literal("create_each") }),
  batchOptions.extend({ mode: z.literal("create_one"), projectName: z.string().trim().min(1) }),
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
const feedbackUploadParamsSchema = z.object({ feedbackId: z.string().trim().min(1) });
const feedbackUploadQuerySchema = z.object({ path: z.string().trim().min(1).max(2048) });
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
  if (error instanceof z.ZodError) return 400;
  if (typeof error === "object" && error !== null) {
    if ("statusCode" in error && typeof error.statusCode === "number") return error.statusCode;
    if ("code" in error && error.code === "23505") return 409;
  }
  return 500;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function validateGitLabUploadPath(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed.startsWith("/uploads/")) return null;
  if (trimmed.includes("..") || trimmed.includes("\\") || trimmed.includes("\0") || /[\r\n?#]/.test(trimmed)) {
    return null;
  }
  const rest = trimmed.slice("/uploads/".length);
  if (!rest) return null;
  const encodedSegments: string[] = [];
  for (const seg of rest.split("/")) {
    if (!seg) return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return null;
    }
    if (
      !decoded ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("..") ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      /[\x00-\x1f\x7f]/.test(decoded)
    ) {
      return null;
    }
    encodedSegments.push(encodeURIComponent(decoded));
  }
  return `/uploads/${encodedSegments.join("/")}`;
}

const inlineUploadMime = /^(?:(?:image|video|audio)\/[a-z0-9.+-]+|application\/pdf)$/;
async function fetchGitLabUploadWithSafeRedirects(
  initialUrl: string,
  gitlabOrigin: string,
  accessToken: string,
): Promise<Response | null> {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= 3; hop += 1) {
    let parsed: URL;
    try {
      parsed = new URL(currentUrl);
    } catch {
      return null;
    }
    if (parsed.origin !== gitlabOrigin || !/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) return null;
    const response = await fetch(parsed.href, {
      method: "GET",
      headers: { "PRIVATE-TOKEN": accessToken },
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => undefined);
      if (!location) return null;
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, parsed);
      } catch {
        return null;
      }
      if (nextUrl.pathname.includes("/users/sign_in")) {
        return null;
      }
      currentUrl = nextUrl.href;
      continue;
    }
    return response;
  }
  return null;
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

  // Discoverable GitLab repositories (admin-only to prevent non-admin group enumeration)
  app.get("/api/gitlab/repositories", async (request, reply) => {
    const context = await requireAdminContext(request, reply);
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

  app.get("/api/projects/:projectId/gitlab-repositories/:gitlabProjectId", async (request, reply) => {
    const context = await requireAdminContext(request, reply);
    if (!context) return reply;
    try {
      const { projectId, gitlabProjectId } = repositoryParamsSchema.parse(request.params);
      const data = await previewGitLabRepositoryCleanup(
        runtimeScopeStorageId(context.scope), gitLabInstanceKey(readGitLabOrfChatConfig()), projectId, gitlabProjectId,
      );
      return { code: 0, message: "ok", data };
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
      const { projectId, gitlabProjectId } = repositoryParamsSchema.parse(request.params);
      const query = unbindQuerySchema.parse(request.query);
      const body = unbindBodySchema.parse(request.body ?? {});
      if (query.cleanupUneditedIssues !== undefined && body.cleanupUneditedIssues !== undefined
        && query.cleanupUneditedIssues !== String(body.cleanupUneditedIssues)) {
        return reply.code(400).send({ code: 400, message: "清理选项不一致", data: null });
      }
      if (query.expectedBindingCreatedAt && body.expectedBindingCreatedAt
        && query.expectedBindingCreatedAt !== body.expectedBindingCreatedAt) {
        return reply.code(400).send({ code: 400, message: "绑定创建时间不一致", data: null });
      }
      const cleanup = body.cleanupUneditedIssues ?? (query.cleanupUneditedIssues === "true");
      const teamId = runtimeScopeStorageId(context.scope);
      const instanceKey = gitLabInstanceKey(readGitLabOrfChatConfig());
      const data = await unbindGitLabRepository(
        teamId, instanceKey, projectId, gitlabProjectId, query.instanceKey, cleanup,
        body.expectedBindingCreatedAt ?? query.expectedBindingCreatedAt,
      );
      publishOrfDataInvalidation({
        actorUserId: context.user.id,
        models: ["projects", "feedback"],
        reason: "project.changed",
        target: { id: projectId, type: "project" },
        teamId,
      });
      return { code: 0, message: "ok", data };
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
    if (result.status === "invalidAssignee") return reply.code(409).send({ error: "远端映射的目标负责人已停用或不在当前团队中，请先在成员映射中核对后再处理冲突" });
    return { code: 0, message: "ok", data: result };
  });

  // Authenticated GitLab private upload proxy for synced issues (images/files in GitLab issue descriptions & notes)
  app.get("/api/issues/:feedbackId/gitlab-uploads", async (request, reply) => {
    const context = await requireUserScopeContext(request, reply);
    if (!context) return reply;

    const { feedbackId } = feedbackUploadParamsSchema.parse(request.params);
    const parsedQuery = feedbackUploadQuerySchema.safeParse(request.query ?? {});
    if (!parsedQuery.success) {
      return reply.code(400).send({ error: "Invalid GitLab upload path" });
    }
    const safePath = validateGitLabUploadPath(parsedQuery.data.path);
    if (!safePath) {
      return reply.code(400).send({ error: "Invalid GitLab upload path" });
    }

    const config = readGitLabOrfChatConfig();
    const gitlabBaseUrl = gitLabInstanceKey(config);
    const accessToken = config.GITLAB_ORF_CHAT_ACCESS_TOKEN;
    if (!gitlabBaseUrl || !accessToken) {
      return reply.code(503).send({ error: "GitLab 集成未配置访问令牌" });
    }

    const teamId = runtimeScopeStorageId(context.scope);
    const syncRow = await feedbackGitLabStorage.getIssueUploadProject(teamId, feedbackId);
    if (!syncRow) {
      return reply.code(404).send({ error: "未找到关联的 GitLab 问题" });
    }
    if (syncRow.instanceKey !== gitlabBaseUrl) {
      return reply.code(404).send({ error: "GitLab 实例配置不匹配，无法读取该附件" });
    }

    const { gitlabProjectId, gitlabProjectPath } = syncRow;
    const encodedProjectPath = gitlabProjectPath
      .split("/")
      .filter(Boolean)
      .map(encodeURIComponent)
      .join("/");

    const candidates: string[] = [];
    if (encodedProjectPath) {
      candidates.push(`${gitlabBaseUrl}/${encodedProjectPath}${safePath}`);
    }
    candidates.push(`${gitlabBaseUrl}/-/project/${encodeURIComponent(gitlabProjectId)}${safePath}`);

    const gitlabOrigin = new URL(gitlabBaseUrl).origin;
    let upstream: Response | null = null;
    for (const candidateUrl of candidates) {
      try {
        const res = await fetchGitLabUploadWithSafeRedirects(candidateUrl, gitlabOrigin, accessToken);
        if (!res) continue;
        const contentType = res.headers.get("content-type")?.toLowerCase() ?? "";
        const looksLikeHtmlLogin =
          res.ok && contentType.startsWith("text/html") && !/\.(?:html?|xhtml)$/i.test(safePath);
        if (res.ok && !looksLikeHtmlLogin && res.body) {
          upstream = res;
          break;
        }
        await res.body?.cancel().catch(() => undefined);
      } catch {
        continue;
      }
    }

    if (!upstream || !upstream.body) {
      return reply.code(404).send({ error: "GitLab 附件不存在或无法读取" });
    }

    const mime = upstream.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
    const inlineSafe = inlineUploadMime.test(mime) && !/(?:svg|html|javascript|xml)/.test(mime);
    reply.header("Content-Type", inlineSafe ? mime : "application/octet-stream");
    reply.header("Cache-Control", "private, max-age=3600");
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Content-Security-Policy", "default-src 'none'; sandbox");
    if (!inlineSafe) {
      reply.header("Content-Disposition", "attachment");
    }
    const contentLength = upstream.headers.get("content-length");
    if (!upstream.headers.has("content-encoding") && contentLength && /^\d+$/.test(contentLength)) {
      reply.header("Content-Length", contentLength);
    }

    return reply.send(Readable.fromWeb(upstream.body as unknown as NodeWebReadableStream));
  });
}
