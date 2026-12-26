import type {
  ChatBootstrap,
  ChatChannel,
  ProjectChatChannel,
} from "@orf/contracts/types/orf";
import { publishChatChannelRealtime } from "../../chat/chatChannelRealtime";
import { and, eq } from "drizzle-orm";
import { chatChannels } from "../../db/schema";
import type { ProjectReferenceCheck } from "../projects";
import { pool } from "../../db/client";
import { readChatSettings } from "../../settings/chatSettings";
import {
  CHAT_DIRECT_MEMBER_COUNT,
  DEFAULT_PUBLIC_CHANNEL_NAME,
  type ChatActor,
  type Outcome,
  iso,
  makeId,
  normalizeChannelName,
  nowIso,
  ok,
  stableConversationName,
  storageTeamId,
} from "../../repositories/chatRepositoryModel";
import {
  addChannelMembersInternal,
  buildChannels,
  canManageChannel,
  ensureActivePublicChannelMemberships,
  getChannelRecipientIds,
  getVisibleChannel,
  listActiveTeamUsers,
  listVisibleChannelRows,
  preparePublicChannels,
} from "./shared";

export const hasChatProjectReference: ProjectReferenceCheck = async (tx, { projectId, storageScopeId }) => {
  const [row] = await tx.select({ id: chatChannels.id }).from(chatChannels)
    .where(and(eq(chatChannels.teamId, storageScopeId), eq(chatChannels.projectId, projectId))).limit(1);
  return Boolean(row);
};

async function findActiveDirectChannelIdByMemberIds(teamId: string, memberIds: string[], preferredName: string) {
  const orderedMemberIds = [...memberIds].sort();
  if (orderedMemberIds.length !== CHAT_DIRECT_MEMBER_COUNT) return null;
  const { rows } = await pool.query<{ id: string }>(
    `
      WITH direct_channels AS (
        SELECT
          c.id,
          c.name,
          c.created_at,
          c.updated_at,
          array_agg(DISTINCT cm.user_id::text ORDER BY cm.user_id::text) AS member_ids,
          count(DISTINCT cm.user_id)::int AS member_count,
          count(DISTINCT msg.id)::int AS message_count,
          max(msg.created_at) AS latest_message_at
        FROM chat_channels c
        INNER JOIN chat_channel_members cm ON cm.channel_id = c.id
        LEFT JOIN chat_messages msg ON msg.channel_id = c.id
        WHERE c.team_id = $1
          AND c.type = 'direct'
          AND c.system_kind IS NULL
          AND c.archived_at IS NULL
        GROUP BY c.id
      )
      SELECT id
      FROM direct_channels
      WHERE member_count = $3
        AND member_ids = $2::text[]
      ORDER BY (name = $4) DESC, message_count DESC, latest_message_at DESC NULLS LAST, updated_at DESC, created_at ASC, id
      LIMIT 1
    `,
    [teamId, orderedMemberIds, CHAT_DIRECT_MEMBER_COUNT, preferredName],
  );
  return rows[0]?.id ?? null;
}

export async function getVisibleChatChannel(actor: ChatActor, channelId: string): Promise<ChatChannel | null> {
  return getVisibleChannel(actor, channelId);
}

export async function getChatBootstrap(actor: ChatActor): Promise<ChatBootstrap> {
  const settings = await readChatSettings();
  const teamId = storageTeamId(actor);
  if (!actor.canRead) {
    return {
      teamId,
      channels: [],
      settings,
      users: [],
      permissions: {
        canCreatePrivateChannel: actor.canCreatePrivateChannel,
        canCreatePublicChannel: actor.canCreatePublicChannel,
        canManageAnyChannel: actor.canManageAnyChannel,
        canManageAnyMembers: actor.canManageAnyMembers,
        canRead: false,
        canWrite: actor.canWrite,
      },
    };
  }

  const [users, channelRows] = await Promise.all([listActiveTeamUsers(teamId), listVisibleChannelRows(actor)]);
  const channels = await buildChannels(channelRows, actor);
  return {
    teamId,
    channels,
    settings,
    users,
    permissions: {
      canCreatePrivateChannel: actor.canCreatePrivateChannel,
      canCreatePublicChannel: actor.canCreatePublicChannel,
      canManageAnyChannel: actor.canManageAnyChannel,
      canManageAnyMembers: actor.canManageAnyMembers,
      canRead: actor.canRead,
      canWrite: actor.canWrite,
    },
  };
}

