import type {
  FeedbackResolution,
  FeedbackStage,
  FeedbackTransitionInput,
} from "../../contracts";
import type { FeedbackServerApplicationPorts } from "../applicationPorts";
import { getFeedbackCommentNotificationFacts } from "../queries/references";
import {
  buildFeedbackAssigneeChangedNotificationDispatch,
  buildFeedbackCommentCreatedNotificationDispatch,
  buildFeedbackCreatedNotificationDispatch,
  buildFeedbackLifecycleChangedNotificationDispatch,
} from "./dispatchPlans";
import { insertFeedbackNotificationDispatch } from "./dispatchStore";
import type {
  FeedbackNotificationDispatchDraft,
  FeedbackNotificationRecipientDirectory,
} from "./protocol";
import {
  getFeedbackAssignmentNotificationDispatchRecipients,
  getFeedbackLifecycleNotificationDispatchRecipients,
  getFeedbackOrdinaryNotificationDispatchRecipients,
  mergeFeedbackNotificationDispatchRecipients,
} from "./recipients";

export function feedbackRecipientDirectory(ports: FeedbackServerApplicationPorts): FeedbackNotificationRecipientDirectory {
  return {
    getActiveAdminUserIds: (teamId) => ports.userDirectory.getActiveAdminUserIds({ storageScopeId: teamId }).then((ids) => [...ids]),
    getActiveMemberUserIdsByIds: (teamId, userIds) =>
      ports.userDirectory.getActiveMemberUserIdsByIds({ storageScopeId: teamId }, userIds).then((ids) => [...ids]),
  };
}

export async function prepareFeedbackCreatedNotificationDispatch(
  ports: FeedbackServerApplicationPorts,
  input: {
    readonly actorName: string;
    readonly actorUserId: string;
    readonly assigneeName?: string | null;
    readonly assigneeUserId?: string | null;
    readonly feedbackId: string;
    readonly project: { readonly id: string; readonly name: string } | null;
    readonly teamId: string;
    readonly title: string;
  },
): Promise<FeedbackNotificationDispatchDraft | null> {
  const recipients = await getFeedbackOrdinaryNotificationDispatchRecipients(ports.database, feedbackRecipientDirectory(ports), {
    assigneeUserId: input.assigneeUserId,
    createdBy: input.actorUserId,
    feedbackId: input.feedbackId,
    includeCommentParticipants: false,
    teamId: input.teamId,
  });

  return buildFeedbackCreatedNotificationDispatch({
    actorName: input.actorName,
    actorUserId: input.actorUserId,
    assigneeName: input.assigneeName,
    feedbackId: input.feedbackId,
    project: input.project,
    recipients,
    teamId: input.teamId,
    title: input.title,
  });
}

export async function prepareFeedbackAssignedNotificationDispatch(
  ports: FeedbackServerApplicationPorts,
  input: {
    readonly actorName: string;
    readonly actorUserId: string;
    readonly createdBy?: string | null;
    readonly feedbackId: string;
    readonly nextAssigneeName?: string | null;
    readonly nextAssigneeUserId?: string | null;
    readonly previousAssigneeName?: string | null;
    readonly previousAssigneeUserId?: string | null;
    readonly teamId: string;
    readonly title: string;
  },
): Promise<FeedbackNotificationDispatchDraft | null> {
  const recipients = await getFeedbackAssignmentNotificationDispatchRecipients(ports.database, feedbackRecipientDirectory(ports), {
    createdBy: input.createdBy,
    feedbackId: input.feedbackId,
    nextAssigneeUserId: input.nextAssigneeUserId,
    previousAssigneeUserId: input.previousAssigneeUserId,
    teamId: input.teamId,
  });

  return buildFeedbackAssigneeChangedNotificationDispatch({
    actorName: input.actorName,
    actorUserId: input.actorUserId,
    feedbackId: input.feedbackId,
    nextAssigneeName: input.nextAssigneeName,
    previousAssigneeName: input.previousAssigneeName,
    recipients,
    teamId: input.teamId,
    title: input.title,
  });
}

export async function prepareFeedbackLifecycleNotificationDispatchFactory(
  ports: FeedbackServerApplicationPorts,
  input: {
    readonly actorName: string;
    readonly actorUserId: string;
    readonly assigneeUserId?: string | null;
    readonly command: FeedbackTransitionInput;
    readonly createdBy?: string | null;
    readonly feedbackId: string;
    readonly project: { readonly id: string; readonly name: string } | null;
    readonly teamId: string;
    readonly title: string;
  },
) {
  const recipients = await getFeedbackLifecycleNotificationDispatchRecipients(ports.database, feedbackRecipientDirectory(ports), {
    actionRequiredUserIds: uniqueUserIds([feedbackLifecycleActionRequiredUserId(input.command, {
      assigneeUserId: input.assigneeUserId,
      createdBy: input.createdBy,
    })]),
    assigneeUserId: input.assigneeUserId,
    createdBy: input.createdBy,
    feedbackId: input.feedbackId,
    teamId: input.teamId,
  });

  return (context: { readonly resolution?: FeedbackResolution | null; readonly stage: FeedbackStage }) => buildFeedbackLifecycleChangedNotificationDispatch({
    actorName: input.actorName,
    actorUserId: input.actorUserId,
    feedbackId: input.feedbackId,
    project: input.project,
    recipients,
    resolution: context.resolution,
    stage: context.stage,
    teamId: input.teamId,
    title: input.title,
  });
}

