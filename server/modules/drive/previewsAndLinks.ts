import { activeDriveContextTypes } from "@orf/contracts/types/orf";
import type { Readable } from "node:stream";
import type { DriveContextType, DriveNodeDetails } from "@orf/contracts/types/orf";
import { pool } from "../../db/client";
import { withPgTransaction } from "../../db/unitOfWork";
import { driveNodeVisibleSql } from "../../drive/driveAccess";
import {
  buildDrivePreviewArtifact,
  detectDriveStoredPreviewMetadata,
  DrivePreviewSourceTooLargeError,
} from "../../drive/drivePreviewService";
import { env } from "../../env";
import {
  byteRangeContentLength,
  resolveByteRangeSelection,
  type ByteRangeSelection,
  type ResolvedByteRange,
} from "../../http/byteRange";
import {
  makeId,
  nowIso,
  storageTeamId,
  type ChatActor,
  type Outcome,
} from "../../repositories/chatRepositoryModel";
import { objectStorage } from "../../storage/objectStorage";
import { resolveWorkLogAccess } from "../../workLogs/workLogAccess";
import {
  canManageChatDriveLinks,
  getChatChannelAccess,
  getDriveNodeDetails,
  recordDriveEvent,
  resolveDriveContext,
} from "./permissionsAndActivity";
import {
  chatDriveLinkDto,
  driveBootstrap,
  drivePreviewObjectKey,
  findNode,
  formatBytes,
  type ChatDriveBootstrapOutcome,
  type ChatDriveLinkRow,
  type DriveContentRow,
  type PreparedDriveMetadata,
} from "./shared";

