import type { Readable } from "node:stream";
import { and, eq, inArray } from "drizzle-orm";
import { extractOrfAttachmentIds, normalizeDescriptionForGitLab } from "@orf/feedback-module/contracts";
import { db } from "../../db/client";
import { commentAttachments } from "../../db/schema";
import { feedbackGitLabStorage } from "../../feedback/gitlabStorage";
import { objectStorage } from "../../storage/objectStorage";
import type { GitLabOrfChatConfig } from "../gitlab-orf-chat/config";
import { uploadGitLabProjectFile } from "./api";

const MAX_OUTBOUND_UPLOAD_BYTES = 10 * 1024 * 1024;

async function readStreamToBuffer(stream: Readable, maxBytes: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      stream.destroy();
      return null;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

async function loadTeamAttachmentMetadata(teamId: string, attachmentIds: readonly string[]) {
  const rows = await feedbackGitLabStorage.getReportAttachments(teamId, attachmentIds);
  const found = new Map(rows.map(row => [row.id, row]));
  const missing = attachmentIds.filter((id) => !found.has(id));
  if (missing.length > 0) {
    const commentRows = await db
      .select({
        id: commentAttachments.id,
        objectKey: commentAttachments.objectKey,
        fileName: commentAttachments.fileName,
        mimeType: commentAttachments.mimeType,
        fileSize: commentAttachments.fileSize,
      })
      .from(commentAttachments)
      .where(and(
        eq(commentAttachments.teamId, teamId),
        inArray(commentAttachments.id, missing),
      ));
    for (const row of commentRows) found.set(row.id, row);
  }
  return found;
}

export async function ensureOutboundOrfAttachmentsUploadedToGitLab(input: {
  config: GitLabOrfChatConfig;
  teamId: string;
  instanceKey: string;
  gitlabProjectId: string;
  markdown: string;
  fetchImpl?: typeof fetch;
}): Promise<Map<string, string>> {
  const attachmentIds = extractOrfAttachmentIds(input.markdown);
  if (attachmentIds.length === 0) return new Map();

  const { teamId, instanceKey, gitlabProjectId } = input;
  const scope = { teamId, instanceKey, gitlabProjectId };
  const cached = await feedbackGitLabStorage.loadUploads(scope, attachmentIds);
  const uncachedIds = attachmentIds.filter((id) => !cached.has(id));
  if (uncachedIds.length === 0) return cached;

  const metas = await loadTeamAttachmentMetadata(input.teamId, uncachedIds);
  for (const attachmentId of uncachedIds) {
    const meta = metas.get(attachmentId);
    if (!meta || meta.fileSize <= 0 || meta.fileSize > MAX_OUTBOUND_UPLOAD_BYTES) continue;

    const stored = await objectStorage.getObject(meta.objectKey);
    if (!stored) continue;
    const body = await readStreamToBuffer(stored.body, MAX_OUTBOUND_UPLOAD_BYTES);
    if (!body || body.length === 0) continue;

    const uploaded = await uploadGitLabProjectFile(
      input.config,
      {
        projectId: input.gitlabProjectId,
        fileName: meta.fileName,
        mimeType: meta.mimeType,
        body,
      },
      { fetchImpl: input.fetchImpl },
    );

    cached.set(attachmentId, await feedbackGitLabStorage.rememberUpload(scope, attachmentId, uploaded));
  }

  return cached;
}

/**
 * Rewrites `orf-attachment:<id>` tokens in an outbound Markdown body (e.g. GitLab reply note) into
 * uploaded GitLab project attachments, degrading cleanly if an attachment cannot be uploaded.
 */
export async function rewriteOutboundMarkdownWithGitLabUploads(input: {
  config: GitLabOrfChatConfig;
  teamId: string;
  instanceKey: string;
  gitlabProjectId: string;
  markdown: string;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  const uploadedMap = await ensureOutboundOrfAttachmentsUploadedToGitLab(input);
  return normalizeDescriptionForGitLab(input.markdown, uploadedMap);
}
