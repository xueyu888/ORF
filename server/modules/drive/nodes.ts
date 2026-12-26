import type { Readable } from "node:stream";
import type {
  DriveContextType,
  DriveNode,
  DrivePreviewKind,
  DriveSearchContextFilter,
  DriveSearchScope,
  DriveSearchSource,
  DriveSearchStatus,
  DriveSearchType,
  DriveSearchUpdatedRange,
} from "@orf/contracts/types/orf";
import { pool } from "../../db/client";
import { withPgTransaction } from "../../db/unitOfWork";
import { driveNodeVisibleSql } from "../../drive/driveAccess";
import { driveContextProviderTypes, resolveDriveContextTitles, type DriveContextKey } from "../../drive/driveContextProviderRegistry";
import { env } from "../../env";
import {
  makeId,
  normalizeMimeType,
  nowIso,
  ok,
  safePathSegment,
  storageTeamId,
  type Outcome,
} from "../../repositories/chatRepositoryModel";
import {
  objectStorage,
  ObjectStorageUploadEmptyError,
  ObjectStorageUploadTooLargeError,
} from "../../storage/objectStorage";
import { resolveWorkLogAccess } from "../../workLogs/workLogAccess";
import { sendChatMessage, type ChatActor } from "../chat";
import {
  nodeHasRestrictedAudience,
  recordDriveEvent,
  resolveDriveContext,
} from "./permissionsAndActivity";
import { storedDriveMetadata } from "./previewsAndLinks";
import {
  commitDriveWrite,
  driveBootstrap,
  driveNodeDto,
  driveResourcePreviewHref,
  mapDriveSearchRows,
  escapeMarkdownLinkText,
  findFolderNode,
  findNode,
  getDriveNodeById,
  listChildren,
  sanitizeDriveName,
  sanitizeFolderName,
  type DriveBootstrapOutcome,
  type DriveRow,
  type DriveSearchRow,
  type DriveUploadOutcome,
  type PreparedDriveMetadata,
} from "./shared";

async function announceDriveFileUpload(channelId: string, node: DriveNode, actor: ChatActor) {
  if (!node.file) return null;
  const linkText = escapeMarkdownLinkText(node.file.fileName);
  const outcome = await sendChatMessage({
    attachmentIds: [],
    body: `上传了云盘文件：[${linkText}](${driveResourcePreviewHref(node.id)})`,
    channelId,
    parentMessageId: null,
    rootMessageId: null,
  }, actor);
  return outcome.status === "ok" ? outcome.message : null;
}

export async function getDriveBootstrap(actor: ChatActor): Promise<DriveBootstrapOutcome> {
  if (!actor.canRead) return { status: "forbidden" };
  return { status: "ok", drive: await driveBootstrap(actor) };
}

export async function listDriveChildren(
  input: { parentNodeId: string },
  actor: ChatActor,
): Promise<Outcome<{ children: DriveNode[]; parentNodeId: string }>> {
  if (!actor.canRead) return { status: "forbidden" };
  const teamId = storageTeamId(actor);
  const parent = await findFolderNode(input.parentNodeId, teamId, actor.id);
  if (!parent) return { status: "notFound" };
  return ok({
    children: await listChildren(parent.id, teamId, actor.id),
    parentNodeId: parent.id,
  });
}

