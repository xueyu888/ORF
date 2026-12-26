import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { createIssueViewSchema, isActiveFeedbackHuman, updateIssueViewSchema } from "../../contracts";
import type { FeedbackServerApplication } from "../application";

const viewParams = z.object({ id: z.string().trim().min(1) });
const notFound = { error: "Saved view not found" };

export function registerIssueViewRoutes(app: FastifyInstance, feedback: FeedbackServerApplication) {
  const views = feedback.issueViews;
  const path = "/api/issues/views";
  async function requireMember(request: FastifyRequest, reply: FastifyReply) {
    const context = await feedback.actor.requireUserScopeContext(request, reply);
    if (!context) return null;
    if (isActiveFeedbackHuman(context.user)) return context;
    reply.code(403).send({ error: "Forbidden" });
    return null;
  }

  app.get(path, async (request, reply) => {
    const context = await requireMember(request, reply);
    if (!context) return reply;
    return { views: await views.list(context) };
  });
  app.get(`${path}/:id`, async (request, reply) => {
    const context = await requireMember(request, reply);
    if (!context) return reply;
    const view = await views.get(context, viewParams.parse(request.params).id);
    return view ? { view } : reply.code(404).send(notFound);
  });
  app.post(path, async (request, reply) => {
    const context = await requireMember(request, reply);
    if (!context) return reply;
    const view = await views.create(context, createIssueViewSchema.parse(request.body));
    return view ? { view } : reply.code(403).send({ error: "仅团队管理员可以创建团队视图" });
  });
  app.patch(`${path}/:id`, async (request, reply) => {
    const context = await requireMember(request, reply);
    if (!context) return reply;
    const view = await views.update(context, viewParams.parse(request.params).id, updateIssueViewSchema.parse(request.body));
    return view ? { view } : reply.code(404).send(notFound);
  });
  app.delete(`${path}/:id`, async (request, reply) => {
    const context = await requireMember(request, reply);
    if (!context) return reply;
    const deleted = await views.remove(context, viewParams.parse(request.params).id);
    return deleted ? { ok: true } : reply.code(404).send(notFound);
  });
}
