import { isLegacyNotification } from "@orf/contracts/types/orf";
import type { PermissionKey } from "@orf/contracts/config/permissions";
import { CLIENT_CHAT_MESSAGE_ID_PATTERN, type ChatMessageSendRequest } from "@orf/contracts/domain/chatMessageSend";
import { chatMessageTargetPath } from "@orf/contracts/domain/chatNavigation";
import { chatNotificationPreviewText } from "@orf/contracts/domain/chatNotificationPresentation";
import { CHAT_POLL_INPUT_CONTRACT } from "@orf/contracts/domain/chatPollContract";
import type {
  ChatChannel,
  ChatChannelType,
  ChatMessage,
  ChatMessageContext,
  ChatMessagePageCursor,
  ChatMessageSource,
  ChatMessageSystemMetadata,
  ChatPollSelectionMode,
  ChatPollVisibility,
  ChatThread,
  ChatThreadSummary,
} from "@orf/contracts/types/orf";
import { publishChatChannelRealtime } from "../../chat/chatChannelRealtime";
import { publishChatMessageCreatedRealtime, publishChatMessageMutationRealtime } from "../../chat/chatMessageRealtime";
import { normalizeChatPollDraft } from "../../chat/chatPollModel";
import { insertChatPollRows } from "../../chat/chatPollRepository";
import {
  ChatPushDeliveryAttemptError,
  normalizeChatPushDeliveryResult,
  type ChatPushDeliveryResult,
} from "../../chat/chatPushDeliveryModel";
import { enqueueChatPushDeliveries, type ChatPushDeliveryClaim } from "../../chat/chatPushDeliveryOutbox";
import { wakeChatPushDeliveryWorker } from "../../chat/chatPushDeliveryWorker";
import { chatUnreadMessageFactsSql } from "../../chat/chatUnreadSql";
import { pool } from "../../db/client";
import { withPgTransaction } from "../../db/unitOfWork";
import {
  e2eNotificationActorNameSqlPattern,
  normalizedE2eNotificationViewerEmails,
} from "../notifications/isolationPolicy";
import { chatPushChannelId, sendPushToUsers } from "../../push/pushService";
import { publishRealtimeChatEvent } from "../../realtime/realtimeEventBus";
import {
  CHAT_BROADCAST_MENTION_SQL_PATTERN,
  type ChatActor,
  type MessageRow,
  type Outcome,
  chatThreadReadThroughAt,
  iso,
  makeId,
  normalizeTeamRole,
  nowIso,
  ok,
  resolveThreadMentionRecipientIds,
  storageTeamId,
} from "../../repositories/chatRepositoryModel";
import { getRolePermissionKeysForScope } from "../../repositories/permissionRepository";
import { runtimeScope } from "../../repositories/runtimeScope";
import {
  buildChannels,
  buildMessages,
  canManageChannel,
  createChatMessageAcknowledgementRequestRows,
  followMentionedThreadRecipients,
  getChannelRecipientIds,
  getMessageById,
  getRawMessage,
  getSentMessageById,
  getVisibleChannel,
  hasReadableChannel,
  pgUtcOrderKeySql,
  preparePublicChannels,
  readVisibleChannel,
  visibleChatMessageSql,
} from "./shared";

type ChatSendInput = ChatMessageSendRequest & {
  createdAt?: string;
  poll?: {
    options: string[];
    selectionMode: ChatPollSelectionMode;
    visibility: ChatPollVisibility;
  };
  source?: ChatMessageSource;
  systemMetadata?: ChatMessageSystemMetadata;
};

type ChatSendResult = { channel: ChatChannel; message: ChatMessage };

async function chatActorForMember(teamId: string, userId: string): Promise<ChatActor | null> {
  const scope = runtimeScope(teamId);
  const { rows } = await pool.query<{ id: string; name: string; role: string }>(
    `
      SELECT u.id, u.name, tm.role
      FROM team_members tm
      INNER JOIN users u ON u.id = tm.user_id
      WHERE tm.team_id = $1
        AND tm.user_id = $2
        AND COALESCE(u.status, 'active') = 'active'
      LIMIT 1
    `,
    [teamId, userId],
  );
  const row = rows[0];
  if (!row) return null;

  const role = normalizeTeamRole(row.role);
  const permissions = role === "admin" ? [] : await getRolePermissionKeysForScope(scope, role);
  const has = (key: PermissionKey) => role === "admin" || permissions.includes(key);
  if (!has("chat.read")) return null;

  return {
    id: row.id,
    name: row.name,
    role,
    scope,
    canRead: true,
    canWrite: has("chat.write"),
    canCreatePrivateChannel: has("chat.channel.create"),
    canCreatePublicChannel: has("chat.channel.manage"),
    canManageAnyChannel: has("chat.channel.manage"),
    canManageAnyMembers: has("chat.member.manage"),
  };
}

function chatPushRecipientIds(input: { actorUserId: string; channel: ChatChannel; recipientUserIds: string[] }) {
  const activeRecipients = new Set(input.recipientUserIds.filter((id) => id !== input.actorUserId));
  return input.channel.members
    .filter((member) => activeRecipients.has(member.userId) && !member.muted)
    .map((member) => member.userId);
}