export async function searchDriveNodes(
  input: {
    contextId?: string;
    contextType?: DriveSearchContextFilter;
    limit?: number;
    previewKind?: DrivePreviewKind | "all";
    query?: string;
    scope?: DriveSearchScope;
    source?: DriveSearchSource;
    status?: DriveSearchStatus;
    type?: DriveSearchType;
    updated?: DriveSearchUpdatedRange;
    uploaderId?: string;
  },
  actor: ChatActor,
): Promise<Outcome<{ nodes: DriveNode[] }>> {
  if (!actor.canRead) return { status: "forbidden" };
  const teamId = storageTeamId(actor);
  const params: unknown[] = [teamId];
  const conditions = ["n.team_id = $1", "n.parent_id IS NOT NULL", driveNodeVisibleSql("n", actor.id)];
  const status = input.status ?? (input.scope === "trash" ? "trash" : "active");
  if (status === "trash") {
    conditions.push("n.deleted_at IS NOT NULL");
  } else if (status === "active") {
    conditions.push("n.deleted_at IS NULL");
  }
  if (input.type && input.type !== "all") {
    params.push(input.type);
    conditions.push(`n.node_type = $${params.length}`);
  }
  if (input.previewKind && input.previewKind !== "all") {
    params.push(input.previewKind);
    conditions.push(`f.preview_kind = $${params.length}`);
  }
  if (input.uploaderId) {
    params.push(input.uploaderId);
    conditions.push(`n.created_by = $${params.length}`);
  }
  if (input.updated === "7d") {
    conditions.push("n.updated_at >= now() - interval '7 days'");
  } else if (input.updated === "30d") {
    conditions.push("n.updated_at >= now() - interval '30 days'");
  }
  const referenceTypes = driveContextProviderTypes(input);
  if (input.source === "legacy") {
    if (!referenceTypes.length) return ok({ nodes: [] });
    params.push(referenceTypes);
    conditions.push(`EXISTS (
      SELECT 1 FROM drive_node_context_links link
      WHERE link.team_id = n.team_id AND link.node_id = n.id
        AND link.context_type = ANY($${params.length}::drive_context_type[])
    )`);
  } else if (input.source === "manual") {
    conditions.push("jsonb_array_length(search_meta.search_contexts) = 0");
  } else if (input.source === "chat") {
    conditions.push(`EXISTS (
      SELECT 1 FROM jsonb_array_elements(search_meta.search_contexts) AS context(value)
      WHERE context.value->>'contextType' IN ('chatChannel', 'chatMessage', 'chatThread')
    )`);
  } else if (input.source && input.source !== "all") {
    params.push(input.source);
    conditions.push(`EXISTS (
      SELECT 1 FROM jsonb_array_elements(search_meta.search_contexts) AS context(value)
      WHERE context.value->>'contextType' = $${params.length}
    )`);
  }
  if (input.contextId && input.contextType && input.contextType !== "all") {
    params.push(input.contextType, input.contextId);
    conditions.push(`EXISTS (
      SELECT 1 FROM jsonb_array_elements(search_meta.search_contexts) AS context(value)
      WHERE context.value->>'contextType' = $${params.length - 1}
        AND context.value->>'contextId' = $${params.length}
    )`);
  } else if (input.contextId) {
    params.push(input.contextId);
    conditions.push(`EXISTS (
      SELECT 1 FROM jsonb_array_elements(search_meta.search_contexts) AS context(value)
      WHERE context.value->>'contextId' = $${params.length}
    )`);
  } else if (input.contextType && input.contextType !== "all") {
    params.push(input.contextType);
    conditions.push(`EXISTS (
      SELECT 1 FROM jsonb_array_elements(search_meta.search_contexts) AS context(value)
      WHERE context.value->>'contextType' = $${params.length}
    )`);
  }
  const query = input.query?.trim().toLowerCase();
  if (query) {
    params.push(`%${query}%`);
    const queryParamIndex = params.length;
    const matches = [
      `lower(n.name) LIKE $${queryParamIndex}`,
      `lower(COALESCE(f.file_name, '')) LIKE $${queryParamIndex}`,
      `lower(COALESCE(f.mime_type, '')) LIKE $${queryParamIndex}`,
      `lower(COALESCE(search_meta.search_text, '')) LIKE $${queryParamIndex}`,
    ];
    if (referenceTypes.length) {
      const { rows: links } = await pool.query<DriveContextKey>(
        `SELECT DISTINCT context_type AS "contextType", context_id AS "contextId"
         FROM drive_node_context_links
         WHERE team_id = $1 AND context_type = ANY($2::drive_context_type[])`,
        [teamId, referenceTypes],
      );
      const titles = await resolveDriveContextTitles(teamId, links, referenceTypes, query);
      for (const [type, references] of titles) {
        params.push(type, [...references.keys()]);
        matches.push(`EXISTS (
          SELECT 1 FROM drive_node_context_links link
          WHERE link.team_id = n.team_id AND link.node_id = n.id
            AND link.context_type = $${params.length - 1}
            AND link.context_id = ANY($${params.length}::text[])
        )`);
      }
    }
    conditions.push(`(${matches.join(" OR ")})`);
  }
  const limit = Math.max(1, Math.min(input.limit ?? 50, 100));
  params.push(limit);
  const { rows } = await pool.query<DriveSearchRow>(
    `
      SELECT n.id, n.parent_id, n.node_type, n.name, n.created_by, creator.name AS created_by_name,
             n.created_at, n.updated_at, n.deleted_at,
             f.id AS file_id, f.file_name, f.mime_type, f.file_size, f.preview_kind,
             f.preview_object_key, f.preview_mime_type, f.preview_file_size, f.preview_generated_at, f.preview_error,
             f.width, f.height,
             version_stats.version_count, version_stats.latest_version_number,
             search_meta.search_contexts
      FROM drive_nodes n
      LEFT JOIN drive_files f ON f.node_id = n.id
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS version_count, MAX(version_number)::int AS latest_version_number
        FROM drive_file_versions
        WHERE file_id = f.id
      ) version_stats ON true
      LEFT JOIN LATERAL (
        SELECT COALESCE(
          jsonb_agg(
            jsonb_build_object(
              'contextType', context_items.context_type,
              'contextId', context_items.context_id,
              'contextTitle', context_items.context_title,
              'label', context_items.label
            )
            ORDER BY context_items.sort_rank, context_items.context_title
          ),
          '[]'::jsonb
        ) AS search_contexts,
        string_agg(context_items.context_title || ' ' || COALESCE(context_items.label, ''), ' ') AS search_text
        FROM (
          SELECT DISTINCT ON (raw_contexts.context_type, raw_contexts.context_id)
                 raw_contexts.context_type, raw_contexts.context_id, raw_contexts.context_title, raw_contexts.label, raw_contexts.sort_rank
          FROM (
            SELECT l.context_type::text AS context_type,
                   l.context_id,
                   COALESCE(
                     l.label,
                     CASE
                       WHEN l.context_type = 'project' THEN p.name
                       WHEN l.context_type = 'workLog' THEN wl.work_date || ' · ' || wl.author_name_snapshot
                       WHEN l.context_type = 'chatChannel' THEN COALESCE(c.display_name, c.name)
                       WHEN l.context_type = 'chatMessage' THEN COALESCE(NULLIF(left(regexp_replace(cm.body, '\\s+', ' ', 'g'), 80), ''), '聊天消息')
                       WHEN l.context_type = 'chatThread' THEN COALESCE(NULLIF(left(regexp_replace(ct.body, '\\s+', ' ', 'g'), 80), ''), '聊天话题')
                       ELSE NULL
                     END,
                     l.context_id
                   ) AS context_title,
                   l.label,
                   1 AS sort_rank
            FROM drive_node_context_links l
            LEFT JOIN projects p ON p.id = l.context_id AND p.team_id = l.team_id AND l.context_type = 'project'
            LEFT JOIN work_log_entries wl ON wl.id = l.context_id AND wl.team_id = l.team_id AND l.context_type = 'workLog'
            LEFT JOIN chat_channels c ON c.id = l.context_id AND c.team_id = l.team_id AND l.context_type = 'chatChannel'
            LEFT JOIN chat_messages cm ON cm.id = l.context_id AND cm.team_id = l.team_id AND cm.deleted_at IS NULL AND l.context_type = 'chatMessage'
            LEFT JOIN chat_messages ct ON ct.id = l.context_id AND ct.team_id = l.team_id AND ct.deleted_at IS NULL AND ct.root_message_id IS NULL AND l.context_type = 'chatThread'
            WHERE l.team_id = n.team_id
              AND l.node_id = n.id
            UNION ALL
            SELECT 'chatChannel' AS context_type,
                   channel.id AS context_id,
                   COALESCE(link.label, channel.display_name, channel.name, '群聊') AS context_title,
                   link.label,
                   0 AS sort_rank
            FROM chat_channel_drive_links link
            INNER JOIN chat_channels channel ON channel.id = link.channel_id AND channel.team_id = link.team_id
            WHERE link.team_id = n.team_id
              AND (link.node_id = n.id OR link.node_id = n.parent_id)
          ) raw_contexts
          ORDER BY raw_contexts.context_type, raw_contexts.context_id, raw_contexts.sort_rank
        ) context_items
      ) search_meta ON true
      LEFT JOIN users creator ON creator.id = n.created_by
      WHERE ${conditions.join(" AND ")}
      ORDER BY n.updated_at DESC, lower(n.name)
      LIMIT $${params.length}
    `,
    params,
  );
  return ok({ nodes: await mapDriveSearchRows(rows, teamId, referenceTypes, query) });
}

