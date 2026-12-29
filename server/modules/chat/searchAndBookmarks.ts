import { addDaysToIsoDate, hasExecutableChatSearch, parseChatSearchQuery } from "@orf/contracts/chat/chatSearchSyntax";
import type {
  ChatChannel,
  ChatChannelType,
  ChatMessage,
  ChatSearchResult,
} from "@orf/contracts/types/orf";
import { publishChatMessageMutationRealtime } from "../../chat/chatMessageRealtime";
import { pool } from "../../db/client";
import {
  archivedChatNotificationSql,
  e2eNotificationActorNameSqlPattern,
  normalizedE2eNotificationViewerEmails,
} from "../notifications/isolationPolicy";
import {
  type ChatActor,
  type MessageRow,
  type Outcome,
  nowIso,
  ok,
  storageTeamId,
} from "../../repositories/chatRepositoryModel";
import {
  buildChannels,
  buildMessages,
  canManageChannel,
  getChannelRecipientIds,
  getMessageById,
  getRawMessage,
  getVisibleChannel,
  hasReadableChannel,
  listVisibleChannelRows,
  pgUtcOrderKeySql,
  preparePublicChannels,
  visibleChatMessageSql,
} from "./shared";

function escapeLikePattern(value: string) {
  return value.replace(/[\\%_]/g, "\\$&");
}

export async function setChatMessagePin(
  input: { channelId: string; messageId: string; pinned: boolean },
  actor: ChatActor,
): Promise<Outcome<{ message: ChatMessage }>> {
  if (!actor.canRead || !actor.canWrite) return { status: "forbidden" };
  if (!(await hasReadableChannel(actor, input.channelId))) return { status: "notFound" };
  const message = await getRawMessage(actor, input.messageId);
  if (!message || message.channel_id !== input.channelId || message.deleted_at) return { status: "notFound" };
  if (!(await canManageChannel(actor, input.channelId))) return { status: "forbidden" };

  if (input.pinned) {
    await pool.query(
      `
        INSERT INTO chat_message_pins (message_id, channel_id, pinned_by, pinned_at)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (message_id)
        DO UPDATE SET pinned_by = EXCLUDED.pinned_by, pinned_at = EXCLUDED.pinned_at
      `,
      [input.messageId, input.channelId, actor.id, nowIso()],
    );
  } else {
    await pool.query("DELETE FROM chat_message_pins WHERE message_id = $1 AND channel_id = $2", [input.messageId, input.channelId]);
  }

  const updated = await getMessageById(actor, input.messageId);
  if (!updated) return { status: "notFound" };
  const recipients = await getChannelRecipientIds(storageTeamId(actor), input.channelId);
  publishChatMessageMutationRealtime({
    eventType: "message.updated",
    teamId: storageTeamId(actor),
    channelId: input.channelId,
    actorUserId: actor.id,
    messageId: input.messageId,
    rootMessageId: updated.rootMessageId ?? null,
    recipientUserIds: recipients,
  });
  return ok({ message: updated });
}

export async function setChatMessageSaved(
  input: { channelId: string; messageId: string; saved: boolean },
  actor: ChatActor,
): Promise<Outcome<{ message: ChatMessage }>> {
  if (!actor.canRead) return { status: "forbidden" };
  if (!(await hasReadableChannel(actor, input.channelId))) return { status: "notFound" };
  const message = await getRawMessage(actor, input.messageId);
  if (!message || message.channel_id !== input.channelId || message.deleted_at) return { status: "notFound" };

  if (input.saved) {
    await pool.query(
      `
        INSERT INTO chat_message_saves (message_id, user_id, saved_at)
        VALUES ($1, $2, $3)
        ON CONFLICT (message_id, user_id)
        DO UPDATE SET saved_at = EXCLUDED.saved_at
      `,
      [input.messageId, actor.id, nowIso()],
    );
  } else {
    await pool.query("DELETE FROM chat_message_saves WHERE message_id = $1 AND user_id = $2", [input.messageId, actor.id]);
  }

  const updated = await getMessageById(actor, input.messageId);
  if (!updated) return { status: "notFound" };
  publishChatMessageMutationRealtime({
    teamId: storageTeamId(actor),
    recipientUserIds: [actor.id],
    actorUserId: actor.id,
    channelId: input.channelId,
    eventType: "message.updated",
    messageId: updated.id,
    rootMessageId: updated.rootMessageId ?? null,
  });
  return ok({ message: updated });
}

