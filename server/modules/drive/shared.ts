import type { PoolClient } from "pg";
import type {
  ChatDriveLink,
  ChatMessage,
  Drive,
  DriveBootstrap,
  DriveContextLink,
  DriveContextType,
  DriveFileVersion,
  DriveNode,
  DriveNodeEvent,
  DriveNodeEventAction,
  DrivePreviewKind,
  DriveSearchMeta,
} from "@orf/contracts/types/orf";
import { pool } from "../../db/client";
import { withPgTransaction } from "../../db/unitOfWork";
import { driveNodeVisibleSql } from "../../drive/driveAccess";
import { requireDriveContextProvider } from "../../drive/driveContextProviderRegistry";
import type { DriveStoredPreviewMetadata } from "../../drive/drivePreviewService";
import { env } from "../../env";
import {
  iso,
  makeId,
  nowIso,
  safePathSegment,
  storageTeamId,
  type ChatActor,
  type Outcome,
} from "../../repositories/chatRepositoryModel";
import { objectStorage } from "../../storage/objectStorage";

export type DriveRow = {
  created_at: Date | string;
  created_by: string | null;
  created_by_name: string | null;
  deleted_at?: Date | string | null;
  file_id: string | null;
  file_name: string | null;
  file_size: number | string | null;
  height: number | null;
  id: string;
  latest_version_number?: number | string | null;
  mime_type: string | null;
  name: string;
  node_type: "folder" | "file";
  parent_id: string | null;
  preview_error?: string | null;
  preview_file_size?: number | string | null;
  preview_generated_at?: Date | string | null;
  preview_kind: DrivePreviewKind | null;
  preview_mime_type?: string | null;
  preview_object_key?: string | null;
  updated_at: Date | string;
  version_count?: number | string | null;
  width: number | null;
};

export type DriveSearchRow = DriveRow & {
  search_contexts: unknown[] | null;
};

export type DriveContentRow = {
  file_name: string;
  file_size: number | string;
  id: string;
  mime_type: string;
  object_key: string;
  preview_error: string | null;
  preview_file_size: number | string | null;
  preview_mime_type: string | null;
  preview_object_key: string | null;
  preview_kind: DrivePreviewKind;
  team_id: string;
};

export type DriveMutableFileRow = DriveContentRow & {
  latest_version_number: number | string | null;
  node_id: string;
  node_name: string;
};

export type ChatDriveLinkRow = DriveRow & {
  channel_id: string;
  is_default_upload_target: boolean;
  label: string | null;
  link_created_at: Date | string;
  link_id: string;
  link_updated_at: Date | string;
};

export type ChatChannelAccessRow = {
  id: string;
  member_role: "owner" | "admin" | "member";
  type: "public" | "private";
};

export type DriveFileVersionRow = {
  created_at: Date | string;
  created_by: string | null;
  created_by_name: string | null;
  file_id: string;
  file_name: string;
  file_size: number | string;
  height: number | null;
  id: string;
  mime_type: string;
  preview_error?: string | null;
  preview_file_size?: number | string | null;
  preview_generated_at?: Date | string | null;
  preview_kind: DrivePreviewKind;
  preview_mime_type?: string | null;
  preview_object_key?: string | null;
  version_number: number | string;
  width: number | null;
};

export type DriveFileVersionContentRow = DriveFileVersionRow & {
  object_key: string;
};

export type DriveNodeEventRow = {
  action: DriveNodeEventAction;
  actor_name: string | null;
  actor_user_id: string | null;
  created_at: Date | string;
  id: string;
  metadata: Record<string, unknown>;
  node_id: string;
};

export type DriveContextLinkRow = {
  context_id: string;
  context_title: string | null;
  context_type: DriveContextType;
  created_at: Date | string;
  created_by: string | null;
  created_by_name: string | null;
  id: string;
  label: string | null;
  node_id: string;
};

export type PreparedDriveMetadata = DriveStoredPreviewMetadata & {
  previewError: string | null;
  previewFileSize: number | null;
  previewGeneratedAt: string | null;
  previewMimeType: string | null;
  previewObjectKey: string | null;
};

export type StagedDriveUpload = {
  objectKey: string;
  previewObjectKey: string | null;
};

export type QueryExecutor = {
  query: (text: string, params?: unknown[]) => Promise<unknown>;
};

