import { activeDriveContextTypes } from "@orf/contracts/types/orf";
import type {
  DriveContextType,
  DriveNodeDetails,
  DriveNodeEventAction,
} from "@orf/contracts/types/orf";
import { pool } from "../../db/client";
import { and, eq } from "drizzle-orm";
import { driveNodeContextLinks } from "../../db/schema";
import type { ProjectReferenceCheck } from "../projects";
import { archivedChatNotificationSql } from "../notifications/isolationPolicy";
import { driveNodeVisibleSql } from "../../drive/driveAccess";
import { resolveDriveContextTitles } from "../../drive/driveContextProviderRegistry";
import {
  makeId,
  nowIso,
  ok,
  storageTeamId,
  type ChatActor,
  type Outcome,
} from "../../repositories/chatRepositoryModel";
import {
  driveContextLinkDto,
  driveNodeDto,
  driveNodeEventDto,
  getDriveNodeById,
  listDriveFileVersions,
  type ChatChannelAccessRow,
  type DriveContextLinkRow,
  type DriveNodeEventRow,
  type DriveRow,
  type QueryExecutor,
} from "./shared";

export const hasDriveProjectReference: ProjectReferenceCheck = async (tx, { projectId, storageScopeId }) => {
  const [row] = await tx.select({ id: driveNodeContextLinks.id }).from(driveNodeContextLinks)
    .where(and(
      eq(driveNodeContextLinks.teamId, storageScopeId),
      eq(driveNodeContextLinks.contextType, "project"),
      eq(driveNodeContextLinks.contextId, projectId),
    )).limit(1);
  return Boolean(row);
};

export async function recordDriveEvent(
  executor: QueryExecutor,
  input: {
    action: DriveNodeEventAction;
    actorUserId?: string | null;
    metadata?: Record<string, unknown>;
    nodeId: string;
    teamId: string;
    timestamp?: string;
  },
) {
  await executor.query(
    `
      INSERT INTO drive_node_events (id, team_id, node_id, actor_user_id, action, metadata, created_at)
      VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
    `,
    [
      makeId("drive-event"),
      input.teamId,
      input.nodeId,
      input.actorUserId ?? null,
      input.action,
      JSON.stringify(input.metadata ?? {}),
      input.timestamp ?? nowIso(),
    ],
  );
}

export async function nodeHasRestrictedAudience(nodeId: string, teamId: string) {
  const { rows } = await pool.query<{ restricted: boolean }>(
    `SELECT NOT ${driveNodeVisibleSql("n", "")} AS restricted FROM drive_nodes n WHERE n.id = $1 AND n.team_id = $2`,
    [nodeId, teamId],
  );
  return rows[0]?.restricted ?? true;
}

export async function getChatChannelAccess(channelId: string, actor: ChatActor) {
  if (!actor.canRead) return { status: "forbidden" as const };
  const { rows } = await pool.query<ChatChannelAccessRow>(
    `
      SELECT c.id, c.type, cm.role AS member_role
      FROM chat_channels c
      INNER JOIN chat_channel_members cm ON cm.channel_id = c.id AND cm.user_id = $2
      WHERE c.team_id = $1
        AND c.id = $3
        AND c.archived_at IS NULL
        AND c.type IN ('public', 'private')
      LIMIT 1
    `,
    [storageTeamId(actor), actor.id, channelId],
  );
  const channel = rows[0];
  if (!channel) return { status: "notFound" as const };
  return { status: "ok" as const, channel };
}

export function canManageChatDriveLinks(actor: ChatActor, channel: ChatChannelAccessRow) {
  return actor.canManageAnyChannel || channel.member_role === "owner" || channel.member_role === "admin";
}

