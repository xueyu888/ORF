import type {
  FeedbackActorSnapshot,
  FeedbackResolution,
  FeedbackStage,
  FeedbackTransitionInput,
} from "../../contracts";
import { activeFeedbackActors } from "../membership";
import { feedbackVerificationRecipients } from "../../domain/verification";
import type { FeedbackServerApplicationPorts } from "../applicationPorts";
import type { FeedbackWriteClient } from "../commands/types";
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
  FeedbackNotificationPort,
  FeedbackNotificationRecipientDirectory,
  FeedbackNotificationDispatchRecipient,
} from "./protocol";
import {
  getFeedbackAssignmentNotificationDispatchRecipients,
  getFeedbackLifecycleNotificationDispatchRecipients,
  getFeedbackOrdinaryNotificationDispatchRecipients,
  mergeFeedbackNotificationDispatchRecipients,
} from "./recipients";

function feedbackRecipientDirectory(ports: FeedbackServerApplicationPorts): FeedbackNotificationRecipientDirectory {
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
    readonly teamId: string;
    readonly title: string;
  },
) {
  const recipients = await getFeedbackOrdinaryNotificationDispatchRecipients(ports.database, feedbackRecipientDirectory(ports), {
    assigneeUserId: input.assigneeUserId,
    createdBy: input.actorUserId,
    feedbackId: input.feedbackId,
    includeCommentParticipants: false,
    teamId: input.teamId,
  });

  return (project: { id: string; name: string } | null) => buildFeedbackCreatedNotificationDispatch({
    actorName: input.actorName,
    actorUserId: input.actorUserId,
    assigneeName: input.assigneeName,
    feedbackId: input.feedbackId,
    project,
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
  const recipients = input.command.type === "submit_verification" ? [] : await getFeedbackLifecycleNotificationDispatchRecipients(ports.database, feedbackRecipientDirectory(ports), {
    actionRequiredUserIds: uniqueUserIds([feedbackLifecycleActionRequiredUserId(input.command, {
      assigneeUserId: input.assigneeUserId,
    })]),
    assigneeUserId: input.assigneeUserId,
    createdBy: input.createdBy,
    feedbackId: input.feedbackId,
    teamId: input.teamId,
  });

  return (context: { readonly resolution?: FeedbackResolution | null; readonly stage: FeedbackStage; readonly verificationUserIds?: readonly string[] }) => buildFeedbackLifecycleChangedNotificationDispatch({
    actorName: input.actorName,
    actorUserId: input.actorUserId,
    feedbackId: input.feedbackId,
    project: input.project,
    recipients: context.verificationUserIds ? verificationRecipients(context.verificationUserIds) : recipients,
    resolution: context.resolution,
    stage: context.stage,
    teamId: input.teamId,
    title: input.title,
  });
}

type FeedbackFollowUpNotificationRecipientsInput = {
  readonly assigneeChanged: boolean;
  readonly createdBy: string;
  readonly feedbackId: string;
  readonly nextAssigneeUserId: string | null;
  readonly previousAssigneeUserId: string | null;
  readonly teamId: string;
  readonly transition?: FeedbackTransitionInput;
};

export async function prepareFeedbackFollowUpNotificationRecipientsSplit(
  ports: FeedbackServerApplicationPorts,
  input: FeedbackFollowUpNotificationRecipientsInput,
): Promise<{
  readonly baseRecipients: FeedbackNotificationDispatchRecipient[];
  readonly withLifecycleRecipients: FeedbackNotificationDispatchRecipient[];
}> {
  if (input.transition?.type === "submit_verification") {
    return { baseRecipients: [], withLifecycleRecipients: [] };
  }
  const directory = feedbackRecipientDirectory(ports);
  const [ordinaryRecipients, assignmentRecipients, lifecycleRecipients] = await Promise.all([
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
          })]),
          assigneeUserId: input.nextAssigneeUserId,
          createdBy: input.createdBy,
          feedbackId: input.feedbackId,
          teamId: input.teamId,
        })
      : Promise.resolve([]),
  ]);
  const baseRecipients = mergeFeedbackNotificationDispatchRecipients([
    ...ordinaryRecipients,
    ...assignmentRecipients,
  ]);
  const withLifecycleRecipients = input.transition
    ? mergeFeedbackNotificationDispatchRecipients([...baseRecipients, ...lifecycleRecipients])
    : baseRecipients;
  return { baseRecipients, withLifecycleRecipients };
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
  const target = await getFeedbackCommentNotificationFacts(ports.database, input.feedbackId, input.teamId);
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

