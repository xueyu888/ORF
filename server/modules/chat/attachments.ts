import type { Readable } from "node:stream";
import { attachmentNativeVideoContentType, attachmentPreviewKind } from "@orf/contracts/domain/attachmentPreviewKind";
import type { ChatAttachment } from "@orf/contracts/types/orf";
import { pool } from "../../db/client";
import {
  byteRangeContentLength,
  resolveByteRangeSelection,
  type ByteRangeSelection,
  type ResolvedByteRange,
} from "../../http/byteRange";
import {
  archivedChatNotificationSql,
  e2eNotificationActorNameSqlPattern,
  normalizedE2eNotificationViewerEmails,
} from "../notifications/isolationPolicy";
import { readChatSettings } from "../../settings/chatSettings";
import { readImageMetadata } from "../../storage/images";
import {
  objectStorage,
  ObjectStorageUploadEmptyError,
  ObjectStorageUploadTooLargeError,
} from "../../storage/objectStorage";
import {
  CHAT_ATTACHMENT_TTL_MS,
  type AttachmentRow,
  type ChatActor,
  type Outcome,
  chatAttachmentContentUrl,
  makeChatAttachmentId,
  normalizeMimeType,
  nowIso,
  ok,
  safePathSegment,
  storageTeamId,
} from "../../repositories/chatRepositoryModel";
import { getVisibleChannel, hasReadableChannel, visibleChatMessageSql } from "./shared";

export const CHAT_ATTACHMENT_CONTENT_SECURITY_POLICY = "default-src 'none'; sandbox";