export async function listDriveTrash(actor: ChatActor): Promise<Outcome<{ nodes: DriveNode[] }>> {
  if (!actor.canRead) return { status: "forbidden" };
  const teamId = storageTeamId(actor);
  const { rows } = await pool.query<DriveRow>(
    `
      SELECT n.id, n.parent_id, n.node_type, n.name, n.created_by, creator.name AS created_by_name,
             n.created_at, n.updated_at, n.deleted_at,
             f.id AS file_id, f.file_name, f.mime_type, f.file_size, f.preview_kind,
             f.preview_object_key, f.preview_mime_type, f.preview_file_size, f.preview_generated_at, f.preview_error,
             f.width, f.height,
             version_stats.version_count, version_stats.latest_version_number
      FROM drive_nodes n
      LEFT JOIN drive_nodes parent ON parent.id = n.parent_id
      LEFT JOIN drive_files f ON f.node_id = n.id
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS version_count, MAX(version_number)::int AS latest_version_number
        FROM drive_file_versions
        WHERE file_id = f.id
      ) version_stats ON true
      LEFT JOIN users creator ON creator.id = n.created_by
      WHERE n.team_id = $1
        AND ${driveNodeVisibleSql("n", actor.id)}
        AND n.deleted_at IS NOT NULL
        AND (n.parent_id IS NULL OR parent.deleted_at IS NULL)
      ORDER BY n.deleted_at DESC, lower(n.name)
      LIMIT 100
    `,
    [teamId],
  );
  return ok({ nodes: rows.map(driveNodeDto) });
}

