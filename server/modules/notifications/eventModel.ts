import { createHash } from "node:crypto";
import { isLegacyNotification, legacyArchivePath } from "@orf/contracts/types/orf";
import type {
  CommentAttachmentPreviewKind,
  ChatMessageSystemMetadata,
  CommentTargetType,
  NotificationKind,
  NotificationOrigin,
  NotificationStream,
  NotificationTargetType,
} from "@orf/contracts/types/orf";
import { collectEffectiveOrfReferences } from "@orf/rich-text";
import type {
  NotificationAction,
  NotificationPresentationActionInput,
} from "./contracts";
import { notificationPresentationActionFor } from "./presentationRegistry";

export type NotificationDeliveryChannel = "chat";

export type NotificationDeliveryStatus = "pending" | "delivered" | "failed";
export type NotificationRecipientDeliveryClass = "direct" | "mandatory" | "ordinary";
export type NotificationRecipientAttentionLevel = "action_required" | "normal";

export type NotificationContentInput = {
  body: string;
  targetHref: string;
  title: string;
};

export type NotificationActionInput = NotificationPresentationActionInput;

export type NotificationSystemReferenceInput = {
  readonly namespace: string;
  readonly reference: Record<string, unknown>;
};

export type NotificationMetadataInput = NotificationContentInput & {
  actorName: string;
  actorUserId?: string | null;
  kind: NotificationKind;
  metadata?: Record<string, string> | null;
  attentionLevel?: NotificationRecipientAttentionLevel | null;
  deliveryClass?: NotificationRecipientDeliveryClass | null;
  recipientReasons?: readonly string[] | null;
  replyTargetId?: string | null;
  replyTargetType?: CommentTargetType | null;
  stream: NotificationStream;
  systemReference?: NotificationSystemReferenceInput | null;
  targetId: string;
  targetType: NotificationTargetType;
};

export type NotificationRecipientInput = {
  attentionLevel?: NotificationRecipientAttentionLevel;
  deliveryClass?: NotificationRecipientDeliveryClass;
  reasons?: readonly string[];
  userId: string;
};

export type NotificationEventInput = {
  actorName: string;
  actorUserId?: string | null;
  body: string;
  kind: NotificationKind;
  metadata?: Record<string, string>;
  recipientFacts?: readonly NotificationRecipientInput[];
  recipientUserIds: string[];
  replyTargetId?: string | null;
  replyTargetType?: CommentTargetType | null;
  sourceEventKey?: string | null;
  stream: NotificationStream;
  systemReference?: NotificationSystemReferenceInput | null;
  targetHref: string;
  targetId: string;
  targetType: NotificationTargetType;
  teamId: string;
  title: string;
};

export type NotificationRecipientFact = {
  attentionLevel: NotificationRecipientAttentionLevel;
  deliveryClass: NotificationRecipientDeliveryClass;
  readAt: string | null;
  reasons: string[];
  userId: string;
};

export type CommentNotificationAttachmentFact = {
  fileName: string;
  id: string;
  mimeType: string;
  previewKind?: CommentAttachmentPreviewKind | null;
};

export type CommentNotificationContent = {
  body: string;
  metadata: Record<string, string>;
};

const commentNotificationImageMetadataKey = "commentImageAttachmentIds";
const systemReferenceNamespaceMetadataKey = "systemReferenceNamespace";
const systemReferenceValueMetadataKey = "systemReferenceJson";

function cleanUserIds(userIds: readonly string[]) {
  return Array.from(new Set(userIds.map((id) => id.trim()).filter(Boolean)));
}

const recipientDeliveryClassRank: Record<NotificationRecipientDeliveryClass, number> = {
  ordinary: 0,
  mandatory: 1,
  direct: 2,
};

function cleanRecipientReasons(reasons: readonly string[] | undefined) {
  return Array.from(new Set((reasons ?? []).map((reason) => reason.trim()).filter(Boolean))).sort();
}

function cleanSystemReference(input: NotificationSystemReferenceInput | null | undefined): NotificationSystemReferenceInput | null {
  const namespace = input?.namespace.trim();
  if (!namespace || !input?.reference || typeof input.reference !== "object" || Array.isArray(input.reference)) {
    return null;
  }
  return {
    namespace,
    reference: input.reference,
  };
}

export function notificationSystemReferenceMetadata(
  input: NotificationSystemReferenceInput | null | undefined,
): Record<string, string> {
  const systemReference = cleanSystemReference(input);
  if (!systemReference) return {};
  return {
    [systemReferenceNamespaceMetadataKey]: systemReference.namespace,
    [systemReferenceValueMetadataKey]: JSON.stringify(systemReference.reference),
  };
}