export type DriveUploadOutcome = Outcome<{
  announcementMessage?: ChatMessage | null;
  node: DriveNode;
}>;

export type DriveBootstrapOutcome =
  | ({ status: "ok"; drive: DriveBootstrap })
  | { status: "forbidden" }
  | { status: "notFound" };

export type ChatDriveBootstrapOutcome =
  | ({ status: "ok"; drive: DriveBootstrap; links: ChatDriveLink[] })
  | { status: "forbidden" }
  | { status: "notFound" };

export function driveContentUrl(id: string, disposition: "attachment" | "inline" = "inline") {
  const params = new URLSearchParams({ disposition });
  return `/api/drive/files/${encodeURIComponent(id)}/content?${params.toString()}`;
}

export function drivePreviewStatus(previewKind: DrivePreviewKind, previewError?: string | null) {
  if (previewKind === "download") return previewError ? "failed" : "unavailable";
  return "ready";
}

export function driveFileDto(row: DriveRow): Drive | undefined {
  if (!row.file_id || !row.file_name || !row.mime_type || row.file_size === null || !row.preview_kind) return undefined;
  const previewStatus = drivePreviewStatus(row.preview_kind, row.preview_error);
  const previewUrl = previewStatus === "ready" ? driveContentUrl(row.file_id, "inline") : undefined;
  return {
    id: row.file_id,
    fileName: row.file_name,
    mimeType: row.mime_type,
    fileSize: Number(row.file_size),
    contentUrl: driveContentUrl(row.file_id, "inline"),
    downloadUrl: driveContentUrl(row.file_id, "attachment"),
    previewKind: row.preview_kind,
    previewStatus,
    previewError: row.preview_error ?? undefined,
    previewUrl,
    previewGeneratedAt: row.preview_generated_at ? iso(row.preview_generated_at) : undefined,
    width: row.width,
    height: row.height,
    createdBy: row.created_by,
    createdByName: row.created_by_name,
    createdAt: iso(row.created_at) ?? nowIso(),
    latestVersionNumber: row.latest_version_number === undefined || row.latest_version_number === null ? undefined : Number(row.latest_version_number),
    versionCount: row.version_count === undefined || row.version_count === null ? undefined : Number(row.version_count),
  };
}

export function driveNodeDto(row: DriveRow): DriveNode {
  return {
    id: row.id,
    parentId: row.parent_id,
    type: row.node_type,
    name: row.name,
    createdBy: row.created_by,
    createdByName: row.created_by_name,
    createdAt: iso(row.created_at) ?? nowIso(),
    deletedAt: iso(row.deleted_at ?? null),
    updatedAt: iso(row.updated_at) ?? nowIso(),
    file: driveFileDto(row),
  };
}

function isDriveContextType(value: string): value is DriveContextType {
  return ["project", "objective", "result", "task", "feedback", "workLog", "chatChannel", "chatMessage", "chatThread"].includes(value);
}

function driveContextTypeLabel(type: DriveContextType) {
  if (type === "project") return "项目";
  if (type === "objective") return "目标";
  if (type === "result") return "指标";
  if (type === "task") return "任务";
  if (type === "feedback") return "反馈";
  if (type === "workLog") return "工作日志";
  if (type === "chatMessage") return "聊天消息";
  if (type === "chatThread") return "聊天话题";
  return "群聊";
}

function parseDriveSearchContexts(value: unknown): DriveSearchMeta["contexts"] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const input = item as Record<string, unknown>;
    if (typeof input.contextId !== "string" || typeof input.contextType !== "string") return [];
    if (!isDriveContextType(input.contextType)) return [];
    const title = typeof input.contextTitle === "string" && input.contextTitle.trim()
      ? input.contextTitle.trim()
      : driveContextTypeLabel(input.contextType);
    return [{
      contextId: input.contextId,
      contextTitle: title,
      contextType: input.contextType,
      label: typeof input.label === "string" ? input.label : null,
    }];
  });
}

function driveSearchSourceLabels(contexts: DriveSearchMeta["contexts"]) {
  const labels: string[] = [];
  if (contexts.some((item) => item.contextType === "chatChannel" || item.contextType === "chatMessage" || item.contextType === "chatThread")) {
    labels.push("聊天");
  }
  for (const context of contexts) {
    const label = driveContextTypeLabel(context.contextType);
    if (!labels.includes(label)) labels.push(label);
  }
  return labels.length > 0 ? labels.slice(0, 4) : ["手动上传"];
}

