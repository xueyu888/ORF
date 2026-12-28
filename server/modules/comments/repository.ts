import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import { and, eq, inArray, or, type SQL } from "drizzle-orm";
import type { OrfUnitOfWorkToken } from "@orf/module-protocol";
import type { OrfReadModel } from "@orf/contracts/types/realtime";
import { attachmentNativeVideoContentType } from "@orf/contracts/domain/attachmentPreviewKind";
import type {
  CommentAttachment,
  CommentStatus,
  CommentTargetType,
  CommentThread,
  OrfUser,
} from "@orf/contracts/types/orf";
import { collectEffectiveOrfReferences } from "@orf/rich-text";
import { db } from "../../db/client";
import { commentAttachments, commentMessages, commentThreads } from "../../db/schema";
import { registerUnitOfWork, releaseUnitOfWork } from "../../db/unitOfWork";
import { env } from "../../env";
import {
  byteRangeContentLength,
  resolveByteRangeSelection,
  type ByteRangeSelection,
  type ResolvedByteRange,
} from "../../http/byteRange";
import { publishNotificationEvent } from "../../messageSystem/notificationPublisher";
import { buildCommentNotificationContent } from "../../notifications/notificationEventModel";
import {
  publishOrfDataInvalidation,
  type OrfDataInvalidationReason,
} from "../../realtime/orfReadModelInvalidations";
import { getActiveMemberNotificationRecipientsByIds } from "../../repositories/notificationRepository";
import { runtimeScope, runtimeScopeStorageId, type RuntimeScope } from "../../repositories/runtimeScope";
import { getScopedUsers } from "../../repositories/userRepository";
import { objectStorage } from "../../storage/objectStorage";
import {
  bindPendingCommentAttachments,
  canPreviewCommentAttachment,
  commentAttachmentDto,
  commentAttachmentPreviewKind,
  deleteExpiredPendingCommentAttachments,
  deleteStoredCommentAttachmentObjects,
  PendingCommentAttachmentUnavailable,
  prepareCommentAttachmentStream,
} from "./attachments";
import { isMissingCommentStorageError, mapCommentThreadRows, type CommentThreadRow } from "./mappers";
import {
  getCommentTargetAdapter,
  type CommentTargetActor,
  type CommentTargetAdapter,
  type CommentTargetCommitResult,
  type CommentTargetSnapshot,
} from "./targetRegistry";

export type CommentActor = {
  canManageAllComments?: boolean;
  id: string;
  name: string;
  role: "admin" | "member";
  scope?: RuntimeScope | null;
};

export type CommentMutationOutcome =
  | { status: "ok"; thread?: CommentThread }
  | { status: "notFound" }
  | { status: "forbidden" }
  | { status: "invalid" };

export type CommentMentionableUsersOutcome =
  | { status: "ok"; users: OrfUser[] }
  | { status: "notFound" }
  | { status: "forbidden" };

export interface CreateCommentInput {
  targetType: CommentTargetType;
  targetId: string;
  targetTitle: string;
  body: string;
  parentMessageId?: string;
  replyToMessageId?: string;
  replyToAuthor?: string;
}

export type CommentTargetMutationDecision =
  | { readonly status: "ok"; readonly changed: boolean }
  | { readonly status: "notFound" }
  | { readonly status: "forbidden" }
  | { readonly status: "invalid" }
  | { readonly status: "conflict" }
  | { readonly status: "invalidAssignee" }
  | { readonly status: "invalidProject" };

export type CommentTargetMutationOutcome =
  | { readonly status: "ok"; readonly thread?: CommentThread }
  | Exclude<CommentTargetMutationDecision, { status: "ok" }>;

export type CommentTargetMutationCommitInput = {
  readonly comment: {
    readonly attachments: readonly CommentAttachment[];
    readonly body: string;
    readonly commentMessageId: string;
    readonly commentThreadId: string;
    readonly createdAt: string;
    readonly mentionedUserIds: readonly string[];
    readonly replyRecipientUserId?: string | null;
    readonly replyToMessageId?: string | null;
  } | null;
  readonly unitOfWork: OrfUnitOfWorkToken;
};

