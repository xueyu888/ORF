import type {
  FeedbackCommandResult,
  FeedbackEditResult,
  FeedbackFollowUpInput,
  FeedbackTransitionInput,
} from "../../contracts";
import type { FeedbackServerApplicationPorts } from "../applicationPorts";
import { buildFeedbackFollowUpNotificationDispatch } from "../outbox/dispatchPlans";
import {
  prepareFeedbackAssignedNotificationDispatch,
  prepareFeedbackFollowUpNotificationRecipientsSplit,
  verificationRecipients,
  prepareFeedbackLifecycleNotificationDispatchFactory,
} from "../outbox/dispatchCoordinator";
import { getFeedbackCommentNotificationFacts } from "../queries/references";
import { markFeedbackViewed as markFeedbackViewedInModule } from "./activity";
import {
  feedbackWriteActor,
  publishFeedbackChangedAfterCommit,
  storageScopeIdFor,
  type FeedbackApplicationActor,
  type FeedbackApplicationRelationInput,
  type FeedbackApplicationRemoveRelationInput,
  type FeedbackApplicationViewedInput,
  type FeedbackCommandPostCommitOptions,
} from "./applicationCoreCommands";
import { commitFeedbackFollowUp } from "./lifecycleAndFollowUp";
import { addFeedbackIssueRelation, removeFeedbackIssueRelation } from "./relations";

export async function followUpFeedbackCommand(
  ports: FeedbackServerApplicationPorts,
  feedbackId: string,
  input: FeedbackFollowUpInput,
  actor: FeedbackApplicationActor,
): Promise<FeedbackCommandResult> {
  const teamId = storageScopeIdFor(actor.scope);
  const current = await getFeedbackCommentNotificationFacts(ports.database, feedbackId, teamId);
  if (!current || current.teamId !== teamId) return { status: "notFound" };

  const hasAssigneeCommand = input.assigneeUserId !== undefined;
  const nextAssignee = hasAssigneeCommand && input.assigneeUserId
    ? await ports.userDirectory.getActiveMemberById(actor.scope, input.assigneeUserId)
    : null;
  if (input.assigneeUserId && !nextAssignee) return { status: "invalidAssignee" };
  const nextAssigneeUserId = hasAssigneeCommand ? nextAssignee?.id ?? null : current.assigneeUserId ?? null;
  const assigneeChanged = hasAssigneeCommand && nextAssigneeUserId !== (current.assigneeUserId ?? null);
  const previousAssignee = current.assigneeUserId
    ? await ports.userDirectory.getActiveMemberById(actor.scope, current.assigneeUserId)
    : null;
  const transition = input.transition
    ? { ...input.transition, expectedVersion: input.expectedVersion } as FeedbackTransitionInput
    : undefined;
  const project = current.projectId ? await ports.projectDirectory.getById(actor.scope, current.projectId) : null;

  const { baseRecipients, withLifecycleRecipients } = await prepareFeedbackFollowUpNotificationRecipientsSplit(ports, {
    assigneeChanged,
    createdBy: current.createdBy,
    feedbackId,
    nextAssigneeUserId,
    previousAssigneeUserId: current.assigneeUserId,
    teamId,
    transition,
  });

  let lifecycleChanged = false;
  const followUpResult = await ports.discussion.commitFollowUp({
    actor: { id: actor.id, name: actor.name, role: actor.role, scope: actor.scope },
    body: input.comment?.body,
    feedbackId,
    parentMessageId: input.comment?.parentMessageId,
    replyToMessageId: input.comment?.replyToMessageId,
    title: current.title,
  }, ({ comment, unitOfWork }) => ports.unitOfWork.use(unitOfWork, (database) => {
    const excludedUserIds = new Set([
      actor.id,
      ...(comment?.mentionedUserIds ?? []),
      comment?.replyRecipientUserId ?? "",
    ].filter(Boolean));

    return commitFeedbackFollowUp(database, {
      ...(hasAssigneeCommand ? { assigneeUserId: nextAssigneeUserId } : {}),
      comment: comment ? { messageId: comment.commentMessageId, threadId: comment.commentThreadId } : undefined,
      expectedVersion: input.expectedVersion,
      feedbackId,
      notificationDispatch: (context) => {
        if (context.lifecycleChanged) lifecycleChanged = true;
        const filteredRecipients = (context.lifecycleChanged ? withLifecycleRecipients : baseRecipients)
          .filter((recipient) => !excludedUserIds.has(recipient.userId));
        const changedLabels = [context.lifecycleChanged ? "生命周期" : "", assigneeChanged ? "处理人" : ""].filter(Boolean);
        const content = comment
          ? ports.notificationContent.buildCommentContent({
              attachments: comment.attachments,
              commentBody: comment.body,
              summary: `${actor.name} 跟进了反馈「${current.title}」${changedLabels.length ? `，同时更新了${changedLabels.join("和")}` : ""}：`,
            })
          : {
              body: `${actor.name} 跟进了反馈「${current.title}」，更新了${changedLabels.join("和")}。`,
              metadata: {},
            };
        return buildFeedbackFollowUpNotificationDispatch({
          actorName: actor.name,
          actorUserId: actor.id,
          assignee: assigneeChanged
            ? {
                nextName: nextAssignee?.name ?? null,
                previousName: previousAssignee?.name ?? null,
              }
            : undefined,
          body: content.body,
          comment: context.commentMessageId && context.commentThreadId
            ? {
                messageId: context.commentMessageId,
                metadata: content.metadata,
                threadId: context.commentThreadId,
              }
            : undefined,
          feedbackId,
          lifecycle: context.lifecycleChanged ? { resolution: context.resolution, stage: context.stage } : undefined,
          project,
          recipients: context.verificationUserIds ? verificationRecipients(context.verificationUserIds) : filteredRecipients,
          teamId,
          title: current.title,
        });
      },
      transition,
    }, feedbackWriteActor(actor), ports.userDirectory.listActiveMembers);
  }));
  if (followUpResult.status === "ok" && followUpResult.changed) {
    if (lifecycleChanged) {
      await publishFeedbackChangedAfterCommit(ports, {
        actorUserId: actor.id,
        feedbackId,
        scope: actor.scope,
        affectsProjects: true,
      }, { suppressGitLabWake: true });
    }
    if (lifecycleChanged || assigneeChanged) ports.onGitLabOutboundQueued?.(teamId);
  }
  return followUpResult;
}