function driveSearchSnippet(node: DriveNode, contexts: DriveSearchMeta["contexts"], query?: string) {
  const normalizedQuery = query?.trim().toLowerCase();
  const candidates = [
    node.name,
    node.file?.fileName,
    node.file?.mimeType,
    ...contexts.map((item) => `${driveContextTypeLabel(item.contextType)}：${item.contextTitle}`),
  ].filter((value): value is string => Boolean(value?.trim()));
  if (!normalizedQuery) return candidates[0] ?? null;
  return candidates.find((value) => value.toLowerCase().includes(normalizedQuery)) ?? candidates[0] ?? null;
}

export function driveSearchNodeDto(row: DriveSearchRow, query?: string): DriveNode {
  const node = driveNodeDto(row);
  const contexts = parseDriveSearchContexts(row.search_contexts);
  const sourceLabels = driveSearchSourceLabels(contexts);
  const searchMeta: DriveSearchMeta = {
    contexts,
    snippet: driveSearchSnippet(node, contexts, query),
    sourceLabels,
    status: node.deletedAt ? "trash" : "active",
    uploadedById: node.createdBy,
    uploadedByName: node.createdByName,
    updatedAt: node.updatedAt,
  };
  return { ...node, searchMeta };
}

export function chatDriveLinkDto(row: ChatDriveLinkRow): ChatDriveLink {
  return {
    id: row.link_id,
    channelId: row.channel_id,
    node: driveNodeDto(row),
    label: row.label,
    isDefaultUploadTarget: row.is_default_upload_target,
    createdAt: iso(row.link_created_at) ?? nowIso(),
    updatedAt: iso(row.link_updated_at) ?? nowIso(),
  };
}

export function driveFileVersionDto(row: DriveFileVersionRow): DriveFileVersion {
  const previewStatus = drivePreviewStatus(row.preview_kind, row.preview_error);
  return {
    id: row.id,
    fileId: row.file_id,
    versionNumber: Number(row.version_number),
    fileName: row.file_name,
    mimeType: row.mime_type,
    fileSize: Number(row.file_size),
    previewKind: row.preview_kind,
    previewStatus,
    previewError: row.preview_error ?? undefined,
    previewGeneratedAt: row.preview_generated_at ? iso(row.preview_generated_at) : undefined,
    width: row.width,
    height: row.height,
    createdBy: row.created_by,
    createdByName: row.created_by_name,
    createdAt: iso(row.created_at) ?? nowIso(),
  };
}

export function driveNodeEventDto(row: DriveNodeEventRow): DriveNodeEvent {
  return {
    id: row.id,
    nodeId: row.node_id,
    actorUserId: row.actor_user_id,
    actorName: row.actor_name,
    action: row.action,
    metadata: row.metadata ?? {},
    createdAt: iso(row.created_at) ?? nowIso(),
  };
}

export function driveContextLinkDto(row: DriveContextLinkRow): DriveContextLink {
  return {
    id: row.id,
    nodeId: row.node_id,
    contextType: row.context_type,
    contextId: row.context_id,
    contextTitle: row.context_title ?? row.label ?? row.context_id,
    label: row.label,
    createdBy: row.created_by,
    createdByName: row.created_by_name,
    createdAt: iso(row.created_at) ?? nowIso(),
  };
}

function feedbackContextIdsFromRows(rows: readonly Pick<DriveContextLinkRow, "context_id" | "context_type">[]) {
  return Array.from(new Set(
    rows
      .filter((row) => row.context_type === "feedback")
      .map((row) => row.context_id.trim())
      .filter(Boolean),
  ));
}

export async function feedbackContextTitles(teamId: string, feedbackIds: readonly string[]) {
  const ids = Array.from(new Set(feedbackIds.map((id) => id.trim()).filter(Boolean)));
  if (ids.length === 0) return new Map<string, string>();

  const references = await requireDriveContextProvider("feedback").getReferences({
    contextIds: ids,
    storageScopeId: teamId,
  });
  return new Map(references.map((reference) => [reference.id, reference.title]));
}

