import { issueLocalDate, type FeedbackWebCommentThread, type FeedbackWebIssue } from "../../contracts";

export const issueKindLabels = { task: "任务", feedback: "反馈" };
export const dateFieldNames = { startDate: "开始时间", dueDate: "预期时间", closedAt: "完成时间" };
export type DateField = keyof typeof dateFieldNames;
export const dateFields = Object.keys(dateFieldNames) as DateField[];

export function issueDateValue(issue: FeedbackWebIssue, field: DateField) {
  if (field !== "closedAt") return issue[field] ?? "";
  return issue.stage === "closed" && issue.closedAt ? issueLocalDate(new Date(issue.closedAt)) : "";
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