export type UploadCommentAttachmentInput = {
  body: Readable;
  fileName: string;
  mimeType: string;
  targetId: string;
  targetType: CommentTargetType;
};

export type CommentAttachmentUploadOutcome =
  | { status: "ok"; attachment: CommentAttachment; markdown: string }
  | { status: "notFound" }
  | { status: "forbidden" }
  | { status: "invalid" }
  | { status: "tooLarge" };

export type CommentAttachmentContentOutcome =
  | {
      status: "ok";
      body: Readable;
      contentDisposition: "attachment" | "inline";
      contentLength?: number;
      contentType: string;
      fileName: string;
      range?: ResolvedByteRange;
      totalContentLength: number;
    }
  | { status: "rangeNotSatisfiable"; totalContentLength: number }
  | { status: "notFound" }
  | { status: "forbidden" };

type CommentTarget = CommentTargetSnapshot & { readonly adapter: CommentTargetAdapter };

let lastNowMs = 0;
function nowIso() {
  const nextNowMs = Math.max(Date.now(), lastNowMs + 1);
  lastNowMs = nextNowMs;
  return new Date(nextNowMs).toISOString();
}

let idCounter = 0;
function nextIdCounter() {
  idCounter = (idCounter + 1) % Number.MAX_SAFE_INTEGER;
  return idCounter.toString(36);
}

function makeId(prefix: string) {
  return `${prefix}-${Date.now()}-${nextIdCounter()}-${randomUUID()}`;
}

function commentReferences(body: string) {
  const { attachments, mentions } = collectEffectiveOrfReferences(body);
  const attachmentIds = new Set<string>();
  for (const { reference } of attachments) {
    if (reference.kind === "attached") attachmentIds.add(reference.attachmentId);
  }
  return { attachmentIds, mentionedUserIds: uniqueNotificationUserIds(mentions.map(({ userId }) => userId)) };
}

function uniqueNotificationUserIds(userIds: Array<string | null | undefined>) {
  const normalized = userIds.map((userId) => userId?.trim()).filter((userId): userId is string => Boolean(userId));
  return Array.from(new Set(normalized));
}

async function notifyMentionedUsersOfComment(input: {
  actorName: string;
  actorUserId: string;
  attachments?: CommentAttachment[];
  body: string;
  commentMessageId: string;
  commentThreadId: string;
  mentionedUserIds: string[];
  target: CommentTarget;
}) {
  const { mentionedUserIds } = input;
  if (mentionedUserIds.length === 0) {
    return;
  }

  const content = buildCommentNotificationContent({
    attachments: input.attachments ?? [],
    commentBody: input.body,
    summary: `${input.actorName} 在「${input.target.title}」的评论中提到了你：`,
  });

  await publishNotificationEvent({
    actorName: input.actorName,
    actorUserId: input.actorUserId,
    body: content.body,
    kind: "comment.mention.created",
    metadata: {
      commentMessageId: input.commentMessageId,
      commentThreadId: input.commentThreadId,
      ...content.metadata,
      mentionedUserIds: mentionedUserIds.join(","),
      targetId: input.target.targetId,
      targetTitle: input.target.title,
      targetType: input.target.targetType,
    },
    recipientUserIds: await getActiveMemberNotificationRecipientsByIds(input.target.storageScopeId, mentionedUserIds),
    targetHref: input.target.adapter.href(input.target.targetId, input.commentMessageId),
    targetId: input.commentMessageId,
    targetType: "comment",
    teamId: input.target.storageScopeId,
    title: "评论提到了你",
  });
}

