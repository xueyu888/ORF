import {
  feedbackIssueKey,
  feedbackNumberFromKey,
  feedbackIssueDisplayId,
  feedbackIssueHref,
  feedbackIssueIdsFromText,
  feedbackLifecycleLabel,
  feedbackNotificationCardReferenceV1Schema,
  feedbackPriorityLabel,
  feedbackResolutionSchema,
  feedbackStageSchema,
} from "@orf/feedback-module/contracts";
import {
  FeedbackWebApiError,
  getFeedbackReferenceCard,
  getFeedbackReferences,
  type FeedbackReferenceCardData,
} from "./feedbackWebClient";
import { z } from "zod";
import { CircleDot, MessageSquare, Paperclip } from "lucide-react";
import type { ChatMessage } from "../types/orf";
import { collectEffectiveOrfReferences } from "@orf/rich-text";
import type {
  ChatReferenceCardAttachment,
  ChatReferenceCardBodyBlock,
  ChatReferenceCardModel,
  ChatReferenceCardRegistration,
} from "../features/chat/chatReferenceCardProvider";

const chatIssueReference = z.union([
  feedbackNotificationCardReferenceV1Schema,
  z.object({ kind: z.literal("issue"), feedbackId: z.string().refine((key) => feedbackNumberFromKey(key) !== null) }),
]);

type ChatIssueReference = z.infer<typeof chatIssueReference>;

function feedbackReferenceHref(reference: ChatIssueReference) {
  const href = feedbackIssueHref(reference.feedbackId);
  if (reference.kind === "comment") {
    return `${href}?comment=${encodeURIComponent(reference.commentMessageId)}`;
  }
  return href;
}

function feedbackReferenceTitle(feedbackId: string) {
  return feedbackNumberFromKey(feedbackId) ? feedbackId : `反馈 #${feedbackIssueDisplayId(feedbackId)}`;
}

function feedbackReferenceActionLabel(reference: ChatIssueReference) {
  return reference.kind === "comment" ? "打开回复" : "打开问题";
}

function feedbackReferenceIcon(reference: ChatIssueReference) {
  return reference.kind === "comment"
    ? <MessageSquare className="h-4 w-4" />
    : <CircleDot className="h-4 w-4" />;
}

function feedbackReferenceEyebrow(reference: ChatIssueReference) {
  if (reference.kind === "issue") return reference.feedbackId;
  const id = feedbackIssueDisplayId(reference.feedbackId);
  return reference.kind === "comment" ? `反馈回复 #${id}` : `反馈 #${id}`;
}

function feedbackReferencePlaceholder(reference: ChatIssueReference): ChatReferenceCardModel {
  return {
    action: { href: feedbackReferenceHref(reference), label: feedbackReferenceActionLabel(reference) },
    className: reference.kind === "issue" ? "orf-chat-issue-card" : "orf-chat-feedback-reference-card",
    eyebrow: feedbackReferenceEyebrow(reference),
    icon: feedbackReferenceIcon(reference),
    status: "loading",
    title: feedbackReferenceTitle(reference.feedbackId),
  };
}

function feedbackMissingReferenceModel(reference: ChatIssueReference): ChatReferenceCardModel {
  return {
    ...feedbackReferencePlaceholder(reference),
    body: [{ text: "这条反馈已删除或当前不可见", tone: "warning", type: "notice" }],
    status: "missing",
  };
}

function feedbackReferenceSubtitle(reference: ChatIssueReference, data: FeedbackReferenceCardData) {
  const parts = [
    data.project?.name,
    reference.kind === "comment" ? null : `处理人：${assigneeName(data)}`,
  ].filter(Boolean);
  return parts.join(" · ");
}

function assigneeName(data: FeedbackReferenceCardData) {
  const assigneeUserId = data.feedback.assigneeUserId?.trim();
  if (!assigneeUserId) return "未指派";
  return data.users.find((user) => user.id === assigneeUserId)?.name ?? "未知处理人";
}

function FeedbackReferenceBadge({
  attachmentCount,
  data,
}: {
  attachmentCount: number;
  data: FeedbackReferenceCardData;
}) {
  return (
    <>
      <span className="orf-chat-feedback-reference-status">{feedbackLifecycleLabel(data.feedback)}</span>
      {data.feedback.priority && <span>{feedbackPriorityLabel[data.feedback.priority]}</span>}
      {attachmentCount > 0 && (
        <span>
          <Paperclip className="h-3 w-3" />
          {attachmentCount}
        </span>
      )}
    </>
  );
}

function feedbackLifecycleActionLabel(message: ChatMessage) {
  const stage = feedbackStageSchema.safeParse(message.system?.metadata?.feedbackStage);
  if (!stage.success) return "推进了反馈生命周期";
  const resolution = feedbackResolutionSchema.safeParse(message.system?.metadata?.feedbackResolution);
  return `将状态更新为「${feedbackLifecycleLabel({
    resolution: resolution.success ? resolution.data : null,
    stage: stage.data,
  })}」`;
}

function renderFeedbackSystemMessageBody(message: ChatMessage) {
  if (message.system?.referenceNamespace !== "feedback") return undefined;
  if (message.system.kind === "feedback.created") return "创建了这条反馈";
  if (message.system.kind === "feedback.comment.created") return "回复了这条反馈";
  if (message.system.kind === "feedback.lifecycle.changed") return feedbackLifecycleActionLabel(message);
  if (message.system.kind === "feedback.assignee.changed") {
    const previous = message.system.metadata?.previousAssignee?.trim() || "未指派";
    const next = message.system.metadata?.nextAssignee?.trim() || "未指派";
    return `将处理人从 ${previous} 调整为 ${next}`;
  }
  return undefined;
}