export async function listDriveNodeEvents(nodeId: string, teamId: string, limit = 20) {
  const { rows } = await pool.query<DriveNodeEventRow>(
    `
      SELECT e.id, e.node_id, e.actor_user_id, actor.name AS actor_name, e.action, e.created_at,
             CASE WHEN e.metadata->>'contextType' IN ('chatMessage', 'chatThread')
                  AND (m.id IS NULL OR ${archivedChatNotificationSql("m")})
                  THEN e.metadata - 'contextTitle'
                  ELSE e.metadata END AS metadata
      FROM drive_node_events e
      LEFT JOIN users actor ON actor.id = e.actor_user_id
      LEFT JOIN chat_messages m ON m.id = e.metadata->>'contextId' AND m.team_id = e.team_id
        AND e.metadata->>'contextType' IN ('chatMessage', 'chatThread')
      WHERE e.team_id = $1
        AND e.node_id = $2
      ORDER BY e.created_at DESC
      LIMIT $3
    `,
    [teamId, nodeId, limit],
  );
  return rows.map(driveNodeEventDto);
}

export function driveChatContextTitleSql(alias: "m" | "cm" | "ct") {
  return `CASE WHEN ${archivedChatNotificationSql(alias)} THEN '历史通知'
    ELSE NULLIF(left(regexp_replace(${alias}.body, '\\s+', ' ', 'g'), 80), '') END`;
}

export async function listDriveContextLinks(nodeId: string, teamId: string, contextFilter?: DriveContextType) {
  const { rows } = await pool.query<DriveContextLinkRow>(
    `
      SELECT l.id, l.node_id, l.context_type, l.context_id, l.label, l.created_by, creator.name AS created_by_name,
             l.created_at,
             CASE
               WHEN l.context_type = 'project' THEN p.name
               WHEN l.context_type = 'workLog' THEN wl.work_date || ' · ' || wl.author_name_snapshot
               WHEN l.context_type = 'chatChannel' THEN COALESCE(c.display_name, c.name)
               WHEN l.context_type = 'chatMessage' THEN COALESCE(${driveChatContextTitleSql("cm")}, '聊天消息')
               WHEN l.context_type = 'chatThread' THEN COALESCE(${driveChatContextTitleSql("ct")}, '聊天话题')
               ELSE NULL
             END AS context_title
      FROM drive_node_context_links l
      LEFT JOIN users creator ON creator.id = l.created_by
      LEFT JOIN projects p ON p.id = l.context_id AND p.team_id = l.team_id AND l.context_type = 'project'
      LEFT JOIN work_log_entries wl ON wl.id = l.context_id AND wl.team_id = l.team_id AND l.context_type = 'workLog'
      LEFT JOIN chat_channels c ON c.id = l.context_id AND c.team_id = l.team_id AND l.context_type = 'chatChannel'
      LEFT JOIN chat_messages cm ON cm.id = l.context_id AND cm.team_id = l.team_id AND cm.deleted_at IS NULL AND l.context_type = 'chatMessage'
      LEFT JOIN chat_messages ct ON ct.id = l.context_id AND ct.team_id = l.team_id AND ct.deleted_at IS NULL AND ct.root_message_id IS NULL AND l.context_type = 'chatThread'
      WHERE l.team_id = $1
        AND l.node_id = $2
        AND ($3::drive_context_type IS NULL OR l.context_type = $3)
        AND l.context_type = ANY($4::drive_context_type[])
      ORDER BY l.created_at DESC
    `,
    [teamId, nodeId, contextFilter, activeDriveContextTypes],
  );
  const titles = await resolveDriveContextTitles(teamId, rows.map((row) => ({
    contextType: row.context_type,
    contextId: row.context_id,
  })));
  return rows.map((row) => driveContextLinkDto({
    ...row,
    context_title: titles.get(row.context_type)?.get(row.context_id) ?? row.context_title,
  }));
}

