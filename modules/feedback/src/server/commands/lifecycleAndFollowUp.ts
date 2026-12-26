import { entitySnapshot } from "../../infrastructure/database/feedbackSnapshot";
import { checkFeedbackAssignmentMembers } from "../membership";
import { and, eq } from "drizzle-orm";
import { feedbackTransitionAllowsReassignment, type FeedbackCommandResult } from "../../contracts";
import type { FeedbackUserDirectoryPort } from "../applicationPorts";
import { applyFeedbackTransition, deriveFeedbackCapabilities } from "../../domain";
import { feedback, feedbackActivityEvents } from "../../infrastructure/database/schema";
import { feedbackNowIso, makeFeedbackActivityId } from "../ids";
import { insertFeedbackNotificationDispatch } from "../outbox/dispatchStore";
import { recordFeedbackCommentCreatedActivity } from "./activity";
import {
  domainErrorToCommandStatus,
  duplicateTargetFeedbackIds,
  normalizeTeamId,
} from "./shared";
import type {
  CommitFeedbackFollowUpWriteInput,
  FeedbackWriteActor,
  FeedbackWriteClient,
} from "./types";

export async function commitFeedbackFollowUp(
  database: FeedbackWriteClient,
  input: CommitFeedbackFollowUpWriteInput,
  actor: FeedbackWriteActor,
  listActiveMembers: FeedbackUserDirectoryPort["listActiveMembers"],
): Promise<FeedbackCommandResult> {
  const teamId = normalizeTeamId(actor);
  if (!teamId) return { status: "notFound" };

  const [target] = await database.select().from(feedback).where(eq(feedback.id, input.feedbackId)).limit(1).for("update");
  if (!target || target.teamId !== teamId) return { status: "notFound" };
  if (target.version !== input.expectedVersion) return { status: "conflict" };

  if (target.stage === "triage") return { status: "forbidden" };

  const hasAssigneeCommand = input.assigneeUserId !== undefined;
  if (hasAssigneeCommand && input.transition && !feedbackTransitionAllowsReassignment(input.transition.type)) {
    return { status: "invalid", message: "请先单独改派负责人，再提交验证、验收、退回或关闭。" };
  }
  const nextAssigneeUserId = hasAssigneeCommand ? input.assigneeUserId?.trim() || null : target.assigneeUserId;
  const assigneeChanged = nextAssigneeUserId !== target.assigneeUserId;
  const membership = await checkFeedbackAssignmentMembers(
    database, actor,
    input.transition?.type === "submit_verification" ? "verification" : hasAssigneeCommand ? [nextAssigneeUserId] : [],
    listActiveMembers,
  );
  if (membership.status !== "ok") return membership;
  const snapshot = entitySnapshot(target);
  if (hasAssigneeCommand && !deriveFeedbackCapabilities({ actor: membership.actor, feedback: snapshot }).canChangeAssignee) {
    return { status: "forbidden" };
  }

  const occurredAt = feedbackNowIso();
  let transitionOutcome: ReturnType<typeof applyFeedbackTransition> | null = null;
  if (input.transition) {
    transitionOutcome = applyFeedbackTransition({
      actor: membership.actor,
      verificationMembers: membership.members,
      command: input.transition,
      duplicateRelations: {
        duplicateTargetFeedbackIds: await duplicateTargetFeedbackIds(database, teamId, input.feedbackId),
      },
      feedback: snapshot,
      occurredAt,
    });
    if (!transitionOutcome.ok) {
      if (transitionOutcome.error.code === "no_independent_verifier") {
        return { status: "invalid", message: transitionOutcome.error.message };
      }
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
    await database
      .update(feedback)
      .set({
        ...(assigneeChanged && { assigneeUserId: nextAssigneeUserId }),
        ...(transitionFeedback && {
          stage: transitionFeedback.stage,
          resolution: transitionFeedback.resolution,
          closedAt: transitionFeedback.closedAt ?? null,
          closedByUserId: transitionFeedback.closedByUserId ?? null,
        }),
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
      verificationUserIds: transitionOutcome?.ok ? transitionOutcome.value.verificationUserIds : undefined,
      commentMessageId: input.comment?.messageId,
      commentThreadId: input.comment?.threadId,
      resolution: nextLifecycle.resolution,
      stage: nextLifecycle.stage,
    }) ?? null,
  });

  return { status: "ok", changed: true };
}