async function sendChatMessagePush(input: {
  authorName: string;
  authorUserId: string;
  channel: ChatChannel;
  message: ChatMessage;
  recipientUserIds: string[];
  rootMessageId?: string | null;
  teamId: string;
}) {
  const recipientUserIds = chatPushRecipientIds({
    actorUserId: input.authorUserId,
    channel: input.channel,
    recipientUserIds: input.recipientUserIds,
  }).filter((userId) => userId !== input.message.system?.actorUserId);
  if (recipientUserIds.length === 0) return null;

  const preview = chatNotificationPreviewText(input.message);
  const title = input.message.rootMessageId
    ? `回复：${input.channel.type === "direct" ? input.authorName : input.channel.displayName || "聊天"}`
    : input.channel.type === "direct"
      ? input.authorName
      : input.channel.displayName || "聊天";
  const body = input.channel.type === "direct" ? preview : `${input.authorName}: ${preview}`;
  const targetPath = chatMessageTargetPath({
    channelId: input.channel.id,
    messageId: input.message.id,
    threadRootMessageId: input.message.rootMessageId,
  });

  return sendPushToUsers({
    body,
    channelId: chatPushChannelId,
    collapseKey: `chat-${input.channel.id}`,
    data: {
      channelId: input.channel.id,
      messageId: input.message.id,
      rootMessageId: input.rootMessageId ?? "",
    },
    kind: "chat.message.created",
    recipientUserIds,
    tag: input.message.id,
    targetPath,
    teamId: input.teamId,
    title,
  });
}

const notApplicablePushDeliveryResult = (): ChatPushDeliveryResult => ({
  failureCount: 0,
  outcome: "not_applicable",
  successCount: 0,
  targetCount: 0,
});

const pushDisabledDeliveryResult = (): ChatPushDeliveryResult => ({
  failureCount: 0,
  outcome: "push_disabled",
  successCount: 0,
  targetCount: 0,
});

export async function deliverChatPushDelivery(claim: ChatPushDeliveryClaim): Promise<ChatPushDeliveryResult> {
  const recipientActor = await chatActorForMember(claim.teamId, claim.recipientUserId);
  if (!recipientActor) return notApplicablePushDeliveryResult();
  const [channel, message] = await Promise.all([
    getVisibleChannel(recipientActor, claim.channelId),
    getMessageById(recipientActor, claim.messageId),
  ]);
  if (!channel || !message || message.deletedAt) return notApplicablePushDeliveryResult();
  if (message.system && isLegacyNotification(message.system)) return notApplicablePushDeliveryResult();

  const membership = channel.members.find((member) => member.userId === claim.recipientUserId);
  if (!membership || membership.muted || claim.recipientUserId === message.authorUserId || claim.recipientUserId === message.system?.actorUserId) {
    return notApplicablePushDeliveryResult();
  }
  const delivery = await sendChatMessagePush({
    authorName: message.authorName,
    authorUserId: message.authorUserId,
    channel,
    message,
    recipientUserIds: [claim.recipientUserId],
    rootMessageId: message.rootMessageId,
    teamId: claim.teamId,
  });
  if (!delivery || delivery.availability === "disabled") return pushDisabledDeliveryResult();
  if (delivery.availability === "no_devices") {
    return { failureCount: 0, outcome: "no_push_device", successCount: 0, targetCount: 0 };
  }
  const retryableFailureCount = Math.max(0, delivery.failureCount - delivery.invalidTokenCount);
  if (delivery.successCount === 0 && retryableFailureCount > 0) {
    throw new ChatPushDeliveryAttemptError(
      `Push provider rejected ${retryableFailureCount} retryable device delivery attempt(s).`,
      {
        failureCount: delivery.failureCount,
        successCount: delivery.successCount,
        targetCount: delivery.targetDeviceCount,
      },
    );
  }
  return normalizeChatPushDeliveryResult({
    failureCount: delivery.failureCount,
    outcome: delivery.successCount === 0
      ? "push_rejected"
      : delivery.failureCount > 0
        ? "push_partially_accepted"
        : "push_accepted",
    successCount: delivery.successCount,
    targetCount: delivery.targetDeviceCount,
  });
}

export function buildChatMessagePageCursor(
  hasOlder: boolean,
  oldestRow: Pick<MessageRow, "created_at" | "id" | "order_key"> | undefined,
): ChatMessagePageCursor | null {
  if (!hasOlder || !oldestRow) return null;
  const createdAt = oldestRow.order_key ?? iso(oldestRow.created_at);
  return createdAt ? { createdAt, messageId: oldestRow.id } : null;
}

export function buildChatMessageBeforePagination(
  input: {
    anchor?: { createdAt: string; id: string } | null;
    before?: string;
    beforeId?: string;
  },
  startParamIndex: number,
): { anchorFound?: boolean; clause: string; missingAnchorOnly?: boolean; params: unknown[] } {
  if (input.beforeId) {
    if (input.anchor) {
      return {
        anchorFound: true,
        clause: `AND (m.created_at, m.id) < ($${startParamIndex}::timestamptz, $${startParamIndex + 1})`,
        params: [input.anchor.createdAt, input.anchor.id],
      };
    }
    if (input.before) {
      return {
        anchorFound: false,
        clause: `AND (m.created_at, m.id) < ($${startParamIndex}::timestamptz, $${startParamIndex + 1})`,
        params: [input.before, input.beforeId],
      };
    }
    return {
      anchorFound: false,
      clause: "",
      missingAnchorOnly: true,
      params: [],
    };
  }
  if (input.before) {
    return {
      clause: `AND m.created_at < $${startParamIndex}::timestamptz`,
      params: [input.before],
    };
  }
  return { clause: "", params: [] };
}

