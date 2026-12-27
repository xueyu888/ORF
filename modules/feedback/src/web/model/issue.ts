import type { FeedbackWebCommentThread } from "../../contracts";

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
