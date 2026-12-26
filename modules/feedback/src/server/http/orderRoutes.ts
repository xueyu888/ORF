import type { FastifyInstance } from "fastify";
import { feedbackOrderInputSchema } from "../../contracts";
import type { FeedbackServerApplication } from "../application";
import { applicationActor, sendFeedbackCommandOutcome } from "./responses";
import { feedbackParamsSchema } from "./schemas";

export function registerOrderRoutes(app: FastifyInstance, feedback: FeedbackServerApplication) {
  app.patch("/api/issues/:feedbackId/order", async (request, reply) => {
    const context = await feedback.actor.requireUserScopeContext(request, reply);
    if (!context) return reply;
    const body = feedbackOrderInputSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "排序参数无效，请刷新列表后重试" });
    const { feedbackId: idOrKey } = feedbackParamsSchema.parse(request.params);
    const id = await feedback.resolveIssueId(context.scope, idOrKey);
    if (!id) return reply.code(404).send({ error: "问题不存在" });
    return sendFeedbackCommandOutcome(reply, await feedback.updateOrder(id, body.data, applicationActor(context)));
  });
}