async function resolveVisibleRootMessageAnchor(
  actor: ChatActor,
  input: { channelId: string; messageId: string },
): Promise<{ createdAt: string; id: string } | null> {
  const { rows } = await pool.query<{ created_at: Date | string; id: string; order_key: string }>(
    `
      SELECT m.id, m.created_at, ${pgUtcOrderKeySql("m.created_at")} AS order_key
      FROM chat_messages m
      WHERE m.id = $1
        AND m.team_id = $2
        AND m.channel_id = $3
        AND m.root_message_id IS NULL
        AND ${visibleChatMessageSql("m", "$4", "$5", "$6")}
      LIMIT 1
    `,
    [
      input.messageId,
      storageTeamId(actor),
      input.channelId,
      actor.id,
      e2eNotificationActorNameSqlPattern(),
      normalizedE2eNotificationViewerEmails(),
    ],
  );
  const row = rows[0];
  if (!row) return null;
  const createdAt = row.order_key ?? iso(row.created_at);
  return createdAt ? { createdAt, id: row.id } : null;
}

export async function listChatMessages(
  input: { before?: string; beforeId?: string; channelId: string; limit?: number },
  actor: ChatActor,
): Promise<Outcome<{
  anchorFound?: boolean;
  hasMore: boolean;
  messages: ChatMessage[];
  nextBefore: ChatMessagePageCursor | null;
}>> {
  if (!actor.canRead) return { status: "forbidden" };
  if (!(await hasReadableChannel(actor, input.channelId))) return { status: "notFound" };

  const limit = Math.max(1, Math.min(100, input.limit ?? 60));
  const anchor = input.beforeId
    ? await resolveVisibleRootMessageAnchor(actor, { channelId: input.channelId, messageId: input.beforeId })
    : undefined;
  const params: unknown[] = [
    storageTeamId(actor),
    input.channelId,
    limit + 1,
    actor.id,
    e2eNotificationActorNameSqlPattern(),
    normalizedE2eNotificationViewerEmails(),
  ];
  const beforePagination = buildChatMessageBeforePagination(
    { anchor, before: input.before, beforeId: input.beforeId },
    params.length + 1,
  );
  if (beforePagination.missingAnchorOnly) {
    return ok({
      anchorFound: false,
      hasMore: true,
      messages: [],
      nextBefore: null,
    });
  }
  params.push(...beforePagination.params);
  const { rows } = await pool.query<MessageRow>(
    `
      SELECT *
      FROM (
        SELECT m.id, m.channel_id, m.author_user_id, u.name AS author_name, u.avatar_object_key AS author_avatar_object_key,
               u.avatar_updated_at AS author_avatar_updated_at, m.body, m.root_message_id, m.parent_message_id,
               m.source, m.system_metadata, m.created_at, ${pgUtcOrderKeySql("m.created_at")} AS order_key,
               m.updated_at, m.edited_at, m.deleted_at, m.deleted_by
        FROM chat_messages m
        INNER JOIN users u ON u.id = m.author_user_id
        WHERE m.team_id = $1
          AND m.channel_id = $2
          AND m.root_message_id IS NULL
          AND ${visibleChatMessageSql("m", "$4", "$5", "$6")}
          ${beforePagination.clause}
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT $3
      ) ordered_messages
      ORDER BY created_at ASC, id ASC
    `,
    params,
  );
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(rows.length - limit) : rows;
  return ok({
    ...(beforePagination.anchorFound !== undefined ? { anchorFound: beforePagination.anchorFound } : {}),
    hasMore,
    messages: await buildMessages(pageRows, actor),
    nextBefore: buildChatMessagePageCursor(hasMore, pageRows[0]),
  });
}

export async function getChatMessageContext(
  input: { channelId: string; limit?: number; messageId: string },
  actor: ChatActor,
): Promise<Outcome<ChatMessageContext>> {
  if (!actor.canRead) return { status: "forbidden" };
  if (!(await hasReadableChannel(actor, input.channelId))) return { status: "notFound" };

  const target = await getRawMessage(actor, input.messageId);
  if (!target || target.channel_id !== input.channelId) return { status: "notFound" };
  const rootMessageId = target.root_message_id ?? target.id;
  const root = rootMessageId === target.id ? target : await getRawMessage(actor, rootMessageId);
  if (!root || root.channel_id !== input.channelId || root.root_message_id !== null) return { status: "notFound" };

  const limit = Math.max(3, Math.min(100, input.limit ?? 60));
  const radius = Math.max(1, Math.floor((limit - 1) / 2));
  // Read one extra neighbour on each side to derive pagination without ranking the entire channel.
  const contextMessageSql = `
    SELECT m.id, m.channel_id, m.author_user_id, u.name AS author_name, u.avatar_object_key AS author_avatar_object_key,
           u.avatar_updated_at AS author_avatar_updated_at, m.body, m.root_message_id, m.parent_message_id,
           m.source, m.system_metadata, m.created_at, ${pgUtcOrderKeySql("m.created_at")} AS order_key,
           m.updated_at, m.edited_at, m.deleted_at, m.deleted_by
    FROM chat_messages m
    INNER JOIN users u ON u.id = m.author_user_id
    WHERE m.team_id = $1
      AND m.channel_id = $2
      AND m.root_message_id IS NULL
      AND ${visibleChatMessageSql("m", "$5", "$6", "$7")}
  `;
  type ContextMessageRow = MessageRow & { context_side: "before" | "target" | "after" };
  const { rows } = await pool.query<ContextMessageRow>(
    `
      WITH target_root AS (
        SELECT id, created_at FROM chat_messages WHERE id = $3 AND team_id = $1 AND channel_id = $2
      ), before_roots AS (
        ${contextMessageSql}
          AND (m.created_at, m.id) < (SELECT created_at, id FROM target_root)
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT $4
      ), after_roots AS (
        ${contextMessageSql}
          AND (m.created_at, m.id) > (SELECT created_at, id FROM target_root)
        ORDER BY m.created_at ASC, m.id ASC
        LIMIT $4
      )
      SELECT * FROM (
        SELECT before_roots.*, 'before' AS context_side FROM before_roots
        UNION ALL
        SELECT target_message.*, 'target' AS context_side FROM (${contextMessageSql} AND m.id = $3) target_message
        UNION ALL
        SELECT after_roots.*, 'after' AS context_side FROM after_roots
      ) context_messages
      ORDER BY created_at ASC, id ASC
    `,
    [
      storageTeamId(actor),
      input.channelId,
      rootMessageId,
      radius + 1,
      actor.id,
      e2eNotificationActorNameSqlPattern(),
      normalizedE2eNotificationViewerEmails(),
    ],
  );
  const targetRow = rows.find((row) => row.context_side === "target");
  if (!targetRow) return { status: "notFound" };
  const beforeRows = rows.filter((row) => row.context_side === "before");
  const afterRows = rows.filter((row) => row.context_side === "after");
  const hasOlderMessages = beforeRows.length > radius;
  const contextRows = [...beforeRows.slice(-radius), targetRow, ...afterRows.slice(0, radius)];
  return ok({
    hasNewerMessages: afterRows.length > radius,
    hasOlderMessages,
    messages: await buildMessages(contextRows, actor),
    nextBefore: buildChatMessagePageCursor(hasOlderMessages, contextRows[0]),
    targetMessageId: rootMessageId,
  });
}

