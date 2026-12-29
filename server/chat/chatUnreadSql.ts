import { archivedChatNotificationSql, visibleSystemNotificationMessageSql } from "../notifications/notificationIsolationPolicy";

type ChatUnreadMessageFactsSqlInput = {
  actorNamePatternParam: string;
  broadcastMentionParam: string;
  channelRelation: "displayable_channels" | "unread_channels";
  currentUserMentionParam: string;
  userIdParam: string;
  viewerEmailsParam: string;
};

function visibleMessageSql(messageSql: string, input: ChatUnreadMessageFactsSqlInput) {
  return visibleSystemNotificationMessageSql({
    actorNamePatternParam: input.actorNamePatternParam,
    messageSql,
    recipientUserIdParam: input.userIdParam,
    viewerEmailsParam: input.viewerEmailsParam,
  });
}

function visibleThreadRootSql(messageSql: string, input: ChatUnreadMessageFactsSqlInput) {
  return `(
    ${messageSql}.root_message_id IS NULL
    OR EXISTS (
      SELECT 1
      FROM chat_messages visible_thread_root
      WHERE visible_thread_root.id = ${messageSql}.root_message_id
        AND visible_thread_root.team_id = ${messageSql}.team_id
        AND visible_thread_root.channel_id = ${messageSql}.channel_id
        AND visible_thread_root.root_message_id IS NULL
        AND visible_thread_root.deleted_at IS NULL
        AND ${visibleMessageSql("visible_thread_root", input)}
    )
  )`;
}

function notificationProjectionEventIdSql(messageSql: string) {
  return `NULLIF(${messageSql}.system_metadata->>'notificationEventId', '')`;
}

export function unreadSystemNotificationProjectionSql(messageSql: string, input: { userIdParam: string }) {
  const eventIdSql = notificationProjectionEventIdSql(messageSql);
  return `(
    ${messageSql}.source = 'system'
    AND ${eventIdSql} IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM notification_receipts projection_receipt
      INNER JOIN notification_events projection_event
        ON projection_event.id = projection_receipt.event_id
       AND projection_event.team_id = ${messageSql}.team_id
      WHERE projection_receipt.event_id = ${eventIdSql}
        AND projection_receipt.recipient_user_id = ${input.userIdParam}
        AND projection_receipt.read_at IS NULL
    )
  )`;
}

export function effectiveLastReadAtSql(memberAlias: string, anchorAlias: string) {
  return `CASE
    WHEN ${anchorAlias}.id IS NOT NULL
      AND ${memberAlias}.last_read_at IS NOT NULL
      AND date_trunc('milliseconds', ${anchorAlias}.created_at) = ${memberAlias}.last_read_at
      AND ${anchorAlias}.created_at > ${memberAlias}.last_read_at
    THEN ${anchorAlias}.created_at
    ELSE ${memberAlias}.last_read_at
  END`;
}

export function effectiveAnchorLastReadAtSql(input: {
  channelIdSql: string;
  lastReadAtSql: string;
  lastReadMessageIdSql: string;
}) {
  return `COALESCE(
    (
      SELECT read_anchor.created_at
      FROM chat_messages read_anchor
      WHERE read_anchor.id = ${input.lastReadMessageIdSql}
        AND read_anchor.channel_id = ${input.channelIdSql}
        AND read_anchor.root_message_id IS NULL
        AND ${input.lastReadAtSql} IS NOT NULL
        AND date_trunc('milliseconds', read_anchor.created_at) = ${input.lastReadAtSql}
        AND read_anchor.created_at > ${input.lastReadAtSql}
      LIMIT 1
    ),
    ${input.lastReadAtSql}
  )`;
}

export function readWatermarkAdvancesSql(input: {
  currentLastReadAtSql: string;
  currentLastReadMessageIdSql: string;
  incomingLastReadAtSql: string;
  incomingLastReadMessageIdSql: string;
}) {
  return `(
    ${input.currentLastReadAtSql} IS NULL
    OR ${input.currentLastReadAtSql} < ${input.incomingLastReadAtSql}
    OR (
      ${input.currentLastReadAtSql} = ${input.incomingLastReadAtSql}
      AND ${input.currentLastReadMessageIdSql} IS NOT NULL
      AND (
        ${input.incomingLastReadMessageIdSql} IS NULL
        OR ${input.currentLastReadMessageIdSql} < ${input.incomingLastReadMessageIdSql}
      )
    )
  )`;
}