export async function transitionFeedbackCommand(
  ports: FeedbackServerApplicationPorts,
  feedbackId: string,
  command: FeedbackTransitionInput,
  actor: FeedbackApplicationActor,
  options?: FeedbackCommandPostCommitOptions,
): Promise<FeedbackEditResult> {
  const teamId = storageScopeIdFor(actor.scope);
  const currentFacts = await getFeedbackCommentNotificationFacts(ports.database, feedbackId, teamId);
  if (!currentFacts || currentFacts.teamId !== teamId) return { status: "notFound" };
  const project = currentFacts.projectId ? await ports.projectDirectory.getById(actor.scope, currentFacts.projectId) : null;
  const nextAssigneeUserId = command.assigneeUserId === undefined ? currentFacts.assigneeUserId : command.assigneeUserId;
  const lifecycleNotificationDispatch = await prepareFeedbackLifecycleNotificationDispatchFactory(ports, {
    actorName: actor.name,
    actorUserId: actor.id,
    assigneeUserId: nextAssigneeUserId,
    command,
    createdBy: currentFacts.createdBy,
    feedbackId,
    project,
    teamId,
    title: currentFacts.title,
  });
  const assigneeOnlyDispatch = command.type === "set_status" &&
    command.assigneeUserId !== undefined &&
    command.assigneeUserId !== currentFacts.assigneeUserId &&
    currentFacts.stage === command.stage
    ? await prepareFeedbackAssignedNotificationDispatch(ports, {
        actorName: actor.name,
        actorUserId: actor.id,
        createdBy: currentFacts.createdBy,
        feedbackId,
        nextAssigneeName: command.assigneeUserId
          ? (await ports.userDirectory.getActiveMemberById?.(actor.scope, command.assigneeUserId))?.name ?? null
          : null,
        nextAssigneeUserId: command.assigneeUserId,
        previousAssigneeName: currentFacts.assigneeUserId
          ? (await ports.userDirectory.getActiveMemberById?.(actor.scope, currentFacts.assigneeUserId))?.name ?? null
          : null,
        previousAssigneeUserId: currentFacts.assigneeUserId,
        teamId,
        title: currentFacts.title,
      })
    : null;

  const result = await ports.database.transaction((tx) => commitFeedbackFollowUp(tx, {
    expectedVersion: command.expectedVersion,
    assigneeUserId: command.assigneeUserId,
    transition: command,
    feedbackId,
    notificationDispatch: (context) => context.lifecycleChanged
      ? lifecycleNotificationDispatch(context)
      : assigneeOnlyDispatch,
  }, feedbackWriteActor(actor), ports.userDirectory.listActiveMembers));

  if (result.status !== "ok") return result;
  if (result.changed) {
    await publishFeedbackChangedAfterCommit(ports, {
      actorUserId: actor.id,
      feedbackId,
      scope: actor.scope,
      affectsProjects: true,
    }, options);
  }
  return result;
}

