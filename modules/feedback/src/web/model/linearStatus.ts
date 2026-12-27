import type { FeedbackResolution, FeedbackStage, FeedbackWebIssue } from "../../contracts";

export type LinearStatusOption = {
  readonly value: string;
  readonly label: string;
  readonly stage: FeedbackStage;
  readonly resolution: FeedbackResolution | null;
};

export const LINEAR_STATUS_OPTIONS: readonly LinearStatusOption[] = [
  { value: "triage", label: "待分诊", stage: "triage", resolution: null },
  { value: "open", label: "待办", stage: "open", resolution: null },
  { value: "in_progress", label: "进行中", stage: "in_progress", resolution: null },
  { value: "pending_verification", label: "待验证", stage: "pending_verification", resolution: null },
  { value: "closed:resolved", label: "已完成", stage: "closed", resolution: "resolved" },
  { value: "closed:not_needed", label: "已取消", stage: "closed", resolution: "not_needed" },
  { value: "closed:duplicate", label: "重复", stage: "closed", resolution: "duplicate" },
];

export function linearStatusLabel(input: { stage: FeedbackStage; resolution: FeedbackResolution | null }): string {
  if (input.stage !== "closed") {
    return LINEAR_STATUS_OPTIONS.find((option) => option.stage === input.stage)?.label ?? "待办";
  }
  const resolution = input.resolution ?? "resolved";
  if (resolution === "resolved") return "已完成";
  if (resolution === "not_needed") return "已取消";
  if (resolution === "duplicate") return "重复";
  if (resolution === "cannot_resolve") return "无法解决";
  return "已关闭";
}

export function isLinearStatusActive(
  issue: Pick<FeedbackWebIssue, "stage" | "resolution">,
  option: LinearStatusOption,
): boolean {
  if (issue.stage !== option.stage) return false;
  if (option.stage !== "closed") return true;
  return (issue.resolution ?? "resolved") === option.resolution;
}

export function linearStatusOptionsForIssue(
  issue: Pick<FeedbackWebIssue, "capabilities">,
): readonly LinearStatusOption[] {
  return issue.capabilities.canView ? LINEAR_STATUS_OPTIONS : [];
}
