import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { projectStatusValues, projectUpdateHealthValues } from "@orf/contracts/types/orf";
import { isDateOnlyString } from "@orf/contracts/utils/date";
import { requireUserScopeContext } from "../auth/accessPolicy";
import {
  changeProjectMilestone,
  createProject,
  deleteProject,
  findProject,
  listProjects,
  listProjectUpdates,
  milestonesWithIssueStats,
  patchProject,
  projectsWithIssueStats,
  publishProjectUpdate,
  type ProjectReferenceCheck,
} from "../modules/projects";

const projectParamsSchema = z.object({ projectId: z.string().trim().min(1) });
const listQuerySchema = z.object({ includeArchived: z.enum(["true", "false"]).optional() });
const createProjectBodySchema = z.object({ name: z.string().trim().min(1) });
const patchProjectSchema = createProjectBodySchema.extend({
  summary: z.string().trim(),
  status: z.enum(projectStatusValues),
  leadUserId: z.string().uuid().nullable(),
  targetDate: z.string().refine(isDateOnlyString, "Expected YYYY-MM-DD date").nullable(),
  archived: z.boolean(),
}).partial().strict().refine((value) => Object.keys(value).length > 0, "请指定要修改的项目字段");
const projectUpdateSchema = z.object({
  health: z.enum(projectUpdateHealthValues).default("on_track"),
  bodyMarkdown: z.string().trim().min(1),
}).strict();

const milestoneParams = projectParamsSchema.extend({ milestoneId: z.string().trim().min(1) });
const milestoneBody = createProjectBodySchema.extend({
  description: z.string().trim().optional(),
  targetDate: z.iso.date().nullable().optional(),
  sortOrder: z.number().int().nonnegative().max(2147483646).optional(),
}).strict();
const milestonePatch = milestoneBody.partial().extend({ archived: z.boolean().optional() })
  .refine(value => Object.keys(value).length > 0, "请指定要修改的里程碑字段");

function milestoneResponse(reply: FastifyReply, result: Awaited<ReturnType<typeof changeProjectMilestone>>) {
  if (result.status === "notFound") return reply.code(404).send({ error: "项目或里程碑不存在" });
  if (result.status === "forbidden") return reply.code(403).send({ error: "仅项目负责人或管理员可维护里程碑" });
  if (result.status === "duplicate") return reply.code(409).send({ error: "该项目已存在同名里程碑" });
  if (result.status === "archiveRequired") {
    return reply.code(409).send({ status: result.status, error: "已有问题关联此里程碑，请改用归档" });
  }
  return { milestone: result.milestone };
}