export async function addFeedbackRelationCommand(
  ports: FeedbackServerApplicationPorts,
  feedbackId: string,
  input: FeedbackApplicationRelationInput,
  actor: FeedbackApplicationActor,
): Promise<FeedbackCommandResult> {
  const result = await addFeedbackIssueRelation(ports.database, {
    expectedVersion: input.expectedVersion,
    feedbackId,
    targetFeedbackId: input.targetFeedbackId,
    type: input.type,
  }, feedbackWriteActor(actor));

  if (result.status === "ok" && result.changed) {
    await publishFeedbackChangedAfterCommit(ports, {
      actorUserId: actor.id,
      feedbackId,
      scope: actor.scope,
      affectsProjects: input.type === "blocks",
    });
  }
  return result;
}

export async function removeFeedbackRelationCommand(
  ports: FeedbackServerApplicationPorts,
  feedbackId: string,
  relationId: string,
  input: FeedbackApplicationRemoveRelationInput,
  actor: FeedbackApplicationActor,
): Promise<FeedbackCommandResult> {
  const { removedType, ...result } = await removeFeedbackIssueRelation(ports.database, {
    expectedVersion: input.expectedVersion,
    feedbackId,
    relationId,
  }, feedbackWriteActor(actor));

  if (result.status === "ok" && result.changed) {
    await publishFeedbackChangedAfterCommit(ports, {
      actorUserId: actor.id,
      feedbackId,
      scope: actor.scope,
      affectsProjects: removedType === "blocks",
    });
  }
  return result;
}

export async function markFeedbackViewedCommand(
  ports: FeedbackServerApplicationPorts,
  feedbackId: string,
  input: FeedbackApplicationViewedInput,
  actor: FeedbackApplicationActor,
): Promise<FeedbackCommandResult> {
  const result = await markFeedbackViewedInModule(ports.database, {
    actorStatus: actor.status === "active" ? "active" : "inactive",
    actorUserId: actor.id,
    feedbackId,
    seenThroughSequence: input.seenThroughSequence,
    teamId: storageScopeIdFor(actor.scope),
  });
  if (result.status === "ok" && result.changed) {
    await publishFeedbackChangedAfterCommit(ports, {
      actorUserId: actor.id,
      feedbackId,
      scope: actor.scope,
      targetUserId: actor.id,
      affectsProjects: false,
    }, { suppressGitLabWake: true });
  }
  return result;
}
