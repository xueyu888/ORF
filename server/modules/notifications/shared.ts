import type {
  AppNotification,
  CommentTargetType,
  NotificationDeliveryClass,
  NotificationKind,
  NotificationReceiptAttentionLevel,
  NotificationStream,
  NotificationTargetType,
} from "@orf/contracts/types/orf";
import { avatarUrlForUser } from "../../users/avatar/avatarRepository";
import { nowIso } from "../../repositories/chatRepositoryModel";
import { archivedNotificationContent, type NotificationDeliveryStatus } from "./eventModel";

export const SYSTEM_BOT_NAME = "ORF 系统通知";

export type NotificationEventRow = {
  actor_avatar_object_key: string | null;
  actor_avatar_updated_at: Date | string | null;
  actor_name: string;
  actor_user_id: string | null;
  attention_level: NotificationReceiptAttentionLevel;
  body: string;
  created_at: Date | string;
  delivered_at: Date | string;
  delivery_class: NotificationDeliveryClass;
  id: string;
  kind: NotificationKind;
  metadata: Record<string, string> | null;
  read_at: Date | string | null;
  recipient_reasons: string[] | null;
  recipient_user_id: string;
  reply_target_id: string | null;
  reply_target_type: CommentTargetType | null;
  stream: NotificationStream;
  target_href: string;
  target_id: string;
  target_type: NotificationTargetType;
  team_id: string;
  title: string;
};

export type NotificationReceiptRow = {
  delivered_at: Date | string;
  read_at: Date | string | null;
  recipient_user_id: string;
};

export type NotificationChatDeliveryEvent = {
  actor_name: string;
  actor_user_id: string | null;
  attempts: number;
  attention_level: NotificationReceiptAttentionLevel | null;
  body: string;
  delivery_class: NotificationDeliveryClass | null;
  delivery_id: string;
  delivery_destination_id: string | null;
  delivery_recipient_user_id: string | null;
  delivery_status: NotificationDeliveryStatus;
  event_created_at: Date | string;
  event_id: string;
  kind: NotificationKind;
  metadata: Record<string, string> | null;
  recipient_reasons: string[] | null;
  reply_target_id: string | null;
  reply_target_type: CommentTargetType | null;
  stream: NotificationStream;
  target_href: string;
  target_id: string;
  target_type: NotificationTargetType;
  team_id: string;
  title: string;
};

export function iso(value: Date | string | null | undefined) {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : value;
}

export function normalizeSourceEventKey(value: string | null | undefined) {
  return value?.trim() || null;
}

export function notificationRecipientReasons(value: readonly unknown[] | null | undefined) {
  return Array.from(new Set(
    (value ?? [])
      .filter((reason): reason is string => typeof reason === "string")
      .map((reason) => reason.trim())
      .filter(Boolean),
  ));
}

export function isPgUniqueViolation(error: unknown) {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "23505");
}

export function toNotification(row: NotificationEventRow): AppNotification {
  const notification: AppNotification = {
    id: row.id,
    kind: row.kind,
    recipientUserId: row.recipient_user_id,
    actorUserId: row.actor_user_id,
    actorName: row.actor_name || SYSTEM_BOT_NAME,
    actorAvatarUrl: row.actor_user_id
      ? avatarUrlForUser({
          id: row.actor_user_id,
          avatarObjectKey: row.actor_avatar_object_key,
          avatarUpdatedAt: iso(row.actor_avatar_updated_at),
        })
      : null,
    title: row.title,
    body: row.body,
    deliveryClass: row.delivery_class ?? "ordinary",
    stream: row.stream,
    targetType: row.target_type,
    targetId: row.target_id,
    targetHref: row.target_href,
    recipientReasons: notificationRecipientReasons(row.recipient_reasons),
    replyTargetType: row.reply_target_type,
    replyTargetId: row.reply_target_id,
    readAt: iso(row.read_at),
    attentionLevel: row.attention_level ?? "normal",
    createdAt: iso(row.created_at) ?? nowIso(),
    metadata: row.metadata ?? {},
  };
  const archive = archivedNotificationContent(notification);
  return archive
    ? { ...notification, ...archive, deliveryClass: "ordinary", attentionLevel: "normal", recipientReasons: [] }
    : notification;
}
