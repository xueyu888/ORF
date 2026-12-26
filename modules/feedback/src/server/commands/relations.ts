import { entitySnapshot } from "../../infrastructure/database/feedbackSnapshot";
import { and, eq, or } from "drizzle-orm";
import type { FeedbackCommandResult } from "../../contracts";
import { canonicalizeFeedbackRelation, deriveFeedbackCapabilities } from "../../domain";
import { feedback, feedbackActivityEvents, feedbackRelations } from "../../infrastructure/database/schema";
import { feedbackNowIso, makeFeedbackActivityId, makeFeedbackRelationId } from "../ids";
import { normalizeTeamId } from "./shared";
import type {
  AddFeedbackRelationWriteInput,
  FeedbackWriteActor,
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
    const [source] = await tx.select().from(feedback).where(eq(feedback.id, input.feedbackId)).limit(1).for("update");
    if (!source || source.teamId !== teamId) return { status: "notFound" };
    if (source.version !== input.expectedVersion) return { status: "conflict" };

    const capabilities = deriveFeedbackCapabilities({
      actor,
      feedback: entitySnapshot(source),
    });
    if (!capabilities.canEditReport) return { status: "forbidden" };

    const [target] = await tx
      .select({ id: feedback.id, teamId: feedback.teamId, stage: feedback.stage })
      .from(feedback)
      .where(eq(feedback.id, targetFeedbackId))
      .limit(1);
    if (!target || target.teamId !== teamId) return { status: "notFound" };
    if (target.stage === "triage") return { status: "forbidden" };

    const canonical = canonicalizeFeedbackRelation({
      sourceFeedbackId: input.feedbackId,
      targetFeedbackId,
      type: input.type,
    });
    if (!canonical.ok) return { status: "invalid" };

    const relationId = makeFeedbackRelationId();
    const occurredAt = feedbackNowIso();
    const inserted = await tx
      .insert(feedbackRelations)
      .values({
        id: relationId,
        teamId,
        sourceFeedbackId: canonical.value.sourceFeedbackId,
        targetFeedbackId: canonical.value.targetFeedbackId,
        type: canonical.value.type,
        createdBy: actor.id,
        createdAt: occurredAt,
      })
      .onConflictDoNothing({
        target: [
          feedbackRelations.teamId,
          feedbackRelations.type,
          feedbackRelations.sourceFeedbackId,
          feedbackRelations.targetFeedbackId,
        ],
      })
      .returning({ id: feedbackRelations.id });

    if (inserted.length === 0) {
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

    await tx.insert(feedbackActivityEvents).values({
      id: makeFeedbackActivityId(),
      teamId,
      feedbackId: input.feedbackId,
      actorUserId: actor.id,
      activityType: "feedback.relation.added",
      payload: {
        relationId,
        type: canonical.value.type,
        sourceFeedbackId: canonical.value.sourceFeedbackId,
        targetFeedbackId: canonical.value.targetFeedbackId,
      },
      createdAt: occurredAt,
    });

    return { status: "ok", changed: true };
  });
}

export async function removeFeedbackIssueRelation(
  database: FeedbackWriteDatabase,
  input: RemoveFeedbackRelationWriteInput,
  actor: FeedbackWriteActor,
): Promise<FeedbackCommandResult> {
  const teamId = normalizeTeamId(actor);
  if (!teamId) return { status: "notFound" };

  const normalizedRelationId = input.relationId.trim();
  if (!normalizedRelationId) return { status: "invalid" };

  return database.transaction(async (tx): Promise<FeedbackCommandResult> => {
    const [targetFeedback] = await tx.select().from(feedback).where(eq(feedback.id, input.feedbackId)).limit(1).for("update");
    if (!targetFeedback || targetFeedback.teamId !== teamId) return { status: "notFound" };
    if (targetFeedback.version !== input.expectedVersion) return { status: "conflict" };

    const capabilities = deriveFeedbackCapabilities({
      actor,
      feedback: entitySnapshot(targetFeedback),
    });
    if (!capabilities.canEditReport) return { status: "forbidden" };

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
    const [other] = await tx
      .select({ stage: feedback.stage, resolution: feedback.resolution })
      .from(feedback)
      .where(and(eq(feedback.id, otherId), eq(feedback.teamId, teamId)))
      .limit(1)
      .for("update");
    if (!other) return { status: "notFound" };
    if (other.stage === "triage") return { status: "forbidden" };

    const source = relation.sourceFeedbackId === input.feedbackId ? targetFeedback : other;
    if (relation.type === "duplicates" && source.resolution === "duplicate" &&
        (source.stage === "pending_verification" || source.stage === "closed")) {
      return { status: "invalid" };
    }

    const occurredAt = feedbackNowIso();
    await tx.delete(feedbackRelations).where(and(eq(feedbackRelations.id, normalizedRelationId), eq(feedbackRelations.teamId, teamId)));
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

    return { status: "ok", changed: true };
  });
}
