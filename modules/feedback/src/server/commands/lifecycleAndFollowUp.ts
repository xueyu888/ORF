import { and, eq } from "drizzle-orm";
import type { FeedbackCommandResult } from "../../contracts";
import { applyFeedbackTransition, deriveFeedbackCapabilities } from "../../domain";
import { feedback, feedbackActivityEvents } from "../../infrastructure/database/schema";
import { feedbackNowIso, makeFeedbackActivityId } from "../ids";
import { insertFeedbackNotificationDispatch } from "../outbox/dispatchStore";
import { recordFeedbackCommentCreatedActivity } from "./activity";
import {
  actorSnapshot,
  domainErrorToCommandStatus,
  duplicateTargetFeedbackIds,
  entitySnapshot,
  normalizeTeamId,
} from "./shared";
import type {
  CommitFeedbackFollowUpWriteInput,
  FeedbackWriteActor,
  FeedbackWriteClient,
  FeedbackWriteDatabase,
  TransitionFeedbackIssueWriteInput,
  TransitionFeedbackIssueWriteResult,
} from "./types";

export async function commitFeedbackFollowUp(
  database: FeedbackWriteClient,
  input: CommitFeedbackFollowUpWriteInput,
  actor: FeedbackWriteActor,
): Promise<FeedbackCommandResult> {
  const teamId = normalizeTeamId(actor);
  if (!teamId) return { status: "notFound" };

  const [target] = await database.select().from(feedback).where(eq(feedback.id, input.feedbackId)).limit(1).for("update");
  if (!target || target.teamId !== teamId) return { status: "notFound" };
  if (target.version !== input.expectedVersion) return { status: "conflict" };

  const capabilities = deriveFeedbackCapabilities({
    actor: actorSnapshot(actor, teamId),
    feedback: entitySnapshot(target),
  });
  const hasAssigneeCommand = input.assigneeUserId !== undefined;
  const nextAssigneeUserId = hasAssigneeCommand ? input.assigneeUserId?.trim() || null : target.assigneeUserId ?? null;
  const assigneeChanged = hasAssigneeCommand && nextAssigneeUserId !== (target.assigneeUserId ?? null);
  if (hasAssigneeCommand && !capabilities.canChangeAssignee) return { status: "forbidden" };

  const occurredAt = feedbackNowIso();
  let transitionOutcome: ReturnType<typeof applyFeedbackTransition> | null = null;
  if (input.transition) {
    transitionOutcome = applyFeedbackTransition({
      actor: actorSnapshot(actor, teamId),
      command: input.transition,
      duplicateRelations: {
        duplicateTargetFeedbackIds: await duplicateTargetFeedbackIds(database, teamId, input.feedbackId),
      },
      feedback: entitySnapshot(target),
      occurredAt,
    });
    if (!transitionOutcome.ok) {
      const status = domainErrorToCommandStatus(transitionOutcome.error.code);
      if (status === "conflict" || status === "forbidden") return { status };
      return { status: "invalid" };
    }
  }

  const hasFeedbackChange = assigneeChanged || Boolean(transitionOutcome?.ok);
  if (!input.comment && !hasFeedbackChange) return { status: "invalid" };

  const followUpId = input.comment?.messageId ?? makeFeedbackActivityId();
  let assigneeActivityEventId: string | null = null;
  let commentActivityEventId: string | null = null;
  let lifecycleActivityEventId: string | null = null;

  if (hasFeedbackChange) {
    const transitionFeedback = transitionOutcome?.ok ? transitionOutcome.value.feedback : null;
    const lifecycleFields = transitionFeedback
      ? {
          stage: transitionFeedback.stage,
          resolution: transitionFeedback.resolution,
          closedAt: transitionFeedback.closedAt ?? null,
          closedByUserId: transitionFeedback.closedByUserId ?? null,
        }
      : {
          stage: target.stage,
          resolution: target.resolution,
          closedAt: target.closedAt,
          closedByUserId: target.closedByUserId,
        };
    await database
      .update(feedback)
      .set({
        assigneeUserId: nextAssigneeUserId,
        ...lifecycleFields,
        updatedAt: occurredAt,
        updatedBy: actor.id,
        version: target.version + 1,
      })
      .where(and(eq(feedback.id, input.feedbackId), eq(feedback.teamId, teamId), eq(feedback.version, input.expectedVersion)));
  }

  if (input.comment) {
    const commentActivity = await recordFeedbackCommentCreatedActivity(database, {
      actorUserId: actor.id,
      commentMessageId: input.comment.messageId,
      feedbackId: input.feedbackId,
      followUpId,
      occurredAt,
      teamId,
    });
    commentActivityEventId = commentActivity.activityEventId;
  }

  if (assigneeChanged) {
    const activityEventId = makeFeedbackActivityId();
    await database.insert(feedbackActivityEvents).values({
      id: activityEventId,
      teamId,
      feedbackId: input.feedbackId,
      actorUserId: actor.id,
      activityType: "feedback.assignee.changed",
      payload: {
        followUpId,
        previousAssigneeUserId: target.assigneeUserId,
        nextAssigneeUserId,
      },
      createdAt: occurredAt,
    });
    assigneeActivityEventId = activityEventId;
  }

  if (transitionOutcome?.ok && input.transition) {
    const activityEventId = makeFeedbackActivityId();
    await database.insert(feedbackActivityEvents).values({
      id: activityEventId,
      teamId,
      feedbackId: input.feedbackId,
      actorUserId: actor.id,
      activityType: transitionOutcome.value.activityType,
      payload: {
        command: input.transition,
        followUpId,
        previousStage: target.stage,
        previousResolution: target.resolution,
        nextStage: transitionOutcome.value.feedback.stage,
        nextResolution: transitionOutcome.value.feedback.resolution,
      },
      createdAt: occurredAt,
    });
    lifecycleActivityEventId = activityEventId;
  }

  const nextLifecycle = transitionOutcome?.ok ? transitionOutcome.value.feedback : target;
  const primaryActivityEventId = commentActivityEventId ?? lifecycleActivityEventId ?? assigneeActivityEventId;
  if (!primaryActivityEventId) throw new Error("Feedback follow-up committed without an activity event");
  await insertFeedbackNotificationDispatch(database, {
    activityEventId: primaryActivityEventId,
    dispatch: input.notificationDispatch?.({
      assigneeUserId: nextAssigneeUserId,
      commentMessageId: input.comment?.messageId,
      commentThreadId: input.comment?.threadId,
      resolution: nextLifecycle.resolution,
      stage: nextLifecycle.stage,
    }) ?? null,
  });

  return { status: "ok", changed: true };
}