export async function searchFeedbackContextIds(teamId: string, query: string) {
  const normalizedQuery = query.trim();
  if (!normalizedQuery) return [];
  const references = await requireDriveContextProvider("feedback").searchReferences({
    limit: 120,
    query: normalizedQuery,
    storageScopeId: teamId,
  });
  return references.map((reference) => reference.id);
}

export async function enrichDriveContextLinkRowsWithFeedbackTitles(
  rows: readonly DriveContextLinkRow[],
  teamId: string,
): Promise<DriveContextLinkRow[]> {
  const titles = await feedbackContextTitles(teamId, feedbackContextIdsFromRows(rows));
  if (titles.size === 0) return [...rows];
  return rows.map((row) => row.context_type === "feedback"
    ? { ...row, context_title: titles.get(row.context_id) ?? row.context_title }
    : row);
}

function driveSearchFeedbackContextIds(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const input = item as Record<string, unknown>;
    return input.contextType === "feedback" && typeof input.contextId === "string" ? [input.contextId] : [];
  });
}

export async function enrichDriveSearchRowsWithFeedbackTitles(
  rows: readonly DriveSearchRow[],
  teamId: string,
): Promise<DriveSearchRow[]> {
  const titles = await feedbackContextTitles(teamId, rows.flatMap((row) => driveSearchFeedbackContextIds(row.search_contexts)));
  if (titles.size === 0) return [...rows];

  return rows.map((row) => {
    if (!Array.isArray(row.search_contexts)) return row;
    let changed = false;
    const searchContexts = row.search_contexts.map((item) => {
      if (!item || typeof item !== "object") return item;
      const input = item as Record<string, unknown>;
      if (input.contextType !== "feedback" || typeof input.contextId !== "string") return item;
      const title = titles.get(input.contextId);
      if (!title) return item;
      changed = true;
      return { ...input, contextTitle: title };
    });
    return changed ? { ...row, search_contexts: searchContexts } : row;
  });
}

export function sanitizeDriveName(value: string) {
  const leafName = value.split(/[\\/]/).pop()?.trim() ?? "";
  return leafName.replace(/[^\w.\-()\u4e00-\u9fff ]+/g, "_").slice(0, 160).trim();
}

export function sanitizeFolderName(value: string) {
  return sanitizeDriveName(value).replace(/\.+$/g, "").trim();
}