export async function getChatMessage(
  input: { channelId: string; messageId: string },
  actor: ChatActor,
): Promise<Outcome<{ message: ChatMessage }>> {
  if (!actor.canRead) return { status: "forbidden" };
  if (!(await hasReadableChannel(actor, input.channelId))) return { status: "notFound" };
  const message = await getMessageById(actor, input.messageId);
  if (!message || message.channelId !== input.channelId) return { status: "notFound" };
  return ok({ message });
}

// Both the current audience of the message and current channel membership apply.
async function readableIssueSource(actor: ChatActor, messageId: string, channelId?: string) {
  if (!actor.canRead) return null;
  const message = await getRawMessage(actor, messageId);
  if (!message || message.deleted_at || (channelId && channelId !== message.channel_id)) return null;
  if (!await hasReadableChannel(actor, message.channel_id)) return null;
  return message;
}

export async function getChatIssueDraft(messageId: string, requester: ChatActor) {
  const actor = await chatActorForMember(storageTeamId(requester), requester.id);
  if (!actor) return { status: "forbidden" as const };
  const source = await readableIssueSource(actor, messageId);
  if (!source) return { status: "notFound" as const };
  const [message] = await buildMessages([source], actor);
  if (!message || message.deletedAt) return { status: "notFound" as const };
  return {
    status: "ok" as const,
    sourceRef: { kind: "chat_message" as const, messageId, channelId: message.channelId },
    source: { authorName: message.authorName, createdAt: message.createdAt, rootMessageId: message.rootMessageId },
    visibility: "team" as const,
    visibilityNotice: "问题对全团队可见。请确认后再复制聊天正文或附件。",
    draft: {
      description: message.body,
      attachments: message.attachments.map(({ id, fileName, fileSize, mimeType }) => ({ id, fileName, fileSize, mimeType })),
    },
  };
}

export async function resolveChatIssueSource(
  teamId: string, userId: string, source: { channelId: string; messageId: string },
) {
  const actor = await chatActorForMember(teamId, userId);
  if (!actor) return null;
  const message = await readableIssueSource(actor, source.messageId, source.channelId);
  return message ? { actor, rootMessageId: message.root_message_id } : null;
}

