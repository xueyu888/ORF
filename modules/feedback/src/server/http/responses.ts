import type { FastifyReply } from "fastify";
import type { FeedbackCommandResult } from "../../contracts";
import type { FeedbackRequestContext } from "../applicationPorts";

export function applicationActor(context: FeedbackRequestContext) {
  return {
    id: context.user.id,
    name: context.user.name,
    role: context.user.role,
    status: context.user.status,
    scope: context.scope,
  };
}

export function requireActiveFeedbackTransferActor(reply: FastifyReply, context: FeedbackRequestContext) {
  if (context.user.status !== "active") {
    reply.code(403).send({ error: "Only active members can import or export feedback" });
    return null;
  }
  return applicationActor(context);
}

export function sendFeedbackCommandOutcome(reply: FastifyReply, outcome: FeedbackCommandResult) {
  if (outcome.status === "notFound") {
    return reply.code(404).send({ error: "Feedback not found" });
  }
  if (outcome.status === "forbidden") {
    return reply.code(403).send({ error: "Forbidden" });
  }
  if (outcome.status === "conflict") {
    return reply.code(409).send({ error: "Feedback version conflict" });
  }
  if (outcome.status === "invalidAssignee") {
    return reply.code(409).send({ error: "Feedback assignee must be an active member" });
  }
  if (outcome.status === "invalidProject") {
    return reply.code(409).send({ error: "Feedback project not found" });
  }
  if (outcome.status === "invalid") {
    return reply.code(400).send({ error: "Feedback command is invalid" });
  }
  return { ok: true, changed: outcome.changed };
}

export function contentDispositionHeader(disposition: "attachment" | "inline", fileName: string) {
  const fallback = (fileName || "attachment")
    .replace(/["\\\r\n]/g, "_")
    .replace(/[^\x20-\x7e]/g, "_")
    .trim() || "attachment";
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(fileName || "attachment")}`;
}