export function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round(bytes / 1024 / 1024)} MB`;
}

export function escapeMarkdownLinkText(value: string) {
  return value.replace(/[[\]\\]/g, "\\$&").replace(/\r?\n/g, " ");
}

export function drivePreviewObjectKey(input: { extension: string; fileId: string; teamId: string; versionId: string }) {
  return `drive-previews/${safePathSegment(input.teamId)}/${safePathSegment(input.fileId)}/${safePathSegment(input.versionId)}/preview.${safePathSegment(input.extension)}`;
}

export function driveResourcePreviewHref(nodeId: string) {
  return `/resources/${encodeURIComponent(nodeId)}/preview`;
}

export async function findRootNode(teamId: string) {
  const { rows } = await pool.query<DriveRow>(
    `
      SELECT n.id, n.parent_id, n.node_type, n.name, n.created_by, creator.name AS created_by_name,
             n.created_at, n.updated_at, null AS file_id, null AS file_name, null AS mime_type, null AS file_size,
             null AS preview_kind, null AS preview_object_key, null AS preview_mime_type, null AS preview_file_size,
             null AS preview_generated_at, null AS preview_error, null AS width, null AS height
      FROM drive_nodes n
      LEFT JOIN users creator ON creator.id = n.created_by
      WHERE n.team_id = $1
        AND n.parent_id IS NULL
        AND n.deleted_at IS NULL
      LIMIT 1
    `,
    [teamId],
  );
  return rows[0] ? driveNodeDto(rows[0]) : null;
}

export async function ensureTeamDriveRoot(actor: ChatActor) {
  const teamId = storageTeamId(actor);
  const existingRoot = await findRootNode(teamId);
  if (existingRoot) return existingRoot;

  const now = nowIso();
  try {
    await pool.query(
      `
        INSERT INTO drive_nodes (id, team_id, parent_id, node_type, name, created_by, updated_by, created_at, updated_at)
        VALUES ($1, $2, null, 'folder', '团队云盘', $3, $3, $4, $4)
      `,
      [makeId("drive-node"), teamId, actor.id, now],
    );
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "23505")) throw error;
  }

  const createdRoot = await findRootNode(teamId);
  if (!createdRoot) throw new Error("team drive root was not created");
  return createdRoot;
}

export async function listChildren(parentNodeId: string, teamId: string, viewerId: string) {
  const { rows } = await pool.query<DriveRow>(
    `
      SELECT n.id, n.parent_id, n.node_type, n.name, n.created_by, creator.name AS created_by_name,
             n.created_at, n.updated_at,
             f.id AS file_id, f.file_name, f.mime_type, f.file_size, f.preview_kind,
             f.preview_object_key, f.preview_mime_type, f.preview_file_size, f.preview_generated_at, f.preview_error,
             f.width, f.height
      FROM drive_nodes n
      LEFT JOIN drive_files f ON f.node_id = n.id
      LEFT JOIN users creator ON creator.id = n.created_by
      WHERE n.team_id = $1
        AND ${driveNodeVisibleSql("n", viewerId)}
        AND n.parent_id = $2
        AND n.deleted_at IS NULL
      ORDER BY (n.node_type = 'folder') DESC, lower(n.name), n.created_at ASC
    `,
    [teamId, parentNodeId],
  );
  return rows.map(driveNodeDto);
}

export async function getDriveNodeById(
  nodeId: string,
  teamId: string,
  viewerId: string,
  options: { includeDeleted?: boolean; client?: PoolClient } = {},
) {
  const { rows } = await (options.client ?? pool).query<DriveRow>(
    `
      SELECT n.id, n.parent_id, n.node_type, n.name, n.created_by, creator.name AS created_by_name,
             n.created_at, n.updated_at, n.deleted_at,
             f.id AS file_id, f.file_name, f.mime_type, f.file_size, f.preview_kind,
             f.preview_object_key, f.preview_mime_type, f.preview_file_size, f.preview_generated_at, f.preview_error,
             f.width, f.height,
             version_stats.version_count, version_stats.latest_version_number
      FROM drive_nodes n
      LEFT JOIN drive_files f ON f.node_id = n.id
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS version_count, MAX(version_number)::int AS latest_version_number
        FROM drive_file_versions
        WHERE file_id = f.id
      ) version_stats ON true
      LEFT JOIN users creator ON creator.id = n.created_by
      WHERE n.team_id = $1
        AND ${driveNodeVisibleSql("n", viewerId)}
        AND n.id = $2
        AND ($3::boolean OR n.deleted_at IS NULL)
      LIMIT 1
    `,
    [teamId, nodeId, Boolean(options.includeDeleted)],
  );
  return rows[0] ? driveNodeDto(rows[0]) : null;
}

export async function listRecentNodes(teamId: string, viewerId: string, limit = 12) {
  const { rows } = await pool.query<DriveRow>(
    `
      SELECT n.id, n.parent_id, n.node_type, n.name, n.created_by, creator.name AS created_by_name,
             n.created_at, n.updated_at, n.deleted_at,
             f.id AS file_id, f.file_name, f.mime_type, f.file_size, f.preview_kind,
             f.preview_object_key, f.preview_mime_type, f.preview_file_size, f.preview_generated_at, f.preview_error,
             f.width, f.height,
             version_stats.version_count, version_stats.latest_version_number
      FROM drive_nodes n
      LEFT JOIN drive_files f ON f.node_id = n.id
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS version_count, MAX(version_number)::int AS latest_version_number
        FROM drive_file_versions
        WHERE file_id = f.id
      ) version_stats ON true
      LEFT JOIN users creator ON creator.id = n.created_by
      WHERE n.team_id = $1
        AND ${driveNodeVisibleSql("n", viewerId)}
        AND n.parent_id IS NOT NULL
        AND n.deleted_at IS NULL
      ORDER BY n.updated_at DESC, n.created_at DESC
      LIMIT $2
    `,
    [teamId, limit],
  );
  return rows.map(driveNodeDto);
}

export async function countTrashNodes(teamId: string, viewerId: string) {
  const { rows } = await pool.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM drive_nodes WHERE team_id = $1 AND deleted_at IS NOT NULL AND ${driveNodeVisibleSql("drive_nodes", viewerId)}`,
    [teamId],
  );
  return Number(rows[0]?.count ?? 0);
}

