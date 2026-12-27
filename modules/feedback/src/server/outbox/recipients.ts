import { isActiveFeedbackHuman, type FeedbackNotificationEventPlan } from "../../contracts";
import type { FeedbackUserDirectoryPort } from "../applicationPorts";
import type { FeedbackWriteClient } from "../commands/types";
import type {
  FeedbackNotificationAttentionLevel,
  FeedbackNotificationDeliveryClass,
  FeedbackNotificationDispatchDraft,
  FeedbackNotificationDispatchRecipient,
  FeedbackNotificationRecipientDirectory,
  FeedbackNotificationRecipientReason,
} from "./protocol";
import {
  getFeedbackParticipantUserIds,
  getFeedbackSubscriptionRows,
  type FeedbackSubscriptionDatabase,
} from "./subscriptions";

const feedbackNotificationRecipientReasonValues = [
  "action_required",
  "administrator",
  "assignee",
  "creator",
  "follower",
  "participant",
  "previous_assignee",
] satisfies FeedbackNotificationRecipientReason[];

const feedbackNotificationRecipientReasonSet = new Set<string>(feedbackNotificationRecipientReasonValues);

const deliveryClassRank: Record<FeedbackNotificationDeliveryClass, number> = {
  ordinary: 0,
  mandatory: 1,
  direct: 2,
};

function normalizeReasons(reasons: readonly FeedbackNotificationRecipientReason[]) {
  return Array.from(new Set(reasons)).sort();
}

export function normalizeStoredFeedbackNotificationReasons(reasons: readonly string[]) {
  return reasons.filter((reason): reason is FeedbackNotificationRecipientReason => feedbackNotificationRecipientReasonSet.has(reason));
}

function normalizedUserId(value: string | null | undefined) {
  return value?.trim() || "";
}

function uniqueUserIds(userIds: Array<string | null | undefined>) {
  const normalized = userIds.map((userId) => userId?.trim()).filter((userId): userId is string => Boolean(userId));
  return Array.from(new Set(normalized));
}

export function notificationRecipientUserIds(recipients: readonly FeedbackNotificationDispatchRecipient[]) {
  return recipients
    .filter((recipient) => !recipient.muted)
    .map((recipient) => recipient.userId);
}

export function mergeFeedbackNotificationDispatchRecipients(
  recipients: readonly FeedbackNotificationDispatchRecipient[],
): FeedbackNotificationDispatchRecipient[] {
  const merged = new Map<string, FeedbackNotificationDispatchRecipient>();

  for (const recipient of recipients) {
    const userId = normalizedUserId(recipient.userId);
    const reasons = normalizeReasons(recipient.reasons);
    if (!userId || reasons.length === 0) {
      continue;
    }

    const muted = recipient.deliveryClass === "ordinary" && Boolean(recipient.muted);
    const existing = merged.get(userId);
    if (!existing) {
      merged.set(userId, {
        attentionLevel: recipient.attentionLevel,
        deliveryClass: recipient.deliveryClass,
        muted,
        reasons,
        userId,
      });
      continue;
    }

    const deliveryClass = deliveryClassRank[recipient.deliveryClass] > deliveryClassRank[existing.deliveryClass]
      ? recipient.deliveryClass
      : existing.deliveryClass;
    const attentionLevel = existing.attentionLevel === "action_required" || recipient.attentionLevel === "action_required"
      ? "action_required"
      : "normal";
    const nextMuted = deliveryClass === "ordinary" && existing.muted === true && muted;
    merged.set(userId, {
      attentionLevel,
      deliveryClass,
      muted: nextMuted,
      reasons: normalizeReasons([...existing.reasons, ...reasons]),
      userId,
    });
  }

  return [...merged.values()].sort((left, right) => left.userId.localeCompare(right.userId));
}

function feedbackNotificationRecipient(input: {
  readonly attentionLevel?: FeedbackNotificationAttentionLevel;
  readonly deliveryClass?: FeedbackNotificationDeliveryClass;
  readonly muted?: boolean;
  readonly reasons: readonly FeedbackNotificationRecipientReason[];
  readonly userId: string | null | undefined;
}): FeedbackNotificationDispatchRecipient | null {
  const userId = normalizedUserId(input.userId);
  if (!userId) return null;
  return {
    attentionLevel: input.attentionLevel ?? "normal",
    deliveryClass: input.deliveryClass ?? "ordinary",
    muted: input.muted,
    reasons: input.reasons,
    userId,
  };
}

export function buildFeedbackNotificationDispatchDraft(
  plan: FeedbackNotificationEventPlan,
  recipients: readonly FeedbackNotificationDispatchRecipient[],
): FeedbackNotificationDispatchDraft | null {
  const mergedRecipients = mergeFeedbackNotificationDispatchRecipients(recipients);
  const recipientUserIds = notificationRecipientUserIds(mergedRecipients);
  return {
    plan: {
      ...plan,
      recipientUserIds,
    },
    recipients: mergedRecipients,
  };
}

function presentRecipients(recipients: Array<FeedbackNotificationDispatchRecipient | null>) {
  return mergeFeedbackNotificationDispatchRecipients(
    recipients.filter((recipient): recipient is FeedbackNotificationDispatchRecipient => Boolean(recipient)),
  );
}

