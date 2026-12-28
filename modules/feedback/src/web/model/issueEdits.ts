import { issueLocalDate } from "../../contracts/issueList";
import type { FeedbackBulkInput, FeedbackBulkResult, FeedbackEditReceipt, FeedbackLabelChange, FeedbackUpdateMetadataInput, FeedbackWebIssue } from "../../contracts";
import { bulkEditIssues, FeedbackWebApiError, feedbackMutationFailureMessage, updateFeedbackMetadata } from "../api";
import { runSerializedIssueWrite } from "./issueWriteQueue";

export type IssueEdit = Exclude<FeedbackBulkInput["action"], { type: "setStatus" }>;

export function milestonesToClear(issues: readonly FeedbackWebIssue[], projectId: string | null) {
  return issues.filter(issue => issue.milestoneId && issue.projectId !== projectId).length;
}

export function metadataPatch(issue: FeedbackWebIssue, action: Exclude<IssueEdit, { type: "setAssignee" }>) {
  switch (action.type) {
    case "setPriority": return { priority: action.priority };
    case "setProject": return action.clearMismatchedMilestone
      ? { projectId: action.projectId, clearMilestoneOnProjectChange: true as const }
      : { projectId: action.projectId };
    case "setStartDate": return { startDate: action.startDate };
    case "setClosedAt": return { closedAt: action.closedAt };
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
    case "setStartDate": return { expectedVersion, startDate: issue.startDate };
    case "setClosedAt": return issue.closedAt ? { expectedVersion, closedAt: issue.closedAt } : undefined;
    case "setDueDate": return { expectedVersion, dueDate: issue.dueDate ?? null };
    case "addLabel":
    case "removeLabel": return { expectedVersion, causeCategories: issue.causeCategories };
  }
}

export function bulkActionPatch(action: FeedbackBulkInput["action"], actorId?: string): (issue: FeedbackWebIssue) => FeedbackWebIssue {
  switch (action.type) {
    case "setStatus": {
      const now = new Date();
      const closing = action.stage === "closed";
      return (item) => ({
        ...item,
        stage: action.stage,
        resolution: closing ? action.resolution ?? "resolved" : null,
        startDate: action.stage === "in_progress" && item.stage !== action.stage && !item.startDate
          ? issueLocalDate(now) : item.startDate,
        closedAt: closing ? item.closedAt ?? now.toISOString() : null,
        closedByUserId: closing ? item.closedByUserId ?? actorId : null,
        teamAdopted: action.stage !== "triage",
      });
    }
    case "setPriority":
      return (item) => ({ ...item, priority: action.priority });
    case "setAssignee":
      return (item) => ({ ...item, assigneeUserId: action.assigneeUserId });
    case "setProject":
      return (item) => ({
        ...item,
        projectId: action.projectId,
        milestoneId: action.clearMismatchedMilestone && item.projectId !== action.projectId ? null : item.milestoneId,
      });
    case "setStartDate":
      return (item) => ({ ...item, startDate: action.startDate });
    case "setClosedAt":
      return (item) => ({ ...item, closedAt: action.closedAt });
    case "setDueDate":
      return (item) => ({ ...item, dueDate: action.dueDate });
    case "addLabel":
      return (item) => ({ ...item, causeCategories: [...new Set([...item.causeCategories, action.label])] });
    case "removeLabel":
      return (item) => ({ ...item, causeCategories: item.causeCategories.filter((name) => name !== action.label) });
  }
}

export async function undoMetadata(id: string, input: FeedbackUpdateMetadataInput, userId?: string) {
  const { expectedVersion: _expected, clearMilestoneOnProjectChange: _clear, ...fields } = input;
  try {
    await runSerializedIssueWrite({
      userId,
      issueId: id,
      baseVersion: input.expectedVersion,
      kind: "exact",
      patch: (item) => ({
        ...item,
        ...(fields.priority !== undefined ? { priority: fields.priority } : {}),
        ...(fields.startDate !== undefined ? { startDate: fields.startDate } : {}),
        ...(fields.closedAt !== undefined ? { closedAt: fields.closedAt } : {}),
        ...(fields.dueDate !== undefined ? { dueDate: fields.dueDate } : {}),
        ...(fields.causeCategories !== undefined ? { causeCategories: [...fields.causeCategories] } : {}),
        ...(fields.projectId !== undefined ? { projectId: fields.projectId } : {}),
        ...(fields.milestoneId !== undefined ? { milestoneId: fields.milestoneId } : {}),
        ...(fields.title !== undefined ? { title: fields.title } : {}),
      }),
      execute: (expectedVersion) => updateFeedbackMetadata(id, { ...input, expectedVersion }),
    });
    return "已撤销";
  } catch (error) {
    if (error instanceof FeedbackWebApiError && error.status === 409) return "问题已被更新，无法撤销，已刷新最新内容";
    return feedbackMutationFailureMessage(error, "撤销失败，请检查网络后重试");
  }
}

export async function undoLabelChange(
  id: string,
  action: FeedbackLabelChange,
  expectedVersion: number,
  userId?: string,
) {
  const inverse: FeedbackLabelChange = action.type === "addLabel"
    ? { type: "removeLabel", label: action.label }
    : { type: "addLabel", label: action.label };
  try {
    await runSerializedIssueWrite({
      userId,
      issueId: id,
      baseVersion: expectedVersion,
      kind: "exact",
      patch: bulkActionPatch(inverse),
      execute: async (version) => {
        const result = await bulkEditIssues({ items: [{ id, expectedVersion: version }], action: inverse });
        const receipt = result.results[0];
        if (!receipt?.ok) {
          if (receipt?.code === "conflict") throw new FeedbackWebApiError(409, "/api/issues/bulk", receipt.message);
          throw new Error(receipt?.message ?? "撤销失败，请检查网络后重试");
        }
        return receipt;
      },
    });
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
