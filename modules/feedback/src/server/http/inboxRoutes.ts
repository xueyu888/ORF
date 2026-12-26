import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { FeedbackServerApplication } from "../application";

const inboxQuery = z.object({ filter: z.enum(["unread", "all"]).default("unread") });
const inboxParams = z.object({ issueId: z.string().trim().min(1) });

export function registerInboxRoutes(app: FastifyInstance, feedback: FeedbackServerApplication) {
  app.get("/api/inbox", async (request, reply) => {
    const context = await feedback.actor.requireUserScopeContext(request, reply);
    if (!context) return reply;
    const { filter } = inboxQuery.parse(request.query);
    return feedback.getInbox(context.scope, context.user.id, filter);
  });

  app.post("/api/inbox/:issueId/read", async (request, reply) => {
    const context = await feedback.actor.requireUserScopeContext(request, reply);
    if (!context) return reply;
    const { issueId } = inboxParams.parse(request.params);
    const id = await feedback.resolveIssueId(context.scope, issueId);
    if (!id) return reply.code(404).send({ error: "Issue not found" });
    return feedback.markInboxRead(context.scope, context.user.id, id);
  });

  app.post("/api/inbox/read-all", async (request, reply) => {
    const context = await feedback.actor.requireUserScopeContext(request, reply);
    if (!context) return reply;
    return feedback.markInboxRead(context.scope, context.user.id);
  });
}