export async function listPinnedChatMessages(
  channelId: string,
  actor: ChatActor,
): Promise<Outcome<{ results: ChatSearchResult[] }>> {
  if (!actor.canRead) return { status: "forbidden" };
  const channel = await getVisibleChannel(actor, channelId);
  if (!channel) return { status: "notFound" };

  const { rows } = await pool.query<MessageRow>(
    `
      SELECT m.id, m.channel_id, m.author_user_id, u.name AS author_name, u.avatar_object_key AS author_avatar_object_key,
             u.avatar_updated_at AS author_avatar_updated_at, m.body, m.root_message_id, m.parent_message_id,
             m.source, m.system_metadata, m.created_at, ${pgUtcOrderKeySql("m.created_at")} AS order_key,
             m.updated_at, m.edited_at, m.deleted_at, m.deleted_by
      FROM chat_message_pins p
      INNER JOIN chat_messages m ON m.id = p.message_id
      INNER JOIN users u ON u.id = m.author_user_id
      WHERE p.channel_id = $1
        AND m.team_id = $2
        AND m.deleted_at IS NULL
        AND ${visibleChatMessageSql("m", "$3", "$4", "$5")}
      ORDER BY p.pinned_at DESC, m.id DESC
      LIMIT 100
    `,
    [
      channelId,
      storageTeamId(actor),
      actor.id,
      e2eNotificationActorNameSqlPattern(),
      normalizedE2eNotificationViewerEmails(),
    ],
  );
  const messages = await buildMessages(rows, actor);
  return ok({ results: messages.map((message) => ({ channel, message })) });
}

export async function listSavedChatMessages(actor: ChatActor): Promise<Outcome<{ results: ChatSearchResult[] }>> {
  if (!actor.canRead) return { status: "forbidden" };
  const teamId = storageTeamId(actor);
  await preparePublicChannels(teamId);
  const { rows } = await pool.query<MessageRow & { channel_id_for_channel: string }>(
    `
      SELECT m.id, m.channel_id, m.author_user_id, u.name AS author_name, u.avatar_object_key AS author_avatar_object_key,
             u.avatar_updated_at AS author_avatar_updated_at, m.body, m.root_message_id, m.parent_message_id,
             m.source, m.system_metadata, m.created_at, ${pgUtcOrderKeySql("m.created_at")} AS order_key,
             m.updated_at, m.edited_at, m.deleted_at, m.deleted_by,
             c.id AS channel_id_for_channel
      FROM chat_message_saves s
      INNER JOIN chat_messages m ON m.id = s.message_id
      INNER JOIN chat_channels c ON c.id = m.channel_id
      INNER JOIN chat_channel_members cm ON cm.channel_id = c.id AND cm.user_id = $2
      INNER JOIN users u ON u.id = m.author_user_id
      WHERE m.team_id = $1
        AND s.user_id = $2::uuid
        AND m.deleted_at IS NULL
        AND c.archived_at IS NULL
        AND ${visibleChatMessageSql("m", "$2", "$3", "$4")}
      ORDER BY s.saved_at DESC, m.id DESC
      LIMIT 100
    `,
    [teamId, actor.id, e2eNotificationActorNameSqlPattern(), normalizedE2eNotificationViewerEmails()],
  );
  const messages = await buildMessages(rows, actor);
  const uniqueChannelRows = await listVisibleChannelRows(actor);
  const channelsById = new Map((await buildChannels(uniqueChannelRows, actor)).map((channel) => [channel.id, channel]));
  return ok({
    results: messages.flatMap((message) => {
      const channel = channelsById.get(message.channelId);
      return channel ? [{ channel, message }] : [];
    }),
  });
}