export async function getChatThread(
  rootMessageId: string,
  actor: ChatActor,
): Promise<Outcome<{ channel: ChatChannel; thread: ChatThread }>> {
  if (!actor.canRead) return { status: "forbidden" };
  const root = await getRawMessage(actor, rootMessageId);
  if (!root || root.root_message_id !== null) return { status: "notFound" };
  const channel = await getVisibleChannel(actor, root.channel_id);
  if (!channel) return { status: "notFound" };

  const { rows } = await pool.query<MessageRow>(
    `
      SELECT m.id, m.channel_id, m.author_user_id, u.name AS author_name, u.avatar_object_key AS author_avatar_object_key,
             u.avatar_updated_at AS author_avatar_updated_at, m.body, m.root_message_id, m.parent_message_id,
             m.source, m.system_metadata, m.created_at, ${pgUtcOrderKeySql("m.created_at")} AS order_key,
             m.updated_at, m.edited_at, m.deleted_at, m.deleted_by
      FROM chat_messages m
      INNER JOIN users u ON u.id = m.author_user_id
      WHERE m.team_id = $1
        AND m.channel_id = $2
        AND (m.id = $3 OR m.root_message_id = $3)
        AND ${visibleChatMessageSql("m", "$4", "$5", "$6")}
      ORDER BY m.created_at ASC, m.id ASC
    `,
    [
      storageTeamId(actor),
      root.channel_id,
      rootMessageId,
      actor.id,
      e2eNotificationActorNameSqlPattern(),
      normalizedE2eNotificationViewerEmails(),
    ],
  );
  const messages = await buildMessages(rows, actor);
  const rootMessage = messages.find((message) => message.id === rootMessageId);
  if (!rootMessage) return { status: "notFound" };

  const now = nowIso();
  const readThroughAt = chatThreadReadThroughAt(messages) ?? rootMessage.createdAt;
  const { rows: followRows } = await pool.query<{ following: boolean; read_state_changed: boolean }>(
    `
      WITH advanced_follow AS (
        INSERT INTO chat_thread_follows (root_message_id, user_id, following, last_viewed_at, updated_at)
        VALUES ($1, $2, true, $3, $4)
        ON CONFLICT (root_message_id, user_id)
        DO UPDATE SET
          last_viewed_at = EXCLUDED.last_viewed_at,
          updated_at = EXCLUDED.updated_at
        WHERE chat_thread_follows.last_viewed_at IS NULL
          OR chat_thread_follows.last_viewed_at < EXCLUDED.last_viewed_at
        RETURNING following, true AS read_state_changed
      )
      SELECT following, read_state_changed
      FROM advanced_follow
      UNION ALL
      SELECT existing.following, false AS read_state_changed
      FROM chat_thread_follows existing
      WHERE existing.root_message_id = $1
        AND existing.user_id = $2
        AND NOT EXISTS (SELECT 1 FROM advanced_follow)
      LIMIT 1
    `,
    [rootMessageId, actor.id, readThroughAt, now],
  );
  const updatedChannel = await getVisibleChannel(actor, root.channel_id);
  if (!updatedChannel) return { status: "notFound" };
  if (followRows[0]?.read_state_changed) {
    publishChatChannelRealtime({
      teamId: storageTeamId(actor),
      recipientUserIds: [actor.id],
      eventType: "read.changed",
      channelId: updatedChannel.id,
      actorUserId: actor.id,
    });
  }
  return ok({
    channel: updatedChannel,
    thread: {
      rootMessage,
      replies: messages.filter((message) => message.rootMessageId === rootMessageId),
      following: followRows[0]?.following ?? true,
    },
  });
}

