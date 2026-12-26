import type { FastifyReply } from "fastify";
import { isActiveFeedbackHuman, type FeedbackCommandResult } from "../../contracts";
import type { FeedbackRequestContext } from "../applicationPorts";

export function applicationActor(context: FeedbackRequestContext) {
  return { ...context.user, scope: context.scope };
}

export function requireActiveFeedbackTransferActor(reply: FastifyReply, context: FeedbackRequestContext) {
  if (!isActiveFeedbackHuman(context.user)) {
    reply.code(403).send({ error: "仅本团队已启用且绑定登录身份的成员可导入或导出反馈" });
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
    return reply.code(409).send({ error: "负责人必须是本团队已启用且绑定登录身份的成员" });
  }
  if (outcome.status === "invalidProject") {
    return reply.code(409).send({ error: "Feedback project not found" });
  }
  if (outcome.status === "invalid") {
    return reply.code(400).send({ code: outcome.code, error: outcome.message ?? "Feedback command is invalid" });
  }
  const { status, ...receipt } = outcome;
  return { ok: true, ...receipt };
}

export function contentDispositionHeader(disposition: "attachment" | "inline", fileName: string) {
  const fallback = (fileName || "attachment")
    .replace(/["\\\r\n]/g, "_")
    .replace(/[^\x20-\x7e]/g, "_")
    .trim() || "attachment";
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(fileName || "attachment")}`;
}
