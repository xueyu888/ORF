import { storedResolution, entitySnapshot, feedbackSchedule, feedbackWorkflowColumns } from "../../infrastructure/database/feedbackSnapshot";
import { subIssueStats } from "../queries/subIssues";
import { checkFeedbackAssignmentMembers } from "../membership";
import { markFeedbackGitLabDirtyInTx } from "./gitlabSync";
import type { FeedbackGitLabSyncField } from "../../contracts";
import { and, desc, eq, sql } from "drizzle-orm";
import { insertFeedbackRelation } from "./relations";
import type { FeedbackUserDirectoryPort } from "../applicationPorts";
import { automaticStartDate, applyFeedbackAssignment, applyFeedbackTransition, triageAssignee } from "../../domain";
import { feedback, feedbackActivityEvents } from "../../infrastructure/database/schema";
import { feedbackNowIso, makeFeedbackActivityId } from "../ids";
import { getFeedbackTriageRecipients } from "../outbox/recipients";
import { insertFeedbackNotificationDispatch } from "../outbox/dispatchStore";
import { recordFeedbackCommentCreatedActivity } from "./activity";
import {
  domainErrorToCommandStatus,
  lockFeedbackRows,
  normalizeTeamId,
} from "./shared";
import type {
  CommitFeedbackFollowUpWriteInput,
  FeedbackEditWriteResult,
  FeedbackWriteActor,
  FeedbackWriteClient,
} from "./types";

export async function commitFeedbackFollowUp(
  database: FeedbackWriteClient,
  input: CommitFeedbackFollowUpWriteInput,
  actor: FeedbackWriteActor,
  listActiveMembers: FeedbackUserDirectoryPort["listActiveMembers"],
): Promise<FeedbackEditWriteResult> {
  const teamId = normalizeTeamId(actor);
  if (!teamId) return { status: "notFound" };

  const command = input.transition;
  const duplicateTarget = command && "duplicateTargetFeedbackId" in command && command.resolution === "duplicate" &&
    (command.type !== "set_status" || command.stage === "closed") ? command.duplicateTargetFeedbackId : undefined;
  if (duplicateTarget === input.feedbackId) return { status: "invalid", message: "不能将问题标记为自身的重复项。" };
  const locked = duplicateTarget ? await lockFeedbackRows(database, teamId, [input.feedbackId, duplicateTarget]) : null;
  if (duplicateTarget && !locked?.has(duplicateTarget)) return { status: "notFound" };
  const target = locked ? locked.get(input.feedbackId) : (await database.select(feedbackWorkflowColumns).from(feedback)
    .where(and(eq(feedback.teamId, teamId), eq(feedback.id, input.feedbackId))).limit(1).for("update"))[0];
  if (!target || target.teamId !== teamId) return { status: "notFound" };
  if (target.version !== input.expectedVersion) return { status: "conflict" };

  const owner = input.assigneeUserId === undefined ? command?.assigneeUserId : input.assigneeUserId;
  const hasAssigneeCommand = owner !== undefined;
  if (command?.assigneeUserId !== undefined && command.assigneeUserId !== owner) {
    return { status: "invalid", message: "同一次提交指定了不同的负责人。" };
  }
  const requestedOwner = owner !== undefined ? owner :
    command?.type === "accept_triage" ? triageAssignee(command, actor.id, target.assigneeUserId) : undefined;
  const reviewing = command?.type === "submit_verification" ||
    (command?.type === "set_status" && command.stage === "pending_verification");
  const membership = await checkFeedbackAssignmentMembers(
    database, actor, [requestedOwner ?? null], listActiveMembers, reviewing,
  );
  if (membership.status !== "ok") return membership;

  let next = entitySnapshot(target);
  if (hasAssigneeCommand && command?.type !== "accept_triage") {
    const assigned = applyFeedbackAssignment(next, membership.actor, owner);
    if (!assigned.ok) return { status: "forbidden" };
    next = assigned.value;
  }
  const occurredAt = feedbackNowIso();
  let verificationUserIds: readonly string[] | undefined;
  let transitionChanged = false;
  let relationInserted = false;
  if (command) {
    const transition = applyFeedbackTransition({
      actor: membership.actor,
      verificationMembers: membership.members,
      command: command.type === "accept_triage" ? { ...command, assigneeUserId: requestedOwner } : command,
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
    transitionChanged = transition.value.changed !== false;
    next = transition.value.feedback;
    verificationUserIds = transition.value.verificationUserIds;
    if (duplicateTarget) {
      relationInserted = await insertFeedbackRelation(database, actor, input.feedbackId, {
        type: "duplicates", sourceFeedbackId: input.feedbackId, targetFeedbackId: duplicateTarget,
      }, occurredAt);
    }
  }

  const nextAssigneeUserId = next.assigneeUserId;
  const assigneeChanged = nextAssigneeUserId !== target.assigneeUserId;
  const hasFeedbackChange = assigneeChanged || transitionChanged || relationInserted;
  const version = hasFeedbackChange ? target.version + 1 : target.version;
  if (!input.comment && !hasFeedbackChange) {
    return hasAssigneeCommand || Boolean(command)
      ? { status: "ok", changed: false, stage: target.stage, version, ...feedbackSchedule(target) }
      : { status: "invalid" };
  }

  const followUpId = input.comment?.messageId ?? makeFeedbackActivityId();
  let assigneeActivityEventId: string | null = null;
  let commentActivityEventId: string | null = null;
  let lifecycleActivityEventId: string | null = null;

  const startDate = automaticStartDate(next.stage, occurredAt, target);
  let gitLabQueued = false;
  if (hasFeedbackChange) {
    await database
      .update(feedback)
      .set({
        ...(assigneeChanged && { assigneeUserId: nextAssigneeUserId }),
        stage: next.stage,
        startDate,
        resolution: storedResolution(next),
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
    gitLabQueued = await markFeedbackGitLabDirtyInTx(database, input.feedbackId, dirtyGitLabFields);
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

  if (command && transitionChanged) {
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
  if (primaryActivityEventId) {
    await insertFeedbackNotificationDispatch(database, {
      activityEventId: primaryActivityEventId,
      triageRecipients: transitionChanged && next.stage === "triage" && target.stage !== "triage"
        ? await getFeedbackTriageRecipients(database, teamId, listActiveMembers) : undefined,
      dispatch: input.notificationDispatch?.({
        assigneeUserId: nextAssigneeUserId,
        verificationUserIds,
        commentMessageId: input.comment?.messageId,
        commentThreadId: input.comment?.threadId,
        lifecycleChanged: transitionChanged,
        resolution: next.resolution,
        stage: next.stage,
      }) ?? null,
    });
  } else if (!relationInserted) {
    throw new Error("Feedback follow-up committed without an activity event");
  }

  return {
    status: "ok", changed: true, version, stage: next.stage,
    ...feedbackSchedule({ startDate: startDate ?? target.startDate, closedAt: next.closedAt ?? null }),
    ...(gitLabQueued && { gitLabQueued: true }),
    ...(transitionChanged && next.stage === "triage" && target.stage !== "triage" && { movedToTriage: true }),
    ...(transitionChanged && next.stage === "closed" && { subIssueStats: await subIssueStats(database, teamId, target.id) }),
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
