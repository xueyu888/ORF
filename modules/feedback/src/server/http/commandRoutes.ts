import type { FastifyInstance } from "fastify";
import {
  feedbackFollowUpInputSchema,
  feedbackTransitionInputSchema,
} from "../../contracts";
import type { FeedbackServerApplication } from "../application";
import { readCreateFeedbackBody, readFeedbackImportUpload } from "./multipart";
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
  updateFeedbackMetadataBodySchema,
  updateFeedbackReportBodySchema,
  updateFeedbackSubscriptionBodySchema,
} from "./schemas";

export function registerFeedbackCommandRoutes(app: FastifyInstance, feedback: FeedbackServerApplication) {
  app.post("/api/feedback/imports/preflight", async (request, reply) => {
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
      mimeType: file.mimeType,
      referenceMappings,
    }, actor);
  });

  app.post("/api/feedback/imports/:batchId/commit", async (request, reply) => {
    const context = await feedback.actor.requireUserScopeContext(request, reply);
    if (!context) return reply;
    const actor = requireActiveFeedbackTransferActor(reply, context);
    if (!actor) return reply;

    const params = feedbackImportParamsSchema.parse(request.params);
    const result = await feedback.commitImport(params.batchId, actor);
    if (result.status === "notFound") return reply.code(404).send({ error: "Feedback import batch not found" });
    if (result.status === "invalid") return reply.code(409).send({ error: "Feedback import batch is not ready to commit" });
    return { result };
  });

  app.post("/api/feedback", async (request, reply) => {
    const context = await feedback.actor.requireUserScopeContext(request, reply);
    if (!context) return reply;

    const uploadMaxBytes = await feedback.getReportAttachmentMaxBytes();
    const parsed = await readCreateFeedbackBody(request, uploadMaxBytes);
    try {
      const outcome = await feedback.createFeedback(parsed.input, applicationActor(context));
      if (outcome.status === "notFound") return reply.code(404).send({ error: "Runtime scope not found" });
      if (outcome.status === "invalid") return reply.code(400).send({ error: "Feedback body is required" });
      if (outcome.status === "invalidAssignee") return reply.code(409).send({ error: "Feedback assignee must be an active member" });
      if (outcome.status === "invalidProject") return reply.code(409).send({ error: "Feedback project not found" });
      if (outcome.status === "tooLarge") {
        return reply.code(413).send({ error: "Feedback attachments exceed the configured total size limit" });
      }
      return { feedbackId: outcome.feedbackId };
    } finally {
      await parsed.dispose();
    }
  });

  app.post("/api/feedback/:feedbackId/transitions", async (request, reply) => {
    const params = feedbackParamsSchema.parse(request.params);
    const body = feedbackTransitionInputSchema.parse(request.body);
    const context = await feedback.actor.requireUserScopeContext(request, reply);
    if (!context) return reply;
    return sendFeedbackCommandOutcome(reply, await feedback.transitionFeedback(params.feedbackId, body, applicationActor(context)));
  });

  app.post("/api/feedback/:feedbackId/follow-ups", async (request, reply) => {
    const params = feedbackParamsSchema.parse(request.params);
    const body = feedbackFollowUpInputSchema.parse(request.body);
    const context = await feedback.actor.requireUserScopeContext(request, reply);
    if (!context) return reply;
    return sendFeedbackCommandOutcome(reply, await feedback.followUp(params.feedbackId, body, applicationActor(context)));
  });

  app.patch("/api/feedback/:feedbackId/metadata", async (request, reply) => {
    const params = feedbackParamsSchema.parse(request.params);
    const body = updateFeedbackMetadataBodySchema.parse(request.body);
    const context = await feedback.actor.requireUserScopeContext(request, reply);
    if (!context) return reply;
    return sendFeedbackCommandOutcome(reply, await feedback.updateMetadata(params.feedbackId, body, applicationActor(context)));
  });

  app.patch("/api/feedback/:feedbackId/report", async (request, reply) => {
    const params = feedbackParamsSchema.parse(request.params);
    const body = updateFeedbackReportBodySchema.parse(request.body);
    const context = await feedback.actor.requireUserScopeContext(request, reply);
    if (!context) return reply;
    return sendFeedbackCommandOutcome(reply, await feedback.updateReport(params.feedbackId, body, applicationActor(context)));
  });

  app.put("/api/feedback/:feedbackId/assignee", async (request, reply) => {
    const params = feedbackParamsSchema.parse(request.params);
    const body = updateFeedbackAssigneeBodySchema.parse(request.body);
    const context = await feedback.actor.requireUserScopeContext(request, reply);
    if (!context) return reply;
    return sendFeedbackCommandOutcome(reply, await feedback.updateAssignee(params.feedbackId, body, applicationActor(context)));
  });

  app.post("/api/feedback/:feedbackId/relations", async (request, reply) => {
    const params = feedbackParamsSchema.parse(request.params);
    const body = addFeedbackRelationBodySchema.parse(request.body);
    const context = await feedback.actor.requireUserScopeContext(request, reply);
    if (!context) return reply;
    return sendFeedbackCommandOutcome(reply, await feedback.addRelation(params.feedbackId, body, applicationActor(context)));
  });

  app.delete("/api/feedback/:feedbackId/relations/:relationId", async (request, reply) => {
    const params = feedbackRelationParamsSchema.parse(request.params);
    const body = removeFeedbackRelationBodySchema.parse(request.body);
    const context = await feedback.actor.requireUserScopeContext(request, reply);
    if (!context) return reply;
    return sendFeedbackCommandOutcome(reply, await feedback.removeRelation(params.feedbackId, params.relationId, body, applicationActor(context)));
  });

  app.put("/api/feedback/:feedbackId/view", async (request, reply) => {
    const context = await feedback.actor.requireUserScopeContext(request, reply);
    if (!context) return reply;
    const params = feedbackParamsSchema.parse(request.params);
    const body = markFeedbackViewedBodySchema.parse(request.body);
    return sendFeedbackCommandOutcome(reply, await feedback.markViewed(params.feedbackId, body, applicationActor(context)));
  });

  app.get("/api/feedback/:feedbackId/subscription", async (request, reply) => {
    const params = feedbackParamsSchema.parse(request.params);
    const context = await feedback.actor.requireUserScopeContext(request, reply);
    if (!context) return reply;

    const result = await feedback.getSubscription(params.feedbackId, applicationActor(context));
    if (result.status === "notFound") return reply.code(404).send({ error: "Feedback not found" });
    if (result.status === "invalid") return reply.code(400).send({ error: "Feedback subscription is invalid" });
    return { subscription: { mode: result.mode } };
  });

  app.put("/api/feedback/:feedbackId/subscription", async (request, reply) => {
    const params = feedbackParamsSchema.parse(request.params);
    const body = updateFeedbackSubscriptionBodySchema.parse(request.body);
    const context = await feedback.actor.requireUserScopeContext(request, reply);
    if (!context) return reply;

    const result = await feedback.setSubscription(params.feedbackId, body.mode, applicationActor(context));
    if (result.status === "notFound") return reply.code(404).send({ error: "Feedback not found" });
    if (result.status === "invalid") return reply.code(400).send({ error: "Feedback subscription is invalid" });
    return { subscription: { mode: result.mode } };
  });
}