async function notifyCommentReplyRecipient(input: {
  actorName: string;
  actorUserId: string;
  attachments?: CommentAttachment[];
  body: string;
  commentMessageId: string;
  commentThreadId: string;
  excludedUserIds: string[];
  replyRecipientUserId?: string | null;
  replyToMessageId?: string | null;
  target: CommentTarget;
}) {
  const recipientUserId = input.replyRecipientUserId?.trim();
  if (!recipientUserId) {
    return;
  }

  const excludedUserIds = new Set(uniqueNotificationUserIds([input.actorUserId, ...input.excludedUserIds]));
  if (excludedUserIds.has(recipientUserId)) {
    return;
  }

  const recipientUserIds = await getActiveMemberNotificationRecipientsByIds(input.target.storageScopeId, [recipientUserId]);
  if (recipientUserIds.length === 0) {
    return;
  }

  const content = buildCommentNotificationContent({
    attachments: input.attachments ?? [],
    commentBody: input.body,
    summary: `${input.actorName} 回复了你在「${input.target.title}」的评论：`,
  });

  await publishNotificationEvent({
    actorName: input.actorName,
    actorUserId: input.actorUserId,
    body: content.body,
    kind: "comment.reply.created",
    metadata: {
      commentMessageId: input.commentMessageId,
      commentThreadId: input.commentThreadId,
      ...content.metadata,
      replyToMessageId: input.replyToMessageId ?? "",
      targetId: input.target.targetId,
      targetTitle: input.target.title,
      targetType: input.target.targetType,
    },
    recipientUserIds,
    targetHref: input.target.adapter.href(input.target.targetId, input.commentMessageId),
    targetId: input.commentMessageId,
    targetType: "comment",
    teamId: input.target.storageScopeId,
    title: "评论有新回复",
  });
}

function commentTargetActorFromHostActor(actor: CommentActor): CommentTargetActor {
  return {
    canManageAllComments: actor.canManageAllComments,
    id: actor.id,
    name: actor.name,
    role: actor.role,
    scope: actor.scope ? { storageScopeId: runtimeScopeStorageId(actor.scope) } : null,
  };
}

type CommentTargetAccessResult =
  | { status: "allowed"; target: CommentTarget }
  | { status: "forbidden" }
  | { status: "notFound" };

async function authorizeCommentTarget(
  actor: CommentActor,
  input: { targetType: CommentTargetType; targetId: string; teamId?: string },
  operation: "canRead" | "canComment",
): Promise<CommentTargetAccessResult> {
  const adapter = getCommentTargetAdapter(input.targetType);
  if (!adapter) return { status: "notFound" };

  const snapshot = await adapter.resolve(input.targetId);
  if (!snapshot || (input.teamId !== undefined && snapshot.storageScopeId !== input.teamId)) return { status: "notFound" };
  const status = await adapter[operation](commentTargetActorFromHostActor(actor), snapshot);
  return status === "allowed" ? { status, target: { ...snapshot, adapter } } : { status };
}

async function loadCommentRows(threadRows: CommentThreadRow[]) {
  if (threadRows.length === 0) return { attachmentRows: [], messageRows: [], threadRows };
  const messageRows = await db.select().from(commentMessages)
    .where(inArray(commentMessages.threadId, threadRows.map((row) => row.id)));
  const attachmentRows = messageRows.length
    ? await db.select().from(commentAttachments).where(inArray(commentAttachments.messageId, messageRows.map((row) => row.id)))
    : [];
  return { attachmentRows, messageRows, threadRows };
}

export async function listCommentThreads(input: {
  teamId: string;
  targetTypes: readonly CommentTargetType[];
  targetIds?: readonly string[];
  visible?: SQL;
}): Promise<CommentThread[]> {
  if (input.targetTypes.length === 0 || input.targetIds?.length === 0) return [];
  try {
    const rows = await db.select().from(commentThreads).where(and(
      eq(commentThreads.teamId, input.teamId),
      inArray(commentThreads.targetType, [...input.targetTypes]),
      input.targetIds && inArray(commentThreads.targetId, [...input.targetIds]),
      input.visible,
    ));
    return mapCommentThreadRows(await loadCommentRows(rows));
  } catch (error) {
    if (isMissingCommentStorageError(error)) return [];
    throw error;
  }
}

async function getCommentThread(threadId: string): Promise<CommentThread | null> {
  const rows = await db.select().from(commentThreads).where(eq(commentThreads.id, threadId)).limit(1);
  return (await mapCommentThreadRows(await loadCommentRows(rows)))[0] ?? null;
}

function publishCommentChanged(actor: CommentActor, target: CommentTarget, threadId: string, additionalModels: readonly OrfReadModel[] = []) {
  publishOrfDataInvalidation({
    actorUserId: actor.id,
    models: [target.adapter.invalidationModel, ...additionalModels],
    reason: "comment.changed",
    target: { id: threadId, type: "comment" },
    teamId: target.storageScopeId,
  });
}

