import type { FeedbackStage, FeedbackTransitionType, FeedbackWebIssue } from "../../contracts";

export type IssueAction = {
  id: FeedbackTransitionType | "accept_and_start" | "duplicate";
  label: string;
  stage: FeedbackStage;
};

// The server projects capabilities for the signed-in actor. A destination alone never grants a transition.
export function issueActions(issue: Pick<FeedbackWebIssue, "capabilities" | "teamAdopted">): IssueAction[] {
  const c = issue.capabilities;
  const actions: IssueAction[] = [];
  if (!c.canView) return actions;
  if (c.canAcceptTriage) {
    actions.push({ id: "accept_triage", label: "采纳进入待办", stage: "open" });
    actions.push({ id: "accept_and_start", label: "采纳并接手", stage: "in_progress" });
  }
  if (c.canRejectTriage) {
    actions.push({ id: "duplicate", label: "标记重复", stage: "closed" });
    actions.push({ id: "reject_triage", label: "拒绝", stage: "closed" });
  }
  if (c.canCompleteSelf) actions.push({ id: "complete_self", label: "一步完成", stage: "closed" });
  if (c.canStart) actions.push({ id: "start", label: "开始处理", stage: "in_progress" });
  if (c.canSubmitVerification) actions.push({ id: "submit_verification", label: "提交验证", stage: "pending_verification" });
  if (c.canPause) actions.push({ id: "pause", label: "暂停处理", stage: "open" });
  if (c.canAcceptVerification) actions.push({ id: "accept_verification", label: "验收通过", stage: "closed" });
  if (c.canRejectVerification) actions.push({ id: "reject_verification", label: "退回处理", stage: "in_progress" });
  if (c.canWithdraw) actions.push({ id: "withdraw", label: "撤回", stage: "closed" });
  if (c.canReopen) actions.push({ id: "reopen", label: "重新打开", stage: issue.teamAdopted ? "open" : "triage" });
  return actions;
}

export function claimOnly(issues: readonly FeedbackWebIssue[], role?: string) {
  return role !== "admin" && issues.some((issue) => !issue.assigneeUserId);
}
