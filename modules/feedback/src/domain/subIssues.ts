import type { FeedbackStage } from "../contracts";

export function invalidIssueParent(
  childId: string,
  parent: { id: string; parentId: string | null; stage: FeedbackStage },
  childHasChildren: boolean,
): string | null {
  if (parent.id === childId) return "问题不能关联自身。";
  if (parent.parentId || childHasChildren) return "子问题只允许一级嵌套。";
  if (parent.stage === "closed") return "已关闭的问题不能接收子问题。";
  return null;
}
