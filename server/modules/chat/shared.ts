import type { PoolClient } from "pg";
import type {
  ChatAttachment,
  ChatChannel,
  ChatChannelMember,
  ChatMessage,
  ChatMessageAcknowledgement,
  ChatReaction,
  ChatUser,
} from "@orf/contracts/types/orf";
import { archivedChatNotification } from "../notifications/eventModel";
import { loadChatPolls } from "../../chat/chatPollRepository";
import { chatUnreadMessageFactsSql, effectiveLastReadAtSql } from "../../chat/chatUnreadSql";
import { pool } from "../../db/client";
import { readQueryBatch, type DatabaseReadClient } from "../../db/queryBatch";
import {
  e2eNotificationActorNameSqlPattern,
  normalizedE2eNotificationViewerEmails,
  visibleSystemNotificationMessageSql,
} from "../notifications/isolationPolicy";
import { resolveRealtimeUserPresence } from "../../realtime/presenceRegistry";
import { avatarUrlForUser } from "../../users/avatar/avatarRepository";
import {
  CHAT_BROADCAST_MENTION_SQL_PATTERN,
  DEFAULT_PUBLIC_CHANNEL_DISPLAY_NAME,
  DEFAULT_PUBLIC_CHANNEL_NAME,
  type AttachmentRow,
  type ChannelMemberRow,
  type ChannelRow,
  type ChatActor,
  type MessageCollectionRow,
  type MessageRow,
  type ReactionRow,
  type UserRow,
  displayNameForChannel,
  iso,
  makeId,
  nowIso,
  previewText,
  storageTeamId,
  toChannelMember,
  toChatAttachment,
  toChatUser,
} from "../../repositories/chatRepositoryModel";

export type { ChatActor } from "../../repositories/chatRepositoryModel";

type AcknowledgementRecipientRow = {
  acknowledged: boolean;
  message_id: string;
  requested_at: Date | string;
  requested_by_user_id: string;
  user_id: string;
};