export async function listProjectChatChannels(
  projectId: string,
  actor: ChatActor,
): Promise<Outcome<{ channels: ProjectChatChannel[] }>> {
  if (!actor.canRead) return { status: "forbidden" };
  const normalizedProjectId = projectId.trim();
  if (!normalizedProjectId) return { status: "invalid" };

  const teamId = storageTeamId(actor);
  await preparePublicChannels(teamId);
  const { rows } = await pool.query<{
    display_name: string;
    id: string;
    member_count: number | string;
    project_id: string;
    project_name: string | null;
    type: "public" | "private";
    updated_at: Date | string;
  }>(
    `
      SELECT
        c.id,
        c.type,
        c.display_name,
        c.project_id,
        p.name AS project_name,
        c.updated_at,
        (
          SELECT count(*)::int
          FROM chat_channel_members cm
          WHERE cm.channel_id = c.id
        ) AS member_count
      FROM chat_channels c
      INNER JOIN chat_channel_members m ON m.channel_id = c.id AND m.user_id = $3
      LEFT JOIN projects p ON p.id = c.project_id AND p.team_id = c.team_id
      WHERE c.team_id = $1
        AND c.project_id = $2
        AND c.system_kind IS NULL
        AND c.type IN ('public', 'private')
        AND c.archived_at IS NULL
      ORDER BY c.updated_at DESC, c.created_at ASC, c.id
    `,
    [teamId, normalizedProjectId, actor.id],
  );

  return ok({
    channels: rows.map((row) => ({
      displayName: row.display_name,
      id: row.id,
      memberCount: Number(row.member_count ?? 0),
      projectId: row.project_id,
      projectName: row.project_name,
      type: row.type,
      updatedAt: iso(row.updated_at) ?? nowIso(),
    })),
  });
}

export async function createChatChannel(
  input: {
    displayName: string;
    header?: string;
    integrationProvider?: ChatChannel["integrationProvider"];
    memberUserIds?: string[];
    name?: string;
    projectId?: string | null;
    purpose?: string;
    type: "public" | "private";
  },
  actor: ChatActor,
): Promise<Outcome<{ channel: ChatChannel }>> {
  if (!actor.canRead) return { status: "forbidden" };
  if (input.type === "public" && !actor.canCreatePublicChannel) return { status: "forbidden" };
  if (input.type === "private" && !actor.canCreatePrivateChannel) return { status: "forbidden" };

  const displayName = input.displayName.trim();
  if (!displayName) return { status: "invalid" };
  const name = normalizeChannelName(input.name?.trim() || displayName);
  if (!name) return { status: "invalid" };
  const now = nowIso();
  const id = makeId("chat-channel");
  const teamId = storageTeamId(actor);
  const projectId = input.projectId?.trim() || null;
  if (projectId) {
    const project = await pool.query<{ id: string }>(
      "SELECT id FROM projects WHERE team_id = $1 AND id = $2 LIMIT 1",
      [teamId, projectId],
    );
    if (!project.rows[0]) return { status: "invalid" };
  }

  try {
    await pool.query(
      `
        INSERT INTO chat_channels (id, team_id, type, name, integration_provider, display_name, purpose, header, project_id, created_by, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)
      `,
      [
        id,
        teamId,
        input.type,
        name,
        input.integrationProvider ?? null,
        displayName,
        input.purpose?.trim() ?? "",
        input.header?.trim() ?? "",
        projectId,
        actor.id,
        now,
      ],
    );
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "23505") {
      return { status: "conflict" };
    }
    throw error;
  }

  if (input.type === "public") {
    await ensureActivePublicChannelMemberships(teamId);
  } else {
    const memberIds = Array.from(new Set([actor.id, ...(input.memberUserIds ?? [])].filter(Boolean)));
    await addChannelMembersInternal({
      channelId: id,
      memberUserIds: memberIds,
      ownerUserId: actor.id,
      teamId,
    });
  }

  const channel = await getVisibleChannel(actor, id);
  if (!channel) return { status: "notFound" };
  const recipients = await getChannelRecipientIds(teamId, id);
  publishChatChannelRealtime({
    eventType: "channel.created",
    teamId,
    channelId: id,
    actorUserId: actor.id,
    recipientUserIds: recipients,
  });
  return ok({ channel });
}

export async function createDirectChannel(
  input: { userIds: string[] },
  actor: ChatActor,
): Promise<Outcome<{ channel: ChatChannel }>> {
  if (!actor.canRead || !actor.canWrite) return { status: "forbidden" };
  const memberIds = Array.from(new Set([actor.id, ...input.userIds].filter(Boolean))).sort();
  if (memberIds.length !== CHAT_DIRECT_MEMBER_COUNT) return { status: "invalid" };

  const teamId = storageTeamId(actor);
  const name = stableConversationName("dm", memberIds);
  const activeUsers = await listActiveTeamUsers(teamId);
  const activeUserIds = new Set(activeUsers.map((user) => user.id));
  if (memberIds.some((id) => !activeUserIds.has(id))) return { status: "notFound" };

  const existingChannelId = await findActiveDirectChannelIdByMemberIds(teamId, memberIds, name);
  if (existingChannelId) {
    const channel = await getVisibleChannel(actor, existingChannelId);
    return channel ? ok({ channel }) : { status: "forbidden" };
  }

  const now = nowIso();
  const id = makeId("chat-channel");
  try {
    await pool.query(
      `
        INSERT INTO chat_channels (id, team_id, type, name, display_name, purpose, header, created_by, created_at, updated_at)
        VALUES ($1, $2, 'direct', $3, '', '', '', $4, $5, $5)
      `,
      [id, teamId, name, actor.id, now],
    );
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "23505") {
      const conflict = await pool.query<{ id: string }>(
        "SELECT id FROM chat_channels WHERE team_id = $1 AND name = $2 AND archived_at IS NULL",
        [teamId, name],
      );
      const channel = conflict.rows[0]?.id ? await getVisibleChannel(actor, conflict.rows[0].id) : null;
      return channel ? ok({ channel }) : { status: "conflict" };
    }
    throw error;
  }
  const channelId = id;
  await addChannelMembersInternal({ channelId, memberUserIds: memberIds, ownerUserId: actor.id, teamId });

  const channel = await getVisibleChannel(actor, channelId);
  if (!channel) return { status: "notFound" };
  const recipients = await getChannelRecipientIds(teamId, channelId);
  publishChatChannelRealtime({
    eventType: "channel.created",
    teamId,
    channelId,
    actorUserId: actor.id,
    recipientUserIds: recipients,
  });
  return ok({ channel });
}

