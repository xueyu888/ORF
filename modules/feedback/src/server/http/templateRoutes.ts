import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { feedbackTemplateInputSchema, isActiveFeedbackHuman } from "../../contracts";
import type { FeedbackServerApplication } from "../application";

const path = "/api/issues/templates";
const params = z.object({ id: z.string().trim().min(1) });
const missing = { error: "模板不存在" };

export function registerTemplateRoutes(app: FastifyInstance, feedback: FeedbackServerApplication) {
  const templates = feedback.issueTemplates;
  async function authorize(request: FastifyRequest, reply: FastifyReply, access: "read" | "manage") {
    const context = await feedback.actor.requireUserScopeContext(request, reply);
    if (!context) return null;
    if (isActiveFeedbackHuman(context.user) && (access === "read" || context.user.role === "admin")) return context;
    reply.code(403).send({ error: access === "read" ? "仅有效团队成员可查看模板" : "仅团队管理员可管理模板" });
    return null;
  }

  app.get(path, async (request, reply) => {
    const context = await authorize(request, reply, "read");
    if (!context) return reply;
    return { templates: await templates.list(context) };
  });
  app.post(`${path}/restore`, async (request, reply) => {
    const context = await authorize(request, reply, "manage");
    if (!context) return reply;
    return { templates: await templates.restore(context) };
  });
  async function save(request: FastifyRequest, reply: FastifyReply) {
    const context = await authorize(request, reply, "manage");
    if (!context) return reply;
    const id = request.method === "PATCH" ? params.parse(request.params).id : undefined;
    const result = await templates.save(context, feedbackTemplateInputSchema.parse(request.body), id);
    if (result.status === "invalidProject") return reply.code(400).send({ error: "请选择本团队的有效项目" });
    if (result.status === "notFound") return reply.code(404).send(missing);
    return { template: result.template };
  }
  app.post(path, save);
  app.patch(`${path}/:id`, save);
  app.delete(`${path}/:id`, async (request, reply) => {
    const context = await authorize(request, reply, "manage");
    if (!context) return reply;
    const removed = await templates.remove(context, params.parse(request.params).id);
    return removed ? { ok: true } : reply.code(404).send(missing);
  });
}