export function pgUtcOrderKeySql(columnSql: string) {
  return `to_char(${columnSql} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

export function visibleChatMessageSql(
  messageSql: string,
  recipientUserIdParam: string,
  actorNamePatternParam: string,
  viewerEmailsParam: string,
) {
  return visibleSystemNotificationMessageSql({
    actorNamePatternParam,
    messageSql,
    recipientUserIdParam,
    viewerEmailsParam,
  });
}

export async function ensureDefaultPublicChannel(teamId: string) {
  const now = nowIso();
  await pool.query(
    `
      INSERT INTO chat_channels (id, team_id, type, name, display_name, purpose, header, created_by, created_at, updated_at)
      VALUES ($1, $2, 'public', $3, $4, '默认全员沟通频道', '', null, $5, $5)
      ON CONFLICT (team_id, name) DO NOTHING
    `,
    [makeId("chat-channel"), teamId, DEFAULT_PUBLIC_CHANNEL_NAME, DEFAULT_PUBLIC_CHANNEL_DISPLAY_NAME, now],
  );
}

export async function ensureActivePublicChannelMemberships(teamId: string) {
  const now = nowIso();
  await pool.query(
    `
      INSERT INTO chat_channel_members (channel_id, user_id, role, favorite, muted, manually_unread, joined_at)
      SELECT c.id, u.id, 'member', false, false, false, $2
      FROM chat_channels c
      INNER JOIN team_members tm ON tm.team_id = c.team_id
      INNER JOIN users u ON u.id = tm.user_id AND COALESCE(u.status, 'active') = 'active'
      WHERE c.team_id = $1
        AND c.type = 'public'
        AND c.archived_at IS NULL
      ON CONFLICT (channel_id, user_id) DO NOTHING
    `,
    [teamId, now],
  );
}

export async function preparePublicChannels(teamId: string) {
  await ensureDefaultPublicChannel(teamId);
  await ensureActivePublicChannelMemberships(teamId);
}

export async function addChannelMembersInternal(input: {
  channelId: string;
  memberUserIds: string[];
  ownerUserId?: string;
  teamId: string;
}) {
  const uniqueMemberIds = Array.from(new Set(input.memberUserIds.filter(Boolean)));
  if (uniqueMemberIds.length === 0) return;
  const now = nowIso();
  await pool.query(
    `
      INSERT INTO chat_channel_members (channel_id, user_id, role, favorite, muted, manually_unread, joined_at)
      SELECT $1, u.id, CASE WHEN u.id = $4 THEN 'owner'::chat_member_role ELSE 'member'::chat_member_role END, false, false, false, $3
      FROM users u
      INNER JOIN team_members tm ON tm.user_id = u.id AND tm.team_id = $2
      WHERE u.id = ANY($5::uuid[])
        AND COALESCE(u.status, 'active') = 'active'
      ON CONFLICT (channel_id, user_id) DO NOTHING
    `,
    [input.channelId, input.teamId, now, input.ownerUserId ?? null, uniqueMemberIds],
  );
}

export async function listActiveTeamUsers(teamId: string) {
  const { rows } = await pool.query<UserRow>(
    `
      SELECT u.id, u.name, u.email, u.status, u.last_online_at, u.avatar_object_key, u.avatar_updated_at, tm.role
      FROM team_members tm
      INNER JOIN users u ON u.id = tm.user_id
      WHERE tm.team_id = $1
        AND COALESCE(u.status, 'active') = 'active'
      ORDER BY lower(u.name), u.name
    `,
    [teamId],
  );
  return rows.map((row) => toChatUser(row, resolveRealtimeUserPresence({
    lastOnlineAt: row.last_online_at,
    teamId,
    userId: row.id,
  })));
}

export async function loadDisplayableChannelRows(
  actor: ChatActor,
  input: { channelId?: string } = {},
  client: DatabaseReadClient = pool,
) {
  const teamId = storageTeamId(actor);
  const params: unknown[] = [
    teamId,
    actor.id,
    e2eNotificationActorNameSqlPattern(),
    normalizedE2eNotificationViewerEmails(),
  ];
  const channelFilter = input.channelId ? "AND c.id = $5" : "";
  if (input.channelId) params.push(input.channelId);
  const { rows } = await client.query<ChannelRow>(
    `
      WITH visible_channels AS (
        SELECT
          c.id,
          c.team_id,
          c.type,
          c.integration_provider,
          c.system_kind,
          c.name,
          c.system_recipient_user_id,
          c.project_id,
          p.name AS project_name,
          c.display_name,
          c.purpose,
          c.header,
          c.created_by,
          c.archived_by,
          c.created_at,
          c.updated_at,
          c.archived_at,
          m.favorite AS current_favorite,
          (
            SELECT count(*)::int
            FROM chat_channel_members cm
            WHERE cm.channel_id = c.id
          ) AS member_count,
          (
            SELECT count(*)::int
            FROM chat_messages msg
            WHERE msg.channel_id = c.id
              AND ${visibleChatMessageSql("msg", "$2", "$3", "$4")}
          ) AS message_count,
          (
            SELECT string_agg(cm.user_id::text, ',' ORDER BY cm.user_id::text)
            FROM chat_channel_members cm
            WHERE cm.channel_id = c.id
          ) AS member_key,
          (
            SELECT max(msg.created_at)
            FROM chat_messages msg
            WHERE msg.channel_id = c.id
              AND msg.deleted_at IS NULL
              AND ${visibleChatMessageSql("msg", "$2", "$3", "$4")}
          ) AS latest_message_at
        FROM chat_channels c
        INNER JOIN chat_channel_members m ON m.channel_id = c.id AND m.user_id = $2
        LEFT JOIN projects p ON p.id = c.project_id AND p.team_id = c.team_id
        WHERE c.team_id = $1
          AND c.archived_at IS NULL
          ${channelFilter}
      ),
      ranked_channels AS (
        SELECT
          *,
          row_number() OVER (
            PARTITION BY team_id, type, lower(display_name)
            ORDER BY (message_count > 0) DESC, updated_at DESC, id
          ) AS empty_duplicate_rank,
          row_number() OVER (
            PARTITION BY team_id, type, member_key
            ORDER BY (COALESCE(name, '') LIKE 'dm-%') DESC, message_count DESC, latest_message_at DESC NULLS LAST, updated_at DESC, id
          ) AS direct_duplicate_rank
        FROM visible_channels
      )
      SELECT id, team_id, type, name, integration_provider, system_kind, system_recipient_user_id, project_id, project_name, display_name, purpose, header, created_by, archived_by, created_at, updated_at, archived_at
      FROM ranked_channels
      WHERE NOT (type = 'direct' AND system_kind IS NULL AND member_count <> 2)
        AND NOT (type = 'direct' AND system_kind IS NULL AND direct_duplicate_rank > 1)
        AND NOT (type = 'public' AND message_count = 0 AND empty_duplicate_rank > 1)
      ORDER BY current_favorite DESC, type, updated_at DESC, lower(display_name)
    `,
    params,
  );
  return rows;
}

export async function listVisibleChannelRows(actor: ChatActor) {
  await preparePublicChannels(storageTeamId(actor));
  return loadDisplayableChannelRows(actor);
}

export async function loadMembers(channelIds: string[], client: DatabaseReadClient = pool) {
  if (channelIds.length === 0) return new Map<string, ChatChannelMember[]>();
  const { rows } = await client.query<ChannelMemberRow>(
    `
      SELECT m.channel_id, m.user_id, m.role, m.favorite, m.muted, m.manually_unread,
             m.last_viewed_at, ${effectiveLastReadAtSql("m", "read_anchor")} AS last_read_at,
             ${pgUtcOrderKeySql(effectiveLastReadAtSql("m", "read_anchor"))} AS last_read_order_key,
             m.last_read_message_id, m.joined_at
      FROM chat_channel_members m
      INNER JOIN chat_channels c ON c.id = m.channel_id
      LEFT JOIN chat_messages read_anchor
        ON read_anchor.id = m.last_read_message_id
       AND read_anchor.channel_id = m.channel_id
       AND read_anchor.root_message_id IS NULL
      LEFT JOIN team_members tm ON tm.team_id = c.team_id AND tm.user_id = m.user_id
      LEFT JOIN users u ON u.id = m.user_id
      WHERE m.channel_id = ANY($1::text[])
        AND (
          c.type <> 'public'
          OR (tm.user_id IS NOT NULL AND COALESCE(u.status, 'active') = 'active')
        )
      ORDER BY m.channel_id ASC, m.joined_at ASC, m.user_id ASC
    `,
    [channelIds],
  );
  const grouped = new Map<string, ChatChannelMember[]>();
  for (const row of rows) {
    const items = grouped.get(row.channel_id) ?? [];
    items.push(toChannelMember(row));
    grouped.set(row.channel_id, items);
  }
  return grouped;
}

export async function loadUsersByIds(teamId: string, userIds: string[], client: DatabaseReadClient = pool) {
  const uniqueIds = Array.from(new Set(userIds.filter(Boolean)));
  if (uniqueIds.length === 0) return new Map<string, ChatUser>();
  const { rows } = await client.query<UserRow>(
    `
      SELECT u.id, u.name, u.email, u.status, u.last_online_at, u.avatar_object_key, u.avatar_updated_at, COALESCE(tm.role, 'member') AS role
      FROM users u
      LEFT JOIN team_members tm ON tm.user_id = u.id AND tm.team_id = $2
      WHERE u.id = ANY($1::uuid[])
    `,
    [uniqueIds, teamId],
  );
  return new Map(rows.map((row) => [row.id, toChatUser(row, resolveRealtimeUserPresence({
    lastOnlineAt: row.last_online_at,
    teamId,
    userId: row.id,
  }))]));
}

async function loadChannelReadModel(channelIds: string[], actor: ChatActor, client: DatabaseReadClient = pool) {
  const empty = {
    lastMessageAt: new Map<string, string | null>(),
    lastMessagePreview: new Map<string, string | null>(),
    mainMentionCounts: new Map<string, number>(),
    mentionCounts: new Map<string, number>(),
    threadMentionCounts: new Map<string, number>(),
    threadReadAt: new Map<string, string | null>(),
    threadUnreadCounts: new Map<string, number>(),
    unreadCounts: new Map<string, number>(),
  };
  if (channelIds.length === 0) return empty;

  const [lastMessages, unreadFacts, threadReadAt] = await readQueryBatch(client, [
    () => client.query<Pick<MessageRow, "body" | "channel_id" | "created_at" | "source" | "system_metadata">>(
      `
        SELECT DISTINCT ON (channel_id) channel_id, body, created_at, source, system_metadata
        FROM chat_messages m
        WHERE m.channel_id = ANY($1::text[])
          AND m.deleted_at IS NULL
          AND ${visibleChatMessageSql("m", "$2", "$3", "$4")}
        ORDER BY channel_id, created_at DESC, id DESC
      `,
      [channelIds, actor.id, e2eNotificationActorNameSqlPattern(), normalizedE2eNotificationViewerEmails()],
    ),
    () => client.query<{
      channel_id: string;
      main_mention_count: number;
      mention_count: number;
      message_count: number;
      thread_mention_count: number;
      thread_unread_count: number;
    }>(
      `
        WITH unread_channels AS (
          SELECT id, type, system_kind
          FROM chat_channels
          WHERE id = ANY($1::text[])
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
        )
        SELECT
          channel_id,
          count(*) FILTER (WHERE is_main)::int AS message_count,
          count(*) FILTER (
            WHERE is_main AND (mentions_current_user OR mentions_everyone)
          )::int AS main_mention_count,
          count(*) FILTER (
            WHERE mentions_current_user OR mentions_everyone
          )::int AS mention_count,
          count(*) FILTER (
            WHERE NOT is_main AND (mentions_current_user OR mentions_everyone)
          )::int AS thread_mention_count,
          count(DISTINCT root_message_id) FILTER (WHERE NOT is_main)::int AS thread_unread_count
        FROM unread_message_facts
        GROUP BY channel_id
      `,
      [
        channelIds,
        actor.id,
        `%orf-user:${actor.id}%`,
        CHAT_BROADCAST_MENTION_SQL_PATTERN,
        e2eNotificationActorNameSqlPattern(),
        normalizedE2eNotificationViewerEmails(),
      ],
    ),
    () => client.query<{ channel_id: string; read_at: Date | string | null }>(
      `
        SELECT root.channel_id, max(f.updated_at) AS read_at
        FROM chat_thread_follows f
        INNER JOIN chat_messages root ON root.id = f.root_message_id
          AND root.root_message_id IS NULL
        WHERE f.user_id = $2
          AND root.channel_id = ANY($1::text[])
        GROUP BY root.channel_id
      `,
      [channelIds, actor.id],
    ),
  ]);

  for (const row of lastMessages.rows) {
    empty.lastMessageAt.set(row.channel_id, iso(row.created_at));
    empty.lastMessagePreview.set(row.channel_id, previewText(chatMessageContent(row).body));
  }
  for (const row of unreadFacts.rows) {
    empty.unreadCounts.set(row.channel_id, Number(row.message_count));
    empty.mainMentionCounts.set(row.channel_id, Number(row.main_mention_count));
    empty.mentionCounts.set(row.channel_id, Number(row.mention_count));
    empty.threadMentionCounts.set(row.channel_id, Number(row.thread_mention_count));
    empty.threadUnreadCounts.set(row.channel_id, Number(row.thread_unread_count));
  }
  for (const row of threadReadAt.rows) empty.threadReadAt.set(row.channel_id, iso(row.read_at));
  return empty;
}

export async function buildChannels(
  rows: ChannelRow[],
  actor: ChatActor,
  client: DatabaseReadClient = pool,
): Promise<ChatChannel[]> {
  const channelIds = rows.map((row) => row.id);
  const teamId = storageTeamId(actor);
  const membersByChannel = await loadMembers(channelIds, client);
  const allMemberIds = Array.from(new Set(Array.from(membersByChannel.values()).flat().map((member) => member.userId)));
  const [usersById, readModel] = await readQueryBatch(client, [
    () => loadUsersByIds(teamId, allMemberIds, client),
    () => loadChannelReadModel(channelIds, actor, client),
  ]);

  return rows.map((row) => {
    const members = membersByChannel.get(row.id) ?? [];
    const currentMember = members.find((member) => member.userId === actor.id);
    const unreadCount = readModel.unreadCounts.get(row.id) ?? 0;
    return {
      id: row.id,
      type: row.type,
      name: row.name,
      integrationProvider: row.integration_provider,
      systemKind: row.system_kind,
      systemRecipientUserId: row.system_recipient_user_id,
      projectId: row.project_id,
      projectName: row.project_name,
      displayName: displayNameForChannel(row, members, usersById, actor),
      purpose: row.purpose,
      header: row.header,
      createdBy: row.created_by,
      createdAt: iso(row.created_at) ?? nowIso(),
      updatedAt: iso(row.updated_at) ?? nowIso(),
      archivedAt: iso(row.archived_at),
      memberCount: members.length,
      members,
      unreadCount: currentMember?.manuallyUnread && unreadCount === 0 ? 1 : unreadCount,
      mainMentionCount: readModel.mainMentionCounts.get(row.id) ?? 0,
      mentionCount: readModel.mentionCounts.get(row.id) ?? 0,
      threadMentionCount: readModel.threadMentionCounts.get(row.id) ?? 0,
      threadReadAt: readModel.threadReadAt.get(row.id) ?? null,
      threadUnreadCount: readModel.threadUnreadCounts.get(row.id) ?? 0,
      lastMessageAt: readModel.lastMessageAt.get(row.id) ?? null,
      lastMessagePreview: readModel.lastMessagePreview.get(row.id) ?? null,
    };
  });
}

export async function readVisibleChannel(
  actor: ChatActor,
  channelId: string,
  client: DatabaseReadClient,
): Promise<ChatChannel | null> {
  const rows = await loadDisplayableChannelRows(actor, { channelId }, client);
  const [channel] = await buildChannels(rows, actor, client);
  return channel ?? null;
}

export async function getVisibleChannel(actor: ChatActor, channelId: string): Promise<ChatChannel | null> {
  await preparePublicChannels(storageTeamId(actor));
  return readVisibleChannel(actor, channelId, pool);
}

export async function hasReadableChannel(
  actor: ChatActor,
  channelId: string,
  client: DatabaseReadClient = pool,
) {
  const { rows } = await client.query<{ id: string }>(
    `
      WITH readable_channel AS (
        SELECT
          c.id,
          c.type,
          c.system_kind,
          (
            SELECT count(*)::int
            FROM chat_channel_members member_count
            WHERE member_count.channel_id = c.id
          ) AS member_count
        FROM chat_channels c
        INNER JOIN chat_channel_members actor_membership ON actor_membership.channel_id = c.id AND actor_membership.user_id = $2
        WHERE c.team_id = $1
          AND c.id = $3
          AND c.archived_at IS NULL
        LIMIT 1
      )
      SELECT id
      FROM readable_channel
      WHERE NOT (type = 'direct' AND system_kind IS NULL AND member_count <> 2)
      LIMIT 1
    `,
    [storageTeamId(actor), actor.id, channelId],
  );
  return rows.length > 0;
}

export async function getChannelMember(channelId: string, userId: string) {
  const { rows } = await pool.query<ChannelMemberRow>(
    `
      SELECT m.channel_id, m.user_id, m.role, m.favorite, m.muted, m.manually_unread, m.last_viewed_at,
             ${effectiveLastReadAtSql("m", "read_anchor")} AS last_read_at,
             ${pgUtcOrderKeySql(effectiveLastReadAtSql("m", "read_anchor"))} AS last_read_order_key,
             m.last_read_message_id, m.joined_at
      FROM chat_channel_members m
      LEFT JOIN chat_messages read_anchor
        ON read_anchor.id = m.last_read_message_id
       AND read_anchor.channel_id = m.channel_id
       AND read_anchor.root_message_id IS NULL
      WHERE m.channel_id = $1 AND m.user_id = $2
      LIMIT 1
    `,
    [channelId, userId],
  );
  return rows[0] ? toChannelMember(rows[0]) : null;
}

export async function getReadableChannelMember(actor: ChatActor, channelId: string) {
  if (!(await hasReadableChannel(actor, channelId))) return null;
  return getChannelMember(channelId, actor.id);
}

export async function canManageChannel(actor: ChatActor, channelId: string) {
  if (actor.canManageAnyChannel || actor.canManageAnyMembers) return true;
  const member = await getChannelMember(channelId, actor.id);
  return member?.role === "owner" || member?.role === "admin";
}

export async function getChannelRecipientIds(teamId: string, channelId: string) {
  const { rows } = await pool.query<{ user_id: string }>(
    `
      SELECT m.user_id
      FROM chat_channel_members m
      INNER JOIN users u ON u.id = m.user_id AND COALESCE(u.status, 'active') = 'active'
      INNER JOIN chat_channels c ON c.id = m.channel_id AND c.team_id = $1
      WHERE m.channel_id = $2
    `,
    [teamId, channelId],
  );
  return rows.map((row) => row.user_id);
}

async function loadAttachments(messageIds: string[], client: DatabaseReadClient = pool) {
  if (messageIds.length === 0) return new Map<string, ChatAttachment[]>();
  const { rows } = await client.query<AttachmentRow>(
    `
      SELECT id, message_id, object_key, file_name, mime_type, file_size, width, height, created_at
      FROM chat_attachments
      WHERE message_id = ANY($1::text[])
      ORDER BY created_at ASC, id ASC
    `,
    [messageIds],
  );
  const grouped = new Map<string, ChatAttachment[]>();
  for (const row of rows) {
    if (!row.message_id) continue;
    const items = grouped.get(row.message_id) ?? [];
    items.push(toChatAttachment(row));
    grouped.set(row.message_id, items);
  }
  return grouped;
}

async function loadReactions(messageIds: string[], actor: ChatActor, client: DatabaseReadClient = pool) {
  if (messageIds.length === 0) return new Map<string, ChatReaction[]>();
  const { rows } = await client.query<ReactionRow>(
    `
      SELECT message_id, user_id, emoji_name
      FROM chat_message_reactions
      WHERE message_id = ANY($1::text[])
      ORDER BY emoji_name ASC, created_at ASC
    `,
    [messageIds],
  );
  const groupedByMessage = new Map<string, Map<string, ReactionRow[]>>();
  for (const row of rows) {
    const emojiMap = groupedByMessage.get(row.message_id) ?? new Map<string, ReactionRow[]>();
    const items = emojiMap.get(row.emoji_name) ?? [];
    items.push(row);
    emojiMap.set(row.emoji_name, items);
    groupedByMessage.set(row.message_id, emojiMap);
  }

  const result = new Map<string, ChatReaction[]>();
  for (const [messageId, emojiMap] of groupedByMessage) {
    result.set(
      messageId,
      Array.from(emojiMap.entries()).map(([emojiName, items]) => ({
        emojiName,
        count: items.length,
        reactedByCurrentUser: items.some((item) => item.user_id === actor.id),
        userIds: items.map((item) => item.user_id),
      })),
    );
  }
  return result;
}

async function loadAcknowledgements(messageIds: string[], actor: ChatActor, client: DatabaseReadClient = pool) {
  if (messageIds.length === 0) return new Map<string, ChatMessageAcknowledgement>();
  const { rows } = await client.query<AcknowledgementRecipientRow>(
    `
      SELECT
        request.message_id,
        request.requested_by_user_id,
        request.requested_at,
        recipient.user_id,
        (
          EXISTS (
            SELECT 1
            FROM chat_message_reactions reaction
            WHERE reaction.message_id = request.message_id
              AND reaction.user_id = recipient.user_id
          )
          OR EXISTS (
            SELECT 1
            FROM chat_messages reply
            WHERE reply.team_id = request.team_id
              AND reply.channel_id = request.channel_id
              AND reply.root_message_id = request.message_id
              AND reply.author_user_id = recipient.user_id
              AND reply.deleted_at IS NULL
          )
        ) AS acknowledged
      FROM chat_message_ack_requests request
      INNER JOIN chat_message_ack_recipients recipient
        ON recipient.message_id = request.message_id
      WHERE request.message_id = ANY($1::text[])
      ORDER BY request.requested_at ASC, recipient.assigned_at ASC, recipient.user_id ASC
    `,
    [messageIds],
  );

  const result = new Map<string, ChatMessageAcknowledgement>();
  for (const row of rows) {
    const acknowledgement = result.get(row.message_id) ?? {
      acknowledgedUserIds: [],
      currentUserAcknowledged: false,
      currentUserPending: false,
      pendingUserIds: [],
      recipientUserIds: [],
      requestedAt: iso(row.requested_at) ?? nowIso(),
      requestedByUserId: row.requested_by_user_id,
    };
    acknowledgement.recipientUserIds.push(row.user_id);
    if (row.acknowledged) {
      acknowledgement.acknowledgedUserIds.push(row.user_id);
      if (row.user_id === actor.id) acknowledgement.currentUserAcknowledged = true;
    } else {
      acknowledgement.pendingUserIds.push(row.user_id);
      if (row.user_id === actor.id) acknowledgement.currentUserPending = true;
    }
    result.set(row.message_id, acknowledgement);
  }
  return result;
}

async function loadReplySummaries(rootMessageIds: string[], client: DatabaseReadClient = pool) {
  const summaries = new Map<string, { count: number; lastReplyAt: string | null }>();
  if (rootMessageIds.length === 0) return summaries;
  const { rows } = await client.query<{ count: number; last_reply_at: Date | string | null; root_message_id: string }>(
    `
      SELECT root_message_id, count(*)::int AS count, max(created_at) AS last_reply_at
      FROM chat_messages
      WHERE root_message_id = ANY($1::text[])
        AND deleted_at IS NULL
      GROUP BY root_message_id
    `,
    [rootMessageIds],
  );
  for (const row of rows) {
    summaries.set(row.root_message_id, { count: Number(row.count), lastReplyAt: iso(row.last_reply_at) });
  }
  return summaries;
}

async function loadMessageCollections(messageIds: string[], actor: ChatActor, client: DatabaseReadClient = pool) {
  if (messageIds.length === 0) return new Map<string, MessageCollectionRow>();
  const { rows } = await client.query<MessageCollectionRow>(
    `
      SELECT target.message_id,
             p.pinned_at,
             p.pinned_by,
             s.saved_at
      FROM unnest($1::text[]) AS target(message_id)
      LEFT JOIN chat_message_pins p ON p.message_id = target.message_id
      LEFT JOIN chat_message_saves s ON s.message_id = target.message_id AND s.user_id = $2
    `,
    [messageIds, actor.id],
  );
  return new Map(rows.map((row) => [row.message_id, row]));
}

export function chatMessageContent(
  row: Pick<MessageRow, "source" | "system_metadata" | "body">,
  attachments: ChatAttachment[] = [],
) {
  const system = row.source === "system" ? row.system_metadata ?? {} : null;
  const archive = system && archivedChatNotification(system);
  return archive ? { ...archive, attachments: [] } : { system, body: row.body, attachments };
}

export async function buildMessages(
  rows: MessageRow[],
  actor: ChatActor,
  client: DatabaseReadClient = pool,
): Promise<ChatMessage[]> {
  const messageIds = rows.map((row) => row.id);
  const rootIds = rows.filter((row) => row.root_message_id === null).map((row) => row.id);
  const [attachmentsByMessage, reactionsByMessage, acknowledgementByMessage, pollsByMessage, replySummaries, collectionsByMessage] = await readQueryBatch(client, [
    () => loadAttachments(messageIds, client),
    () => loadReactions(messageIds, actor, client),
    () => loadAcknowledgements(messageIds, actor, client),
    () => loadChatPolls(messageIds, actor.id, client),
    () => loadReplySummaries(rootIds, client),
    () => loadMessageCollections(messageIds, actor, client),
  ]);

  return rows.map((row) => {
    const deleted = Boolean(row.deleted_at);
    const { system, body, attachments } = chatMessageContent(row, attachmentsByMessage.get(row.id));
    const replySummary = replySummaries.get(row.id);
    const collections = collectionsByMessage.get(row.id);
    return {
      id: row.id,
      channelId: row.channel_id,
      authorUserId: row.author_user_id,
      authorName: row.author_name,
      authorAvatarUrl: avatarUrlForUser({
        id: row.author_user_id,
        avatarObjectKey: row.author_avatar_object_key,
        avatarUpdatedAt: iso(row.author_avatar_updated_at),
      }),
      source: row.source ?? "user",
      system,
      body: deleted ? "" : body,
      rootMessageId: row.root_message_id,
      parentMessageId: row.parent_message_id,
      createdAt: iso(row.created_at) ?? nowIso(),
      orderKey: row.order_key ?? iso(row.created_at) ?? nowIso(),
      updatedAt: iso(row.updated_at) ?? nowIso(),
      editedAt: iso(row.edited_at),
      deletedAt: iso(row.deleted_at),
      deletedBy: row.deleted_by,
      pinnedAt: iso(collections?.pinned_at),
      pinnedBy: collections?.pinned_by ?? null,
      replyCount: replySummary?.count ?? 0,
      lastReplyAt: replySummary?.lastReplyAt ?? null,
      savedByCurrentUser: Boolean(collections?.saved_at),
      attachments: deleted ? [] : attachments,
      reactions: deleted ? [] : reactionsByMessage.get(row.id) ?? [],
      acknowledgement: deleted ? null : acknowledgementByMessage.get(row.id) ?? null,
      poll: deleted ? null : pollsByMessage.get(row.id) ?? null,
    };
  });
}

export async function getRawMessage(actor: ChatActor, messageId: string, client: DatabaseReadClient = pool) {
  const teamId = storageTeamId(actor);
  const { rows } = await client.query<MessageRow>(
    `
      SELECT m.id, m.channel_id, m.author_user_id, u.name AS author_name, u.avatar_object_key AS author_avatar_object_key,
             u.avatar_updated_at AS author_avatar_updated_at, m.body, m.root_message_id, m.parent_message_id,
             m.source, m.system_metadata, m.created_at, ${pgUtcOrderKeySql("m.created_at")} AS order_key,
             m.updated_at, m.edited_at, m.deleted_at, m.deleted_by
      FROM chat_messages m
      INNER JOIN users u ON u.id = m.author_user_id
      WHERE m.team_id = $1
        AND m.id = $2
        AND ${visibleChatMessageSql("m", "$3", "$4", "$5")}
      LIMIT 1
    `,
    [teamId, messageId, actor.id, e2eNotificationActorNameSqlPattern(), normalizedE2eNotificationViewerEmails()],
  );
  return rows[0] ?? null;
}

export async function getMessageById(actor: ChatActor, messageId: string, client: DatabaseReadClient = pool) {
  const row = await getRawMessage(actor, messageId, client);
  const [message] = await buildMessages(row ? [row] : [], actor, client);
  return message ?? null;
}

// A write acknowledgement belongs to the sender, not the resource's reader
// audience. In particular, a delivery bot need not be able to read the private
// notification it just projected. Ordinary reads still use getRawMessage.
export async function getSentMessageById(
  actor: ChatActor,
  input: { channelId: string; messageId: string },
  client: PoolClient,
) {
  const { rows } = await client.query<MessageRow>(
    `
      SELECT m.id, m.channel_id, m.author_user_id, u.name AS author_name, u.avatar_object_key AS author_avatar_object_key,
             u.avatar_updated_at AS author_avatar_updated_at, m.body, m.root_message_id, m.parent_message_id,
             m.source, m.system_metadata, m.created_at, ${pgUtcOrderKeySql("m.created_at")} AS order_key,
             m.updated_at, m.edited_at, m.deleted_at, m.deleted_by
      FROM chat_messages m
      INNER JOIN users u ON u.id = m.author_user_id
      WHERE m.team_id = $1 AND m.channel_id = $2 AND m.id = $3 AND m.author_user_id = $4
      LIMIT 1
    `,
    [storageTeamId(actor), input.channelId, input.messageId, actor.id],
  );
  const [message] = await buildMessages(rows, actor, client);
  return message ?? null;
}

export async function followMentionedThreadRecipients(
  client: Pick<PoolClient, "query">,
  input: { channelId: string; mentionedUserIds: string[]; rootMessageId: string | null; updatedAt: string },
) {
  if (!input.rootMessageId || input.mentionedUserIds.length === 0) return;
  await client.query(
    `
      INSERT INTO chat_thread_follows (root_message_id, user_id, following, last_viewed_at, updated_at)
      SELECT $1, mentioned.mentioned_user_id, true, null, $3::timestamptz
      FROM unnest($2::uuid[]) AS mentioned(mentioned_user_id)
      INNER JOIN chat_channel_members current_membership
        ON current_membership.channel_id = $4 AND current_membership.user_id = mentioned.mentioned_user_id
      ON CONFLICT (root_message_id, user_id)
      DO UPDATE SET following = true, updated_at = EXCLUDED.updated_at
    `,
    [input.rootMessageId, input.mentionedUserIds, input.updatedAt, input.channelId],
  );
}

export async function createChatMessageAcknowledgementRequestRows(
  client: Pick<PoolClient, "query">,
  input: { channelId: string; messageId: string; requestedAt: string; requestedByUserId: string; teamId: string },
) {
  const created = await client.query<{ message_id: string }>(
    `
      INSERT INTO chat_message_ack_requests (
        message_id, team_id, channel_id, requested_by_user_id, requested_at, updated_at
      )
      VALUES ($1, $2, $3, $4, $5, $5)
      ON CONFLICT (message_id) DO NOTHING
      RETURNING message_id
    `,
    [input.messageId, input.teamId, input.channelId, input.requestedByUserId, input.requestedAt],
  );
  if (created.rows.length === 0) return;
  await client.query(
    `
      INSERT INTO chat_message_ack_recipients (message_id, user_id, assigned_at)
      SELECT $1, member.user_id, $4::timestamptz
      FROM chat_channel_members member
      INNER JOIN users recipient
        ON recipient.id = member.user_id
       AND COALESCE(recipient.status, 'active') = 'active'
      INNER JOIN chat_channels channel
        ON channel.id = member.channel_id
       AND channel.team_id = $3
      WHERE member.channel_id = $2
        AND member.user_id <> $5
      ON CONFLICT (message_id, user_id) DO NOTHING
    `,
    [input.messageId, input.channelId, input.teamId, input.requestedAt, input.requestedByUserId],
  );
}