export async function transitionFeedbackIssue(
  database: FeedbackWriteDatabase,
  input: TransitionFeedbackIssueWriteInput,
  actor: FeedbackWriteActor,
): Promise<TransitionFeedbackIssueWriteResult> {
  const teamId = normalizeTeamId(actor);
  if (!teamId) return { status: "notFound" };

  return database.transaction(async (tx): Promise<TransitionFeedbackIssueWriteResult> => {
    const [target] = await tx.select().from(feedback).where(eq(feedback.id, input.feedbackId)).limit(1).for("update");
    if (!target || target.teamId !== teamId) return { status: "notFound" };

    const duplicateIds = await duplicateTargetFeedbackIds(tx, teamId, input.feedbackId);
    const occurredAt = feedbackNowIso();
    const outcome = applyFeedbackTransition({
      actor: actorSnapshot(actor, teamId),
      command: input.command,
      duplicateRelations: { duplicateTargetFeedbackIds: duplicateIds },
      feedback: entitySnapshot(target),
      occurredAt,
    });
    if (!outcome.ok) {
      const status = domainErrorToCommandStatus(outcome.error.code);
      if (status === "conflict") return { status: "conflict" };
      if (status === "forbidden") return { status: "forbidden" };
      return { status: "invalid" };
    }

    await tx
      .update(feedback)
      .set({
        stage: outcome.value.feedback.stage,
        resolution: outcome.value.feedback.resolution,
        closedAt: outcome.value.feedback.closedAt ?? null,
        closedByUserId: outcome.value.feedback.closedByUserId ?? null,
        updatedAt: occurredAt,
        updatedBy: actor.id,
        version: outcome.value.feedback.version,
      })
      .where(and(eq(feedback.id, input.feedbackId), eq(feedback.teamId, teamId), eq(feedback.version, input.command.expectedVersion)));
    const activityEventId = makeFeedbackActivityId();
    await tx.insert(feedbackActivityEvents).values({
      id: activityEventId,
      teamId,
      feedbackId: input.feedbackId,
      actorUserId: actor.id,
      activityType: outcome.value.activityType,
      payload: {
        command: input.command,
        previousStage: target.stage,
        previousResolution: target.resolution,
        nextStage: outcome.value.feedback.stage,
        nextResolution: outcome.value.feedback.resolution,
      },
      createdAt: occurredAt,
    });
    await insertFeedbackNotificationDispatch(tx, {
      activityEventId,
      dispatch: input.notificationDispatch?.({
        assigneeUserId: target.assigneeUserId,
        createdBy: target.createdBy,
        feedbackId: input.feedbackId,
        projectId: target.projectId,
        resolution: outcome.value.feedback.resolution,
        stage: outcome.value.feedback.stage,
        teamId,
        title: target.title,
      }) ?? null,
    });

    return { status: "ok", changed: true };
  });
}