async function readObjectBufferForPreview(objectKey: string) {
  const stored = await objectStorage.getObject(objectKey);
  if (!stored) throw new Error("原始文件不存在，无法生成预览");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const rawChunk of stored.body) {
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
    size += chunk.byteLength;
    if (size > env.ORF_DRIVE_PREVIEW_MAX_BYTES) {
      stored.body.destroy(new DrivePreviewSourceTooLargeError(env.ORF_DRIVE_PREVIEW_MAX_BYTES));
      throw new DrivePreviewSourceTooLargeError(env.ORF_DRIVE_PREVIEW_MAX_BYTES);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export async function storedDriveMetadata(input: {
  fileId: string;
  fileName: string;
  mimeType: string;
  objectKey: string;
  peeked: Buffer;
  teamId: string;
  versionId: string;
}): Promise<PreparedDriveMetadata> {
  const metadata = detectDriveStoredPreviewMetadata(input);
  const prepared: PreparedDriveMetadata = {
    ...metadata,
    previewError: null,
    previewFileSize: null,
    previewGeneratedAt: null,
    previewMimeType: null,
    previewObjectKey: null,
  };
  if (!metadata.previewBuildIntent) return prepared;

  const source = await readObjectBufferForPreview(input.objectKey).catch((error) => {
    if (error instanceof DrivePreviewSourceTooLargeError) {
      return { error: `文件超过 ${formatBytes(error.maxBytes)}，未生成预览` } as const;
    }
    return { error: error instanceof Error ? error.message : String(error) } as const;
  });
  if (!Buffer.isBuffer(source)) {
    return {
      ...prepared,
      previewBuildIntent: null,
      previewError: source.error,
      previewKind: "download",
    };
  }

  const built = await buildDrivePreviewArtifact({ body: source, fileName: input.fileName, metadata });
  if (built.status !== "ok") {
    return {
      ...prepared,
      previewBuildIntent: null,
      previewError: built.status === "failed" ? built.error : "未生成预览",
      previewKind: "download",
    };
  }

  const previewObjectKey = drivePreviewObjectKey({
    extension: built.artifact.extension,
    fileId: input.fileId,
    teamId: input.teamId,
    versionId: input.versionId,
  });
  await objectStorage.putObject({
    body: built.artifact.body,
    contentLength: built.artifact.body.byteLength,
    contentType: built.artifact.mimeType,
    key: previewObjectKey,
  });

  return {
    ...prepared,
    previewBuildIntent: null,
    previewFileSize: built.artifact.body.byteLength,
    previewGeneratedAt: nowIso(),
    previewKind: built.artifact.previewKind,
    previewMimeType: built.artifact.mimeType,
    previewObjectKey,
  };
}

async function listChatDriveLinks(channelId: string, teamId: string, viewerId: string) {
  const { rows } = await pool.query<ChatDriveLinkRow>(
    `
      SELECT l.id AS link_id, l.channel_id, l.label, l.is_default_upload_target,
             l.created_at AS link_created_at, l.updated_at AS link_updated_at,
             n.id, n.parent_id, n.node_type, n.name, n.created_by, creator.name AS created_by_name,
             n.created_at, n.updated_at,
             f.id AS file_id, f.file_name, f.mime_type, f.file_size, f.preview_kind,
             f.preview_object_key, f.preview_mime_type, f.preview_file_size, f.preview_generated_at, f.preview_error,
             f.width, f.height
      FROM chat_channel_drive_links l
      INNER JOIN drive_nodes n ON n.id = l.node_id AND n.team_id = l.team_id AND n.deleted_at IS NULL
      LEFT JOIN drive_files f ON f.node_id = n.id
      LEFT JOIN users creator ON creator.id = n.created_by
      WHERE l.team_id = $1
        AND ${driveNodeVisibleSql("n", viewerId)}
        AND l.channel_id = $2
      ORDER BY l.is_default_upload_target DESC, lower(COALESCE(l.label, n.name)), l.created_at ASC
    `,
    [teamId, channelId],
  );
  return rows.map(chatDriveLinkDto);
}

export async function getChatDriveBootstrap(channelId: string, actor: ChatActor): Promise<ChatDriveBootstrapOutcome> {
  const channel = await getChatChannelAccess(channelId, actor);
  if (channel.status !== "ok") return channel;
  const teamId = storageTeamId(actor);
  return {
    status: "ok",
    drive: await driveBootstrap(actor),
    links: await listChatDriveLinks(channel.channel.id, teamId, actor.id),
  };
}

export async function addDriveContextLink(
  input: { contextId: string; contextType: DriveContextType; contextFilter?: DriveContextType; label?: string | null; nodeId: string },
  actor: ChatActor,
): Promise<Outcome<{ details: DriveNodeDetails }>> {
  if (!actor.canRead || !actor.canWrite) return { status: "forbidden" };
  const teamId = storageTeamId(actor);
  const node = await findNode(input.nodeId, teamId, actor.id);
  if (!node) return { status: "notFound" };
  const workLogAccess = input.contextType === "workLog"
    ? await resolveWorkLogAccess(teamId, input.contextId, actor.id) : null;
  if (input.contextType === "workLog" && !workLogAccess) return { status: "notFound" };
  if (workLogAccess?.audience && node.parent_id === null) return { status: "invalid" };
  const contextTitle = await resolveDriveContext(teamId, input.contextType, input.contextId);
  if (!contextTitle) return { status: "notFound" };
  const now = nowIso();
  const label = input.label?.trim() || null;
  await withPgTransaction(async (client) => {
    if (workLogAccess?.audience) {
      await client.query("UPDATE drive_nodes SET audience_id = $2 WHERE id = $1 AND team_id = $3", [input.nodeId, workLogAccess.audience.id, teamId]);
    }
    await client.query(
      `
        INSERT INTO drive_node_context_links (id, team_id, node_id, context_type, context_id, label, created_by, created_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (team_id, node_id, context_type, context_id)
        DO UPDATE SET label = EXCLUDED.label
      `,
      [makeId("drive-context-link"), teamId, input.nodeId, input.contextType, input.contextId, label, actor.id, now],
    );
    await recordDriveEvent(client, {
      action: "context_linked",
      actorUserId: actor.id,
      metadata: {
        contextId: input.contextId,
        contextTitle,
        contextType: input.contextType,
        label,
      },
      nodeId: input.nodeId,
      teamId,
      timestamp: now,
    });
  });
  return getDriveNodeDetails(input, actor);
}

export async function deleteDriveContextLink(
  input: { linkId: string; nodeId: string; contextFilter?: DriveContextType },
  actor: ChatActor,
): Promise<Outcome<{ details: DriveNodeDetails }>> {
  if (!actor.canRead || !actor.canWrite) return { status: "forbidden" };
  const teamId = storageTeamId(actor);
  if (!await findNode(input.nodeId, teamId, actor.id)) return { status: "notFound" };
  const { rows } = await pool.query<{ context_id: string; context_type: DriveContextType; label: string | null; node_id: string }>(
    `
      SELECT node_id, context_type, context_id, label
      FROM drive_node_context_links
      WHERE id = $1 AND team_id = $2 AND node_id = $3
        AND context_type = ANY($4::drive_context_type[])
      LIMIT 1
    `,
    [input.linkId, teamId, input.nodeId, activeDriveContextTypes],
  );
  const link = rows[0];
  if (!link) return { status: "notFound" };
  const now = nowIso();
  await withPgTransaction(async (client) => {
    await client.query("DELETE FROM drive_node_context_links WHERE id = $1 AND team_id = $2", [input.linkId, teamId]);
    await recordDriveEvent(client, {
      action: "context_unlinked",
      actorUserId: actor.id,
      metadata: {
        contextId: link.context_id,
        contextType: link.context_type,
        label: link.label,
      },
      nodeId: link.node_id,
      teamId,
      timestamp: now,
    });
  });
  return getDriveNodeDetails(input, actor);
}

export async function getDriveFileContent(
  fileId: string,
  actor: ChatActor,
  options: { byteRange?: ByteRangeSelection; disposition?: "attachment" | "inline" } = {},
): Promise<
  | {
      status: "ok";
      body: Readable;
      contentDisposition: "attachment" | "inline";
      contentLength?: number;
      contentType: string;
      fileName: string;
      range?: ResolvedByteRange;
      totalContentLength?: number;
    }
  | { status: "rangeNotSatisfiable"; totalContentLength: number }
  | { status: "forbidden" }
  | { status: "notFound" }
> {
  if (!actor.canRead) return { status: "forbidden" };
  const { rows } = await pool.query<DriveContentRow>(
    `
      SELECT f.id, f.team_id, f.object_key, f.file_name, f.mime_type, f.file_size, f.preview_kind,
             f.preview_object_key, f.preview_mime_type, f.preview_file_size, f.preview_error
      FROM drive_files f
      INNER JOIN drive_nodes n ON n.id = f.node_id
      WHERE f.id = $1
        AND ${driveNodeVisibleSql("n", actor.id)}
        AND f.team_id = $2
        AND n.deleted_at IS NULL
      LIMIT 1
    `,
    [fileId, storageTeamId(actor)],
  );
  const row = rows[0];
  if (!row) return { status: "notFound" };

  const canPreview = row.preview_kind !== "download" && !row.preview_error;
  const contentDisposition = options.disposition === "attachment" ? "attachment" : canPreview ? "inline" : "attachment";
  const servingPreviewObject = contentDisposition === "inline" && Boolean(row.preview_object_key);
  const declaredTotalContentLength = servingPreviewObject && row.preview_file_size !== null
    ? Number(row.preview_file_size)
    : Number(row.file_size);
  const hasDeclaredTotalContentLength = Number.isSafeInteger(declaredTotalContentLength) && declaredTotalContentLength >= 0;
  const byteRange = hasDeclaredTotalContentLength
    ? resolveByteRangeSelection(options.byteRange ?? { status: "none" }, declaredTotalContentLength)
    : { status: "none" as const };
  if (byteRange.status === "unsatisfiable") {
    return { status: "rangeNotSatisfiable", totalContentLength: declaredTotalContentLength };
  }

  const range = byteRange.status === "satisfiable" ? byteRange.range : undefined;
  const stored = await objectStorage.getObject(servingPreviewObject ? row.preview_object_key! : row.object_key, { byteRange: range });
  if (!stored) return { status: "notFound" };
  const totalContentLength = hasDeclaredTotalContentLength ? declaredTotalContentLength : stored.contentLength;
  return {
    status: "ok",
    body: stored.body,
    contentDisposition,
    contentLength: range ? byteRangeContentLength(range) : totalContentLength,
    contentType: contentDisposition === "inline"
      ? row.preview_mime_type ?? (row.preview_kind === "markdown" || row.preview_kind === "text" ? "text/plain; charset=utf-8" : row.mime_type)
      : canPreview
        ? (stored.contentType ?? row.mime_type)
        : "application/octet-stream",
    fileName: row.file_name,
    range,
    totalContentLength,
  };
}

export async function addChatDriveLink(
  input: { channelId: string; isDefaultUploadTarget?: boolean; label?: string | null; nodeId: string },
  actor: ChatActor,
): Promise<ChatDriveBootstrapOutcome | Outcome<unknown>> {
  const channel = await getChatChannelAccess(input.channelId, actor);
  if (channel.status !== "ok") return channel;
  if (!canManageChatDriveLinks(actor, channel.channel)) return { status: "forbidden" };
  const teamId = storageTeamId(actor);
  const node = await findNode(input.nodeId, teamId, actor.id);
  if (!node) return { status: "notFound" };
  if (input.isDefaultUploadTarget && node.node_type !== "folder") return { status: "invalid" };

  const linkId = makeId("chat-drive-link");
  const now = nowIso();
  const label = input.label?.trim() || null;
  try {
    await withPgTransaction(async (client) => {
      if (input.isDefaultUploadTarget) {
        await client.query(
          "UPDATE chat_channel_drive_links SET is_default_upload_target = false, updated_at = $3 WHERE team_id = $1 AND channel_id = $2",
          [teamId, input.channelId, now],
        );
      }
      await client.query(
        `
          INSERT INTO chat_channel_drive_links (id, team_id, channel_id, node_id, label, is_default_upload_target, created_by, created_at, updated_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)
          ON CONFLICT (channel_id, node_id)
          DO UPDATE SET label = EXCLUDED.label,
                        is_default_upload_target = EXCLUDED.is_default_upload_target,
                        updated_at = EXCLUDED.updated_at
        `,
        [linkId, teamId, input.channelId, input.nodeId, label, Boolean(input.isDefaultUploadTarget), actor.id, now],
      );
      await recordDriveEvent(client, {
        action: "chat_linked",
        actorUserId: actor.id,
        metadata: {
          channelId: input.channelId,
          isDefaultUploadTarget: Boolean(input.isDefaultUploadTarget),
          label,
        },
        nodeId: input.nodeId,
        teamId,
        timestamp: now,
      });
    });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "23505") return { status: "conflict" };
    throw error;
  }
  return getChatDriveBootstrap(input.channelId, actor);
}

export async function updateChatDriveLink(
  input: { channelId: string; isDefaultUploadTarget?: boolean; label?: string | null; linkId: string },
  actor: ChatActor,
): Promise<ChatDriveBootstrapOutcome | Outcome<unknown>> {
  const channel = await getChatChannelAccess(input.channelId, actor);
  if (channel.status !== "ok") return channel;
  if (!canManageChatDriveLinks(actor, channel.channel)) return { status: "forbidden" };
  const teamId = storageTeamId(actor);
  const { rows } = await pool.query<{ node_id: string; node_type: "folder" | "file" }>(
    `
      SELECT l.node_id, n.node_type
      FROM chat_channel_drive_links l
      INNER JOIN drive_nodes n ON n.id = l.node_id AND n.team_id = l.team_id AND n.deleted_at IS NULL
      WHERE ${driveNodeVisibleSql("n", actor.id)} AND l.id = $1 AND l.team_id = $2 AND l.channel_id = $3
      LIMIT 1
    `,
    [input.linkId, teamId, input.channelId],
  );
  const link = rows[0];
  if (!link) return { status: "notFound" };
  if (input.isDefaultUploadTarget && link.node_type !== "folder") return { status: "invalid" };
  const now = nowIso();
  await withPgTransaction(async (client) => {
    if (input.isDefaultUploadTarget) {
      await client.query(
        "UPDATE chat_channel_drive_links SET is_default_upload_target = false, updated_at = $3 WHERE team_id = $1 AND channel_id = $2",
        [teamId, input.channelId, now],
      );
    }
    await client.query(
      `
        UPDATE chat_channel_drive_links
        SET label = COALESCE($4, label),
            is_default_upload_target = CASE WHEN $5::boolean IS NULL THEN is_default_upload_target ELSE $5::boolean END,
            updated_at = $6
        WHERE id = $1 AND team_id = $2 AND channel_id = $3
      `,
      [
        input.linkId,
        teamId,
        input.channelId,
        input.label === undefined ? null : input.label?.trim() || null,
        input.isDefaultUploadTarget ?? null,
        now,
      ],
    );
  });
  return getChatDriveBootstrap(input.channelId, actor);
}

export async function deleteChatDriveLink(
  input: { channelId: string; linkId: string },
  actor: ChatActor,
): Promise<ChatDriveBootstrapOutcome | Outcome<unknown>> {
  const channel = await getChatChannelAccess(input.channelId, actor);
  if (channel.status !== "ok") return channel;
  if (!canManageChatDriveLinks(actor, channel.channel)) return { status: "forbidden" };
  const teamId = storageTeamId(actor);
  const { rows } = await pool.query<{ node_id: string; label: string | null; is_default_upload_target: boolean }>(
    `
      SELECT node_id, label, is_default_upload_target
      FROM chat_channel_drive_links
      WHERE id = $1 AND team_id = $2 AND channel_id = $3
      LIMIT 1
    `,
    [input.linkId, teamId, input.channelId],
  );
  const link = rows[0];
  if (!link || !await findNode(link.node_id, teamId, actor.id)) return { status: "notFound" };
  const now = nowIso();
  await withPgTransaction(async (client) => {
    await client.query(
      "DELETE FROM chat_channel_drive_links WHERE id = $1 AND team_id = $2 AND channel_id = $3",
      [input.linkId, teamId, input.channelId],
    );
    await recordDriveEvent(client, {
      action: "chat_unlinked",
      actorUserId: actor.id,
      metadata: {
        channelId: input.channelId,
        isDefaultUploadTarget: link.is_default_upload_target,
        label: link.label,
      },
      nodeId: link.node_id,
      teamId,
      timestamp: now,
    });
  });
  return getChatDriveBootstrap(input.channelId, actor);
}