export async function createDriveFolder(
  input: { name: string; parentNodeId: string },
  actor: ChatActor,
): Promise<Outcome<{ node: DriveNode }>> {
  if (!actor.canRead || !actor.canWrite) return { status: "forbidden" };
  const folderName = sanitizeFolderName(input.name);
  if (!folderName) return { status: "invalid" };
  const teamId = storageTeamId(actor);
  const parent = await findFolderNode(input.parentNodeId, teamId, actor.id);
  if (!parent) return { status: "notFound" };

  const nodeId = makeId("drive-node");
  const now = nowIso();
  try {
    return await withPgTransaction<Outcome<{ node: DriveNode }>>(async (client, controls) => {
      const { rows } = await client.query<DriveRow>(
        `
          WITH inserted AS (
            INSERT INTO drive_nodes (id, team_id, parent_id, node_type, name, created_by, updated_by, created_at, updated_at)
            VALUES ($1, $2, $3, 'folder', $4, $5, $5, $6, $6)
            RETURNING id, parent_id, node_type, name, created_by, created_at, updated_at
          )
          SELECT inserted.id, inserted.parent_id, inserted.node_type, inserted.name, inserted.created_by, creator.name AS created_by_name,
                 inserted.created_at, inserted.updated_at, null AS file_id, null AS file_name, null AS mime_type, null AS file_size,
                 null AS preview_kind, null AS preview_object_key, null AS preview_mime_type, null AS preview_file_size,
                 null AS preview_generated_at, null AS preview_error, null AS width, null AS height
          FROM inserted
          LEFT JOIN users creator ON creator.id = inserted.created_by
        `,
        [nodeId, teamId, parent.id, folderName, actor.id, now],
      );
      const node = rows[0];
      if (!node) {
        controls.rollback();
        return { status: "invalid" };
      }
      await recordDriveEvent(client, {
        action: "folder_created",
        actorUserId: actor.id,
        metadata: { name: folderName, parentNodeId: parent.id },
        nodeId: node.id,
        teamId,
        timestamp: now,
      });
      return ok({ node: driveNodeDto(node) });
    });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "23505") return { status: "conflict" };
    throw error;
  }
}

