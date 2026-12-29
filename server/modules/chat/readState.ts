import type { PoolClient } from "pg";
import { chatMessageTargetPath } from "@orf/contracts/domain/chatNavigation";
import type {
  ChatMessageContext,
  ChatThread,
  ChatUnreadAnchor,
  ChatUnreadSummary,
  ChatUnreadTarget,
} from "@orf/contracts/types/orf";
import {
  afterReadWatermarkSql,
  chatUnreadMessageFactsSql,
  effectiveAnchorLastReadAtSql,
  effectiveLastReadAtSql,
  manualUnreadMainTargetCandidateSql,
  readWatermarkAdvancesSql,
  readWatermarkCoversSql,
  unreadSystemNotificationProjectionSql,
} from "../../chat/chatUnreadSql";
import { pool } from "../../db/client";
import {
  e2eNotificationActorNameSqlPattern,
  normalizedE2eNotificationViewerEmails,
} from "../notifications/isolationPolicy";
import {
  CHAT_BROADCAST_MENTION_SQL_PATTERN,
  type ChatActor,
  type Outcome,
  iso,
  nowIso,
  ok,
  storageTeamId,
} from "../../repositories/chatRepositoryModel";
import { getChatMessageContext, getChatThread } from "./messages";
import {
  getRawMessage,
  getReadableChannelMember,
  hasReadableChannel,
  pgUtcOrderKeySql,
  preparePublicChannels,
  visibleChatMessageSql,
} from "./shared";