export async function updateChatChannel(
  channelId: string,
  input: {
    displayName?: string;
    favorite?: boolean;
    header?: string;
    muted?: boolean;
    name?: string;
    projectId?: string | null;
    purpose?: string;
  },
  actor: ChatActor,
): Promise<Outcome<{ channel: ChatChannel }>> {
  if (!actor.canRead) return { status: "forbidden" };
  const channel = await getVisibleChannel(actor, channelId);
  if (!channel) return { status: "notFound" };

  if (input.favorite !== undefined || input.muted !== undefined) {
    await pool.query(
      `
        UPDATE chat_channel_members
        SET favorite = COALESCE($3, favorite), muted = COALESCE($4, muted)
        WHERE channel_id = $1 AND user_id = $2
      `,
      [channelId, actor.id, input.favorite ?? null, input.muted ?? null],
    );
  }

  const metadataChanged =
    input.displayName !== undefined
    || input.header !== undefined
    || input.name !== undefined
    || input.projectId !== undefined
    || input.purpose !== undefined;
  if (metadataChanged) {
    if (channel.systemKind) return { status: "forbidden" };
    const isDirect = channel.type === "direct";
    if (isDirect && (
      input.displayName !== undefined
      || input.name !== undefined
      || input.projectId !== undefined
      || input.purpose !== undefined
    )) {
      return { status: "forbidden" };
    }
    if (!isDirect && !(await canManageChannel(actor, channelId))) return { status: "forbidden" };
    const displayName = input.displayName?.trim();
    const name = input.name === undefined ? undefined : normalizeChannelName(input.name);
    const projectIdChanged = input.projectId !== undefined;
    const projectId = projectIdChanged ? input.projectId?.trim() || null : null;
    if ((input.displayName !== undefined && !displayName) || (input.name !== undefined && !name)) return { status: "invalid" };
    if (projectId) {
      const project = await pool.query<{ id: string }>(
        "SELECT id FROM projects WHERE team_id = $1 AND id = $2 LIMIT 1",
        [storageTeamId(actor), projectId],
      );
      if (!project.rows[0]) return { status: "invalid" };
    }

    try {
      await pool.query(
        `
          UPDATE chat_channels
          SET display_name = COALESCE($2, display_name),
              name = COALESCE($3, name),
              purpose = COALESCE($4, purpose),
              header = COALESCE($5, header),
              project_id = CASE WHEN $6::boolean THEN $7 ELSE project_id END,
              updated_at = $8
          WHERE id = $1
        `,
        [
          channelId,
          displayName ?? null,
          name ?? null,
          input.purpose?.trim() ?? null,
          input.header?.trim() ?? null,
          projectIdChanged,
          projectId,
          nowIso(),
        ],
      );
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "23505") {
        return { status: "conflict" };
      }
      throw error;
    }
  }

  const updated = await getVisibleChannel(actor, channelId);
  if (!updated) return { status: "notFound" };
  const recipients = metadataChanged ? await getChannelRecipientIds(storageTeamId(actor), channelId) : [actor.id];
  publishChatChannelRealtime({
    eventType: "channel.updated",
    teamId: storageTeamId(actor),
    channelId,
    actorUserId: actor.id,
    recipientUserIds: recipients,
  });
  return ok({ channel: updated });
}

export async function archiveChatChannel(channelId: string, actor: ChatActor): Promise<Outcome<{ channelId: string }>> {
  if (!actor.canRead) return { status: "forbidden" };
  const channel = await getVisibleChannel(actor, channelId);
  if (!channel) return { status: "notFound" };
  if (channel.systemKind) return { status: "forbidden" };
  if (channel.type === "direct" || channel.name === DEFAULT_PUBLIC_CHANNEL_NAME) return { status: "forbidden" };
  if (!(await canManageChannel(actor, channelId))) return { status: "forbidden" };

  await pool.query("UPDATE chat_channels SET archived_at = $3, archived_by = $2, updated_at = $3 WHERE id = $1", [
    channelId,
    actor.id,
    nowIso(),
  ]);
  const recipients = await getChannelRecipientIds(storageTeamId(actor), channelId);
  publishChatChannelRealtime({
    teamId: storageTeamId(actor),
    recipientUserIds: recipients,
    eventType: "channel.archived",
    channelId,
    actorUserId: actor.id,
  });
  return ok({ channelId });
}