function feedbackReferenceAttachments(
  attachments: FeedbackReferenceCardData["feedback"]["reportAttachments"],
): ChatReferenceCardAttachment[] {
  return attachments.map((attachment) => ({
    contentUrl: attachment.contentUrl,
    downloadUrl: attachment.downloadUrl,
    fileName: attachment.fileName,
    fileSize: attachment.fileSize,
    id: attachment.id,
    previewKind: attachment.previewKind,
    previewUrl: attachment.previewUrl,
  }));
}

function feedbackReferenceContent(
  reference: ChatIssueReference,
  data: FeedbackReferenceCardData,
) {
  const isComment = reference.kind === "comment";
  const { source, attachments: matches } = collectEffectiveOrfReferences(
    isComment ? data.comment?.body ?? "" : data.feedback.description,
  );
  const referenced = new Set(matches.flatMap(({ reference }) => reference.kind === "attached" ? [reference.attachmentId] : []));
  const attachments = isComment
    ? data.comment?.attachments ?? []
    : data.feedback.reportAttachments.filter(({ id }) => referenced.has(id));
  const blocks: ChatReferenceCardBodyBlock[] = [];
  if (isComment || (reference.kind === "feedback" && reference.payloadType === "created")) {
    const listed = new Set(attachments.map(({ id }) => id));
    let cursor = 0;
    let bodyMarkdown = "";
    for (const { index, token, reference } of matches) {
      if (reference.kind !== "attached" || !listed.has(reference.attachmentId)) continue;
      bodyMarkdown += source.slice(cursor, index);
      cursor = index + token.length;
    }
    bodyMarkdown += source.slice(cursor);
    if (bodyMarkdown.trim()) {
      blocks.push({ bodyMarkdown, title: isComment ? "回复内容" : "原始报告", type: "section" });
    }
    if (attachments.length) {
      blocks.push({ attachments: feedbackReferenceAttachments(attachments), title: "附件", type: "attachments" });
    }
  }
  return { attachmentCount: attachments.length, blocks };
}

function feedbackReferenceModel(
  reference: ChatIssueReference,
  data: FeedbackReferenceCardData,
): ChatReferenceCardModel {
  const { attachmentCount, blocks } = feedbackReferenceContent(reference, data);
  return {
    action: { href: feedbackReferenceHref(reference), label: feedbackReferenceActionLabel(reference) },
    badge: <FeedbackReferenceBadge attachmentCount={attachmentCount} data={data} />,
    body: blocks,
    className: reference.kind === "issue" ? "orf-chat-issue-card" : "orf-chat-feedback-reference-card",
    eyebrow: reference.kind === "comment" ? `回复 · ${data.feedback.issueKey}` : data.feedback.issueKey,
    icon: feedbackReferenceIcon(reference),
    status: "ready",
    subtitle: feedbackReferenceSubtitle(reference, data),
    title: data.feedback.title.trim() || feedbackReferenceTitle(data.feedback.id),
  };
}

function isMissingFeedbackReference(error: unknown) {
  return error instanceof FeedbackWebApiError && (error.status === 403 || error.status === 404);
}

async function loadFeedbackReferenceModel(
  reference: ChatIssueReference,
  signal: AbortSignal,
): Promise<ChatReferenceCardModel> {
  try {
    const response = await getFeedbackReferenceCard({
      activityId: reference.kind === "issue" ? null : reference.activityId,
      commentMessageId: reference.kind === "comment" ? reference.commentMessageId : null,
      feedbackId: reference.feedbackId,
    }, { signal });
    return feedbackReferenceModel(reference, response.reference);
  } catch (error) {
    if (isMissingFeedbackReference(error)) {
      return feedbackMissingReferenceModel(reference);
    }
    throw error;
  }
}

export const feedbackChatReferenceCardRegistration: ChatReferenceCardRegistration<ChatIssueReference> = {
  cacheKey(reference) {
    if (reference.kind === "issue") return `feedback:${reference.feedbackId}`;
    return reference.kind === "comment"
      ? `feedback:${reference.feedbackId}:comment:${reference.commentMessageId}`
      : `feedback:${reference.feedbackId}:activity:${reference.activityId}`;
  },
  extractReferenceIds: feedbackIssueIdsFromText,
  async fetchReferences(ids, options) {
    const requested = new Set(ids);
    const references = await getFeedbackReferences({ ids, signal: options?.signal });
    // The server coalesces permanent IDs and short keys. Return each requested lookup key.
    return references.flatMap((item) => [item.id, item.issueKey]
      .filter((id) => requested.has(id))
      .map((id) => ({
        id,
        title: item.title,
        statusLabel: item.stage ? feedbackLifecycleLabel({ stage: item.stage, resolution: item.resolution ?? null }) : undefined,
      })));
  },
  placeholder: feedbackReferencePlaceholder,
  provider: {
    namespace: "feedback",
    referenceSchema: chatIssueReference,
    load: loadFeedbackReferenceModel,
  },
  referenceFromMessage(message) {
    if (message.deletedAt || message.source === "system") return null;
    const number = feedbackNumberFromKey(message.body);
    return number ? { kind: "issue", feedbackId: feedbackIssueKey(number) } : null;
  },
  renderMessageBody: renderFeedbackSystemMessageBody,
};