export async function listChatThreads(actor: ChatActor): Promise<Outcome<{ threads: ChatThreadSummary[] }>> {
  if (!actor.canRead) return { status: "forbidden" };
  const teamId = storageTeamId(actor);
  await preparePublicChannels(teamId);

  type ThreadSummaryRow = MessageRow & {
    channel_archived_at: Date | string | null;
    channel_created_at: Date | string;
    channel_created_by: string | null;
    channel_display_name: string;
    channel_header: string;
    channel_integration_provider: ChatChannel["integrationProvider"];
    channel_name: string | null;
    channel_project_id: string | null;
    channel_project_name: string | null;
    channel_purpose: string;
    channel_system_kind: ChatChannel["systemKind"];
    channel_system_recipient_user_id: string | null;
    channel_type: ChatChannelType;
    channel_updated_at: Date | string;
    following: boolean;
    thread_last_viewed_at: Date | string | null;
    thread_unread_count: number;
  };
  const { rows } = await pool.query<ThreadSummaryRow>(
    `
      WITH effective_follows AS (
        SELECT f.root_message_id, f.user_id, f.following, f.last_viewed_at
        FROM chat_thread_follows f
        WHERE f.user_id = $2

        UNION ALL

        SELECT DISTINCT mention.root_message_id, $2::uuid, true, null::timestamptz
        FROM chat_messages mention
        INNER JOIN chat_messages mentioned_root ON mentioned_root.id = mention.root_message_id
          AND mentioned_root.team_id = mention.team_id
          AND mentioned_root.channel_id = mention.channel_id
          AND mentioned_root.root_message_id IS NULL
          AND mentioned_root.deleted_at IS NULL
        INNER JOIN chat_channels mentioned_channel ON mentioned_channel.id = mention.channel_id
          AND mentioned_channel.team_id = $1
          AND mentioned_channel.archived_at IS NULL
        INNER JOIN chat_channel_members mentioned_membership
          ON mentioned_membership.channel_id = mentioned_channel.id AND mentioned_membership.user_id = $2
        LEFT JOIN chat_thread_follows existing_follow
          ON existing_follow.root_message_id = mention.root_message_id AND existing_follow.user_id = $2
        WHERE mention.team_id = $1
          AND mention.root_message_id IS NOT NULL
          AND mention.author_user_id <> $2
          AND mention.deleted_at IS NULL
          AND existing_follow.root_message_id IS NULL
          AND (mention.body LIKE $3 OR mention.body ~* $4)
          AND ${visibleChatMessageSql("mention", "$2", "$5", "$6")}
          AND ${visibleChatMessageSql("mentioned_root", "$2", "$5", "$6")}
      ),
      unread_channels AS (
        SELECT c.id, c.type, c.system_kind
        FROM chat_channels c
        INNER JOIN chat_channel_members cm ON cm.channel_id = c.id AND cm.user_id = $2
        WHERE c.team_id = $1 AND c.archived_at IS NULL
      ),
      unread_message_facts AS (
        ${chatUnreadMessageFactsSql({
          actorNamePatternParam: "$5",
          broadcastMentionParam: "$4",
          channelRelation: "unread_channels",
          currentUserMentionParam: "$3",
          userIdParam: "$2",
          viewerEmailsParam: "$6",
        })}
      ),
      unread_threads AS (
        SELECT root_message_id, count(*)::int AS count
        FROM unread_message_facts
        WHERE NOT is_main
        GROUP BY root_message_id
      )
      SELECT root.id, root.channel_id, root.author_user_id, u.name AS author_name,
             u.avatar_object_key AS author_avatar_object_key, u.avatar_updated_at AS author_avatar_updated_at,
             root.body, root.root_message_id, root.parent_message_id,
             root.source, root.system_metadata, root.created_at, ${pgUtcOrderKeySql("root.created_at")} AS order_key,
             root.updated_at, root.edited_at, root.deleted_at, root.deleted_by,
             c.type AS channel_type, c.name AS channel_name, c.integration_provider AS channel_integration_provider, c.system_kind AS channel_system_kind,
             c.system_recipient_user_id AS channel_system_recipient_user_id, c.display_name AS channel_display_name,
             c.project_id AS channel_project_id, p.name AS channel_project_name, c.purpose AS channel_purpose, c.header AS channel_header, c.created_by AS channel_created_by,
             c.created_at AS channel_created_at, c.updated_at AS channel_updated_at, c.archived_at AS channel_archived_at,
             f.following, f.last_viewed_at AS thread_last_viewed_at,
             COALESCE(unread.count, 0)::int AS thread_unread_count
      FROM effective_follows f
      INNER JOIN chat_messages root ON root.id = f.root_message_id
        AND root.team_id = $1
        AND root.root_message_id IS NULL
        AND root.deleted_at IS NULL
      INNER JOIN chat_channels c ON c.id = root.channel_id
        AND c.team_id = $1
        AND c.archived_at IS NULL
      LEFT JOIN projects p ON p.id = c.project_id AND p.team_id = c.team_id
      INNER JOIN chat_channel_members cm ON cm.channel_id = c.id AND cm.user_id = $2
      INNER JOIN users u ON u.id = root.author_user_id
      LEFT JOIN unread_threads unread ON unread.root_message_id = root.id
      LEFT JOIN LATERAL (
        SELECT max(created_at) AS last_reply_at
        FROM chat_messages reply
        WHERE reply.team_id = $1
          AND reply.root_message_id = root.id
          AND reply.deleted_at IS NULL
          AND ${visibleChatMessageSql("reply", "$2", "$5", "$6")}
      ) latest_reply ON true
      WHERE f.user_id = $2
        AND f.following = true
        AND ${visibleChatMessageSql("root", "$2", "$5", "$6")}
        AND EXISTS (
          SELECT 1
          FROM chat_messages reply
          WHERE reply.team_id = $1
            AND reply.root_message_id = root.id
            AND reply.deleted_at IS NULL
            AND ${visibleChatMessageSql("reply", "$2", "$5", "$6")}
        )
      ORDER BY COALESCE(unread.count, 0) > 0 DESC,
               COALESCE(latest_reply.last_reply_at, root.created_at) DESC,
               root.id DESC
      LIMIT 100
    `,
    [
      teamId,
      actor.id,
      `%orf-user:${actor.id}%`,
      CHAT_BROADCAST_MENTION_SQL_PATTERN,
      e2eNotificationActorNameSqlPattern(),
      normalizedE2eNotificationViewerEmails(),
    ],
  );

  const messageRows = rows.map((row) => ({
    id: row.id,
    channel_id: row.channel_id,
    author_user_id: row.author_user_id,
    author_name: row.author_name,
    author_avatar_object_key: row.author_avatar_object_key,
    author_avatar_updated_at: row.author_avatar_updated_at,
    body: row.body,
    root_message_id: row.root_message_id,
    parent_message_id: row.parent_message_id,
    source: row.source,
    system_metadata: row.system_metadata,
    created_at: row.created_at,
    order_key: row.order_key,
    updated_at: row.updated_at,
    edited_at: row.edited_at,
    deleted_at: row.deleted_at,
    deleted_by: row.deleted_by,
  }));
  const channelRows = rows.map((row) => ({
    id: row.channel_id,
    type: row.channel_type,
    name: row.channel_name,
    integration_provider: row.channel_integration_provider ?? null,
    project_id: row.channel_project_id,
    project_name: row.channel_project_name,
    system_kind: row.channel_system_kind ?? null,
    system_recipient_user_id: row.channel_system_recipient_user_id,
    display_name: row.channel_display_name,
    purpose: row.channel_purpose,
    header: row.channel_header,
    created_by: row.channel_created_by,
    archived_by: null,
    created_at: row.channel_created_at,
    updated_at: row.channel_updated_at,
    archived_at: row.channel_archived_at,
  }));
  const [messages, channels] = await Promise.all([
    buildMessages(messageRows, actor),
    buildChannels(channelRows, actor),
  ]);
  const messagesById = new Map(messages.map((message) => [message.id, message]));
  const channelsById = new Map(channels.map((channel) => [channel.id, channel]));

  return ok({
    threads: rows.flatMap((row) => {
      const rootMessage = messagesById.get(row.id);
      const channel = channelsById.get(row.channel_id);
      return rootMessage && channel ? [{
        channel,
        following: row.following,
        lastViewedAt: iso(row.thread_last_viewed_at),
        rootMessage,
        unreadCount: Number(row.thread_unread_count),
      }] : [];
    }),
  });
}

