import type { PoolClient } from "pg";
import { restrictNotificationAudience } from "../notifications/notificationResourceAccess";
import type { CommentTargetType } from "@orf/contracts/types/orf";
import { isCommentTargetType } from "../comments/commentTargetAdapters";
import { notificationPolicy } from "../notifications/policies/registry";
import {
  createNotificationEvent,
  enqueueNotificationEvent,
  publishCommittedNotificationEvent,
  type NotificationEventInput,
} from "../repositories/notificationRepository";
import { flushNotificationChatDeliveriesForEvent } from "./notificationChatProjection";

type PublishNotificationEventInput = Omit<NotificationEventInput, "replyTargetId" | "replyTargetType" | "stream"> & {
  replyTargetId?: string | null;
  replyTargetType?: CommentTargetType | null;
  stream?: NotificationEventInput["stream"];
};

function prepareNotificationEvent(input: PublishNotificationEventInput) {
  const policy = notificationPolicy(input.kind);
  const replyTarget = inferredReplyTarget(input, policy.replyTarget);
  return restrictNotificationAudience({
    ...input,
    replyTargetId: input.replyTargetId ?? replyTarget?.targetId ?? null,
    replyTargetType: input.replyTargetType ?? replyTarget?.targetType ?? null,
    stream: input.stream ?? policy.stream,
  });
}

export async function enqueueNotification(client: PoolClient, input: PublishNotificationEventInput) {
  const event = await prepareNotificationEvent(input);
  return event ? enqueueNotificationEvent(client, event) : null;
}

export async function deliverCommittedNotification(teamId: string, eventId: string | null) {
  if (!eventId) return;
  try {
    await publishCommittedNotificationEvent(teamId, eventId);
    await flushNotificationChatDeliveriesForEvent(eventId);
  } catch (error) {
    // Chat delivery is already persisted and can be picked up by the existing worker.
    console.warn("Immediate notification delivery failed after commit", { eventId, error });
  }
}

export async function publishNotificationEvent(input: PublishNotificationEventInput) {
  const restrictedInput = await prepareNotificationEvent(input);
  if (!restrictedInput) return [];
  const notifications = await createNotificationEvent(restrictedInput);
  const eventId = notifications[0]?.id;
  if (eventId) {
    await flushNotificationChatDeliveriesForEvent(eventId).catch(() => undefined);
  }
  return notifications;
}

function inferredReplyTarget(
  input: PublishNotificationEventInput,
  mode: ReturnType<typeof notificationPolicy>["replyTarget"],
): { targetId: string; targetType: CommentTargetType } | null {
  if (mode === "none") {
    return null;
  }
  if (mode === "metadata-comment-target") {
    const targetType = input.metadata?.targetType;
    const targetId = input.metadata?.targetId;
    return isCommentTargetType(targetType) && targetId ? { targetId, targetType } : null;
  }
  if (isCommentTargetType(input.targetType)) {
    return { targetId: input.targetId, targetType: input.targetType };
  }
  return null;
}