export async function getFeedbackOrdinaryNotificationDispatchRecipients(
  database: FeedbackSubscriptionDatabase,
  directory: FeedbackNotificationRecipientDirectory,
  input: {
    createdBy?: string | null;
    feedbackId: string;
    includeCommentParticipants: boolean;
    assigneeUserId?: string | null;
    teamId: string;
  },
) {
  const [commentParticipantUserIds, subscriptionRows] = await Promise.all([
    input.includeCommentParticipants
      ? getFeedbackParticipantUserIds(database, input.teamId, input.feedbackId)
      : Promise.resolve([]),
    getFeedbackSubscriptionRows(database, input.teamId, input.feedbackId),
  ]);
  const mutedUserIds = new Set(subscriptionRows.filter((row) => row.mode === "muted").map((row) => row.userId));
  const subscribedUserIds = subscriptionRows.filter((row) => row.mode === "subscribed").map((row) => row.userId);

  const relatedCandidates = [
    ...uniqueUserIds([input.createdBy]).map((userId) => ({ userId, reason: "creator" as const })),
    ...uniqueUserIds([input.assigneeUserId]).map((userId) => ({ userId, reason: "assignee" as const })),
    ...commentParticipantUserIds.map((userId) => ({ userId, reason: "participant" as const })),
    ...subscribedUserIds.map((userId) => ({ userId, reason: "follower" as const })),
  ];
  const [adminUserIds, activeRelatedUserIds] = await Promise.all([
    directory.getActiveAdminUserIds(input.teamId),
    directory.getActiveMemberUserIdsByIds(input.teamId, relatedCandidates.map((candidate) => candidate.userId)),
  ]);
  const activeRelatedUserIdSet = new Set(activeRelatedUserIds);

  const admins = new Set(adminUserIds);
  return presentRecipients(relatedCandidates
    .filter((candidate) => activeRelatedUserIdSet.has(candidate.userId))
    .map((candidate) => feedbackNotificationRecipient({
      deliveryClass: admins.has(candidate.userId) && candidate.reason !== "participant" ? "mandatory" : "ordinary",
      muted: mutedUserIds.has(candidate.userId),
      reasons: [candidate.reason],
      userId: candidate.userId,
    })));
}

export async function getFeedbackTriageRecipients(
  database: FeedbackWriteClient,
  teamId: string,
  listActiveMembers: FeedbackUserDirectoryPort["listActiveMembers"],
): Promise<FeedbackNotificationDispatchRecipient[]> {
  const members = await listActiveMembers({ storageScopeId: teamId }, database);
  return members
    .filter((member) => member.teamId === teamId && member.role === "admin" && isActiveFeedbackHuman(member))
    .map(({ id }) => ({
      userId: id, deliveryClass: "mandatory", attentionLevel: "action_required", reasons: ["administrator", "action_required"],
    }));
}

export async function getFeedbackAssignmentNotificationDispatchRecipients(
  database: FeedbackSubscriptionDatabase,
  directory: FeedbackNotificationRecipientDirectory,
  input: {
    createdBy?: string | null;
    feedbackId: string;
    nextAssigneeUserId?: string | null;
    previousAssigneeUserId?: string | null;
    teamId: string;
  },
) {
  const [ordinaryRecipients, activePreviousAssigneeUserIds, activeNextAssigneeUserIds] = await Promise.all([
    getFeedbackOrdinaryNotificationDispatchRecipients(database, directory, {
      assigneeUserId: input.nextAssigneeUserId,
      createdBy: input.createdBy,
      feedbackId: input.feedbackId,
      includeCommentParticipants: true,
      teamId: input.teamId,
    }),
    directory.getActiveMemberUserIdsByIds(input.teamId, uniqueUserIds([input.previousAssigneeUserId])),
    directory.getActiveMemberUserIdsByIds(input.teamId, uniqueUserIds([input.nextAssigneeUserId])),
  ]);

  return presentRecipients([
    ...ordinaryRecipients,
    ...activePreviousAssigneeUserIds.map((userId) => feedbackNotificationRecipient({
      deliveryClass: "ordinary",
      reasons: ["previous_assignee"],
      userId,
    })),
    ...activeNextAssigneeUserIds.map((userId) => feedbackNotificationRecipient({
      attentionLevel: "action_required",
      deliveryClass: "direct",
      reasons: ["assignee", "action_required"],
      userId,
    })),
  ]);
}

export async function getFeedbackLifecycleNotificationDispatchRecipients(
  database: FeedbackSubscriptionDatabase,
  directory: FeedbackNotificationRecipientDirectory,
  input: {
    actionRequiredUserIds?: readonly string[];
    includeCommentParticipants?: boolean;
    assigneeUserId?: string | null;
    createdBy?: string | null;
    feedbackId: string;
    teamId: string;
  },
) {
  const [ordinaryRecipients, activeActionRequiredUserIds] = await Promise.all([
    getFeedbackOrdinaryNotificationDispatchRecipients(database, directory, {
      assigneeUserId: input.assigneeUserId,
      createdBy: input.createdBy,
      feedbackId: input.feedbackId,
      includeCommentParticipants: input.includeCommentParticipants ?? true,
      teamId: input.teamId,
    }),
    directory.getActiveMemberUserIdsByIds(input.teamId, uniqueUserIds([...(input.actionRequiredUserIds ?? [])])),
  ]);

  return presentRecipients([
    ...ordinaryRecipients,
    ...activeActionRequiredUserIds.map((userId) => feedbackNotificationRecipient({
      attentionLevel: "action_required",
      deliveryClass: "direct",
      reasons: ["action_required"],
      userId,
    })),
  ]);
}