export async function searchChatMessages(
  input: { channelId?: string; q: string; type?: ChatChannelType },
  actor: ChatActor,
): Promise<Outcome<{ results: ChatSearchResult[] }>> {
  if (!actor.canRead) return { status: "forbidden" };
  const parsedQuery = parseChatSearchQuery(input.q);
  if (!hasExecutableChatSearch(parsedQuery)) return ok({ results: [] });
  const teamId = storageTeamId(actor);
  await preparePublicChannels(teamId);
  const params: unknown[] = [teamId, actor.id];
  const clauses: string[] = [];
  const pushParam = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };
  if (parsedQuery.text.length >= 2) {
    const param = pushParam(`%${escapeLikePattern(parsedQuery.text)}%`);
    clauses.push(`
      CASE WHEN ${archivedChatNotificationSql("m")}
      THEN m.system_metadata->>'title' ILIKE ${param} ESCAPE '\\'
      ELSE (
        m.body ILIKE ${param} ESCAPE '\\'
        OR EXISTS (
          SELECT 1
          FROM chat_attachments a
          WHERE a.team_id = m.team_id
            AND a.message_id = m.id
            AND a.file_name ILIKE ${param} ESCAPE '\\'
        )
      ) END
    `);
  }
  if (parsedQuery.authorQuery) {
    const param = pushParam(`%${escapeLikePattern(parsedQuery.authorQuery)}%`);
    clauses.push(`(u.name ILIKE ${param} ESCAPE '\\' OR u.email ILIKE ${param} ESCAPE '\\')`);
  }
  if (parsedQuery.channelQuery) {
    const param = pushParam(`%${escapeLikePattern(parsedQuery.channelQuery)}%`);
    clauses.push(`(c.display_name ILIKE ${param} ESCAPE '\\' OR COALESCE(c.name, '') ILIKE ${param} ESCAPE '\\')`);
  }
  if (parsedQuery.attachment) {
    clauses.push(`
      NOT ${archivedChatNotificationSql("m")} AND EXISTS (
        SELECT 1
        FROM chat_attachments a
        WHERE a.team_id = m.team_id
          AND a.message_id = m.id
          ${parsedQuery.attachment === "image" ? "AND a.mime_type ILIKE 'image/%'" : ""}
      )
    `);
  }
  if (parsedQuery.afterDate) {
    clauses.push(`m.created_at >= ${pushParam(`${parsedQuery.afterDate}T00:00:00.000Z`)}::timestamptz`);
  }
  if (parsedQuery.beforeDate) {
    clauses.push(`m.created_at < ${pushParam(`${addDaysToIsoDate(parsedQuery.beforeDate, 1)}T00:00:00.000Z`)}::timestamptz`);
  }
  if (input.channelId) {
    clauses.push(`c.id = ${pushParam(input.channelId)}`);
  }
  if (input.type) {
    clauses.push(`c.type = ${pushParam(input.type)}`);
  }
  const searchClause = clauses.length > 0 ? `AND ${clauses.join("\n        AND ")}` : "";
  const visibilityClause = visibleChatMessageSql(
    "m",
    "$2",
    pushParam(e2eNotificationActorNameSqlPattern()),
    pushParam(normalizedE2eNotificationViewerEmails()),
  );
  type SearchRow = MessageRow & {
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
  };
  const { rows } = await pool.query<SearchRow>(
    `
      SELECT m.id, m.channel_id, m.author_user_id, u.name AS author_name, u.avatar_object_key AS author_avatar_object_key,
             u.avatar_updated_at AS author_avatar_updated_at, m.body, m.root_message_id, m.parent_message_id,
             m.source, m.system_metadata, m.created_at, ${pgUtcOrderKeySql("m.created_at")} AS order_key,
             m.updated_at, m.edited_at, m.deleted_at, m.deleted_by,
             c.type AS channel_type, c.name AS channel_name, c.integration_provider AS channel_integration_provider, c.system_kind AS channel_system_kind,
             c.system_recipient_user_id AS channel_system_recipient_user_id, c.display_name AS channel_display_name, c.purpose AS channel_purpose,
             c.project_id AS channel_project_id, p.name AS channel_project_name, c.header AS channel_header, c.created_by AS channel_created_by, c.created_at AS channel_created_at,
             c.updated_at AS channel_updated_at, c.archived_at AS channel_archived_at
      FROM chat_messages m
      INNER JOIN chat_channels c ON c.id = m.channel_id
      LEFT JOIN projects p ON p.id = c.project_id AND p.team_id = c.team_id
      INNER JOIN chat_channel_members cm ON cm.channel_id = c.id AND cm.user_id = $2
      INNER JOIN users u ON u.id = m.author_user_id
      WHERE m.team_id = $1
        AND m.deleted_at IS NULL
        AND c.archived_at IS NULL
        AND ${visibilityClause}
        ${searchClause}
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT 50
    `,
    params,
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
  const messages = await buildMessages(messageRows, actor);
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
  const channelsById = new Map((await buildChannels(channelRows, actor)).map((channel) => [channel.id, channel]));
  return ok({
    results: messages.flatMap((message) => {
      const channel = channelsById.get(message.channelId);
      return channel ? [{ channel, message }] : [];
    }),
  });
}
