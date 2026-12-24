import type { CommentThread } from "@orf/contracts/types/orf";
import type { commentMessages, commentThreads } from "../../db/schema";
import { getUserAvatarUrlMap } from "../../users/avatar/avatarRepository";
import { groupCommentAttachmentsByMessage, type CommentAttachmentRow } from "./attachments";

export type CommentThreadRow = typeof commentThreads.$inferSelect;
export type CommentMessageRow = typeof commentMessages.$inferSelect;

function optional<T>(value: T | null | undefined): T | undefined {
  return value ?? undefined;
}

export function isMissingCommentStorageError(error: unknown): boolean {
  const cause = error && typeof error === "object" && "cause" in error ? (error as { cause?: unknown }).cause : error;
  if (!cause || typeof cause !== "object" || !("code" in cause)) {
    return false;
  }

  return cause.code === "42P01" || cause.code === "42704";
}

export async function mapCommentThreadRows(input: {
  readonly attachmentRows: readonly CommentAttachmentRow[];
  readonly messageRows: readonly CommentMessageRow[];
  readonly threadRows: readonly CommentThreadRow[];
}): Promise<CommentThread[]> {
  const commentAuthorAvatarUrls = await getUserAvatarUrlMap(
    input.messageRows.map((message) => message.authorUserId).filter((userId): userId is string => Boolean(userId)),
  );
  const messagesByThread = new Map<string, CommentThread["messages"]>();
  const attachmentsByMessage = groupCommentAttachmentsByMessage([...input.attachmentRows]);
  for (const message of [...input.messageRows].sort(
    (left, right) => left.sortOrder - right.sortOrder || left.createdAt.localeCompare(right.createdAt),
  )) {
    const messages = messagesByThread.get(message.threadId) ?? [];
    messages.push({
      id: message.id,
      author: message.author,
      authorUserId: optional(message.authorUserId),
      authorAvatarUrl: message.authorUserId ? commentAuthorAvatarUrls.get(message.authorUserId) ?? null : null,
      body: message.body,
      attachments: attachmentsByMessage.get(message.id) ?? [],
      createdAt: message.createdAt,
      parentMessageId: optional(message.parentMessageId),
      replyToMessageId: optional(message.replyToMessageId),
      replyToAuthor: optional(message.replyToAuthor),
    });
    messagesByThread.set(message.threadId, messages);
  }

  return [...input.threadRows]
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .map((thread) => ({
      id: thread.id,
      targetType: thread.targetType,
      targetId: thread.targetId,
      targetTitle: thread.targetTitle,
      status: thread.status,
      createdBy: thread.createdBy,
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
      messages: messagesByThread.get(thread.id) ?? [],
    }));
}