export async function uploadDriveFile(
  input: {
    body: Readable;
    channelId?: string | null;
    contextLink?: { contextId: string; contextType: DriveContextType; label?: string | null };
    fileName: string;
    mimeType: string;
    parentNodeId: string;
  },
  actor: ChatActor,
): Promise<DriveUploadOutcome> {
  if (!actor.canRead || !actor.canWrite) return { status: "forbidden" };
  const fileName = sanitizeDriveName(input.fileName);
  if (!fileName) return { status: "invalid" };
  const teamId = storageTeamId(actor);
  const parent = await findFolderNode(input.parentNodeId, teamId, actor.id);
  if (!parent) return { status: "notFound" };
  const workLogAccess = input.contextLink?.contextType === "workLog"
    ? await resolveWorkLogAccess(teamId, input.contextLink.contextId, actor.id) : null;
  if (input.contextLink?.contextType === "workLog" && !workLogAccess) return { status: "notFound" };
  const audienceId = workLogAccess?.audience?.id ?? null;
  if (input.channelId && (audienceId || await nodeHasRestrictedAudience(parent.id, teamId))) return { status: "forbidden" };
  const contextTitle = input.contextLink
    ? await resolveDriveContext(teamId, input.contextLink.contextType, input.contextLink.contextId)
    : null;
  if (input.contextLink && !contextTitle) return { status: "notFound" };

  const fileId = makeId("drive-file");
  const nodeId = makeId("drive-node");
  const versionId = makeId("drive-version");
  const objectKey = `drive-files/${safePathSegment(teamId)}/${fileId}/${safePathSegment(fileName)}`;
  const declaredMimeType = normalizeMimeType(input.mimeType);
  let stored: { contentLength: number; peeked: Buffer };
  try {
    stored = await objectStorage.putObjectStream({
      body: input.body,
      contentType: declaredMimeType || "application/octet-stream",
      key: objectKey,
      maxBytes: env.ORF_INFRA_UPLOAD_MAX_BYTES,
      peekBytes: 4096,
    });
  } catch (error) {
    if (error instanceof ObjectStorageUploadTooLargeError) return { status: "tooLarge" };
    if (error instanceof ObjectStorageUploadEmptyError) return { status: "invalid" };
    throw error;
  }

  let metadata: PreparedDriveMetadata;
  try {
    metadata = await storedDriveMetadata({ fileId, fileName, mimeType: declaredMimeType, objectKey, peeked: stored.peeked, teamId, versionId });
  } catch (error) {
    await objectStorage.deleteObject(objectKey).catch(() => undefined);
    throw error;
  }
  const now = nowIso();
  const result = await commitDriveWrite<{ node: DriveNode }>(async (client) => {
    const { rows } = await client.query<DriveRow>(
      `
        WITH inserted_node AS (
          INSERT INTO drive_nodes (id, team_id, parent_id, node_type, name, created_by, updated_by, created_at, updated_at)
          VALUES ($1, $2, $3, 'file', $4, $5, $5, $6, $6)
          RETURNING id, parent_id, node_type, name, created_by, created_at, updated_at
        ),
        inserted_file AS (
          INSERT INTO drive_files (
            id, node_id, team_id, object_key, file_name, mime_type, file_size, preview_kind,
            preview_object_key, preview_mime_type, preview_file_size, preview_generated_at, preview_error,
            width, height, created_by, created_at
          )
          SELECT $7, inserted_node.id, $2, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $5, $6
          FROM inserted_node
          RETURNING id, node_id, file_name, mime_type, file_size, preview_kind,
                    preview_object_key, preview_mime_type, preview_file_size, preview_generated_at, preview_error,
                    width, height
        ),
        inserted_version AS (
          INSERT INTO drive_file_versions (
            id, team_id, file_id, node_id, version_number, object_key, file_name, mime_type, file_size, preview_kind,
            preview_object_key, preview_mime_type, preview_file_size, preview_generated_at, preview_error,
            width, height, created_by, created_at
          )
          SELECT $20, $2, inserted_file.id, inserted_node.id, 1, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $5, $6
          FROM inserted_node
          INNER JOIN inserted_file ON inserted_file.node_id = inserted_node.id
          RETURNING file_id, version_number
        )
        SELECT inserted_node.id, inserted_node.parent_id, inserted_node.node_type, inserted_node.name,
               inserted_node.created_by, creator.name AS created_by_name, inserted_node.created_at, inserted_node.updated_at,
               inserted_file.id AS file_id, inserted_file.file_name, inserted_file.mime_type, inserted_file.file_size,
               inserted_file.preview_kind, inserted_file.preview_object_key, inserted_file.preview_mime_type,
               inserted_file.preview_file_size, inserted_file.preview_generated_at, inserted_file.preview_error,
               inserted_file.width, inserted_file.height,
               1 AS version_count, inserted_version.version_number AS latest_version_number
        FROM inserted_node
        INNER JOIN inserted_file ON inserted_file.node_id = inserted_node.id
        INNER JOIN inserted_version ON inserted_version.file_id = inserted_file.id
        LEFT JOIN users creator ON creator.id = inserted_node.created_by
      `,
      [
        nodeId,
        teamId,
        parent.id,
        fileName,
        actor.id,
        now,
        fileId,
        objectKey,
        fileName,
        metadata.mimeType,
        stored.contentLength,
        metadata.previewKind,
        metadata.previewObjectKey,
        metadata.previewMimeType,
        metadata.previewFileSize,
        metadata.previewGeneratedAt,
        metadata.previewError,
        metadata.width,
        metadata.height,
        versionId,
      ],
    );
    const nodeRow = rows[0];
    if (!nodeRow) return { status: "invalid" };
    await recordDriveEvent(client, {
      action: "file_uploaded",
      actorUserId: actor.id,
      metadata: {
        fileId,
        fileName,
        fileSize: stored.contentLength,
        parentNodeId: parent.id,
        previewKind: metadata.previewKind,
        versionNumber: 1,
      },
      nodeId,
      teamId,
      timestamp: now,
    });
    if (audienceId) {
      await client.query("UPDATE drive_nodes SET audience_id = $2 WHERE id = $1", [nodeId, audienceId]);
    }
    if (input.contextLink) {
      const label = input.contextLink.label?.trim() || null;
      await client.query(
        `
          INSERT INTO drive_node_context_links (id, team_id, node_id, context_type, context_id, label, created_by, created_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
          ON CONFLICT (team_id, node_id, context_type, context_id)
          DO UPDATE SET label = EXCLUDED.label
        `,
        [
          makeId("drive-context-link"),
          teamId,
          nodeId,
          input.contextLink.contextType,
          input.contextLink.contextId,
          label,
          actor.id,
          now,
        ],
      );
      await recordDriveEvent(client, {
        action: "context_linked",
        actorUserId: actor.id,
        metadata: {
          contextId: input.contextLink.contextId,
          contextTitle,
          contextType: input.contextLink.contextType,
          label,
        },
        nodeId,
        teamId,
        timestamp: now,
      });
    }
    if (input.channelId) {
      const { rows: chatLinkRows } = await client.query<{ id: string }>(
        `
          INSERT INTO chat_channel_drive_links (id, team_id, channel_id, node_id, label, is_default_upload_target, created_by, created_at, updated_at)
          VALUES ($1, $2, $3, $4, NULL, false, $5, $6, $6)
          ON CONFLICT (channel_id, node_id) DO NOTHING
          RETURNING id
        `,
        [makeId("chat-drive-link"), teamId, input.channelId, nodeId, actor.id, now],
      );
      if (chatLinkRows.length > 0) {
        await recordDriveEvent(client, {
          action: "chat_linked",
          actorUserId: actor.id,
          metadata: {
            channelId: input.channelId,
            isDefaultUploadTarget: false,
            label: null,
            via: "chatUpload",
          },
          nodeId,
          teamId,
          timestamp: now,
        });
      }
    }
    return ok({ node: driveNodeDto(nodeRow) });
  }, { objectKey, previewObjectKey: metadata.previewObjectKey });
  if (result.status !== "ok") return result;

  const { node } = result;
  const announcementMessage = input.channelId
    ? await announceDriveFileUpload(input.channelId, node, actor).catch((error) => {
        console.error("Drive upload announcement failed", { nodeId, error });
        return null;
      })
    : null;
  return ok({ announcementMessage, node });
}

