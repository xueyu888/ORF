import type { FeedbackWebCommentThread, FeedbackWebIssue } from "../types";

export {
  feedbackIssueBodyPreview,
  feedbackIssueCommentCount,
  feedbackIssueStateLabel,
  isFeedbackIssueOpen,
} from "../../contracts/issueList";
export {
  feedbackIssueFallbackMarkdownLink,
  feedbackIssueHref,
  feedbackIssueIdFromHref,
  feedbackIssueIdsFromText,
  feedbackIssueMarkdownLabel,
  feedbackIssueMarkdownLink,
  formatPastedFeedbackLinks,
} from "../../contracts/links";

export type FeedbackIssueState = "open" | "closed";

export function feedbackIssueState(feedback: Pick<FeedbackWebIssue, "stage">): FeedbackIssueState {
  return feedback.stage === "closed" ? "closed" : "open";
}

export function feedbackIssueThreads(comments: readonly FeedbackWebCommentThread[], feedbackId: string) {
  return comments.filter((thread) => thread.targetType === "feedback" && thread.targetId === feedbackId);
}

export function issueTime(value: string, now = Date.now()) {
  const date = new Date(value);
  const minutes = Math.floor((now - date.valueOf()) / 60000);
  if (!Number.isFinite(minutes)) return value;
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} 小时前`;
  if (minutes < 10080) return `${Math.floor(minutes / 1440)} 天前`;
  return date.toLocaleDateString("zh-CN", { month: "short", day: "numeric" });
}