export async function prepareFeedbackFollowUpNotificationRecipients(
  ports: FeedbackServerApplicationPorts,
  input: {
    readonly assigneeChanged: boolean;
    readonly createdBy: string;
    readonly feedbackId: string;
    readonly nextAssigneeUserId: string | null;
    readonly previousAssigneeUserId: string | null;
    readonly teamId: string;
    readonly transition?: FeedbackTransitionInput;
  },
) {
  const directory = feedbackRecipientDirectory(ports);
  const recipientGroups = await Promise.all([
    getFeedbackOrdinaryNotificationDispatchRecipients(ports.database, directory, {
      assigneeUserId: input.nextAssigneeUserId,
      createdBy: input.createdBy,
      feedbackId: input.feedbackId,
      includeCommentParticipants: true,
      teamId: input.teamId,
    }),
    input.assigneeChanged
      ? getFeedbackAssignmentNotificationDispatchRecipients(ports.database, directory, {
          createdBy: input.createdBy,
          feedbackId: input.feedbackId,
          nextAssigneeUserId: input.nextAssigneeUserId,
          previousAssigneeUserId: input.previousAssigneeUserId,
          teamId: input.teamId,
        })
      : Promise.resolve([]),
    input.transition
      ? getFeedbackLifecycleNotificationDispatchRecipients(ports.database, directory, {
          actionRequiredUserIds: uniqueUserIds([feedbackLifecycleActionRequiredUserId(input.transition, {
            assigneeUserId: input.nextAssigneeUserId,
            createdBy: input.createdBy,
          })]),
          assigneeUserId: input.nextAssigneeUserId,
          createdBy: input.createdBy,
          feedbackId: input.feedbackId,
          teamId: input.teamId,
        })
      : Promise.resolve([]),
  ]);
  return mergeFeedbackNotificationDispatchRecipients(recipientGroups.flat());
}

export async function notifyFeedbackCommentCreated(
  ports: FeedbackServerApplicationPorts,
  input: {
    readonly activityEventId: string;
    readonly actorName: string;
    readonly actorUserId: string;
    readonly attachments: readonly {
      readonly fileName: string;
      readonly id: string;
      readonly mimeType: string;
      readonly previewKind?: string | null;
    }[];
    readonly body: string;
    readonly commentMessageId: string;
    readonly commentThreadId: string;
    readonly excludedUserIds: readonly string[];
    readonly feedbackId: string;
    readonly teamId: string;
    readonly title: string;
  },
) {
  const target = await getFeedbackCommentNotificationFacts(ports.database, input.feedbackId);
  if (!target || target.teamId !== input.teamId) return;
  const project = target.projectId ? await ports.projectDirectory.getById({ storageScopeId: input.teamId }, target.projectId) : null;
  const excludedUserIds = new Set(uniqueUserIds(input.excludedUserIds));
  const recipients = await getFeedbackOrdinaryNotificationDispatchRecipients(ports.database, feedbackRecipientDirectory(ports), {
    assigneeUserId: target.assigneeUserId,
    createdBy: target.createdBy,
    feedbackId: input.feedbackId,
    includeCommentParticipants: true,
    teamId: input.teamId,
  });
  const filteredRecipients = recipients.filter((recipient) => !excludedUserIds.has(recipient.userId));
  if (filteredRecipients.length === 0) return;

  const content = ports.notificationContent.buildCommentContent({
    attachments: input.attachments,
    commentBody: input.body,
    summary: `${input.actorName} 回复了反馈「${input.title}」：`,
  });
  const dispatch = buildFeedbackCommentCreatedNotificationDispatch({
    actorName: input.actorName,
    actorUserId: input.actorUserId,
    body: content.body,
    commentMessageId: input.commentMessageId,
    commentMetadata: content.metadata,
    commentThreadId: input.commentThreadId,
    feedbackId: input.feedbackId,
    project,
    recipients: filteredRecipients,
    targetTitle: input.title,
    teamId: input.teamId,
  });
  await insertFeedbackNotificationDispatch(ports.database, {
    activityEventId: input.activityEventId,
    dispatch,
  });
}

function feedbackLifecycleActionRequiredUserId(
  command: FeedbackTransitionInput,
  input: { readonly assigneeUserId?: string | null; readonly createdBy?: string | null },
) {
  if (command.type === "submit_verification") return input.createdBy ?? null;
  if (command.type === "reject_verification" || command.type === "reopen") return input.assigneeUserId ?? null;
  return null;
}

function uniqueUserIds(userIds: ReadonlyArray<string | null | undefined>) {
  return Array.from(new Set(userIds.map((userId) => userId?.trim()).filter((userId): userId is string => Boolean(userId))));
}