export async function deleteDriveNode(
  input: { nodeId: string },
  actor: ChatActor,
): Promise<Outcome<{ deletedNodeIds: string[] }>> {
  if (!actor.canRead || !actor.canWrite) return { status: "forbidden" };
  const teamId = storageTeamId(actor);
  const node = await findNode(input.nodeId, teamId, actor.id);
  if (!node || node.parent_id === null) return { status: "notFound" };

  const now = nowIso();
  const { rows } = await pool.query<{ id: string }>(
    `
      WITH RECURSIVE target_nodes AS (
        SELECT id
        FROM drive_nodes
        WHERE id = $1
          AND team_id = $2
          AND deleted_at IS NULL
        UNION ALL
        SELECT child.id
        FROM drive_nodes child
        INNER JOIN target_nodes parent ON parent.id = child.parent_id
        WHERE child.deleted_at IS NULL
      ),
      updated AS (
        UPDATE drive_nodes
        SET deleted_at = $3,
            deleted_by = $4,
            updated_at = $3,
            updated_by = $4
        WHERE id IN (SELECT id FROM target_nodes)
          AND NOT EXISTS (SELECT 1 FROM drive_nodes protected_node
            WHERE protected_node.id IN (SELECT id FROM target_nodes)
              AND NOT ${driveNodeVisibleSql("protected_node", actor.id)})
        RETURNING id
      )
      SELECT id FROM updated
    `,
    [input.nodeId, teamId, now, actor.id],
  );
  if (rows.length === 0) return { status: "forbidden" };
  if (rows.length > 0) {
    await recordDriveEvent(pool, {
      action: "node_deleted",
      actorUserId: actor.id,
      metadata: { deletedNodeIds: rows.map((row) => row.id) },
      nodeId: input.nodeId,
      teamId,
      timestamp: now,
    });
  }
  return ok({ deletedNodeIds: rows.map((row) => row.id) });
}