function canManageComment(actor: CommentActor, ownerUserId: string) {
  return actor.role === "admin" || actor.canManageAllComments === true || actor.id === ownerUserId;
}

export async function listCommentMentionableUsers(
  input: Pick<UploadCommentAttachmentInput, "targetId" | "targetType">,
  actor: CommentActor,
): Promise<CommentMentionableUsersOutcome> {
  const access = await authorizeCommentTarget(actor, input, "canComment");
  if (access.status !== "allowed") return access;
  const { target } = access;

  const scopedUsers = await getScopedUsers(runtimeScope(target.storageScopeId));
  const allowedIds = await target.adapter.mentionableUserIds?.(commentTargetActorFromHostActor(actor), target);
  return {
    status: "ok",
    users: scopedUsers
      .filter((user) => user.status === "active" && (!allowedIds || allowedIds.includes(user.id)))
      .map(({ id, name, email, role, status, avatarUrl }) => ({ id, name, email, role, status, avatarUrl })),
  };
}

export async function uploadCommentAttachment(
  input: UploadCommentAttachmentInput,
  actor: CommentActor,
): Promise<CommentAttachmentUploadOutcome> {
  await deleteExpiredPendingCommentAttachments(db, nowIso()).catch((error) => {
    console.error("Failed to clean up expired pending comment attachments", error);
  });

  const access = await authorizeCommentTarget(actor, input, "canComment");
  if (access.status !== "allowed") return access;
  const { target } = access;

  const createdAt = nowIso();
  const maxBytes = await target.adapter.attachmentMaxBytes?.() ?? env.OBJECT_STORAGE_UPLOAD_MAX_BYTES;
  const prepared = await prepareCommentAttachmentStream({
    body: input.body,
    createdAt,
    createdBy: actor.id,
    fileName: input.fileName,
    messageId: null,
    mimeType: input.mimeType,
    storageScopeId: target.storageScopeId,
    targetId: input.targetId,
    targetType: input.targetType,
    maxBytes,
  });
  if (prepared.status !== "ok") {
    return { status: prepared.status };
  }

  try {
    const [row] = await db.insert(commentAttachments).values(prepared.prepared.row).returning();

    return {
      status: "ok",
      attachment: commentAttachmentDto(row),
      markdown: prepared.prepared.markdown,
    };
  } catch (error) {
    await deleteStoredCommentAttachmentObjects([prepared.prepared.row]);
    throw error;
  }
}

export async function getCommentAttachmentContent(
  attachmentId: string,
  actor: CommentActor,
  options: { byteRange?: ByteRangeSelection; disposition?: "attachment" | "inline" } = {},
): Promise<CommentAttachmentContentOutcome> {
  const [attachment] = await db.select().from(commentAttachments).where(eq(commentAttachments.id, attachmentId)).limit(1);
  if (!attachment) {
    return { status: "notFound" };
  }

  const access = await authorizeCommentTarget(actor, attachment, "canRead");
  if (access.status !== "allowed") return access;
  const { target } = access;

  const totalContentLength = attachment.fileSize;
  const byteRange = resolveByteRangeSelection(options.byteRange ?? { status: "none" }, totalContentLength);
  if (byteRange.status === "unsatisfiable") return { status: "rangeNotSatisfiable", totalContentLength };

  const range = byteRange.status === "satisfiable" ? byteRange.range : undefined;
  const stored = await objectStorage.getObject(attachment.objectKey, { byteRange: range });
  if (!stored) {
    return { status: "notFound" };
  }
  const canPreview = canPreviewCommentAttachment(attachment);
  const previewKind = commentAttachmentPreviewKind(attachment);
  const contentDisposition = options.disposition === "attachment" ? "attachment" : canPreview ? "inline" : "attachment";

  return {
    status: "ok",
    body: stored.body,
    contentDisposition,
    contentLength: range ? byteRangeContentLength(range) : stored.contentLength ?? totalContentLength,
    contentType: contentDisposition === "inline"
      ? previewKind === "markdown" || previewKind === "text"
        ? "text/plain; charset=utf-8"
        : attachmentNativeVideoContentType(attachment) ?? attachment.mimeType
      : canPreview
        ? (stored.contentType ?? attachment.mimeType)
        : "application/octet-stream",
    fileName: attachment.fileName,
    range,
    totalContentLength,
  };
}