export async function getChatUnreadSummary(actor: ChatActor): Promise<ChatUnreadSummary> {
  if (!actor.canRead) {
    return {
      actionableMessageUnreadCount: 0,
      ackRequiredCount: 0,
      directMessageUnreadCount: 0,
      mainMentionCount: 0,
      mentionCount: 0,
      messageUnreadCount: 0,
      nextTarget: null,
      threadMentionCount: 0,
      threadUnreadCount: 0,
      totalUnreadCount: 0,
      unreadChannelCount: 0,
    };
  }

  const teamId = storageTeamId(actor);
  await preparePublicChannels(teamId);
  const { rows } = await pool.query<{
    actionable_message_unread_count: number | string | null;
    ack_required_count: number | string | null;
    direct_message_unread_count: number | string | null;
    main_mention_count: number | string | null;
    mention_count: number | string | null;
    message_unread_count: number | string | null;
    thread_mention_count: number | string | null;
    thread_unread_count: number | string | null;
    unread_channel_count: number | string | null;
    target_channel_id: string | null;
    target_message_id: string | null;
    target_reason: "ack_required" | "direct" | "mention_me" | "mention_all" | "system" | "normal" | null;
    target_root_message_id: string | null;
  }>(
    `
      WITH visible_channels AS (
        SELECT
          c.id,
          c.team_id,
          c.type,
          c.system_kind,
          c.name,
          c.display_name,
          c.updated_at,
          m.manually_unread,
          (
            SELECT count(*)::int
            FROM chat_channel_members cm
            WHERE cm.channel_id = c.id
          ) AS member_count,
          (
            SELECT count(*)::int
            FROM chat_messages msg
            WHERE msg.channel_id = c.id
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
          ) AS latest_message_at
        FROM chat_channels c
        INNER JOIN chat_channel_members m ON m.channel_id = c.id AND m.user_id = $2
        WHERE c.team_id = $1
          AND c.archived_at IS NULL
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
      ),
      displayable_channels AS (
        SELECT id, manually_unread, system_kind, type
        FROM ranked_channels
        WHERE NOT (type = 'direct' AND system_kind IS NULL AND member_count <> 2)
          AND NOT (type = 'direct' AND system_kind IS NULL AND direct_duplicate_rank > 1)
          AND NOT (type = 'public' AND message_count = 0 AND empty_duplicate_rank > 1)
      ),
      unread_message_facts AS (
        ${chatUnreadMessageFactsSql({
          actorNamePatternParam: "$5",
          broadcastMentionParam: "$4",
          channelRelation: "displayable_channels",
          currentUserMentionParam: "$3",
          userIdParam: "$2",
          viewerEmailsParam: "$6",
        })}
      ),
      unread_by_channel AS (
        SELECT
          channel_id,
          count(*) FILTER (WHERE is_main)::int AS message_count,
          count(*) FILTER (WHERE is_main AND is_direct)::int AS direct_message_count,
          count(*) FILTER (
            WHERE is_main AND (is_direct OR mentions_current_user OR mentions_everyone)
          )::int AS actionable_message_count,
          count(*) FILTER (
            WHERE is_main AND (mentions_current_user OR mentions_everyone)
          )::int AS main_mention_count,
          count(*) FILTER (
            WHERE mentions_current_user OR mentions_everyone
          )::int AS mention_count,
          count(*) FILTER (
            WHERE NOT is_main AND (mentions_current_user OR mentions_everyone)
          )::int AS thread_mention_count,
          count(DISTINCT root_message_id) FILTER (WHERE NOT is_main)::int AS thread_count
        FROM unread_message_facts
        GROUP BY channel_id
      ),
      pending_ack_facts AS (
        SELECT
          m.channel_id,
          m.id AS message_id,
          NULL::text AS root_message_id,
          request.requested_at AS created_at,
          0 AS priority,
          'ack_required' AS reason
        FROM chat_message_ack_recipients recipient
        INNER JOIN chat_message_ack_requests request
          ON request.message_id = recipient.message_id
        INNER JOIN chat_messages m
          ON m.id = request.message_id
         AND m.team_id = request.team_id
         AND m.channel_id = request.channel_id
        INNER JOIN displayable_channels dc ON dc.id = m.channel_id
        WHERE recipient.user_id = $2
          AND m.root_message_id IS NULL
          AND m.deleted_at IS NULL
          AND ${visibleChatMessageSql("m", "$2", "$5", "$6")}
          AND NOT EXISTS (
            SELECT 1
            FROM chat_message_reactions reaction
            WHERE reaction.message_id = request.message_id
              AND reaction.user_id = recipient.user_id
          )
          AND NOT EXISTS (
            SELECT 1
            FROM chat_messages reply
            WHERE reply.team_id = request.team_id
              AND reply.channel_id = request.channel_id
              AND reply.root_message_id = request.message_id
              AND reply.author_user_id = recipient.user_id
              AND reply.deleted_at IS NULL
          )
      ),
      ack_by_channel AS (
        SELECT channel_id, count(*)::int AS ack_required_count
        FROM pending_ack_facts
        GROUP BY channel_id
      ),
      manual_unread_target_candidates AS (
        SELECT
          dc.id AS channel_id,
          latest.id AS message_id,
          NULL::text AS root_message_id,
          latest.created_at,
          CASE
            WHEN dc.type = 'direct' AND dc.system_kind IS NULL THEN 1
            WHEN dc.system_kind IS NOT NULL OR latest.source = 'system' THEN 4
            ELSE 5
          END AS priority,
          CASE
            WHEN dc.type = 'direct' AND dc.system_kind IS NULL THEN 'direct'
            WHEN dc.system_kind IS NOT NULL OR latest.source = 'system' THEN 'system'
            ELSE 'normal'
          END AS reason
        FROM displayable_channels dc
        INNER JOIN chat_channel_members manual_member
          ON manual_member.channel_id = dc.id AND manual_member.user_id = $2
        LEFT JOIN chat_messages manual_read_anchor
          ON manual_read_anchor.id = manual_member.last_read_message_id
         AND manual_read_anchor.channel_id = manual_member.channel_id
         AND manual_read_anchor.root_message_id IS NULL
        INNER JOIN LATERAL (
          ${manualUnreadMainTargetCandidateSql({
            actorNamePatternParam: "$5",
            channelIdSql: "dc.id",
            lastReadAtSql: effectiveLastReadAtSql("manual_member", "manual_read_anchor"),
            lastReadMessageIdSql: "manual_member.last_read_message_id",
            teamIdParam: "$1",
            userIdParam: "$2",
            viewerEmailsParam: "$6",
          })}
        ) latest ON true
        WHERE dc.manually_unread
          AND NOT EXISTS (
            SELECT 1 FROM unread_message_facts unread WHERE unread.channel_id = dc.id AND unread.is_main
          )
      ),
      next_unread_target AS (
        SELECT channel_id, message_id, root_message_id, reason
        FROM (
          SELECT channel_id, message_id, root_message_id, created_at, priority, reason
          FROM unread_message_facts
          UNION ALL
          SELECT channel_id, message_id, root_message_id, created_at, priority, reason
          FROM pending_ack_facts
          UNION ALL
          SELECT channel_id, message_id, root_message_id, created_at, priority, reason
          FROM manual_unread_target_candidates
        ) candidates
        ORDER BY priority ASC, created_at ASC, message_id ASC
        LIMIT 1
      ),
      channel_unread AS (
        SELECT
          dc.id,
          dc.system_kind,
          dc.type,
          CASE
            WHEN dc.manually_unread AND COALESCE(unread.message_count, 0) = 0 THEN 1
            ELSE COALESCE(unread.message_count, 0)
          END AS message_count,
          CASE
            WHEN dc.type = 'direct' AND dc.system_kind IS NULL AND dc.manually_unread AND COALESCE(unread.direct_message_count, 0) = 0 THEN 1
            ELSE COALESCE(unread.direct_message_count, 0)
          END AS direct_message_count,
          CASE
            WHEN dc.type = 'direct' AND dc.system_kind IS NULL AND dc.manually_unread AND COALESCE(unread.actionable_message_count, 0) = 0 THEN 1
            ELSE COALESCE(unread.actionable_message_count, 0)
          END AS actionable_message_count,
          COALESCE(unread.main_mention_count, 0) AS main_mention_count,
          COALESCE(unread.mention_count, 0) AS mention_count,
          COALESCE(unread.thread_mention_count, 0) AS thread_mention_count,
          COALESCE(unread.thread_count, 0) AS thread_count,
          COALESCE(ack.ack_required_count, 0) AS ack_required_count
        FROM displayable_channels dc
        LEFT JOIN unread_by_channel unread ON unread.channel_id = dc.id
        LEFT JOIN ack_by_channel ack ON ack.channel_id = dc.id
      )
      SELECT
        COALESCE(sum(actionable_message_count), 0)::int AS actionable_message_unread_count,
        COALESCE(sum(ack_required_count), 0)::int AS ack_required_count,
        COALESCE(sum(direct_message_count), 0)::int AS direct_message_unread_count,
        COALESCE(sum(message_count), 0)::int AS message_unread_count,
        COALESCE(sum(main_mention_count), 0)::int AS main_mention_count,
        COALESCE(sum(mention_count), 0)::int AS mention_count,
        COALESCE(sum(thread_mention_count), 0)::int AS thread_mention_count,
        COALESCE(sum(thread_count), 0)::int AS thread_unread_count,
        count(*) FILTER (WHERE message_count > 0 OR thread_count > 0)::int AS unread_channel_count,
        (SELECT channel_id FROM next_unread_target) AS target_channel_id,
        (SELECT message_id FROM next_unread_target) AS target_message_id,
        (SELECT root_message_id FROM next_unread_target) AS target_root_message_id,
        (SELECT reason FROM next_unread_target) AS target_reason
      FROM channel_unread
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
  const row = rows[0];
  const messageUnreadCount = Number(row?.message_unread_count ?? 0);
  const threadUnreadCount = Number(row?.thread_unread_count ?? 0);
  const nextTarget = row?.target_channel_id && row.target_message_id && row.target_reason
    ? {
        channelId: row.target_channel_id,
        messageId: row.target_message_id,
        reason: row.target_reason,
        surface: row.target_root_message_id ? "threadMention" as const : "main" as const,
        targetPath: chatMessageTargetPath({
          channelId: row.target_channel_id,
          messageId: row.target_message_id,
          threadRootMessageId: row.target_root_message_id,
        }),
        threadRootMessageId: row.target_root_message_id,
      }
    : null;
  return {
    actionableMessageUnreadCount: Number(row?.actionable_message_unread_count ?? 0),
    ackRequiredCount: Number(row?.ack_required_count ?? 0),
    directMessageUnreadCount: Number(row?.direct_message_unread_count ?? 0),
    mainMentionCount: Number(row?.main_mention_count ?? 0),
    mentionCount: Number(row?.mention_count ?? 0),
    messageUnreadCount,
    nextTarget,
    threadMentionCount: Number(row?.thread_mention_count ?? 0),
    threadUnreadCount,
    totalUnreadCount: messageUnreadCount + threadUnreadCount,
    unreadChannelCount: Number(row?.unread_channel_count ?? 0),
  };
}

async function getChatMainUnreadContext(
  input: { anchor?: ChatUnreadAnchor; channelId: string; limit?: number },
  actor: ChatActor,
): Promise<Outcome<ChatMessageContext>> {
  if (!actor.canRead) return { status: "forbidden" };
  const member = await getReadableChannelMember(actor, input.channelId);
  if (!member) return { status: "notFound" };

  const teamId = storageTeamId(actor);
  const lastReadAt = input.anchor
    ? input.anchor.lastReadOrderKey ?? input.anchor.lastReadAt ?? null
    : member.lastReadOrderKey ?? member.lastReadAt ?? null;
  const lastReadMessageId = input.anchor
    ? input.anchor.lastReadMessageId ?? null
    : member.lastReadMessageId ?? null;
  const manuallyUnread = input.anchor ? input.anchor.manuallyUnread : Boolean(member.manuallyUnread);
  const effectiveAnchorAtSql = effectiveAnchorLastReadAtSql({
    channelIdSql: "$2",
    lastReadAtSql: "$3::timestamptz",
    lastReadMessageIdSql: "$4::text",
  });
  const { rows } = await pool.query<{ id: string }>(
    `
      SELECT m.id
      FROM chat_messages m
      WHERE m.team_id = $1
        AND m.channel_id = $2
        AND m.root_message_id IS NULL
        AND m.deleted_at IS NULL
        AND ${visibleChatMessageSql("m", "$5", "$6", "$7")}
        AND (
          ${unreadSystemNotificationProjectionSql("m", { userIdParam: "$5" })}
          OR (
            NULLIF(m.system_metadata->>'notificationEventId', '') IS NULL
            AND m.author_user_id <> $5::uuid
            AND ${afterReadWatermarkSql({
              lastReadAtSql: effectiveAnchorAtSql,
              lastReadMessageIdSql: "$4::text",
              messageSql: "m",
            })}
          )
        )
      ORDER BY m.created_at ASC, m.id ASC
      LIMIT 1
    `,
    [
      teamId,
      input.channelId,
      lastReadAt,
      lastReadMessageId,
      actor.id,
      e2eNotificationActorNameSqlPattern(),
      normalizedE2eNotificationViewerEmails(),
    ],
  );
  let targetMessageId = rows[0]?.id;
  if (!targetMessageId && manuallyUnread) {
    // Share the exact manual-unread candidate query used by getChatUnreadSummary
    // (earliest visible non-projection main message after watermark, then latest visible root).
    const fallback = await pool.query<{ id: string }>(
      manualUnreadMainTargetCandidateSql({
        actorNamePatternParam: "$6",
        channelIdSql: "$2",
        lastReadAtSql: effectiveAnchorAtSql,
        lastReadMessageIdSql: "$4::text",
        teamIdParam: "$1",
        userIdParam: "$5",
        viewerEmailsParam: "$7",
      }),
      [
        teamId,
        input.channelId,
        lastReadAt,
        lastReadMessageId,
        actor.id,
        e2eNotificationActorNameSqlPattern(),
        normalizedE2eNotificationViewerEmails(),
      ],
    );
    targetMessageId = fallback.rows[0]?.id;
  }
  if (!targetMessageId) return { status: "notFound" };
  return getChatMessageContext({ channelId: input.channelId, limit: input.limit, messageId: targetMessageId }, actor);
}

async function findFirstUnreadThreadMention(channelId: string, actor: ChatActor) {
  const { rows } = await pool.query<{ id: string; root_message_id: string }>(
    `
      WITH unread_channels AS (
        SELECT id, type, system_kind
        FROM chat_channels
        WHERE team_id = $1 AND id = $2 AND archived_at IS NULL
      ),
      unread_message_facts AS (
        ${chatUnreadMessageFactsSql({
          actorNamePatternParam: "$6",
          broadcastMentionParam: "$5",
          channelRelation: "unread_channels",
          currentUserMentionParam: "$4",
          userIdParam: "$3",
          viewerEmailsParam: "$7",
        })}
      )
      SELECT message_id AS id, root_message_id
      FROM unread_message_facts
      WHERE NOT is_main
        AND (mentions_current_user OR mentions_everyone)
      ORDER BY created_at ASC, message_id ASC
      LIMIT 1
    `,
    [
      storageTeamId(actor),
      channelId,
      actor.id,
      `%orf-user:${actor.id}%`,
      CHAT_BROADCAST_MENTION_SQL_PATTERN,
      e2eNotificationActorNameSqlPattern(),
      normalizedE2eNotificationViewerEmails(),
    ],
  );
  return rows[0] ?? null;
}

export async function getChatUnreadTarget(
  input: {
    anchor?: ChatUnreadAnchor;
    channelId: string;
    limit?: number;
    surface: "main" | "threadMention";
  },
  actor: ChatActor,
): Promise<Outcome<{ target: ChatUnreadTarget }>> {
  if (input.surface === "main") {
    const outcome = await getChatMainUnreadContext(input, actor);
    if (outcome.status !== "ok") return outcome;
    const { status: _status, ...context } = outcome;
    return ok({ target: { context, kind: "main" } });
  }

  if (!actor.canRead) return { status: "forbidden" };
  if (!(await hasReadableChannel(actor, input.channelId))) return { status: "notFound" };
  const target = await findFirstUnreadThreadMention(input.channelId, actor);
  if (!target) return { status: "notFound" };
  return ok({
    target: {
      kind: "threadMention",
      rootMessageId: target.root_message_id,
      targetMessageId: target.id,
    },
  });
}

function monotonicMemberViewedAtSql(paramRef: string) {
  return `CASE
    WHEN last_viewed_at IS NULL THEN ${paramRef}::timestamptz
    ELSE GREATEST(${paramRef}::timestamptz, last_viewed_at + interval '1 millisecond')
  END`;
}

export type ChatChannelReadStateAdvance = {
  channelId: string;
  lastReadMessageId: string | null;
  lastReadOrderKey: string | null;
  readAt: string;
  readStateVersion: string;
  readThroughAt: Date | string;
  readThroughMessageId: string | null;
  teamId: string;
  userId: string;
};

function isoOrderKeyMicros(isoString: string) {
  return isoString.replace(/(\.\d{3})Z$/, "$1000Z");
}

export async function advanceChatChannelReadState(
  client: PoolClient,
  channelId: string,
  actor: ChatActor,
  options: { includeThreads?: boolean; messageId?: string | null } = {},
): Promise<Outcome<ChatChannelReadStateAdvance>> {
  if (!actor.canRead) return { status: "forbidden" };
  if (!(await hasReadableChannel(actor, channelId, client))) return { status: "notFound" };
  const readAt = nowIso();
  const teamId = storageTeamId(actor);
  const targetMessageResult = options.messageId
    ? await client.query<{ created_at: Date | string; id: string; order_key: string }>(
      `
        SELECT m.id, m.created_at, ${pgUtcOrderKeySql("m.created_at")} AS order_key
        FROM chat_messages m
        WHERE m.team_id = $1
          AND m.channel_id = $2
          AND m.id = $3
          AND m.root_message_id IS NULL
          AND m.deleted_at IS NULL
          AND ${visibleChatMessageSql("m", "$4", "$5", "$6")}
        LIMIT 1
      `,
      [
        teamId,
        channelId,
        options.messageId,
        actor.id,
        e2eNotificationActorNameSqlPattern(),
        normalizedE2eNotificationViewerEmails(),
      ],
    )
    : await client.query<{ created_at: Date | string; id: string; order_key: string }>(
      `
        SELECT m.id, m.created_at, ${pgUtcOrderKeySql("m.created_at")} AS order_key
        FROM chat_messages m
        WHERE m.team_id = $1
          AND m.channel_id = $2
          AND m.root_message_id IS NULL
          AND m.deleted_at IS NULL
          AND ${visibleChatMessageSql("m", "$3", "$4", "$5")}
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT 1
      `,
      [
        teamId,
        channelId,
        actor.id,
        e2eNotificationActorNameSqlPattern(),
        normalizedE2eNotificationViewerEmails(),
      ],
    );
  const targetMessage = targetMessageResult.rows[0] ?? null;
  if (options.messageId && !targetMessage) {
    return { status: "notFound" };
  }
  const latestMessageOrderKey = targetMessage?.order_key ?? iso(targetMessage?.created_at);
  const readAtOrderKey = isoOrderKeyMicros(readAt);
  const fullReadUsesLatestMessage = !options.messageId
    && Boolean(latestMessageOrderKey)
    && latestMessageOrderKey! > readAtOrderKey;
  const lastReadAt = options.messageId && targetMessage
    ? latestMessageOrderKey ?? targetMessage.created_at
    : fullReadUsesLatestMessage
      ? latestMessageOrderKey!
      : readAt;
  const lastReadMessageId = targetMessage?.id ?? null;
  const readThroughMessageId = options.messageId || fullReadUsesLatestMessage ? lastReadMessageId : null;
  const currentEffectiveLastReadAtSql = effectiveAnchorLastReadAtSql({
    channelIdSql: "chat_channel_members.channel_id",
    lastReadAtSql: "chat_channel_members.last_read_at",
    lastReadMessageIdSql: "chat_channel_members.last_read_message_id",
  });
  const incomingWatermarkAdvancesSql = readWatermarkAdvancesSql({
    currentLastReadAtSql: currentEffectiveLastReadAtSql,
    currentLastReadMessageIdSql: "chat_channel_members.last_read_message_id",
    incomingLastReadAtSql: "$4::timestamptz",
    incomingLastReadMessageIdSql: "$5::text",
  });
  const incomingWatermarkCoversSql = readWatermarkCoversSql({
    currentLastReadAtSql: currentEffectiveLastReadAtSql,
    currentLastReadMessageIdSql: "chat_channel_members.last_read_message_id",
    incomingLastReadAtSql: "$4::timestamptz",
    incomingLastReadMessageIdSql: "$5::text",
  });
  const memberUpdateResult = await client.query<{
    last_read_message_id: string | null;
    last_read_order_key: string | null;
    last_viewed_at: Date | string | null;
  }>(
    `
      UPDATE chat_channel_members
      SET
        last_viewed_at = ${monotonicMemberViewedAtSql("$3")},
        last_read_at = CASE
          WHEN ${incomingWatermarkAdvancesSql} THEN $4::timestamptz
          ELSE ${currentEffectiveLastReadAtSql}
        END,
        last_read_message_id = CASE
          WHEN ${incomingWatermarkAdvancesSql} THEN $5::text
          ELSE last_read_message_id
        END,
        manually_unread = CASE
          WHEN ${incomingWatermarkCoversSql} THEN false
          ELSE manually_unread
        END
      WHERE channel_id = $1 AND user_id = $2
      RETURNING last_viewed_at, ${pgUtcOrderKeySql("last_read_at")} AS last_read_order_key, last_read_message_id
    `,
    [channelId, actor.id, readAt, lastReadAt, lastReadMessageId],
  );
  const readStateVersion = iso(memberUpdateResult.rows[0]?.last_viewed_at);
  if (!readStateVersion) {
    return { status: "notFound" };
  }
  if (options.includeThreads && !options.messageId) {
    await client.query(
      `
        UPDATE chat_thread_follows f
        SET last_viewed_at = GREATEST(f.last_viewed_at, $3::timestamptz),
            updated_at = GREATEST(f.updated_at, $3::timestamptz)
        FROM chat_messages root
        WHERE f.root_message_id = root.id
          AND f.user_id = $2
          AND root.channel_id = $1
          AND root.team_id = $4
          AND root.root_message_id IS NULL
          AND root.deleted_at IS NULL
      `,
      [channelId, actor.id, readAt, teamId],
    );
    await client.query(
      `
        INSERT INTO chat_thread_follows (root_message_id, user_id, following, last_viewed_at, updated_at)
        SELECT DISTINCT m.root_message_id, $2::uuid, true, $3::timestamptz, $3::timestamptz
        FROM chat_messages m
        INNER JOIN chat_messages root ON root.id = m.root_message_id
          AND root.team_id = m.team_id
          AND root.channel_id = m.channel_id
          AND root.root_message_id IS NULL
          AND root.deleted_at IS NULL
        WHERE m.team_id = $4
          AND m.channel_id = $1
          AND m.root_message_id IS NOT NULL
          AND m.author_user_id <> $2
          AND m.deleted_at IS NULL
          AND (m.body LIKE $5 OR m.body ~* $6)
          AND ${visibleChatMessageSql("m", "$2", "$7", "$8")}
          AND ${visibleChatMessageSql("root", "$2", "$7", "$8")}
        ON CONFLICT (root_message_id, user_id)
        DO UPDATE SET
          last_viewed_at = GREATEST(chat_thread_follows.last_viewed_at, EXCLUDED.last_viewed_at),
          updated_at = GREATEST(chat_thread_follows.updated_at, EXCLUDED.updated_at)
      `,
      [
        channelId,
        actor.id,
        readAt,
        teamId,
        `%orf-user:${actor.id}%`,
        CHAT_BROADCAST_MENTION_SQL_PATTERN,
        e2eNotificationActorNameSqlPattern(),
        normalizedE2eNotificationViewerEmails(),
      ],
    );
  }
  return ok({
    channelId,
    lastReadMessageId: memberUpdateResult.rows[0]?.last_read_message_id ?? null,
    lastReadOrderKey: memberUpdateResult.rows[0]?.last_read_order_key ?? null,
    readAt,
    readStateVersion,
    readThroughAt: lastReadAt,
    readThroughMessageId,
    teamId,
    userId: actor.id,
  });
}

export type ChatChannelUnreadStateChange = {
  channelId: string;
  lastReadOrderKey: string | null;
  readStateVersion: string | null;
  targetMessageId: string | null;
  teamId: string;
  userId: string;
};

export async function setChatChannelUnreadState(
  client: PoolClient,
  input: { channelId: string; messageId?: string | null },
  actor: ChatActor,
): Promise<Outcome<ChatChannelUnreadStateChange>> {
  if (!actor.canRead) return { status: "forbidden" };
  if (!(await hasReadableChannel(actor, input.channelId, client))) return { status: "notFound" };
  const readStateUpdatedAt = nowIso();
  const teamId = storageTeamId(actor);

  if (input.messageId) {
    const message = await getRawMessage(actor, input.messageId, client);
    if (!message || message.channel_id !== input.channelId || message.deleted_at) return { status: "notFound" };
    const rootMessage = message.root_message_id ? await getRawMessage(actor, message.root_message_id, client) : message;
    if (!rootMessage || rootMessage.channel_id !== input.channelId || rootMessage.root_message_id !== null || rootMessage.deleted_at) {
      return { status: "notFound" };
    }
    const { rows } = await client.query<{ created_at: Date | string; id: string; order_key: string }>(
      `
        SELECT m.id, m.created_at, ${pgUtcOrderKeySql("m.created_at")} AS order_key
        FROM chat_messages m
        WHERE m.team_id = $1
          AND m.channel_id = $2
          AND m.root_message_id IS NULL
          AND m.deleted_at IS NULL
          AND ${visibleChatMessageSql("m", "$5", "$6", "$7")}
          AND (m.created_at, m.id) < ($3::timestamptz, $4)
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT 1
      `,
      [
        teamId,
        input.channelId,
        rootMessage.order_key ?? iso(rootMessage.created_at),
        rootMessage.id,
        actor.id,
        e2eNotificationActorNameSqlPattern(),
        normalizedE2eNotificationViewerEmails(),
      ],
    );
    const updateResult = await client.query<{ last_read_order_key: string | null; last_viewed_at: Date | string | null }>(
      `
        UPDATE chat_channel_members
        SET
          last_read_at = $3,
          last_read_message_id = $4,
          manually_unread = true,
          last_viewed_at = ${monotonicMemberViewedAtSql("$5")}
        WHERE channel_id = $1 AND user_id = $2
        RETURNING last_viewed_at, ${pgUtcOrderKeySql("last_read_at")} AS last_read_order_key
      `,
      [input.channelId, actor.id, rows[0]?.order_key ?? rows[0]?.created_at ?? null, rows[0]?.id ?? null, readStateUpdatedAt],
    );
    const readStateVersion = iso(updateResult.rows[0]?.last_viewed_at);
    if (!readStateVersion) {
      return { status: "notFound" };
    }
    return ok({
      channelId: input.channelId,
      lastReadOrderKey: updateResult.rows[0]?.last_read_order_key ?? null,
      readStateVersion,
      targetMessageId: rootMessage.id,
      teamId,
      userId: actor.id,
    });
  }

  const { rows: latestRows } = await client.query<{ created_at: Date | string; id: string; order_key: string }>(
    `
      SELECT m.id, m.created_at, ${pgUtcOrderKeySql("m.created_at")} AS order_key
      FROM chat_messages m
      WHERE m.team_id = $1
        AND m.channel_id = $2
        AND m.root_message_id IS NULL
        AND m.deleted_at IS NULL
        AND ${visibleChatMessageSql("m", "$3", "$4", "$5")}
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT 1
    `,
    [
      teamId,
      input.channelId,
      actor.id,
      e2eNotificationActorNameSqlPattern(),
      normalizedE2eNotificationViewerEmails(),
    ],
  );
  const latestRootMessage = latestRows[0];
  if (!latestRootMessage) {
    return ok({
      channelId: input.channelId,
      lastReadOrderKey: null,
      readStateVersion: null,
      targetMessageId: null,
      teamId,
      userId: actor.id,
    });
  }
  const { rows } = await client.query<{ created_at: Date | string; id: string; order_key: string }>(
    `
      SELECT m.id, m.created_at, ${pgUtcOrderKeySql("m.created_at")} AS order_key
      FROM chat_messages m
      WHERE m.team_id = $1
        AND m.channel_id = $2
        AND m.root_message_id IS NULL
        AND m.deleted_at IS NULL
        AND ${visibleChatMessageSql("m", "$5", "$6", "$7")}
        AND (m.created_at, m.id) < ($3::timestamptz, $4)
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT 1
    `,
    [
      teamId,
      input.channelId,
      latestRootMessage.order_key ?? iso(latestRootMessage.created_at),
      latestRootMessage.id,
      actor.id,
      e2eNotificationActorNameSqlPattern(),
      normalizedE2eNotificationViewerEmails(),
    ],
  );
  const updateResult = await client.query<{ last_read_order_key: string | null; last_viewed_at: Date | string | null }>(
    `
      UPDATE chat_channel_members
      SET
        last_read_at = $3,
        last_read_message_id = $4,
        manually_unread = true,
        last_viewed_at = ${monotonicMemberViewedAtSql("$5")}
      WHERE channel_id = $1 AND user_id = $2
      RETURNING last_viewed_at, ${pgUtcOrderKeySql("last_read_at")} AS last_read_order_key
    `,
    [input.channelId, actor.id, rows[0]?.order_key ?? rows[0]?.created_at ?? null, rows[0]?.id ?? null, readStateUpdatedAt],
  );
  const readStateVersion = iso(updateResult.rows[0]?.last_viewed_at);
  if (!readStateVersion) {
    return { status: "notFound" };
  }
  return ok({
    channelId: input.channelId,
    lastReadOrderKey: updateResult.rows[0]?.last_read_order_key ?? null,
    readStateVersion,
    targetMessageId: latestRootMessage.id,
    teamId,
    userId: actor.id,
  });
}

export async function setChatThreadFollow(
  rootMessageId: string,
  following: boolean,
  actor: ChatActor,
): Promise<Outcome<{ thread: ChatThread }>> {
  const threadOutcome = await getChatThread(rootMessageId, actor);
  if (threadOutcome.status !== "ok") return threadOutcome;
  await pool.query(
    `
      INSERT INTO chat_thread_follows (root_message_id, user_id, following, last_viewed_at, updated_at)
      VALUES ($1, $2, $3, $4, $4)
      ON CONFLICT (root_message_id, user_id)
      DO UPDATE SET following = EXCLUDED.following, updated_at = EXCLUDED.updated_at
    `,
    [rootMessageId, actor.id, following, nowIso()],
  );
  return getChatThread(rootMessageId, actor);
}