export function readWatermarkCoversSql(input: {
  currentLastReadAtSql: string;
  currentLastReadMessageIdSql: string;
  incomingLastReadAtSql: string;
  incomingLastReadMessageIdSql: string;
}) {
  return `(
    ${input.currentLastReadAtSql} IS NULL
    OR ${input.currentLastReadAtSql} < ${input.incomingLastReadAtSql}
    OR (
      ${input.currentLastReadAtSql} = ${input.incomingLastReadAtSql}
      AND (
        ${input.incomingLastReadMessageIdSql} IS NULL
        OR (
          ${input.currentLastReadMessageIdSql} IS NOT NULL
          AND ${input.currentLastReadMessageIdSql} <= ${input.incomingLastReadMessageIdSql}
        )
      )
    )
  )`;
}

export function afterReadWatermarkSql(input: {
  lastReadAtSql: string;
  lastReadMessageIdSql: string;
  messageSql: string;
}) {
  return `(
    ${input.lastReadAtSql} IS NULL
    OR (
      ${input.lastReadMessageIdSql} IS NOT NULL
      AND (${input.messageSql}.created_at, ${input.messageSql}.id) > (${input.lastReadAtSql}, ${input.lastReadMessageIdSql})
    )
    OR (
      ${input.lastReadMessageIdSql} IS NULL
      AND ${input.messageSql}.created_at > ${input.lastReadAtSql}
    )
  )`;
}

export function atOrBeforeReadWatermarkSql(input: {
  messageSql: string;
  readThroughAtSql: string;
  readThroughMessageIdSql: string;
}) {
  return `(
    (
      ${input.readThroughMessageIdSql} IS NOT NULL
      AND (${input.messageSql}.created_at, ${input.messageSql}.id) <= (${input.readThroughAtSql}, ${input.readThroughMessageIdSql})
    )
    OR (
      ${input.readThroughMessageIdSql} IS NULL
      AND ${input.messageSql}.created_at <= ${input.readThroughAtSql}
    )
  )`;
}

export function manualUnreadMainTargetCandidateSql(input: {
  actorNamePatternParam: string;
  channelIdSql: string;
  lastReadAtSql: string;
  lastReadMessageIdSql: string;
  teamIdParam: string;
  userIdParam: string;
  viewerEmailsParam: string;
}) {
  const visibleSql = visibleSystemNotificationMessageSql({
    actorNamePatternParam: input.actorNamePatternParam,
    messageSql: "m",
    recipientUserIdParam: input.userIdParam,
    viewerEmailsParam: input.viewerEmailsParam,
  });
  return `
    SELECT candidate.id, candidate.created_at, candidate.source
    FROM (
      SELECT
        m.id,
        m.created_at,
        m.source,
        0 AS candidate_rank,
        row_number() OVER (ORDER BY m.created_at ASC, m.id ASC) AS row_rank
      FROM chat_messages m
      WHERE m.team_id = ${input.teamIdParam}
        AND m.channel_id = ${input.channelIdSql}
        AND m.root_message_id IS NULL
        AND m.deleted_at IS NULL
        AND ${visibleSql}
        AND NULLIF(m.system_metadata->>'notificationEventId', '') IS NULL
        AND ${afterReadWatermarkSql({
          lastReadAtSql: input.lastReadAtSql,
          lastReadMessageIdSql: input.lastReadMessageIdSql,
          messageSql: "m",
        })}
      UNION ALL
      SELECT
        m.id,
        m.created_at,
        m.source,
        1 AS candidate_rank,
        row_number() OVER (ORDER BY m.created_at DESC, m.id DESC) AS row_rank
      FROM chat_messages m
      WHERE m.team_id = ${input.teamIdParam}
        AND m.channel_id = ${input.channelIdSql}
        AND m.root_message_id IS NULL
        AND m.deleted_at IS NULL
        AND ${visibleSql}
    ) candidate
    WHERE candidate.row_rank = 1
    ORDER BY candidate.candidate_rank ASC
    LIMIT 1
  `;
}