class CommentTargetMutationRejected extends Error {
  constructor(readonly decision: Exclude<CommentTargetMutationDecision, { status: "ok" }>) {
    super(`Comment target mutation rejected: ${decision.status}`);
  }
}

type CommentFollowUp = {
  readonly commit: (input: CommentTargetMutationCommitInput) => Promise<CommentTargetMutationDecision>;
  readonly invalidationReason: OrfDataInvalidationReason;
  readonly additionalModels?: readonly OrfReadModel[];
};

export async function createComment(input: CreateCommentInput, actor: CommentActor): Promise<CommentMutationOutcome> {
  const result = await commitCommentTargetMutation(input, actor);
  if (result.status === "conflict" || result.status === "invalidAssignee" || result.status === "invalidProject") {
    throw new Error(`Unexpected comment mutation outcome: ${result.status}`);
  }
  return result;
}

export async function commitCommentTargetMutation(
  input: CreateCommentInput,
  actor: CommentActor,
  followUp?: CommentFollowUp,
): Promise<CommentTargetMutationOutcome> {
  // Leading whitespace can be the code block marker. Only use trim to detect an empty comment.
  const body = input.body.trim() ? input.body : "";
  if (!followUp && !body) return { status: "invalid" };

  const access = await authorizeCommentTarget(actor, input, "canComment");
  if (access.status !== "allowed") return access;
  const { target } = access;

  const targetTitle = target.title;
  const createdAt = nowIso();
  const { attachmentIds, mentionedUserIds } = commentReferences(body);

  let committed;
  try {
    committed = await db.transaction(async (tx) => {
      const unitOfWork = registerUnitOfWork(tx);
      try {
        if (!(await target.adapter.lockForComment(unitOfWork, target))) {
          return null;
        }

        const finish = async (comment: Omit<NonNullable<CommentTargetMutationCommitInput["comment"]>, "attachments"> | null) => {
          const committedComment = comment ? {
            ...comment,
            attachments: await bindPendingCommentAttachments(tx, {
              ids: [...attachmentIds],
              actorId: actor.id,
              teamId: target.storageScopeId,
              targetType: input.targetType,
              targetId: input.targetId,
              messageId: comment.commentMessageId,
              attachedAt: createdAt,
            }),
          } : null;
          let targetCommitResult: CommentTargetCommitResult | undefined;
          if (committedComment && !followUp) {
            const result = await target.adapter.onMessageCommitted?.({
              actor: commentTargetActorFromHostActor(actor),
              attachments: committedComment.attachments,
              body,
              commentMessageId: committedComment.commentMessageId,
              commentThreadId: committedComment.commentThreadId,
              createdAt,
              mentionedUserIds,
              replyRecipientUserId: committedComment.replyRecipientUserId ?? null,
              replyToMessageId: committedComment.replyToMessageId ?? null,
              target,
            }, unitOfWork);
            if (result) targetCommitResult = result;
          }
          if (followUp) {
            const decision = await followUp.commit({ comment: committedComment, unitOfWork });
            if (decision.status !== "ok") throw new CommentTargetMutationRejected(decision);
          }
          return { comment: committedComment, targetCommitResult };
        };

        if (!body) return await finish(null);

        if (input.parentMessageId) {
          const [parent] = await tx
            .select({ authorUserId: commentMessages.authorUserId, threadId: commentMessages.threadId })
            .from(commentMessages)
            .innerJoin(commentThreads, eq(commentThreads.id, commentMessages.threadId))
            .where(and(
              eq(commentMessages.id, input.parentMessageId),
              eq(commentThreads.teamId, target.storageScopeId),
              eq(commentThreads.targetType, input.targetType),
              eq(commentThreads.targetId, input.targetId),
            ))
            .limit(1);
          if (!parent) return null;

          let replyToMessageId: string | null = null;
          let replyToAuthor: string | null = null;
          let replyRecipientUserId: string | null = parent.authorUserId;
          if (input.replyToMessageId) {
            const [replyTarget] = await tx
              .select({ author: commentMessages.author, authorUserId: commentMessages.authorUserId, id: commentMessages.id })
              .from(commentMessages)
              .where(and(eq(commentMessages.threadId, parent.threadId), eq(commentMessages.id, input.replyToMessageId)))
              .limit(1);
            if (!replyTarget) return null;
            replyToMessageId = replyTarget.id;
            replyToAuthor = replyTarget.author;
            replyRecipientUserId = replyTarget.authorUserId;
          }

          const messageRows = await tx.select({ sortOrder: commentMessages.sortOrder }).from(commentMessages).where(eq(commentMessages.threadId, parent.threadId));
          const nextMessageId = makeId("cmsg");
          await tx.insert(commentMessages).values({
            id: nextMessageId,
            threadId: parent.threadId,
            authorUserId: actor.id,
            author: actor.name,
            body,
            createdAt,
            parentMessageId: input.parentMessageId,
            replyToMessageId,
            replyToAuthor,
            sortOrder: messageRows.reduce((max, message) => Math.max(max, message.sortOrder), -1) + 1,
          });
          await tx.update(commentThreads).set({ targetTitle, updatedAt: createdAt }).where(eq(commentThreads.id, parent.threadId));
          return await finish({
            body,
            commentMessageId: nextMessageId,
            commentThreadId: parent.threadId,
            createdAt,
            mentionedUserIds,
            replyRecipientUserId,
            replyToMessageId: replyToMessageId ?? input.parentMessageId,
          });
        }

        const [openThread] = await tx
          .select({ id: commentThreads.id })
          .from(commentThreads)
          .where(and(
            eq(commentThreads.teamId, target.storageScopeId),
            eq(commentThreads.targetType, input.targetType),
            eq(commentThreads.targetId, input.targetId),
            eq(commentThreads.status, "open"),
          ))
          .limit(1);
        const nextThreadId = openThread?.id ?? makeId("cthread");
        if (!openThread) {
          await tx.insert(commentThreads).values({
            id: nextThreadId,
            teamId: target.storageScopeId,
            targetType: input.targetType,
            targetId: input.targetId,
            targetTitle,
            status: "open",
            createdBy: actor.id,
            createdAt,
            updatedAt: createdAt,
          });
        } else {
          await tx.update(commentThreads).set({ targetTitle, updatedAt: createdAt }).where(eq(commentThreads.id, nextThreadId));
        }

        const messageRows = await tx.select({ sortOrder: commentMessages.sortOrder }).from(commentMessages).where(eq(commentMessages.threadId, nextThreadId));
        const nextMessageId = makeId("cmsg");
        await tx.insert(commentMessages).values({
          id: nextMessageId,
          threadId: nextThreadId,
          authorUserId: actor.id,
          author: actor.name,
          body,
          createdAt,
          parentMessageId: null,
          replyToMessageId: null,
          replyToAuthor: null,
          sortOrder: messageRows.reduce((max, message) => Math.max(max, message.sortOrder), -1) + 1,
        });
        return await finish({
          body,
          commentMessageId: nextMessageId,
          commentThreadId: nextThreadId,
          createdAt,
          mentionedUserIds,
          replyRecipientUserId: null,
          replyToMessageId: null,
        });
      } finally {
        releaseUnitOfWork(unitOfWork);
      }
    });
  } catch (error) {
    if (error instanceof PendingCommentAttachmentUnavailable) return { status: "notFound" };
    if (error instanceof CommentTargetMutationRejected) return error.decision;
    throw error;
  }

  if (!committed) return { status: "notFound" };
  const comment = committed.comment;
  if (comment) {
    const notificationAttachments = comment.attachments;
    await notifyMentionedUsersOfComment({
      actorName: actor.name,
      actorUserId: actor.id,
      attachments: [...notificationAttachments],
      body,
      commentMessageId: comment.commentMessageId,
      commentThreadId: comment.commentThreadId,
      mentionedUserIds,
      target,
    });
    await notifyCommentReplyRecipient({
      actorName: actor.name,
      actorUserId: actor.id,
      attachments: [...notificationAttachments],
      body,
      commentMessageId: comment.commentMessageId,
      commentThreadId: comment.commentThreadId,
      excludedUserIds: mentionedUserIds,
      replyRecipientUserId: comment.replyRecipientUserId,
      replyToMessageId: comment.replyToMessageId,
      target,
    });
    if (!followUp) {
      await target.adapter.afterMessageCommitted?.({
        actor: commentTargetActorFromHostActor(actor),
        attachments: notificationAttachments,
        body,
        commentMessageId: comment.commentMessageId,
        commentThreadId: comment.commentThreadId,
        createdAt,
        mentionedUserIds,
        replyRecipientUserId: comment.replyRecipientUserId,
        replyToMessageId: comment.replyToMessageId,
        target,
      }, committed.targetCommitResult);
    }
    publishCommentChanged(actor, target, comment.commentThreadId, followUp?.additionalModels);
  } else if (followUp) {
    publishOrfDataInvalidation({
      actorUserId: actor.id,
      models: [target.adapter.invalidationModel, ...(followUp.additionalModels ?? [])],
      reason: followUp.invalidationReason,
      target: { id: target.targetId, type: target.targetType },
      teamId: target.storageScopeId,
    });
  }

  return { status: "ok", thread: comment ? (await getCommentThread(comment.commentThreadId)) ?? undefined : undefined };
}