export async function restoreDriveNode(
  input: { nodeId: string },
  actor: ChatActor,
): Promise<Outcome<{ node: DriveNode; restoredNodeIds: string[] }>> {
  if (!actor.canRead || !actor.canWrite) return { status: "forbidden" };
  const teamId = storageTeamId(actor);
  const existing = await getDriveNodeById(input.nodeId, teamId, actor.id, { includeDeleted: true });
  if (!existing || !existing.deletedAt || existing.parentId === null) return { status: "notFound" };

  const now = nowIso();
  return commitDriveWrite<{ node: DriveNode; restoredNodeIds: string[] }>(async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `
        WITH RECURSIVE target_nodes AS (
          SELECT id
          FROM drive_nodes
          WHERE id = $1
            AND team_id = $2
            AND deleted_at IS NOT NULL
          UNION ALL
          SELECT child.id
          FROM drive_nodes child
          INNER JOIN target_nodes parent ON parent.id = child.parent_id
        ),
        updated AS (
          UPDATE drive_nodes
          SET deleted_at = NULL,
              deleted_by = NULL,
              updated_at = $3,
              updated_by = $4
          WHERE id IN (SELECT id FROM target_nodes)
          AND NOT EXISTS (SELECT 1 FROM drive_nodes protected_node
            WHERE protected_node.id IN (SELECT id FROM target_nodes)
              AND NOT ${driveNodeVisibleSql("protected_node", actor.id)})
          RETURNING id
        )
        SELECT id FROM updated
      `,
      [input.nodeId, teamId, now, actor.id],
    );
    if (rows.length === 0) return { status: "notFound" };
    await recordDriveEvent(client, {
      action: "node_restored",
      actorUserId: actor.id,
      metadata: { restoredNodeIds: rows.map((row) => row.id) },
      nodeId: input.nodeId,
      teamId,
      timestamp: now,
    });
    const node = await getDriveNodeById(input.nodeId, teamId, actor.id, { client });
    if (!node) return { status: "notFound" };
    return ok({ node, restoredNodeIds: rows.map((row) => row.id) });
  });
}