function unreadMainMessageSql(messageSql: string, input: ChatUnreadMessageFactsSqlInput) {
  const eventIdSql = notificationProjectionEventIdSql(messageSql);
  return `(
    ${unreadSystemNotificationProjectionSql(messageSql, input)}
    OR (
      ${eventIdSql} IS NULL
      AND ${afterReadWatermarkSql({
        lastReadAtSql: effectiveLastReadAtSql("cm", "read_anchor"),
        lastReadMessageIdSql: "cm.last_read_message_id",
        messageSql,
      })}
    )
  )`;
}

export function chatUnreadMessageFactsSql(input: ChatUnreadMessageFactsSqlInput) {
  return `
    SELECT
      m.channel_id,
      m.id AS message_id,
      m.root_message_id,
      m.created_at,
      m.root_message_id IS NULL AS is_main,
      dc.type = 'direct' AND dc.system_kind IS NULL AS is_direct,
      m.body LIKE ${input.currentUserMentionParam} AS mentions_current_user,
      m.body ~* ${input.broadcastMentionParam} AS mentions_everyone,
      CASE
        WHEN dc.type = 'direct' AND dc.system_kind IS NULL THEN 1
        WHEN m.body LIKE ${input.currentUserMentionParam} THEN 2
        WHEN m.body ~* ${input.broadcastMentionParam} THEN 3
        WHEN dc.system_kind IS NOT NULL OR m.source = 'system' THEN 4
        ELSE 5
      END AS priority,
      CASE
        WHEN dc.type = 'direct' AND dc.system_kind IS NULL THEN 'direct'
        WHEN m.body LIKE ${input.currentUserMentionParam} THEN 'mention_me'
        WHEN m.body ~* ${input.broadcastMentionParam} THEN 'mention_all'
        WHEN dc.system_kind IS NOT NULL OR m.source = 'system' THEN 'system'
        ELSE 'normal'
      END AS reason
    FROM (
      SELECT cm.id, cm.team_id, cm.channel_id, cm.root_message_id, cm.author_user_id,
        cm.created_at, cm.deleted_at, cm.source, cm.system_metadata,
        CASE WHEN ${archivedChatNotificationSql("cm")} THEN '' ELSE cm.body END AS body
      FROM chat_messages cm
    ) m
    INNER JOIN chat_channel_members cm
      ON cm.channel_id = m.channel_id AND cm.user_id = ${input.userIdParam}
    LEFT JOIN chat_messages read_anchor
      ON read_anchor.id = cm.last_read_message_id
     AND read_anchor.channel_id = cm.channel_id
     AND read_anchor.root_message_id IS NULL
    INNER JOIN ${input.channelRelation} dc ON dc.id = m.channel_id
    LEFT JOIN chat_thread_follows f
      ON f.root_message_id = m.root_message_id AND f.user_id = ${input.userIdParam}
    WHERE m.author_user_id <> ${input.userIdParam}
      AND m.deleted_at IS NULL
      AND ${visibleMessageSql("m", input)}
      AND (
        (
          m.root_message_id IS NULL
          AND ${unreadMainMessageSql("m", input)}
        )
        OR (
          m.root_message_id IS NOT NULL
          AND (f.last_viewed_at IS NULL OR m.created_at > f.last_viewed_at)
          AND ${visibleThreadRootSql("m", input)}
          AND (
            f.following = true
            OR m.body LIKE ${input.currentUserMentionParam}
            OR m.body ~* ${input.broadcastMentionParam}
            OR (
              f.user_id IS NULL
              AND EXISTS (
                SELECT 1
                FROM chat_messages mention
                WHERE mention.root_message_id = m.root_message_id
                  AND mention.author_user_id <> ${input.userIdParam}
                  AND mention.deleted_at IS NULL
                  AND (
                    mention.body LIKE ${input.currentUserMentionParam}
                    OR mention.body ~* ${input.broadcastMentionParam}
                  )
                  AND ${visibleMessageSql("mention", input)}
              )
            )
          )
        )
      )
  `;
}