export async function updateCommentThreadStatus(
  threadId: string,
  status: CommentStatus,
  actor: CommentActor,
): Promise<CommentMutationOutcome> {
  const [thread] = await db.select().from(commentThreads).where(eq(commentThreads.id, threadId)).limit(1);
  if (!thread) {
    return { status: "notFound" };
  }

  const access = await authorizeCommentTarget(actor, thread, "canComment");
  if (access.status !== "allowed") return access;
  const { target } = access;

  if (!canManageComment(actor, thread.createdBy)) {
    return { status: "forbidden" };
  }

  await db.update(commentThreads).set({ status, updatedAt: nowIso() }).where(eq(commentThreads.id, threadId));
  if (thread.status !== status) {
    const recipientUserIds = await getActiveMemberNotificationRecipientsByIds(target.storageScopeId, [thread.createdBy]);
    const statusText = status === "resolved" ? "解决" : "重新打开";
    await publishNotificationEvent({
      actorName: actor.name,
      actorUserId: actor.id,
      body: `${actor.name} 将「${target.title}」的评论标记为${statusText}。`,
      kind: "comment.thread.status.changed",
      metadata: {
        commentStatus: status,
        commentThreadId: threadId,
        targetId: thread.targetId,
        targetTitle: target.title,
        targetType: thread.targetType,
      },
      recipientUserIds,
      targetHref: target.adapter.href(thread.targetId, threadId),
      targetId: threadId,
      targetType: "comment",
      teamId: target.storageScopeId,
      title: status === "resolved" ? "评论已解决" : "评论已重新打开",
    });
  }
  publishCommentChanged(actor, target, threadId);
  return { status: "ok", thread: (await getCommentThread(threadId)) ?? undefined };
}

