import { entitySnapshot, feedbackWorkflowColumns } from "../../infrastructure/database/feedbackSnapshot";
import { subIssueStats } from "../queries/subIssues";
import { checkFeedbackAssignmentMembers } from "../membership";
import { markFeedbackGitLabDirtyInTx, reconcileGitLabAssigneeOnUnfreezeInTx } from "./gitlabSync";
import type { FeedbackGitLabSyncField } from "../../contracts";
import { and, desc, eq, sql } from "drizzle-orm";
import { feedbackTransitionAllowsReassignment, type FeedbackEditResult } from "../../contracts";
import type { FeedbackUserDirectoryPort } from "../applicationPorts";
import { applyFeedbackAssignment, applyFeedbackTransition, triageAssignee } from "../../domain";
import { feedback, feedbackActivityEvents } from "../../infrastructure/database/schema";
import { feedbackNowIso, makeFeedbackActivityId } from "../ids";
import { getFeedbackTriageRecipients } from "../outbox/recipients";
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
): Promise<FeedbackEditResult> {
  const teamId = normalizeTeamId(actor);
  if (!teamId) return { status: "notFound" };

  const [target] = await database.select(feedbackWorkflowColumns).from(feedback)
    .where(and(eq(feedback.teamId, teamId), eq(feedback.id, input.feedbackId))).limit(1).for("update");
  if (!target || target.teamId !== teamId) return { status: "notFound" };
  if (target.version !== input.expectedVersion) return { status: "conflict" };

  const hasAssigneeCommand = input.assigneeUserId !== undefined;
  if (hasAssigneeCommand && input.transition && !feedbackTransitionAllowsReassignment(input.transition.type)) {
    return { status: "invalid", message: "请先单独改派负责人，再提交验证、验收、退回或关闭。" };
  }
  let command = input.transition;
  if (command?.type === "accept_triage" && hasAssigneeCommand) {
    if (command.assigneeUserId !== undefined) return { status: "invalid", message: "请只指定一次负责人。" };
    command = { ...command, assigneeUserId: input.assigneeUserId };
  }
  const requestedOwner = command?.type === "accept_triage"
    ? triageAssignee(command, actor.id, target.assigneeUserId) : input.assigneeUserId;
  const membership = await checkFeedbackAssignmentMembers(
    database, actor,
    command?.type === "submit_verification" ? "verification" : [requestedOwner ?? null],
    listActiveMembers,
  );
  if (membership.status !== "ok") return membership;

  // Claim before start, reassign only after a legal reopen. Adoption owns its assignment.
  let next = entitySnapshot(target);
  if (hasAssigneeCommand && (!command || command.type === "start")) {
    const assigned = applyFeedbackAssignment(next, membership.actor, requestedOwner ?? null);
    if (!assigned.ok) {
      return assigned.error.code === "invalid_transition_source"
        ? { status: "forbidden", invalidState: assigned.error.message }
        : { status: "forbidden" };
    }
    next = assigned.value;
  }
  const occurredAt = feedbackNowIso();
  let verificationUserIds: readonly string[] | undefined;
  if (command) {
    const needsRelations = next.resolution === "duplicate" || ("resolution" in command && command.resolution === "duplicate");
    const transition = applyFeedbackTransition({
      actor: membership.actor,
      verificationMembers: membership.members,
      command,
      duplicateRelations: needsRelations ? {
        duplicateTargetFeedbackIds: await duplicateTargetFeedbackIds(database, teamId, input.feedbackId),
      } : undefined,
      lastClosedFromTriage: command.type === "reopen" && target.teamAdopted &&
        await closedFromTriage(database, teamId, target.id),
      feedback: next,
      occurredAt,
    });
    if (!transition.ok) {
      const status = domainErrorToCommandStatus(transition.error.code);
      if (status === "conflict" || status === "forbidden") return { status };
      return { status: "invalid", message: transition.error.message };
    }
    next = transition.value.feedback;
    verificationUserIds = transition.value.verificationUserIds;
    if (hasAssigneeCommand && command.type === "reopen") {
      const assigned = applyFeedbackAssignment(next, membership.actor, requestedOwner ?? null);
      if (!assigned.ok) return { status: "forbidden" };
      next = assigned.value;
    }
  }

  const nextAssigneeUserId = next.assigneeUserId;
  const assigneeChanged = nextAssigneeUserId !== target.assigneeUserId;
  const hasFeedbackChange = assigneeChanged || Boolean(command);
  const version = hasFeedbackChange ? target.version + 1 : target.version;
  if (!input.comment && !hasFeedbackChange) {
    return hasAssigneeCommand ? { status: "ok", changed: false, stage: target.stage, version } : { status: "invalid" };
  }

  const followUpId = input.comment?.messageId ?? makeFeedbackActivityId();
  let assigneeActivityEventId: string | null = null;
  let commentActivityEventId: string | null = null;
  let lifecycleActivityEventId: string | null = null;

  if (hasFeedbackChange) {
    await database
      .update(feedback)
      .set({
        ...(assigneeChanged && { assigneeUserId: nextAssigneeUserId }),
        stage: next.stage,
        resolution: next.resolution,
        closedAt: next.closedAt ?? null,
        closedByUserId: next.closedByUserId ?? null,
        selfCloseEligible: next.selfCloseEligible,
        teamAdopted: next.teamAdopted,
        updatedAt: occurredAt,
        updatedBy: actor.id,
        version,
      })
      .where(and(eq(feedback.id, input.feedbackId), eq(feedback.teamId, teamId), eq(feedback.version, input.expectedVersion)));

    const dirtyGitLabFields: FeedbackGitLabSyncField[] = [];
    if (assigneeChanged) dirtyGitLabFields.push("assignee");
    if ((target.stage === "closed") !== (next.stage === "closed")) dirtyGitLabFields.push("state");
    if (dirtyGitLabFields.length > 0) {
      await markFeedbackGitLabDirtyInTx(database, input.feedbackId, dirtyGitLabFields);
    }
    const wasFrozen = target.stage === "pending_verification" || target.stage === "closed";
    const isNowFrozen = next.stage === "pending_verification" || next.stage === "closed";
    if (wasFrozen && !isNowFrozen) {
      await reconcileGitLabAssigneeOnUnfreezeInTx(database, input.feedbackId);
    }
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
        ...(!command && next.stage !== target.stage && { previousStage: target.stage, nextStage: next.stage }),
        previousAssigneeUserId: target.assigneeUserId,
        nextAssigneeUserId,
      },
      createdAt: occurredAt,
    });
    assigneeActivityEventId = activityEventId;
  }

  if (command) {
    const activityEventId = makeFeedbackActivityId();
    await database.insert(feedbackActivityEvents).values({
      id: activityEventId,
      teamId,
      feedbackId: input.feedbackId,
      actorUserId: actor.id,
      activityType: "feedback.lifecycle.changed",
      payload: {
        command,
        followUpId,
        previousStage: target.stage,
        previousResolution: target.resolution,
        nextStage: next.stage,
        nextResolution: next.resolution,
      },
      createdAt: occurredAt,
    });
    lifecycleActivityEventId = activityEventId;
  }

  const primaryActivityEventId = commentActivityEventId ?? lifecycleActivityEventId ?? assigneeActivityEventId;
  if (!primaryActivityEventId) throw new Error("Feedback follow-up committed without an activity event");
  await insertFeedbackNotificationDispatch(database, {
    activityEventId: primaryActivityEventId,
    triageRecipients: next.stage === "triage" && target.stage !== "triage"
      ? await getFeedbackTriageRecipients(database, teamId, listActiveMembers) : undefined,
    dispatch: input.notificationDispatch?.({
      assigneeUserId: nextAssigneeUserId,
      verificationUserIds,
      commentMessageId: input.comment?.messageId,
      commentThreadId: input.comment?.threadId,
      resolution: next.resolution,
      stage: next.stage,
    }) ?? null,
  });

  return {
    status: "ok", changed: true, version, stage: next.stage,
    ...(next.stage === "triage" && target.stage !== "triage" && { movedToTriage: true }),
    ...(command && next.stage === "closed" && { subIssueStats: await subIssueStats(database, teamId, target.id) }),
  };
}

async function closedFromTriage(database: FeedbackWriteClient, teamId: string, feedbackId: string) {
  const events = feedbackActivityEvents;
  const [last] = await database
    .select({ previousStage: sql<string>`${events.payload}->>'previousStage'` })
    .from(events)
    .where(and(
      eq(events.teamId, teamId),
      eq(events.feedbackId, feedbackId),
      eq(events.activityType, "feedback.lifecycle.changed"),
      sql`${events.payload}->>'nextStage' = 'closed'`,
    ))
    .orderBy(desc(events.sequence))
    .limit(1);
  return last?.previousStage === "triage";
}