export async function sendChatMessage(
  input: ChatSendInput,
  actor: ChatActor,
): Promise<Outcome<ChatSendResult>> {
  if (!actor.canRead || !actor.canWrite) return { status: "forbidden" };
  if (input.messageId && !CLIENT_CHAT_MESSAGE_ID_PATTERN.test(input.messageId)) return { status: "invalid" };
  const body = input.body.trim();
  const attachmentIds = Array.from(new Set((input.attachmentIds ?? []).filter(Boolean)));
  if (!body && attachmentIds.length === 0) return { status: "invalid" };
  const poll = input.poll ? normalizeChatPollDraft(input.poll) : null;
  if (input.poll && !poll) return { status: "invalid" };
  if (poll && (
    body.length > CHAT_POLL_INPUT_CONTRACT.maximumQuestionLength ||
    attachmentIds.length > 0 ||
    input.requireAcknowledgement ||
    input.rootMessageId ||
    input.parentMessageId ||
    (input.source && input.source !== "user")
  )) return { status: "invalid" };
  const channel = await getVisibleChannel(actor, input.channelId);
  if (!channel) return { status: "notFound" };
  if (channel.archivedAt) return { status: "forbidden" };
  const source = input.source ?? "user";
  if (channel.systemKind && source !== "system") return { status: "forbidden" };
  const systemMetadata = source === "system" ? input.systemMetadata ?? {} : {};
  const isSystemNotificationProjection = source === "system" && Boolean(systemMetadata.notificationEventId);
  const requireAcknowledgement = Boolean(input.requireAcknowledgement);

  const teamId = storageTeamId(actor);
  let rootMessageId = input.rootMessageId?.trim() || null;
  let parentMessageId = input.parentMessageId?.trim() || null;
  if (requireAcknowledgement && (rootMessageId || source !== "user")) return { status: "invalid" };
  if (rootMessageId) {
    const root = await getRawMessage(actor, rootMessageId);
    if (!root || root.channel_id !== input.channelId || root.root_message_id !== null || root.deleted_at) return { status: "notFound" };
    if (parentMessageId) {
      const parent = await getRawMessage(actor, parentMessageId);
      if (!parent || parent.channel_id !== input.channelId || (parent.id !== rootMessageId && parent.root_message_id !== rootMessageId)) {
        parentMessageId = rootMessageId;
      }
    } else {
      parentMessageId = rootMessageId;
    }
  } else {
    parentMessageId = null;
  }

  const threadMentionRecipientIds = rootMessageId
    ? resolveThreadMentionRecipientIds({
        authorUserId: actor.id,
        body,
        channelMemberUserIds: channel.members.map((member) => member.userId),
      })
    : [];

  const messageId = input.messageId ?? makeId("chat-message");
  const now = input.createdAt ?? nowIso();
  const txResult = await withPgTransaction<
    | { earlyOutcome: Outcome<ChatSendResult> }
    | { created: boolean; earlyOutcome: null; response: ChatSendResult }
  >(async (client, controls) => {
    const insertion = await client.query<{ id: string }>(
      `
        INSERT INTO chat_messages (
          id, team_id, channel_id, author_user_id, source, system_metadata, body,
          root_message_id, parent_message_id, created_at, updated_at
        )
        VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $10)
        ON CONFLICT (id) DO NOTHING
        RETURNING id
      `,
      [messageId, teamId, input.channelId, actor.id, source, JSON.stringify(systemMetadata), body, rootMessageId, parentMessageId, now],
    );
    const created = insertion.rows.length > 0;
    if (!created) {
      const existing = await getRawMessage(actor, messageId, client);
      if (!existing || existing.author_user_id !== actor.id || existing.channel_id !== input.channelId || existing.source !== source) {
        controls.rollback();
        return { earlyOutcome: { status: "conflict" } };
      }
    } else {
      if (attachmentIds.length > 0) {
        const { rows } = await client.query<{ id: string }>(
          `
            SELECT id
            FROM chat_attachments
            WHERE id = ANY($1::text[])
              AND team_id = $2
              AND channel_id = $3
              AND created_by = $4
              AND message_id IS NULL
              AND expires_at > $5
            FOR UPDATE
          `,
          [attachmentIds, teamId, input.channelId, actor.id, now],
        );
        if (rows.length !== attachmentIds.length) {
          controls.rollback();
          return { earlyOutcome: { status: "invalid" } };
        }
      }
      if (poll) {
        await insertChatPollRows(client, { createdAt: now, draft: poll, messageId });
      }
      if (attachmentIds.length > 0) {
        await client.query(
          `
            UPDATE chat_attachments
            SET message_id = $1, attached_at = $4
            WHERE id = ANY($2::text[])
              AND created_by = $3
          `,
          [messageId, attachmentIds, actor.id, now],
        );
      }
      await client.query(
        `
          INSERT INTO chat_thread_follows (root_message_id, user_id, following, last_viewed_at, updated_at)
          VALUES ($1, $2, true, $3, $3)
          ON CONFLICT (root_message_id, user_id)
          DO UPDATE SET following = true, updated_at = EXCLUDED.updated_at
        `,
        [rootMessageId ?? messageId, actor.id, now],
      );
      await followMentionedThreadRecipients(client, {
        channelId: input.channelId,
        mentionedUserIds: threadMentionRecipientIds,
        rootMessageId,
        updatedAt: now,
      });
      if (requireAcknowledgement) {
        await createChatMessageAcknowledgementRequestRows(client, {
          channelId: input.channelId,
          messageId,
          requestedAt: now,
          requestedByUserId: actor.id,
          teamId,
        });
      }
      if (!isSystemNotificationProjection) {
        await enqueueChatPushDeliveries(client, {
          authorUserId: actor.id,
          channelId: input.channelId,
          createdAt: now,
          messageId,
          systemActorUserId: systemMetadata.actorUserId,
          teamId,
        });
      }
    }

    const message = await getSentMessageById(actor, { channelId: input.channelId, messageId }, client);
    const updatedChannel = await readVisibleChannel(actor, input.channelId, client);
    if (!message || !updatedChannel) {
      controls.rollback();
      return { earlyOutcome: { status: "notFound" } };
    }
    return {
      created,
      earlyOutcome: null,
      response: { channel: updatedChannel, message },
    };
  });
  if (txResult.earlyOutcome) return txResult.earlyOutcome;

  if (txResult.created) {
    // Online wakeups are best effort. The committed message and push outbox
    // own delivery; a response replay must not broadcast or enqueue twice.
    void publishChatMessageCreatedRealtime({ ...txResult.response, teamId }).catch((error) => {
      console.error("[chat] Failed to publish message.created realtime event", error);
    });
    wakeChatPushDeliveryWorker();
  }
  return ok(txResult.response);
}

