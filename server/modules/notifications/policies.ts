import type { CoreNotificationKind, NotificationKind } from "@orf/contracts/types/orf";
import type { NotificationPolicyDescriptor } from "./contracts";
import { notificationPresentationPolicy } from "./presentationRegistry";

export const notificationPolicyRegistry: Partial<Record<CoreNotificationKind, NotificationPolicyDescriptor>> = {
  "registration.requested": {
    kind: "registration.requested",
    replyTarget: "none",
    stream: "personalNotification",
  },
  "comment.mention.created": {
    kind: "comment.mention.created",
    replyTarget: "metadata-comment-target",
    stream: "personalNotification",
  },
  "comment.reply.created": {
    kind: "comment.reply.created",
    replyTarget: "metadata-comment-target",
    stream: "personalNotification",
  },
  "comment.thread.status.changed": {
    kind: "comment.thread.status.changed",
    replyTarget: "metadata-comment-target",
    stream: "personalNotification",
  },
  "chat.reaction.created": {
    kind: "chat.reaction.created",
    replyTarget: "none",
    stream: "personalNotification",
  },
  "data.sync.conflict": {
    kind: "data.sync.conflict",
    replyTarget: "none",
    stream: "personalNotification",
  },
  "worklog.submitted": {
    kind: "worklog.submitted",
    replyTarget: "none",
    stream: "teamAnnouncement",
  },
  "worklog.reminder": {
    kind: "worklog.reminder",
    replyTarget: "none",
    stream: "personalNotification",
  },
  "testd.mr.gate-result": {
    kind: "testd.mr.gate-result",
    replyTarget: "none",
    stream: "personalNotification",
  },
};

const coreNotificationKindSet = new Set<string>(Object.keys(notificationPolicyRegistry));

function coreNotificationPolicy(kind: NotificationKind) {
  return coreNotificationKindSet.has(kind)
    ? notificationPolicyRegistry[kind as CoreNotificationKind] ?? null
    : null;
}

export function notificationPolicy(kind: NotificationKind) {
  const policy = notificationPresentationPolicy(kind) ?? coreNotificationPolicy(kind);
  if (!policy) {
    throw new Error(`Notification policy is not registered for ${kind}.`);
  }
  return policy;
}
