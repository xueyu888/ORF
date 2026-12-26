import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { requireAdminContext, requireUserScopeContext } from "../auth/accessPolicy";
import { requireTargetInScope } from "../modules/objectives/accessPolicy";
import { localSettlementProxyBasePath } from "../localSettlement/localSettlementProxy";
import {
  deleteLocalSettlementReviewDraft,
  getLocalSettlementHealth,
  getLocalSettlementSummary,
  getMyLocalSettlementReview,
  getMyLocalSettlementReviewHistory,
  saveLocalSettlementReviewDraft,
  submitLocalSettlementReview,
  type LocalSettlementServiceOutcome,
} from "../localSettlement/localSettlementService";

const objectiveParamsSchema = z.object({ objectiveId: z.string().min(1) });
const settlementSummaryBodySchema = z.object({
  participantUserIds: z.array(z.string().trim().min(1)).optional(),
});
const draftAllocationSchema = z.object({
  input: z.string(),
  member: z.string().min(1),
  memberUserId: z.string().min(1),
});
const submitAllocationSchema = z.object({
  member: z.string().min(1),
  memberUserId: z.string().min(1),
  percent: z.number().int().min(0).max(100),
});
const reviewDraftBodySchema = z.discriminatedUnion("kind", [
  z.object({
    allocations: z.array(draftAllocationSchema).min(1),
    kind: z.literal("score"),
  }),
  z.object({
    abstentionReason: z.string(),
    kind: z.literal("abstain"),
  }),
]);
const reviewSubmitBodySchema = z.discriminatedUnion("kind", [
  z.object({
    allocations: z.array(submitAllocationSchema).min(1),
    kind: z.literal("score"),
  }),
  z.object({
    abstentionReason: z.string(),
    kind: z.literal("abstain"),
  }),
]);

function sendLocalSettlementOutcome(reply: FastifyReply, outcome: LocalSettlementServiceOutcome) {
  if (outcome.status === "proxy") {
    if (outcome.response.contentType) {
      reply.header("content-type", outcome.response.contentType);
    }
    return reply.code(outcome.response.status).send(outcome.response.body);
  }
  if (outcome.status === "notFound") return reply.code(404).send({ error: outcome.error });
  if (outcome.status === "forbidden") return reply.code(403).send({ error: outcome.error });
  if (outcome.status === "invalidParticipants" || outcome.status === "invalidAllocations") {
    return reply.code(400).send({ error: outcome.error });
  }
  if (outcome.status === "notReadyForSummary") return reply.code(409).send({ error: outcome.error });
  return reply.code(502).send({ error: outcome.error });
}

async function requireScopedObjectiveActor(request: FastifyRequest, reply: FastifyReply) {
  const context = await requireUserScopeContext(request, reply);
  if (!context) return null;

  const params = objectiveParamsSchema.parse(request.params);
  if (!(await requireTargetInScope(reply, { type: "objective", id: params.objectiveId }, context.scope, "Objective not found"))) {
    return null;
  }

  return { objectiveId: params.objectiveId, scope: context.scope, user: context.user };
}

export function registerLocalSettlementRoutes(app: FastifyInstance) {
  app.get(`${localSettlementProxyBasePath}/health`, async (_request, reply) => {
    return sendLocalSettlementOutcome(reply, await getLocalSettlementHealth());
  });

  app.get(`${localSettlementProxyBasePath}/objectives/:objectiveId/reviews/me`, async (request, reply) => {
    const target = await requireScopedObjectiveActor(request, reply);
    if (!target) return reply;
    return sendLocalSettlementOutcome(reply, await getMyLocalSettlementReview(target));
  });

  app.put(`${localSettlementProxyBasePath}/objectives/:objectiveId/reviews/draft`, async (request, reply) => {
    const target = await requireScopedObjectiveActor(request, reply);
    if (!target) return reply;
    return sendLocalSettlementOutcome(
      reply,
      await saveLocalSettlementReviewDraft({
        ...target,
        parseDraft: () => reviewDraftBodySchema.parse(request.body),
      }),
    );
  });

  app.delete(`${localSettlementProxyBasePath}/objectives/:objectiveId/reviews/draft`, async (request, reply) => {
    const target = await requireScopedObjectiveActor(request, reply);
    if (!target) return reply;
    return sendLocalSettlementOutcome(reply, await deleteLocalSettlementReviewDraft(target));
  });

  app.post(`${localSettlementProxyBasePath}/objectives/:objectiveId/reviews/submit`, async (request, reply) => {
    const target = await requireScopedObjectiveActor(request, reply);
    if (!target) return reply;
    return sendLocalSettlementOutcome(
      reply,
      await submitLocalSettlementReview({
        ...target,
        parseSubmission: () => reviewSubmitBodySchema.parse(request.body),
      }),
    );
  });

  app.get(`${localSettlementProxyBasePath}/objectives/:objectiveId/reviews/me/history`, async (request, reply) => {
    const target = await requireScopedObjectiveActor(request, reply);
    if (!target) return reply;
    return sendLocalSettlementOutcome(reply, await getMyLocalSettlementReviewHistory(target));
  });

  app.post(`${localSettlementProxyBasePath}/objectives/:objectiveId/summary`, async (request, reply) => {
    const context = await requireAdminContext(request, reply);
    if (!context) return reply;

    const params = objectiveParamsSchema.parse(request.params);
    if (!(await requireTargetInScope(reply, { type: "objective", id: params.objectiveId }, context.scope, "Objective not found"))) {
      return reply;
    }

    const body = settlementSummaryBodySchema.parse(request.body ?? {});
    return sendLocalSettlementOutcome(
      reply,
      await getLocalSettlementSummary({
        objectiveId: params.objectiveId,
        participantUserIds: body.participantUserIds,
        scope: context.scope,
      }),
    );
  });
}