export async function findFolderNode(nodeId: string, teamId: string, viewerId: string) {
  const { rows } = await pool.query<{ id: string }>(
    `
      SELECT id
      FROM drive_nodes
      WHERE id = $1
        AND team_id = $2
        AND ${driveNodeVisibleSql("drive_nodes", viewerId)}
        AND node_type = 'folder'
        AND deleted_at IS NULL
      LIMIT 1
    `,
    [nodeId, teamId],
  );
  return rows[0] ?? null;
}

export async function findNode(nodeId: string, teamId: string, viewerId: string) {
  const { rows } = await pool.query<{ id: string; node_type: "folder" | "file"; parent_id: string | null }>(
    `
      SELECT id, node_type, parent_id
      FROM drive_nodes
      WHERE id = $1
        AND team_id = $2
        AND ${driveNodeVisibleSql("drive_nodes", viewerId)}
        AND deleted_at IS NULL
      LIMIT 1
    `,
    [nodeId, teamId],
  );
  return rows[0] ?? null;
}

export async function findDriveFileForVersion(fileId: string, teamId: string, viewerId: string) {
  const { rows } = await pool.query<DriveMutableFileRow>(
    `
      SELECT f.id, f.team_id, f.node_id, n.name AS node_name, f.object_key, f.file_name, f.mime_type,
             f.file_size, f.preview_kind, f.preview_object_key, f.preview_mime_type, f.preview_file_size,
             f.preview_generated_at, f.preview_error, COALESCE(version_stats.latest_version_number, 0) AS latest_version_number
      FROM drive_files f
      INNER JOIN drive_nodes n ON n.id = f.node_id
      LEFT JOIN LATERAL (
        SELECT MAX(version_number)::int AS latest_version_number
        FROM drive_file_versions
        WHERE file_id = f.id
      ) version_stats ON true
      WHERE f.id = $1
        AND ${driveNodeVisibleSql("n", viewerId)}
        AND f.team_id = $2
        AND n.deleted_at IS NULL
      LIMIT 1
    `,
    [fileId, teamId],
  );
  return rows[0] ?? null;
}

export async function listDriveFileVersions(fileId: string, teamId: string, client: PoolClient | typeof pool = pool) {
  const { rows } = await client.query<DriveFileVersionRow>(
    `
      SELECT v.id, v.file_id, v.version_number, v.file_name, v.mime_type, v.file_size,
             v.preview_kind, v.preview_object_key, v.preview_mime_type, v.preview_file_size, v.preview_generated_at, v.preview_error,
             v.width, v.height, v.created_by, creator.name AS created_by_name, v.created_at
      FROM drive_file_versions v
      LEFT JOIN users creator ON creator.id = v.created_by
      WHERE v.team_id = $1
        AND v.file_id = $2
      ORDER BY v.version_number DESC
    `,
    [teamId, fileId],
  );
  return rows.map(driveFileVersionDto);
}

export async function driveBootstrap(actor: ChatActor): Promise<DriveBootstrap> {
  const teamId = storageTeamId(actor);
  const root = await ensureTeamDriveRoot(actor);
  return {
    children: await listChildren(root.id, teamId, actor.id),
    recentNodes: await listRecentNodes(teamId, actor.id),
    root,
    trashCount: await countTrashNodes(teamId, actor.id),
    uploadMaxBytes: env.ORF_INFRA_UPLOAD_MAX_BYTES,
  };
}

export async function commitDriveWrite<T>(
  write: (client: PoolClient) => Promise<Outcome<T>>,
  stagedUpload?: StagedDriveUpload,
): Promise<Outcome<T>> {
  let uncommittedUpload = stagedUpload;
  try {
    return await withPgTransaction(async (client, controls) => {
      const result = await write(client);
      if (result.status !== "ok") {
        controls.rollback();
        return result;
      }
      // After COMMIT is sent, a lost response cannot prove the objects are unreferenced.
      uncommittedUpload = undefined;
      return result;
    });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "23505") return { status: "conflict" };
    throw error;
  } finally {
    if (uncommittedUpload) {
      for (const key of [uncommittedUpload.objectKey, uncommittedUpload.previewObjectKey]) {
        if (key) {
          await objectStorage.deleteObject(key).catch((error) => console.error("Failed to remove uncommitted drive upload", { key, error }));
        }
      }
    }
  }
}
