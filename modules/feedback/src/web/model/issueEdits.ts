import type { FeedbackBulkInput, FeedbackBulkResult, FeedbackEditReceipt, FeedbackUpdateMetadataInput, FeedbackWebIssue } from "../../contracts";
import { FeedbackWebApiError, feedbackMutationFailureMessage, updateFeedbackMetadata } from "../api";

export type IssueEdit = FeedbackBulkInput["action"];

export function milestonesToClear(issues: readonly FeedbackWebIssue[], projectId: string | null) {
  return issues.filter(issue => issue.milestoneId && issue.projectId !== projectId).length;
}

export function metadataPatch(issue: FeedbackWebIssue, action: Exclude<IssueEdit, { type: "setAssignee" }>) {
  switch (action.type) {
    case "setPriority": return { priority: action.priority };
    case "setProject": return action.clearMismatchedMilestone
      ? { projectId: action.projectId, clearMilestoneOnProjectChange: true as const }
      : { projectId: action.projectId };
    case "setDueDate": return { dueDate: action.dueDate };
    case "addLabel": return { causeCategories: [...new Set([...issue.causeCategories, action.label])] };
    case "removeLabel": return { causeCategories: issue.causeCategories.filter(name => name !== action.label) };
  }
}

export function undoInput(issue: FeedbackWebIssue, action: IssueEdit, receipt: FeedbackEditReceipt): FeedbackUpdateMetadataInput | undefined {
  if (!receipt.changed || !Number.isInteger(receipt.version)) return;
  const expectedVersion = receipt.version;
  switch (action.type) {
    case "setPriority": return { expectedVersion, priority: issue.priority };
    case "setDueDate": return { expectedVersion, dueDate: issue.dueDate ?? null };
    case "addLabel":
    case "removeLabel": return { expectedVersion, causeCategories: issue.causeCategories };
  }
}

export async function undoMetadata(id: string, input: FeedbackUpdateMetadataInput) {
  try {
    await updateFeedbackMetadata(id, input);
    return "已撤销";
  } catch (error) {
    if (error instanceof FeedbackWebApiError && error.status === 409) return "问题已被更新，无法撤销，已刷新最新内容";
    return feedbackMutationFailureMessage(error, "撤销失败，请检查网络后重试");
  }
}

export function bulkSummary({ succeeded, failed }: FeedbackBulkResult) {
  const reasons = new Map<string, number>();
  for (const { message } of failed) reasons.set(message, (reasons.get(message) ?? 0) + 1);
  const moved = succeeded.filter(item => item.movedToTriage).length;
  const unchanged = succeeded.filter(item => !item.changed).length;
  return [
    succeeded.length + " 项成功", unchanged && unchanged + " 项无需修改", moved && moved + " 项进入待分诊",
    failed.length && "跳过 " + failed.length + " 项", ...Array.from(reasons, ([reason, count]) => count + " 项" + reason),
  ].filter(Boolean).join(" · ");
}
