import type { Readable } from "node:stream";
import type { DriveFileVersion, DriveNode } from "@orf/contracts/types/orf";
import { pool } from "../../db/client";
import { env } from "../../env";
import {
  makeId,
  normalizeMimeType,
  nowIso,
  ok,
  safePathSegment,
  storageTeamId,
  type ChatActor,
  type Outcome,
} from "../../repositories/chatRepositoryModel";
import {
  objectStorage,
  ObjectStorageUploadEmptyError,
  ObjectStorageUploadTooLargeError,
} from "../../storage/objectStorage";
import { recordDriveEvent } from "./permissionsAndActivity";
import { storedDriveMetadata } from "./previewsAndLinks";
import {
  commitDriveWrite,
  findDriveFileForVersion,
  getDriveNodeById,
  listDriveFileVersions,
  sanitizeDriveName,
  type DriveFileVersionContentRow,
  type DriveMutableFileRow,
  type PreparedDriveMetadata,
} from "./shared";

type DriveVersionSource =
  | {
      action: "file_version_uploaded";
      versionId: string;
      content: Omit<DriveFileVersionContentRow, "created_at" | "created_by" | "created_by_name" | "file_id" | "id" | "version_number">;
    }
  | { action: "file_version_restored"; content: DriveFileVersionContentRow };

async function appendDriveVersion(file: DriveMutableFileRow, actor: ChatActor, source: DriveVersionSource) {
  const teamId = file.team_id;
  const version = source.content;
  const versionId = source.action === "file_version_uploaded" ? source.versionId : makeId("drive-version");
  const staged = source.action === "file_version_uploaded"
    ? { objectKey: version.object_key, previewObjectKey: version.preview_object_key ?? null }
    : undefined;
  const nextVersion = Number(file.latest_version_number ?? 0) + 1;
  const now = nowIso();
  return commitDriveWrite<{ node: DriveNode; versions: DriveFileVersion[] }>(async (client) => {
    await client.query(
      `
        WITH added AS (
          INSERT INTO drive_file_versions (
            id, team_id, file_id, node_id, version_number, object_key, file_name, mime_type, file_size, preview_kind,
            preview_object_key, preview_mime_type, preview_file_size, preview_generated_at, preview_error,
            width, height, created_by, created_at
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
          RETURNING *
        )
        UPDATE drive_files f
        SET object_key = v.object_key, file_name = v.file_name, mime_type = v.mime_type, file_size = v.file_size,
            preview_kind = v.preview_kind, preview_object_key = v.preview_object_key, preview_mime_type = v.preview_mime_type,
            preview_file_size = v.preview_file_size, preview_generated_at = v.preview_generated_at,
            preview_error = v.preview_error, width = v.width, height = v.height
        FROM added v
        WHERE f.id = v.file_id AND f.team_id = v.team_id
      `,
      [
        versionId, teamId, file.id, file.node_id, nextVersion,
        version.object_key, version.file_name, version.mime_type, version.file_size, version.preview_kind,
        version.preview_object_key, version.preview_mime_type, version.preview_file_size, version.preview_generated_at,
        version.preview_error, version.width, version.height, actor.id, now,
      ],
    );
    await client.query(
      "UPDATE drive_nodes SET updated_at = $3, updated_by = $4 WHERE id = $1 AND team_id = $2",
      [file.node_id, teamId, now, actor.id],
    );
    await recordDriveEvent(client, {
      action: source.action,
      actorUserId: actor.id,
      metadata: {
        fileId: file.id,
        versionNumber: nextVersion,
        ...(source.action === "file_version_restored"
          ? { restoredFromVersionId: source.content.id, restoredFromVersionNumber: Number(source.content.version_number) }
          : { fileName: version.file_name, fileSize: version.file_size, previewKind: version.preview_kind }),
      },
      nodeId: file.node_id,
      teamId,
      timestamp: now,
    });
    const node = await getDriveNodeById(file.node_id, teamId, actor.id, { client });
    if (!node) return { status: "notFound" };
    const versions = await listDriveFileVersions(file.id, teamId, client);
    return ok({ node, versions });
  }, staged);
}

export async function getDriveFileVersions(
  input: { fileId: string },
  actor: ChatActor,
): Promise<Outcome<{ versions: DriveFileVersion[] }>> {
  if (!actor.canRead) return { status: "forbidden" };
  const teamId = storageTeamId(actor);
  const file = await findDriveFileForVersion(input.fileId, teamId, actor.id);
  if (!file) return { status: "notFound" };
  return ok({ versions: await listDriveFileVersions(input.fileId, teamId) });
}

export async function uploadDriveFileVersion(
  input: { body: Readable; fileId: string; fileName: string; mimeType: string },
  actor: ChatActor,
): Promise<Outcome<{ node: DriveNode; versions: DriveFileVersion[] }>> {
  if (!actor.canRead || !actor.canWrite) return { status: "forbidden" };
  const uploadedFileName = sanitizeDriveName(input.fileName);
  if (!uploadedFileName) return { status: "invalid" };
  const teamId = storageTeamId(actor);
  const file = await findDriveFileForVersion(input.fileId, teamId, actor.id);
  if (!file) return { status: "notFound" };

  const versionId = makeId("drive-version");
  const objectKey = `drive-files/${safePathSegment(teamId)}/${file.id}/versions/${versionId}/${safePathSegment(uploadedFileName)}`;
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
    metadata = await storedDriveMetadata({
      fileId: file.id,
      fileName: uploadedFileName,
      mimeType: declaredMimeType,
      objectKey,
      peeked: stored.peeked,
      teamId,
      versionId,
    });
  } catch (error) {
    await objectStorage.deleteObject(objectKey).catch(() => undefined);
    throw error;
  }
  return appendDriveVersion(file, actor, {
    action: "file_version_uploaded",
    versionId,
    content: {
      object_key: objectKey,
      file_name: uploadedFileName,
      file_size: stored.contentLength,
      mime_type: metadata.mimeType,
      preview_kind: metadata.previewKind,
      preview_object_key: metadata.previewObjectKey,
      preview_mime_type: metadata.previewMimeType,
      preview_file_size: metadata.previewFileSize,
      preview_generated_at: metadata.previewGeneratedAt,
      preview_error: metadata.previewError,
      width: metadata.width,
      height: metadata.height,
    },
  });
}

export async function restoreDriveFileVersion(
  input: { fileId: string; versionId: string },
  actor: ChatActor,
): Promise<Outcome<{ node: DriveNode; versions: DriveFileVersion[] }>> {
  if (!actor.canRead || !actor.canWrite) return { status: "forbidden" };
  const teamId = storageTeamId(actor);
  const file = await findDriveFileForVersion(input.fileId, teamId, actor.id);
  if (!file) return { status: "notFound" };
  const { rows } = await pool.query<DriveFileVersionContentRow>(
    `
      SELECT v.id, v.file_id, v.version_number, v.object_key, v.file_name, v.mime_type, v.file_size,
             v.preview_kind, v.preview_object_key, v.preview_mime_type, v.preview_file_size, v.preview_generated_at, v.preview_error,
             v.width, v.height, v.created_by, creator.name AS created_by_name, v.created_at
      FROM drive_file_versions v
      LEFT JOIN users creator ON creator.id = v.created_by
      WHERE v.team_id = $1
        AND v.file_id = $2
        AND v.id = $3
      LIMIT 1
    `,
    [teamId, input.fileId, input.versionId],
  );
  const version = rows[0];
  if (!version) return { status: "notFound" };
  return appendDriveVersion(file, actor, { action: "file_version_restored", content: version });
}