export async function updateChatMessage(
  input: { body: string; channelId: string; messageId: string },
  actor: ChatActor,
): Promise<Outcome<{ channel: ChatChannel; message: ChatMessage }>> {
  if (!actor.canRead || !actor.canWrite) return { status: "forbidden" };
  const body = input.body.trim();
  if (!body) return { status: "invalid" };
  const channel = await getVisibleChannel(actor, input.channelId);
  if (!channel) return { status: "notFound" };
  const message = await getRawMessage(actor, input.messageId);
  if (!message || message.channel_id !== input.channelId || message.deleted_at) return { status: "notFound" };
  if (message.source === "system") return { status: "forbidden" };
  if (message.author_user_id !== actor.id) return { status: "forbidden" };

  const teamId = storageTeamId(actor);
  const now = nowIso();
  const threadMentionRecipientIds = message.root_message_id
    ? resolveThreadMentionRecipientIds({
        authorUserId: actor.id,
        body,
        channelMemberUserIds: channel.members.map((member) => member.userId),
      })
    : [];
  const edited = await withPgTransaction(async (client, controls) => {
    const result = await client.query<{ id: string }>(
      `
        UPDATE chat_messages
        SET body = $3, updated_at = $4, edited_at = $4
        WHERE id = $1
          AND channel_id = $2
          AND team_id = $5
          AND deleted_at IS NULL
        RETURNING id
      `,
      [input.messageId, input.channelId, body, now, teamId],
    );
    if (result.rowCount !== 1) {
      controls.rollback();
      return false;
    }
    await followMentionedThreadRecipients(client, {
      channelId: input.channelId,
      mentionedUserIds: threadMentionRecipientIds,
      rootMessageId: message.root_message_id,
      updatedAt: now,
    });
    return true;
  });
  if (!edited) return { status: "notFound" };

  const updated = await getMessageById(actor, input.messageId);
  const updatedChannel = await getVisibleChannel(actor, input.channelId);
  if (!updated || !updatedChannel) return { status: "notFound" };
  const recipients = await getChannelRecipientIds(teamId, input.channelId);
  publishChatMessageMutationRealtime({
    eventType: "message.updated",
    teamId,
    channelId: input.channelId,
    actorUserId: actor.id,
    messageId: input.messageId,
    rootMessageId: updated.rootMessageId ?? null,
    recipientUserIds: recipients,
  });
  return ok({ channel: updatedChannel, message: updated });
}

export async function deleteChatMessage(
  input: { channelId: string; messageId: string },
  actor: ChatActor,
): Promise<Outcome<{ channel: ChatChannel; message: ChatMessage }>> {
  if (!actor.canRead) return { status: "forbidden" };
  const channel = await getVisibleChannel(actor, input.channelId);
  if (!channel) return { status: "notFound" };
  const message = await getRawMessage(actor, input.messageId);
  if (!message || message.channel_id !== input.channelId || message.deleted_at) return { status: "notFound" };
  if (message.source === "system") return { status: "forbidden" };
  const mayManage = await canManageChannel(actor, input.channelId);
  if (message.author_user_id !== actor.id && !mayManage) return { status: "forbidden" };

  const teamId = storageTeamId(actor);
  const deletion = await pool.query<{ id: string }>(
    `
      UPDATE chat_messages
      SET deleted_at = $3, deleted_by = $4, updated_at = $3
      WHERE id = $1
        AND channel_id = $2
        AND team_id = $5
        AND deleted_at IS NULL
      RETURNING id
    `,
    [input.messageId, input.channelId, nowIso(), actor.id, teamId],
  );
  if (deletion.rowCount !== 1) return { status: "notFound" };
  const updated = await getMessageById(actor, input.messageId);
  const updatedChannel = await getVisibleChannel(actor, input.channelId);
  if (!updated || !updatedChannel) return { status: "notFound" };
  const recipients = await getChannelRecipientIds(teamId, input.channelId);
  publishChatMessageMutationRealtime({
    eventType: "message.deleted",
    teamId,
    channelId: input.channelId,
    actorUserId: actor.id,
    messageId: input.messageId,
    rootMessageId: updated.rootMessageId ?? null,
    recipientUserIds: recipients,
  });
  return ok({ channel: updatedChannel, message: updated });
}

export async function publishChatTyping(channelId: string, actor: ChatActor): Promise<Outcome<{ ok: true }>> {
  if (!actor.canRead || !actor.canWrite) return { status: "forbidden" };
  const channel = await getVisibleChannel(actor, channelId);
  if (!channel) return { status: "notFound" };
  const recipients = (await getChannelRecipientIds(storageTeamId(actor), channelId)).filter((id) => id !== actor.id);
  publishRealtimeChatEvent(storageTeamId(actor), recipients, {
    eventType: "typing",
    channelId,
    actorUserId: actor.id,
    typing: {
      userId: actor.id,
      userName: actor.name,
      expiresAt: new Date(Date.now() + 4500).toISOString(),
    },
  });
  return ok({ ok: true });
}