export async function updateCommentMessage(
  threadId: string,
  messageId: string,
  nextBody: string,
  actor: CommentActor,
  expectedBody?: string,
): Promise<CommentMutationOutcome | { status: "conflict" }> {
  if (!nextBody.trim()) {
    return { status: "invalid" };
  }

  const [thread] = await db.select().from(commentThreads).where(eq(commentThreads.id, threadId)).limit(1);
  if (!thread) {
    return { status: "notFound" };
  }
  const access = await authorizeCommentTarget(actor, thread, "canComment");
  if (access.status !== "allowed") return access;
  const { target } = access;

  const { attachmentIds: nextAttachmentIds } = commentReferences(nextBody);
  const update = await db.transaction(async (tx) => {
    const [message] = await tx
      .select({ authorUserId: commentMessages.authorUserId, body: commentMessages.body })
      .from(commentMessages)
      .where(and(eq(commentMessages.threadId, threadId), eq(commentMessages.id, messageId)))
      .for("update");
    if (!message) return { status: "notFound" } as const;
    if (!canManageComment(actor, message.authorUserId)) return { status: "forbidden" } as const;
    if (expectedBody !== undefined && message.body !== expectedBody) return { status: "conflict" } as const;

    const { attachmentIds: previousAttachmentIds } = commentReferences(message.body);
    const existing = await tx.select({ id: commentAttachments.id })
      .from(commentAttachments).where(eq(commentAttachments.messageId, messageId));
    const bound = new Set(existing.map((attachment) => attachment.id));
    const updatedAt = nowIso();
    await bindPendingCommentAttachments(tx, {
      ids: [...nextAttachmentIds].filter((id) => !previousAttachmentIds.has(id) && !bound.has(id)),
      actorId: actor.id,
      teamId: target.storageScopeId,
      targetType: thread.targetType,
      targetId: thread.targetId,
      messageId,
      attachedAt: updatedAt,
    });
    // Legacy attachments may be bound only because a code sample contained their token.
    const removedIds = [...previousAttachmentIds].filter((id) => bound.has(id) && !nextAttachmentIds.has(id));
    const removed = removedIds.length
      ? await tx.delete(commentAttachments).where(inArray(commentAttachments.id, removedIds))
          .returning({ objectKey: commentAttachments.objectKey })
      : [];
    await tx.update(commentMessages).set({ body: nextBody }).where(eq(commentMessages.id, messageId));
    await tx.update(commentThreads).set({ updatedAt }).where(eq(commentThreads.id, threadId));
    return { status: "ok", removed } as const;
  }).catch((error: unknown) => {
    if (error instanceof PendingCommentAttachmentUnavailable) return { status: "notFound" } as const;
    throw error;
  });
  if (update.status !== "ok") return update;
  await deleteStoredCommentAttachmentObjects(update.removed);

  publishCommentChanged(actor, target, threadId);

  return { status: "ok", thread: (await getCommentThread(threadId)) ?? undefined };
}