export async function listDriveNodePath(nodeId: string, teamId: string) {
  const { rows } = await pool.query<DriveRow & { depth: number }>(
    `
      WITH RECURSIVE ancestors AS (
        SELECT n.*, 0 AS depth
        FROM drive_nodes n
        WHERE n.team_id = $1 AND n.id = $2
        UNION ALL
        SELECT parent.*, ancestors.depth + 1
        FROM drive_nodes parent
        INNER JOIN ancestors ON ancestors.parent_id = parent.id
        WHERE parent.team_id = $1
      )
      SELECT a.id, a.parent_id, a.node_type, a.name, a.created_by, creator.name AS created_by_name,
             a.created_at, a.updated_at, a.deleted_at,
             f.id AS file_id, f.file_name, f.mime_type, f.file_size, f.preview_kind,
             f.preview_object_key, f.preview_mime_type, f.preview_file_size, f.preview_generated_at, f.preview_error,
             f.width, f.height,
             null AS version_count, null AS latest_version_number,
             a.depth
      FROM ancestors a
      LEFT JOIN drive_files f ON f.node_id = a.id
      LEFT JOIN users creator ON creator.id = a.created_by
      ORDER BY a.depth DESC
    `,
    [teamId, nodeId],
  );
  return rows.map(driveNodeDto);
}

export async function resolveDriveContext(teamId: string, contextType: DriveContextType, contextId: string) {
  if (contextType === "project") {
    const { rows } = await pool.query<{ title: string }>(
      "SELECT name AS title FROM projects WHERE team_id = $1 AND id = $2 LIMIT 1",
      [teamId, contextId],
    );
    return rows[0]?.title ?? null;
  }
  if (contextType === "workLog") {
    const { rows } = await pool.query<{ title: string }>(
      `
        SELECT work_date || ' · ' || author_name_snapshot AS title
        FROM work_log_entries
        WHERE team_id = $1 AND id = $2
        LIMIT 1
      `,
      [teamId, contextId],
    );
    return rows[0]?.title ?? null;
  }
  if (contextType === "chatMessage" || contextType === "chatThread") {
    const { rows } = await pool.query<{ title: string }>(
      `
        SELECT
          COALESCE(
            ${driveChatContextTitleSql("m")},
            CASE WHEN $3 = 'chatThread' THEN '聊天话题' ELSE '聊天消息' END
          ) AS title
        FROM chat_messages m
        WHERE m.team_id = $1
          AND m.id = $2
          AND m.deleted_at IS NULL
          AND ($3 <> 'chatThread' OR m.root_message_id IS NULL)
        LIMIT 1
      `,
      [teamId, contextId, contextType],
    );
    return rows[0]?.title ?? null;
  }
  if (contextType !== "chatChannel") {
    const titles = await resolveDriveContextTitles(teamId, [{ contextId, contextType }], [contextType]);
    return titles.get(contextType)?.get(contextId) ?? null;
  }
  const { rows } = await pool.query<{ title: string }>(
    "SELECT COALESCE(display_name, name) AS title FROM chat_channels WHERE team_id = $1 AND id = $2 AND archived_at IS NULL LIMIT 1",
    [teamId, contextId],
  );
  return rows[0]?.title ?? null;
}

export async function getDriveNodeDetails(
  input: { nodeId: string; contextFilter?: DriveContextType },
  actor: ChatActor,
): Promise<Outcome<{ details: DriveNodeDetails }>> {
  if (!actor.canRead) return { status: "forbidden" };
  const teamId = storageTeamId(actor);
  const node = await getDriveNodeById(input.nodeId, teamId, actor.id, { includeDeleted: true });
  if (!node) return { status: "notFound" };
  const [activity, contextLinks, path, versions] = await Promise.all([
    listDriveNodeEvents(node.id, teamId),
    listDriveContextLinks(node.id, teamId, input.contextFilter),
    listDriveNodePath(node.id, teamId),
    node.file ? listDriveFileVersions(node.file.id, teamId) : Promise.resolve([]),
  ]);
  return ok({
    details: {
      activity,
      contextLinks,
      node,
      path,
      versions,
    },
  });
}
