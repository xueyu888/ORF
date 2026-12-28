import { commentAttachmentContentUrl } from "@orf/contracts/domain/attachmentPreviewKind";
import type { CommentAttachmentUploadResult, CommentStatus, CommentTargetType, CommentThread, OrfUser } from "../../types/orf";
import { apiJson } from "./httpClient";

export type CommentMentionableUsersResponse = { users: OrfUser[] };
export type CommentAttachmentUploadResponse = CommentAttachmentUploadResult & {
  ok: true;
};
export type CommentMutationResponse = { ok: boolean; commentThread: CommentThread | null };
export type CommentInput = {
  targetType: CommentTargetType;
  targetId: string;
  targetTitle: string;
  body: string;
  parentMessageId?: string;
  replyToMessageId?: string;
  replyToAuthor?: string;
};

function messagePath(threadId: string, messageId: string) {
  return `/api/comments/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}`;
}

export function addComment(input: CommentInput) {
  return apiJson<CommentMutationResponse>("/api/comments", { method: "POST", body: JSON.stringify(input) });
}

export function updateCommentThreadStatus(threadId: string, status: CommentStatus) {
  return apiJson<CommentMutationResponse>(`/api/comments/${encodeURIComponent(threadId)}/status`, {
    method: "PATCH", body: JSON.stringify({ status }),
  });
}

export function updateCommentMessage(threadId: string, messageId: string, body: string, expectedBody?: string) {
  return apiJson<CommentMutationResponse>(messagePath(threadId, messageId), {
    method: "PATCH", body: JSON.stringify({ body, expectedBody }),
  });
}

export function deleteCommentMessage(threadId: string, messageId: string) {
  return apiJson<CommentMutationResponse>(messagePath(threadId, messageId), { method: "DELETE" });
}

// Recover the authorized media type of an already uploaded draft attachment.
// A range also limits the object read on servers that derive HEAD from GET.
export async function readCommentAttachmentMetadata(id: string, signal: AbortSignal) {
  const url = commentAttachmentContentUrl(id);
  const response = await fetch(url, { method: "HEAD", headers: { Range: "bytes=0-0" }, signal });
  if (!response.ok) throw new Error(`附件读取失败（${response.status}）`);
  return { url, mimeType: response.headers.get("content-type") ?? "" };
}

export async function uploadCommentAttachment(input: { file: File; targetId: string; targetType: CommentTargetType }) {
  const formData = new FormData();
  formData.set("targetType", input.targetType);
  formData.set("targetId", input.targetId);
  formData.set("file", input.file);

  return apiJson<CommentAttachmentUploadResponse>("/api/comments/attachments", {
    method: "POST",
    body: formData,
  });
}

export async function getCommentMentionableUsers(input: { targetId: string; targetType: CommentTargetType }) {
  const query = new URLSearchParams({ targetId: input.targetId, targetType: input.targetType });
  return apiJson<CommentMentionableUsersResponse>(`/api/comments/mentionable-users?${query.toString()}`);
}
