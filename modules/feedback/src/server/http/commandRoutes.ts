import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  feedbackBulkInputSchema,
  feedbackParentInputSchema,
  feedbackFollowUpInputSchema,
  feedbackTransitionInputSchema,
  updateFeedbackMetadataBodySchema,
} from "../../contracts";
import type { FeedbackServerApplication } from "../application";
import { readCreateFeedbackBody, readFeedbackImportUpload, readUpdateReportBody } from "./multipart";
import {
  applicationActor,
  requireActiveFeedbackTransferActor,
  sendFeedbackCommandOutcome,
} from "./responses";
import {
  addFeedbackRelationBodySchema,
  feedbackImportParamsSchema,
  feedbackParamsSchema,
  feedbackRelationParamsSchema,
  isUnsupportedFeedbackImportArchive,
  markFeedbackViewedBodySchema,
  parseFeedbackImportReferenceMappings,
  removeFeedbackRelationBodySchema,
  updateFeedbackAssigneeBodySchema,
  updateFeedbackSubscriptionBodySchema,
} from "./schemas";

const externalLinkParamsSchema = z.object({
  linkId: z.string().trim().min(1),
});

export function registerFeedbackCommandRoutes(app: FastifyInstance, feedback: FeedbackServerApplication, mountPath: string) {
  async function getTarget(request: FastifyRequest, reply: FastifyReply) {
    const context = await feedback.actor.requireUserScopeContext(request, reply);
    if (!context) return null;
    const { feedbackId: idOrKey } = feedbackParamsSchema.parse(request.params);
    const feedbackId = await feedback.resolveIssueId(context.scope, idOrKey);
    if (!feedbackId) {
      reply.code(404).send({ error: "Feedback not found" });
      return null;
    }
    return { feedbackId, actor: applicationActor(context) };
  }

  if (mountPath === "/api/issues") {
    app.post(`${mountPath}/bulk`, async (request, reply) => {
      const context = await feedback.actor.requireUserScopeContext(request, reply);
      if (!context) return reply;
      const body = feedbackBulkInputSchema.safeParse(request.body);
      if (!body.success) return reply.code(400).send({ error: "批量操作参数错误，请检查操作、问题 ID 和版本。" });
      const result = await feedback.bulkEdit(body.data, applicationActor(context));
      if (body.data.action.type === "setClosedAt" && result.failed.some(item => item.code === "invalid")) {
        reply.code(400);
      }
      return result;
    });

    app.patch(`${mountPath}/:feedbackId/parent`, async (request, reply) => {
      const body = feedbackParentInputSchema.parse(request.body);
      const target = await getTarget(request, reply);
      if (!target) return reply;
      return sendFeedbackCommandOutcome(reply, await feedback.updateParent(target.feedbackId, body, target.actor));
    });
  }

  app.post(`${mountPath}/imports/preflight`, async (request, reply) => {
    const context = await feedback.actor.requireUserScopeContext(request, reply);
    if (!context) return reply;
    const actor = requireActiveFeedbackTransferActor(reply, context);
    if (!actor) return reply;

    const file = await readFeedbackImportUpload(request, feedback.uploadMaxBytes);
    if (!file) return reply.code(400).send({ error: "Feedback import file is required" });
    if (isUnsupportedFeedbackImportArchive(file)) {
      return reply.code(400).send({ error: "Feedback import currently accepts CSV only" });
    }

    let referenceMappings: ReturnType<typeof parseFeedbackImportReferenceMappings>;
    try {
      referenceMappings = parseFeedbackImportReferenceMappings(file.fields.referenceMappings);
    } catch {
      return reply.code(400).send({ error: "Feedback import reference mappings are invalid" });
    }

    return feedback.preflightImport({
      body: file.body,
      fileName: file.fileName,
      referenceMappings,
    }, actor);
  });

  app.post(`${mountPath}/imports/:batchId/commit`, async (request, reply) => {
    const context = await feedback.actor.requireUserScopeContext(request, reply);
    if (!context) return reply;
    const actor = requireActiveFeedbackTransferActor(reply, context);
    if (!actor) return reply;

    const params = feedbackImportParamsSchema.parse(request.params);
    const result = await feedback.commitImport(params.batchId, actor);
    if (result.status === "notFound") return reply.code(404).send({ error: "Feedback import batch not found" });
    if (result.status === "invalid") return reply.code(409).send({ error: "Feedback import batch is not ready to commit" });
    if (result.status !== "ok") return sendFeedbackCommandOutcome(reply, result);
    return { result };
  });

  app.post(mountPath, async (request, reply) => {
    const context = await feedback.actor.requireUserScopeContext(request, reply);
    if (!context) return reply;

    const uploadMaxBytes = await feedback.getReportAttachmentMaxBytes();
    const parsed = await readCreateFeedbackBody(request, uploadMaxBytes);
    try {
      const outcome = await feedback.createFeedback(parsed.input, applicationActor(context));
      if (outcome.status === "notFound") return reply.code(404).send({ error: "Runtime scope not found" });
      if (outcome.status === "invalid") return reply.code(400).send({ error: outcome.message ?? "Feedback body is required" });
      if (outcome.status === "tooLarge") {
        return reply.code(413).send({ error: "Feedback attachments exceed the configured total size limit" });
      }
      if (outcome.status !== "ok") return sendFeedbackCommandOutcome(reply, outcome);
      const { feedbackId, issueKey, issueNumber, postBackWarning, replayed } = outcome;
      return { feedbackId, issueKey, issueNumber, postBackWarning, replayed };
    } finally {
      await parsed.dispose();
    }
  });

  app.post(`${mountPath}/:feedbackId/transitions`, async (request, reply) => {
    const body = feedbackTransitionInputSchema.parse(request.body);
    const target = await getTarget(request, reply);
    if (!target) return reply;
    return sendFeedbackCommandOutcome(reply, await feedback.transitionFeedback(target.feedbackId, body, target.actor));
  });

  app.post(`${mountPath}/:feedbackId/follow-ups`, async (request, reply) => {
    const body = feedbackFollowUpInputSchema.parse(request.body);
    const target = await getTarget(request, reply);
    if (!target) return reply;
    return sendFeedbackCommandOutcome(reply, await feedback.followUp(target.feedbackId, body, target.actor));
  });

  app.patch(`${mountPath}/:feedbackId/metadata`, async (request, reply) => {
    const body = updateFeedbackMetadataBodySchema.parse(request.body);
    const target = await getTarget(request, reply);
    if (!target) return reply;
    return sendFeedbackCommandOutcome(reply, await feedback.updateMetadata(target.feedbackId, body, target.actor));
  });

  app.patch(`${mountPath}/:feedbackId/report`, async (request, reply) => {
    const target = await getTarget(request, reply);
    if (!target) return reply;
    const parsed = await readUpdateReportBody(request, await feedback.getReportAttachmentMaxBytes());
    try {
      const result = await feedback.updateReport(target.feedbackId, parsed.input, target.actor);
      if (result.status === "tooLarge") return reply.code(413).send({ error: "问题附件超过大小限制" });
      return sendFeedbackCommandOutcome(reply, result);
    } finally {
      await parsed.dispose();
    }
  });

  app.put(`${mountPath}/:feedbackId/assignee`, async (request, reply) => {
    const body = updateFeedbackAssigneeBodySchema.parse(request.body);
    const target = await getTarget(request, reply);
    if (!target) return reply;
    return sendFeedbackCommandOutcome(reply, await feedback.updateAssignee(target.feedbackId, body, target.actor));
  });

  app.post(`${mountPath}/:feedbackId/relations`, async (request, reply) => {
    const body = addFeedbackRelationBodySchema.parse(request.body);
    const target = await getTarget(request, reply);
    if (!target) return reply;
    return sendFeedbackCommandOutcome(reply, await feedback.addRelation(target.feedbackId, body, target.actor));
  });

  app.delete(`${mountPath}/:feedbackId/relations/:relationId`, async (request, reply) => {
    const params = feedbackRelationParamsSchema.parse(request.params);
    const body = removeFeedbackRelationBodySchema.parse(request.body);
    const target = await getTarget(request, reply);
    if (!target) return reply;
    return sendFeedbackCommandOutcome(reply, await feedback.removeRelation(target.feedbackId, params.relationId, body, target.actor));
  });

  app.delete(`${mountPath}/:feedbackId/external-links/:linkId`, async (request, reply) => {
    const { linkId } = externalLinkParamsSchema.parse(request.params);
    const target = await getTarget(request, reply);
    if (!target) return reply;
    const result = await feedback.removeExternalLink(target.feedbackId, linkId, target.actor);
    if (!result.deleted) return reply.code(404).send({ error: "External link not found" });
    return { ok: true, linkId };
  });

  app.put(`${mountPath}/:feedbackId/view`, async (request, reply) => {
    const target = await getTarget(request, reply);
    if (!target) return reply;
    const body = markFeedbackViewedBodySchema.parse(request.body);
    return sendFeedbackCommandOutcome(reply, await feedback.markViewed(target.feedbackId, body, target.actor));
  });

  app.get(`${mountPath}/:feedbackId/subscription`, async (request, reply) => {
    const target = await getTarget(request, reply);
    if (!target) return reply;

    const result = await feedback.getSubscription(target.feedbackId, target.actor);
    if (result.status === "notFound") return reply.code(404).send({ error: "Feedback not found" });
    if (result.status === "invalid") return reply.code(400).send({ error: "Feedback subscription is invalid" });
    return { subscription: { mode: result.mode } };
  });

  app.put(`${mountPath}/:feedbackId/subscription`, async (request, reply) => {
    const body = updateFeedbackSubscriptionBodySchema.parse(request.body);
    const target = await getTarget(request, reply);
    if (!target) return reply;

    const result = await feedback.setSubscription(target.feedbackId, body.mode, target.actor);
    if (result.status === "notFound") return reply.code(404).send({ error: "Feedback not found" });
    if (result.status === "invalid") return reply.code(400).send({ error: "Feedback subscription is invalid" });
    return { subscription: { mode: result.mode } };
  });
}