export async function deleteCommentMessage(
  threadId: string,
  messageId: string,
  actor: CommentActor,
): Promise<CommentMutationOutcome> {
  const [thread] = await db.select().from(commentThreads).where(eq(commentThreads.id, threadId)).limit(1);
  if (!thread) {
    return { status: "notFound" };
  }
  const access = await authorizeCommentTarget(actor, thread, "canComment");
  if (access.status !== "allowed") return access;
  const { target } = access;

  const [message] = await db
    .select({ authorUserId: commentMessages.authorUserId })
    .from(commentMessages)
    .where(and(eq(commentMessages.threadId, threadId), eq(commentMessages.id, messageId)))
    .limit(1);
  if (!message) {
    return { status: "notFound" };
  }

  if (!canManageComment(actor, message.authorUserId)) {
    return { status: "forbidden" };
  }

  const messagesToDelete = await db
    .select({ id: commentMessages.id })
    .from(commentMessages)
    .where(
      and(
        eq(commentMessages.threadId, threadId),
        or(eq(commentMessages.id, messageId), eq(commentMessages.parentMessageId, messageId)),
      ),
    );
  const messageIdsToDelete = messagesToDelete.map((item) => item.id);
  const attachmentsToDelete =
    messageIdsToDelete.length > 0
      ? await db.select().from(commentAttachments).where(inArray(commentAttachments.messageId, messageIdsToDelete))
      : [];

  const threadRemoved = await db.transaction(async (tx) => {
    await tx
      .delete(commentMessages)
      .where(
        and(
          eq(commentMessages.threadId, threadId),
          or(eq(commentMessages.id, messageId), eq(commentMessages.parentMessageId, messageId)),
        ),
      );
    await tx
      .update(commentMessages)
      .set({ replyToMessageId: null, replyToAuthor: null })
      .where(and(eq(commentMessages.threadId, threadId), eq(commentMessages.replyToMessageId, messageId)));

    const [remaining] = await tx.select({ id: commentMessages.id }).from(commentMessages).where(eq(commentMessages.threadId, threadId)).limit(1);
    if (!remaining) {
      await tx.delete(commentThreads).where(eq(commentThreads.id, threadId));
      return true;
    }

    await tx.update(commentThreads).set({ updatedAt: nowIso() }).where(eq(commentThreads.id, threadId));
    return false;
  });
  await deleteStoredCommentAttachmentObjects(attachmentsToDelete);

  publishCommentChanged(actor, target, threadId);

  return threadRemoved ? { status: "ok" } : { status: "ok", thread: (await getCommentThread(threadId)) ?? undefined };
}