export function notificationMetadataWithSystemReference(
  metadata: Record<string, string> | null | undefined,
  input: NotificationSystemReferenceInput | null | undefined,
): Record<string, string> {
  return {
    ...(metadata ?? {}),
    ...notificationSystemReferenceMetadata(input),
  };
}

export function notificationSystemReferenceFromMetadata(
  metadata: Record<string, string> | null | undefined,
): NotificationSystemReferenceInput | null {
  const namespace = metadata?.[systemReferenceNamespaceMetadataKey]?.trim();
  const rawReference = metadata?.[systemReferenceValueMetadataKey]?.trim();
  if (!namespace || !rawReference) return null;
  try {
    const reference = JSON.parse(rawReference) as unknown;
    if (!reference || typeof reference !== "object" || Array.isArray(reference)) {
      return null;
    }
    return { namespace, reference: reference as Record<string, unknown> };
  } catch {
    return null;
  }
}

function addNotificationRecipient(
  recipients: Map<string, Omit<NotificationRecipientFact, "readAt">>,
  input: NotificationRecipientInput,
) {
  const userId = input.userId.trim();
  if (!userId) return;

  const next = {
    attentionLevel: input.attentionLevel ?? "normal",
    deliveryClass: input.deliveryClass ?? "ordinary",
    reasons: cleanRecipientReasons(input.reasons),
    userId,
  } satisfies Omit<NotificationRecipientFact, "readAt">;
  const existing = recipients.get(userId);
  if (!existing) {
    recipients.set(userId, next);
    return;
  }

  recipients.set(userId, {
    attentionLevel: existing.attentionLevel === "action_required" || next.attentionLevel === "action_required"
      ? "action_required"
      : "normal",
    deliveryClass: recipientDeliveryClassRank[next.deliveryClass] > recipientDeliveryClassRank[existing.deliveryClass]
      ? next.deliveryClass
      : existing.deliveryClass,
    reasons: cleanRecipientReasons([...existing.reasons, ...next.reasons]),
    userId,
  });
}

function isCommentNotificationImageAttachment(attachment: CommentNotificationAttachmentFact) {
  return attachment.previewKind === "image" || attachment.mimeType.trim().toLowerCase().startsWith("image/");
}

export function buildCommentNotificationContent(input: {
  attachments?: readonly CommentNotificationAttachmentFact[];
  commentBody: string;
  summary: string;
}): CommentNotificationContent {
  const images = new Set(input.attachments?.filter(isCommentNotificationImageAttachment).map(({ id }) => id.trim()));
  const { source, attachments } = collectEffectiveOrfReferences(input.commentBody);
  const imageAttachmentIds = new Set<string>();
  const blocks: string[] = [];
  let quote = "";
  const flushQuote = () => {
    const text = quote.replace(/^(?:[ \t]*\n)+/, "").trimEnd();
    if (text) blocks.push(text.split("\n").map((line) => line ? `> ${line}` : ">").join("\n"));
    quote = "";
  };
  let cursor = 0;
  for (const { index, reference, token } of attachments) {
    quote += source.slice(cursor, index);
    cursor = index + token.length;
    if (reference.kind !== "attached" || !images.has(reference.attachmentId)) continue;
    flushQuote();
    blocks.push(token);
    imageAttachmentIds.add(reference.attachmentId);
  }
  quote += source.slice(cursor);
  flushQuote();
  const commentBody = blocks.join("\n\n");
  const summary = input.summary.trim();
  const metadata: Record<string, string> = imageAttachmentIds.size > 0 ? { [commentNotificationImageMetadataKey]: [...imageAttachmentIds].join(",") } : {};
  return {
    body: commentBody ? `${summary}\n\n${commentBody}` : summary,
    metadata,
  };
}