export function registerProjectRoutes(app: FastifyInstance, referenceChecks: readonly ProjectReferenceCheck[]) {
  app.get("/api/projects", async (request, reply) => {
    const context = await requireUserScopeContext(request, reply);
    if (!context) return reply;
    const query = listQuerySchema.parse(request.query);
    const items = await listProjects(context.scope, query.includeArchived === "true");
    return { projects: await projectsWithIssueStats(context.scope, items) };
  });

  app.get("/api/projects/:projectId", async (request, reply) => {
    const context = await requireUserScopeContext(request, reply);
    if (!context) return reply;
    const { projectId } = projectParamsSchema.parse(request.params);
    const item = await findProject(context.scope, projectId);
    if (!item) return reply.code(404).send({ error: "Project not found" });
    const [project] = await projectsWithIssueStats(context.scope, [item]);
    return { project };
  });

  app.post("/api/projects", async (request, reply) => {
    const context = await requireUserScopeContext(request, reply);
    if (!context) return reply;
    const outcome = await createProject(createProjectBodySchema.parse(request.body), context);
    if (outcome.status === "forbidden") return reply.code(403).send({ error: "仅本团队管理员可创建项目" });
    if (outcome.status === "invalid") return reply.code(400).send({ error: "Project name is required" });
    if (outcome.status === "duplicate") {
      return reply.code(409).send({ error: "Project already exists", project: outcome.project });
    }
    return { project: outcome.project };
  });

  app.patch("/api/projects/:projectId", async (request, reply) => {
    const context = await requireUserScopeContext(request, reply);
    if (!context) return reply;
    const { projectId } = projectParamsSchema.parse(request.params);
    const result = await patchProject(projectId, patchProjectSchema.parse(request.body), context);
    if (result.status === "notFound") return reply.code(404).send({ error: "Project not found" });
    if (result.status === "forbidden") return reply.code(403).send({ error: "无权修改这些项目字段" });
    if (result.status === "invalidLead") return reply.code(400).send({ error: "项目负责人须为本团队已启用并绑定登录身份的成员" });
    if (result.status === "duplicate") return reply.code(409).send({ error: "Project already exists" });
    return { project: result.project };
  });

  const milestonesPath = "/api/projects/:projectId/milestones";
  app.get(milestonesPath, async (request, reply) => {
    const context = await requireUserScopeContext(request, reply);
    if (!context) return reply;
    const { projectId } = projectParamsSchema.parse(request.params);
    const milestones = await milestonesWithIssueStats(context.scope, projectId);
    if (!milestones) return reply.code(404).send({ error: "项目不存在" });
    return { milestones };
  });

  app.post(milestonesPath, async (request, reply) => {
    const context = await requireUserScopeContext(request, reply);
    if (!context) return reply;
    const { projectId } = projectParamsSchema.parse(request.params);
    return milestoneResponse(reply, await changeProjectMilestone(projectId, { type: "create", data: milestoneBody.parse(request.body) }, context));
  });

  app.patch(milestonesPath + "/:milestoneId", async (request, reply) => {
    const context = await requireUserScopeContext(request, reply);
    if (!context) return reply;
    const { projectId, milestoneId } = milestoneParams.parse(request.params);
    return milestoneResponse(reply, await changeProjectMilestone(projectId,
      { type: "patch", id: milestoneId, data: milestonePatch.parse(request.body) }, context));
  });

  app.delete(milestonesPath + "/:milestoneId", async (request, reply) => {
    const context = await requireUserScopeContext(request, reply);
    if (!context) return reply;
    const { projectId, milestoneId } = milestoneParams.parse(request.params);
    return milestoneResponse(reply, await changeProjectMilestone(projectId, { type: "delete", id: milestoneId }, context));
  });

  app.get("/api/projects/:projectId/updates", async (request, reply) => {
    const context = await requireUserScopeContext(request, reply);
    if (!context) return reply;
    const { projectId } = projectParamsSchema.parse(request.params);
    const updates = await listProjectUpdates(context.scope, projectId);
    if (!updates) return reply.code(404).send({ error: "Project not found" });
    return { updates };
  });

  app.post("/api/projects/:projectId/updates", async (request, reply) => {
    const context = await requireUserScopeContext(request, reply);
    if (!context) return reply;
    const { projectId } = projectParamsSchema.parse(request.params);
    const result = await publishProjectUpdate(projectId, projectUpdateSchema.parse(request.body), context);
    if (result.status === "notFound") return reply.code(404).send({ error: "Project not found" });
    if (result.status === "forbidden") return reply.code(403).send({ error: "仅项目负责人或管理员可发布项目进展" });
    return { update: result.update };
  });

  app.delete("/api/projects/:projectId", async (request, reply) => {
    const context = await requireUserScopeContext(request, reply);
    if (!context) return reply;
    const { projectId } = projectParamsSchema.parse(request.params);
    const outcome = await deleteProject(projectId, context, referenceChecks);
    if (outcome.status === "forbidden") return reply.code(403).send({ error: "仅本团队管理员可删除项目" });
    if (outcome.status === "notFound") return reply.code(404).send({ error: "Project not found" });
    if (outcome.status === "archiveRequired") {
      return reply.code(409).send({ error: "该项目存在历史归档或关联问题，请改用归档", project: outcome.project });
    }
    if (outcome.status === "inUse") {
      return reply.code(409).send({ error: "项目已有引用、里程碑或进展，请归档保留历史", project: outcome.project });
    }
    return { project: outcome.project };
  });
}
