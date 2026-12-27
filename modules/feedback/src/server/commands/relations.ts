import { entitySnapshot } from "../../infrastructure/database/feedbackSnapshot";
import { and, eq, or } from "drizzle-orm";
import type { FeedbackCommandResult } from "../../contracts";
import { canonicalizeFeedbackRelation, deriveFeedbackCapabilities, type FeedbackRelationCanonicalForm } from "../../domain";
import { feedback, feedbackActivityEvents, feedbackRelations } from "../../infrastructure/database/schema";
import { feedbackNowIso, makeFeedbackActivityId, makeFeedbackRelationId } from "../ids";
import { lockFeedbackRows, normalizeTeamId } from "./shared";
import type {
  AddFeedbackRelationWriteInput,
  FeedbackWriteActor,
  FeedbackWriteClient,
  FeedbackWriteDatabase,
  RemoveFeedbackRelationWriteInput,
} from "./types";

export async function addFeedbackIssueRelation(
  database: FeedbackWriteDatabase,
  input: AddFeedbackRelationWriteInput,
  actor: FeedbackWriteActor,
): Promise<FeedbackCommandResult> {
  const teamId = normalizeTeamId(actor);
  if (!teamId) return { status: "notFound" };

  const targetFeedbackId = input.targetFeedbackId.trim();
  if (!targetFeedbackId || targetFeedbackId === input.feedbackId) {
    return { status: "invalid" };
  }

  return database.transaction(async (tx): Promise<FeedbackCommandResult> => {
    const locked = await lockFeedbackRows(tx, teamId, [input.feedbackId, targetFeedbackId]);
    const source = locked.get(input.feedbackId);
    if (!source || source.teamId !== teamId) return { status: "notFound" };
    if (source.version !== input.expectedVersion) return { status: "conflict" };

    const capabilities = deriveFeedbackCapabilities({
      actor,
      feedback: entitySnapshot(source),
    });
    if (!capabilities.canEditReport) return { status: "forbidden" };

    if (!locked.has(targetFeedbackId)) return { status: "notFound" };

    const canonical = canonicalizeFeedbackRelation({
      sourceFeedbackId: input.feedbackId,
      targetFeedbackId,
      type: input.type,
    });
    if (!canonical.ok) return { status: "invalid" };

    const occurredAt = feedbackNowIso();
    if (!await insertFeedbackRelation(tx, actor, input.feedbackId, canonical.value, occurredAt)) {
      return { status: "ok", changed: false };
    }

    await tx
      .update(feedback)
      .set({
        updatedAt: occurredAt,
        updatedBy: actor.id,
        version: source.version + 1,
      })
      .where(and(eq(feedback.id, input.feedbackId), eq(feedback.teamId, teamId), eq(feedback.version, input.expectedVersion)));

    return { status: "ok", changed: true };
  });
}

export async function insertFeedbackRelation(
  tx: FeedbackWriteClient, actor: FeedbackWriteActor, feedbackId: string,
  relation: FeedbackRelationCanonicalForm, occurredAt: string,
) {
  const relationId = makeFeedbackRelationId();
  const teamId = normalizeTeamId(actor);
  const [inserted] = await tx.insert(feedbackRelations).values({
    ...relation, id: relationId, teamId, createdBy: actor.id, createdAt: occurredAt,
  }).onConflictDoNothing({
    target: [feedbackRelations.teamId, feedbackRelations.type, feedbackRelations.sourceFeedbackId, feedbackRelations.targetFeedbackId],
  }).returning({ id: feedbackRelations.id });
  if (!inserted) return false;
  await tx.insert(feedbackActivityEvents).values({
    id: makeFeedbackActivityId(), teamId, feedbackId, actorUserId: actor.id,
    activityType: "feedback.relation.added",
    payload: { relationId, ...relation },
    createdAt: occurredAt,
  });
  return true;
}

type RemoveRelationResult = FeedbackCommandResult & { readonly removedType?: FeedbackRelationCanonicalForm["type"] };

export async function removeFeedbackIssueRelation(
  database: FeedbackWriteDatabase,
  input: RemoveFeedbackRelationWriteInput,
  actor: FeedbackWriteActor,
): Promise<RemoveRelationResult> {
  const teamId = normalizeTeamId(actor);
  if (!teamId) return { status: "notFound" };

  const normalizedRelationId = input.relationId.trim();
  if (!normalizedRelationId) return { status: "invalid" };

  return database.transaction(async (tx): Promise<RemoveRelationResult> => {
    const [relation] = await tx
      .select()
      .from(feedbackRelations)
      .where(
        and(
          eq(feedbackRelations.id, normalizedRelationId),
          eq(feedbackRelations.teamId, teamId),
          or(eq(feedbackRelations.sourceFeedbackId, input.feedbackId), eq(feedbackRelations.targetFeedbackId, input.feedbackId)),
        ),
      )
      .limit(1);
    if (!relation) return { status: "notFound" };

    const otherId = relation.sourceFeedbackId === input.feedbackId ? relation.targetFeedbackId : relation.sourceFeedbackId;
    const locked = await lockFeedbackRows(tx, teamId, [input.feedbackId, otherId]);
    const targetFeedback = locked.get(input.feedbackId);
    if (!targetFeedback || targetFeedback.teamId !== teamId) return { status: "notFound" };
    if (targetFeedback.version !== input.expectedVersion) return { status: "conflict" };

    const capabilities = deriveFeedbackCapabilities({
      actor,
      feedback: entitySnapshot(targetFeedback),
    });
    if (!capabilities.canEditReport) return { status: "forbidden" };

    const other = locked.get(otherId);
    if (!other) return { status: "notFound" };

    const source = relation.sourceFeedbackId === input.feedbackId ? targetFeedback : other;
    if (relation.type === "duplicates" && source.resolution === "duplicate" &&
        (source.stage === "pending_verification" || source.stage === "closed")) {
      return { status: "invalid" };
    }

    const occurredAt = feedbackNowIso();
    const [deleted] = await tx.delete(feedbackRelations)
      .where(and(eq(feedbackRelations.id, normalizedRelationId), eq(feedbackRelations.teamId, teamId)))
      .returning({ id: feedbackRelations.id });
    if (!deleted) return { status: "notFound" };
    await tx
      .update(feedback)
      .set({
        updatedAt: occurredAt,
        updatedBy: actor.id,
        version: targetFeedback.version + 1,
      })
      .where(and(eq(feedback.id, input.feedbackId), eq(feedback.teamId, teamId), eq(feedback.version, input.expectedVersion)));
    await tx.insert(feedbackActivityEvents).values({
      id: makeFeedbackActivityId(),
      teamId,
      feedbackId: input.feedbackId,
      actorUserId: actor.id,
      activityType: "feedback.relation.removed",
      payload: {
        relationId: relation.id,
        type: relation.type,
        sourceFeedbackId: relation.sourceFeedbackId,
        targetFeedbackId: relation.targetFeedbackId,
      },
      createdAt: occurredAt,
    });

    return { status: "ok", changed: true, removedType: relation.type };
  });
}