export function commentNotificationImageAttachmentIdsFromMetadata(metadata?: Record<string, string> | null) {
  return (metadata?.[commentNotificationImageMetadataKey] ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
}

export function resolveNotificationRecipients(input: {
  actorUserId?: string | null;
  createdAt: string;
  recipientFacts?: readonly NotificationRecipientInput[];
  recipientUserIds: readonly string[];
  stream: NotificationStream;
}): NotificationRecipientFact[] {
  const actorUserId = input.actorUserId?.trim() || null;
  const recipients = new Map<string, Omit<NotificationRecipientFact, "readAt">>();
  for (const userId of cleanUserIds(input.recipientUserIds)) {
    addNotificationRecipient(recipients, { userId });
  }
  for (const recipient of input.recipientFacts ?? []) {
    addNotificationRecipient(recipients, recipient);
  }

  return [...recipients.values()]
    .filter((recipient) => input.stream === "teamAnnouncement" || recipient.userId !== actorUserId)
    .sort((left, right) => left.userId.localeCompare(right.userId))
    .map((recipient) => ({
      ...recipient,
      readAt: input.stream === "teamAnnouncement" && recipient.userId === actorUserId ? input.createdAt : null,
    }));
}

const archiveAction = { href: legacyArchivePath, label: "查看历史归档" } as const;

export function archivedNotificationContent(input: NotificationOrigin & { title?: string }) {
  if (!isLegacyNotification(input)) return null;
  return {
    title: input.title?.trim() || "历史目标与结算通知",
    body: "旧目标与结算体系已退役，无需处理。",
    targetHref: archiveAction.href,
    replyTargetType: null,
    replyTargetId: null,
    metadata: {},
  };
}

export function notificationActionFor(input: NotificationActionInput): NotificationAction {
  if (isLegacyNotification(input)) return archiveAction;
  const href = input.targetHref.trim();
  if (!href) return null;
  const storedActionLabel = input.metadata?.notificationActionLabel?.trim();
  if (storedActionLabel) return { href, label: storedActionLabel };
  const providerAction = notificationPresentationActionFor(input);
  if (providerAction !== undefined) return providerAction;

  switch (input.kind) {
    case "registration.requested":
      return { href, label: "审核注册" };
    case "comment.reply.created":
    case "comment.thread.status.changed":
    case "comment.mention.created":
      return { href, label: "打开评论" };
    case "chat.reaction.created":
      return { href, label: "打开消息" };
    case "data.sync.conflict":
      return { href, label: "打开通知中心" };
    case "worklog.submitted":
      return { href, label: "打开工作日志" };
    case "worklog.reminder":
      return { href, label: "去补工作日志" };
  }

  return null;
}

function notificationMarkdown(input: NotificationContentInput, action: NotificationAction) {
  const title = input.title.trim();
  const body = input.body.trim();
  const content = body ? `**${title}**\n\n${body}` : `**${title}**`;
  return action ? `${content}\n\n[${action.label}](${action.href})` : content;
}

export function formatNotificationChatBody(input: NotificationActionInput) {
  return notificationMarkdown(archivedNotificationContent(input) ?? input, notificationActionFor(input));
}

// Old projections contain their original action, reply target and embedded reference.
export function archivedChatNotification(system: ChatMessageSystemMetadata) {
  const archive = archivedNotificationContent(system);
  if (!archive) return null;
  return {
    system: {
      actorName: system.actorName,
      actorUserId: system.actorUserId,
      kind: system.kind,
      notificationEventId: system.notificationEventId,
      recipientUserId: system.recipientUserId,
      stream: system.stream,
      targetHref: archive.targetHref,
      title: archive.title,
    } satisfies ChatMessageSystemMetadata,
    body: notificationMarkdown(archive, archiveAction),
  };
}

export function buildNotificationSystemMetadata(
  input: NotificationMetadataInput,
  eventId: string,
  recipientUserId?: string | null,
): ChatMessageSystemMetadata {
  const systemReference = cleanSystemReference(input.systemReference) ?? notificationSystemReferenceFromMetadata(input.metadata);
  return {
    actorName: input.actorName.trim(),
    actorUserId: input.actorUserId?.trim() || null,
    kind: input.kind,
    metadata: input.metadata ?? {},
    notificationAttentionLevel: input.attentionLevel ?? "normal",
    notificationDeliveryClass: input.deliveryClass ?? "ordinary",
    notificationEventId: eventId,
    notificationRecipientReasons: [...(input.recipientReasons ?? [])],
    reference: systemReference?.reference ?? null,
    referenceNamespace: systemReference?.namespace ?? null,
    recipientUserId: recipientUserId ?? null,
    replyTargetId: input.replyTargetId ?? null,
    replyTargetType: input.replyTargetType ?? null,
    stream: input.stream,
    targetHref: input.targetHref,
    targetId: input.targetId,
    targetTitle: input.metadata?.targetTitle ?? input.title,
    targetType: input.targetType,
    title: input.title.trim(),
  };
}

export function notificationChatDeliveryId(eventId: string, recipientUserId?: string | null, destinationId?: string | null) {
  const destinationKey = destinationId?.trim();
  const recipientKey = destinationKey ? `destination:${destinationKey}` : recipientUserId?.trim() || "team";
  const identity = `${eventId}|${recipientKey}|chat`;
  return `ndel-${createHash("md5").update(identity).digest("hex")}`;
}