// The committing transaction already checked these members and selected the independent verifiers.
export function verificationRecipients(userIds: readonly string[]): FeedbackNotificationDispatchRecipient[] {
  return userIds.map((userId) => ({
    userId, attentionLevel: "action_required", deliveryClass: "direct", reasons: ["action_required"],
  }));
}

function feedbackLifecycleActionRequiredUserId(
  command: FeedbackTransitionInput,
  input: { readonly assigneeUserId?: string | null },
) {
  if (command.type === "set_status" && (command.stage === "open" || command.stage === "in_progress")) {
    return input.assigneeUserId ?? null;
  }
  if (command.type === "accept_triage") {
    if (command.startImmediately && command.assigneeUserId === undefined) return null;
    return command.assigneeUserId === undefined ? input.assigneeUserId : command.assigneeUserId;
  }
  if (command.type === "reject_verification" || command.type === "reopen") return input.assigneeUserId ?? null;
  return null;
}

function uniqueUserIds(userIds: ReadonlyArray<string | null | undefined>) {
  return Array.from(new Set(userIds.map((userId) => userId?.trim()).filter((userId): userId is string => Boolean(userId))));
}

// Use the already loaded member snapshot. An open webhook transaction may hold the only connection.
function mrVerificationRecipients(
  database: FeedbackWriteClient,
  teamId: string,
  feedbackId: string,
  members: readonly FeedbackActorSnapshot[],
  actionRequiredUserIds: readonly string[],
) {
  const activeIds = new Set(members.map(member => member.id));
  return getFeedbackLifecycleNotificationDispatchRecipients(database, {
    getActiveAdminUserIds: async () => members.filter(member => member.role === "admin").map(member => member.id),
    getActiveMemberUserIdsByIds: async (_, ids) => ids.filter(id => activeIds.has(id)),
  }, { teamId, feedbackId, actionRequiredUserIds, includeCommentParticipants: false });
}

export async function enqueueMrVerificationNotification(
  database: FeedbackWriteClient,
  ports: Pick<FeedbackServerApplicationPorts, "userDirectory" | "projectDirectory">,
  input: {
    activityEventId: string;
    teamId: string;
    feedbackId: string;
    title: string;
    projectId: string | null;
    createdByUserId: string;
    assigneeUserId: string | null;
    verificationSubmittedBy: string | null;
    botUserId?: string | null;
  },
) {
  const { activityEventId, teamId, feedbackId, title, projectId } = input;
  const scope = { storageScopeId: teamId };
  const stage = "pending_verification";
  const members = await ports.userDirectory.listActiveMembers(scope, database);
  const reviewers = feedbackVerificationRecipients({ ...input, stage }, members);
  const recipients = await mrVerificationRecipients(database, teamId, feedbackId, members, reviewers);
  const project = projectId ? await ports.projectDirectory.getById(scope, projectId, database) : null;
  await insertFeedbackNotificationDispatch(database, {
    activityEventId,
    dispatch: buildFeedbackLifecycleChangedNotificationDispatch({
      actorName: "GitLab", actorUserId: input.verificationSubmittedBy ?? input.botUserId ?? "",
      teamId, feedbackId, title, project, stage, recipients,
    }),
  });
}

// An outbox retry can outlive the review, a subscription or the reporter's membership.
export function feedbackNotificationPublisher(
  ports: Pick<FeedbackServerApplicationPorts, "database" | "userDirectory">,
  publish: FeedbackNotificationPort,
): FeedbackNotificationPort {
  return async (plan, context) => {
    const { payload, teamId } = plan;
    if ((payload.type !== "lifecycle_changed" || payload.stage !== "pending_verification") &&
        (payload.type !== "follow_up" || payload.lifecycle?.stage !== "pending_verification")) {
      return publish(plan, context);
    }

    const issue = await getFeedbackCommentNotificationFacts(ports.database, payload.feedback.id, teamId);
    if (!issue || issue.teamId !== teamId || issue.stage !== "pending_verification") return {};
    const users = await ports.userDirectory.listScopedUsers({ storageScopeId: teamId });
    const members = activeFeedbackActors(teamId, users);
    const reviewers = feedbackVerificationRecipients({ ...issue, createdByUserId: issue.createdBy }, members);
    const followers = new Set(context.recipients.filter(r => r.reasons.includes("follower")).map(r => r.userId));
    const recipients = followers.size
      ? (await mrVerificationRecipients(ports.database, teamId, payload.feedback.id, members, reviewers))
          .filter(r => r.attentionLevel === "action_required" || followers.has(r.userId))
      : verificationRecipients(reviewers);
    if (!recipients.length) return {};
    return publish({ ...plan, recipientUserIds: recipients.map(r => r.userId) }, { ...context, recipients });
  };
}
