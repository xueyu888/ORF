import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdminContext, requireUserScopeContext } from "../auth/accessPolicy";
import { createProject, deleteProject, listProjects, type DetachProjectReferences } from "../modules/projects";

const projectParamsSchema = z.object({ projectId: z.string().min(1) });
const createProjectBodySchema = z.object({ name: z.string().trim().min(1) });

export function registerProjectRoutes(app: FastifyInstance, detachReferences: DetachProjectReferences) {
  app.get("/api/projects", async (request, reply) => {
    const context = await requireUserScopeContext(request, reply);
    if (!context) return reply;
    return { projects: await listProjects(context.scope) };
  });

  app.post("/api/projects", async (request, reply) => {
    const context = await requireAdminContext(request, reply);
    if (!context) {
      return reply;
    }

    const body = createProjectBodySchema.parse(request.body);
    const outcome = await createProject(body, { scope: context.scope, userId: context.user.id });
    if (outcome.status === "invalid") {
      return reply.code(400).send({ error: "Project name is required" });
    }
    if (outcome.status === "duplicate") {
      return reply.code(409).send({ error: "Project already exists", project: outcome.project });
    }

    return { project: outcome.project };
  });

  app.delete("/api/projects/:projectId", async (request, reply) => {
    const params = projectParamsSchema.parse(request.params);
    const context = await requireAdminContext(request, reply);
    if (!context) {
      return reply;
    }

    const outcome = await deleteProject(params.projectId, { scope: context.scope, userId: context.user.id }, detachReferences);
    if (outcome.status === "notFound") {
      return reply.code(404).send({ error: "Project not found" });
    }
    if (outcome.status === "hasFeedback") {
      return reply.code(409).send({ error: "Project has linked feedback", project: outcome.project });
    }

    return { project: outcome.project };
  });
}