const SAFE_INLINE_CHAT_ATTACHMENT_MIME_TYPES = new Set([
  "image/avif",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

export function chatAttachmentContentDisposition(contentType: string): "inline" | "attachment" {
  return SAFE_INLINE_CHAT_ATTACHMENT_MIME_TYPES.has(normalizeMimeType(contentType))
    ? "inline"
    : "attachment";
}

function chatAttachmentContentType(
  row: Pick<AttachmentRow, "file_name" | "mime_type">,
  storedContentType?: string | null,
) {
  const contentType = storedContentType ?? row.mime_type;
  const normalizedContentType = normalizeMimeType(contentType);
  const videoContentType = attachmentNativeVideoContentType({ fileName: row.file_name, mimeType: row.mime_type });
  return videoContentType && normalizedContentType === "application/octet-stream" ? videoContentType : contentType;
}

export async function uploadChatAttachment(
  input: { body: Readable; channelId: string; fileName: string; mimeType: string },
  actor: ChatActor,
): Promise<Outcome<{ attachment: ChatAttachment }>> {
  if (!actor.canRead || !actor.canWrite) return { status: "forbidden" };
  if (!input.fileName.trim()) return { status: "invalid" };
  const settings = await readChatSettings();
  const channel = await getVisibleChannel(actor, input.channelId);
  if (!channel) return { status: "notFound" };

  const id = makeChatAttachmentId();
  const now = nowIso();
  const expiresAt = new Date(Date.now() + CHAT_ATTACHMENT_TTL_MS).toISOString();
  const originalFileName = input.fileName.trim();
  const fileName = originalFileName.slice(0, 240);
  const declaredMimeType = normalizeMimeType(input.mimeType);
  const mimeType = attachmentNativeVideoContentType({ fileName: originalFileName, mimeType: declaredMimeType }) ?? declaredMimeType;
  const objectKey = `chat/${safePathSegment(storageTeamId(actor))}/${safePathSegment(input.channelId)}/${id}/${safePathSegment(fileName)}`;

  let stored: { contentLength: number; peeked: Buffer };
  try {
    stored = await objectStorage.putObjectStream({
      body: input.body,
      contentType: mimeType,
      key: objectKey,
      maxBytes: settings.attachmentMaxBytes,
      peekBytes: 4096,
    });
  } catch (error) {
    if (error instanceof ObjectStorageUploadTooLargeError) return { status: "tooLarge" };
    if (error instanceof ObjectStorageUploadEmptyError) return { status: "invalid" };
    throw error;
  }

  if (stored.contentLength <= 0) return { status: "invalid" };
  const imageMetadata = mimeType.startsWith("image/") ? readImageMetadata(stored.peeked) : null;
  const imageWidth = imageMetadata?.width ?? null;
  const imageHeight = imageMetadata?.height ?? null;

  try {
    await pool.query(
      `
        INSERT INTO chat_attachments (id, team_id, channel_id, message_id, object_key, file_name, mime_type, file_size, width, height, created_by, created_at, expires_at)
        VALUES ($1, $2, $3, null, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      `,
      [
        id,
        storageTeamId(actor),
        input.channelId,
        objectKey,
        fileName,
        mimeType,
        stored.contentLength,
        imageWidth,
        imageHeight,
        actor.id,
        now,
        expiresAt,
      ],
    );
  } catch (error) {
    await objectStorage.deleteObject(objectKey).catch(() => undefined);
    throw error;
  }

  return ok({
    attachment: {
      id,
      fileName,
      mimeType,
      fileSize: stored.contentLength,
      contentUrl: chatAttachmentContentUrl(id),
      previewKind: attachmentPreviewKind({ fileName, mimeType }),
      width: imageWidth,
      height: imageHeight,
      createdAt: now,
    },
  });
}

export async function getChatAttachmentContent(
  attachmentId: string,
  actor: ChatActor,
  options: { readonly byteRange?: ByteRangeSelection } = {},
): Promise<
  | {
      status: "ok";
      body: Readable;
      contentDisposition: "attachment" | "inline";
      contentLength?: number;
      contentType: string;
      fileName: string;
      isDraft: boolean;
      range?: ResolvedByteRange;
      totalContentLength: number;
    }
  | { status: "rangeNotSatisfiable"; totalContentLength: number }
  | { status: "notFound" }
  | { status: "forbidden" }
> {
  if (!actor.canRead) return { status: "forbidden" };
  const { rows } = await pool.query<
    AttachmentRow & {
      channel_archived_at: Date | string | null;
      channel_id: string;
      created_by: string;
      deleted_at: Date | string | null;
      team_id: string;
    }
  >(
    `
      SELECT a.id, a.team_id, a.channel_id, a.message_id, a.object_key, a.file_name, a.mime_type, a.file_size, a.width, a.height,
             a.created_by, a.created_at, c.archived_at AS channel_archived_at, m.deleted_at
      FROM chat_attachments a
      INNER JOIN chat_channels c ON c.id = a.channel_id
      LEFT JOIN chat_messages m ON m.id = a.message_id
      WHERE a.id = $1
        AND a.team_id = $2
        AND (a.message_id IS NOT NULL OR a.expires_at > CURRENT_TIMESTAMP)
        AND NOT ${archivedChatNotificationSql("m")}
        AND ${visibleChatMessageSql("m", "$3", "$4", "$5")}
      LIMIT 1
    `,
    [attachmentId, storageTeamId(actor), actor.id, e2eNotificationActorNameSqlPattern(), normalizedE2eNotificationViewerEmails()],
  );
  const row = rows[0];
  if (!row || row.deleted_at) return { status: "notFound" };
  const isDraft = row.message_id === null;
  const isCreator = row.created_by === actor.id;
  const readable = await hasReadableChannel(actor, row.channel_id);
  const allowed = isDraft ? isCreator && readable : isCreator || readable;
  if (!allowed) return { status: "forbidden" };

  const totalContentLength = row.file_size;
  const byteRange = resolveByteRangeSelection(options.byteRange ?? { status: "none" }, totalContentLength);
  if (byteRange.status === "unsatisfiable") return { status: "rangeNotSatisfiable", totalContentLength };

  const range = byteRange.status === "satisfiable" ? byteRange.range : undefined;
  const stored = await objectStorage.getObject(row.object_key, { byteRange: range });
  if (!stored) return { status: "notFound" };
  const contentType = chatAttachmentContentType(row, stored.contentType);
  return {
    status: "ok",
    body: stored.body,
    contentDisposition: chatAttachmentContentDisposition(contentType),
    contentLength: range ? byteRangeContentLength(range) : stored.contentLength ?? totalContentLength,
    contentType,
    fileName: row.file_name,
    isDraft,
    range,
    totalContentLength,
  };
}
