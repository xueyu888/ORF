import type { SelectOption } from "../../components/SelectMenu";
import { contributionReviewTargetKey } from "../challenge/model/contributionReviewMatrix";
import type { LocalSettlementSummary } from "../../services/localSettlementClient";
import type {
  objectiveAcceptedResultFromReviews,
  ObjectiveSettlementEventPlan,
  SettlementMultiplierMode,
} from "../../domain/orfSettlement";
import type {
  ContributionAllocation,
  LootResultClaimStatus,
  ObjectiveAcceptanceReview,
  ObjectiveSettlementEvent,
  ObjectiveTrialReviewStatus,
  ResultAcceptedResult,
} from "../../types/orf";
import type {
  ContributionAllocationTarget,
  LocalSettlementSubmission,
} from "./types";

export const CONTRIBUTION_PERCENT_TOTAL = 100;
export const CONTRIBUTION_PERCENT_TOLERANCE = 0.01;
export const CONTRIBUTION_RATIO_WARNING_THRESHOLD = 0.1;

export const resultReviewOptions: Array<SelectOption<ResultAcceptedResult>> = [
  { label: "完成", value: "completed" },
  { label: "证伪", value: "falsified" },
  { label: "失败", value: "failed" },
  { label: "不验收", value: "unreviewed" },
];

export const trialDecisionOptions: Array<
  SelectOption<Exclude<ObjectiveTrialReviewStatus, "requested">>
> = [
  { label: "可正式提交", value: "approved" },
  { label: "需补充", value: "needsWork" },
];

export function isContributionPercentTotalValid(total: number) {
  return (
    Math.abs(total - CONTRIBUTION_PERCENT_TOTAL) <=
    CONTRIBUTION_PERCENT_TOLERANCE
  );
}

export function percentInputDefaults(
  targets: readonly ContributionAllocationTarget[],
  current: Record<string, string>,
) {
  const targetKeys = targets
    .map((target) => contributionTargetKey(target))
    .filter(Boolean);
  const next: Record<string, string> = {};
  const defaults = balancedPercentDefaults(targetKeys);
  for (const target of targets) {
    const targetKey = contributionTargetKey(target);
    if (!targetKey) continue;
    next[targetKey] = current[targetKey] ?? defaults[targetKey] ?? "0";
  }
  return next;
}

export function percentInputDefaultsFromRatios(
  targets: readonly ContributionAllocationTarget[],
  ratios: readonly ContributionAllocation[],
  current: Record<string, string>,
) {
  const targetKeys = targets
    .map((target) => contributionTargetKey(target))
    .filter(Boolean);
  const defaults = balancedPercentDefaults(targetKeys);
  const ratioByTarget = new Map(
    ratios.map((ratio) => [contributionAllocationKey(ratio), ratio.ratio]),
  );
  const next: Record<string, string> = {};
  for (const target of targets) {
    const targetKey = contributionTargetKey(target);
    if (!targetKey) continue;
    const ratio = ratioByTarget.get(targetKey);
    next[targetKey] =
      typeof ratio === "number"
        ? formatInputPercent(ratio * CONTRIBUTION_PERCENT_TOTAL)
        : current[targetKey] ?? defaults[targetKey] ?? "0";
  }
  return next;
}

export function balancedPercentDefaults(targetKeys: readonly string[]) {
  if (targetKeys.length === 0) return {};
  const next: Record<string, string> = {};
  const base = Number((CONTRIBUTION_PERCENT_TOTAL / targetKeys.length).toFixed(2));
  let assigned = 0;
  targetKeys.forEach((targetKey, index) => {
    const value =
      index === targetKeys.length - 1
        ? CONTRIBUTION_PERCENT_TOTAL - assigned
        : base;
    assigned += value;
    next[targetKey] = formatInputPercent(value);
  });
  return next;
}

export function contributionTargetKey(target: ContributionAllocationTarget) {
  return contributionReviewTargetKey(target);
}

export function contributionTargetsIdentityKey(
  targets: readonly ContributionAllocationTarget[],
) {
  return Array.from(
    new Set(
      targets
        .map((target) => contributionTargetKey(target) || target.member.trim())
        .filter(Boolean),
    ),
  )
    .sort()
    .join("\u001f");
}

export function contributionTargetsDisplaySignature(
  targets: readonly ContributionAllocationTarget[],
) {
  return targets
    .map((target) => `${contributionTargetKey(target)}\u001e${target.member}`)
    .join("\u001f");
}

export function peerEvaluationEditContextKey(input: {
  canLoad: boolean;
  objectiveId: string;
  participantsKey: string;
  settlementEventKind?: ObjectiveSettlementEvent["kind"] | null;
}) {
  return [
    input.canLoad ? "1" : "0",
    input.objectiveId,
    input.settlementEventKind ?? "",
    input.participantsKey,
  ].join("\u001d");
}

export function settlementEditContextKey(input: {
  latestLootId: string;
  objectiveId: string;
  participantsKey: string;
  settlementEventKind?: ObjectiveSettlementEvent["kind"] | null;
}) {
  return [
    input.objectiveId,
    input.settlementEventKind ?? "",
    input.participantsKey,
    input.latestLootId,
  ].join("\u001d");
}

export type SettlementResolutionSyncState = {
  baselineSummarySignature: string;
  resolutionEdited: boolean;
  resolutionInputs: Record<string, string>;
  summaryUpdatedWhileEdited: boolean;
};

export function initialSettlementResolutionSyncState(): SettlementResolutionSyncState {
  return {
    baselineSummarySignature: "",
    resolutionEdited: false,
    resolutionInputs: {},
    summaryUpdatedWhileEdited: false,
  };
}

export function settlementSummarySignature(
  summary: LocalSettlementSummary | null,
): string {
  if (!summary) return "";
  const ratioPart = summary.ratios
    .map(
      (ratio) =>
        `${contributionAllocationKey(ratio)}:${Number(ratio.ratio).toFixed(6)}`,
    )
    .sort()
    .join(",");
  const submissionPart = summary.submissions
    .map((submission) => {
      const reviewerKey = contributionSubmissionKey(submission);
      if (submission.status === "abstained") {
        return `${reviewerKey}:abstained:${submission.submittedAt}:${submission.receivedAt ?? ""}:${submission.abstentionReason}`;
      }
      const allocationPart = submission.allocations
        .map(
          (allocation) =>
            `${contributionAllocationKey(allocation)}:${Number(allocation.ratio).toFixed(6)}`,
        )
        .sort()
        .join(",");
      return `${reviewerKey}:scored:${submission.submittedAt}:${submission.receivedAt ?? ""}:${allocationPart}`;
    })
    .sort()
    .join(";");
  return [
    summary.objectiveId,
    summary.status,
    String(summary.reviewers.length),
    String(summary.abstainedReviewers.length),
    String(summary.missingReviewers.length),
    ratioPart,
    submissionPart,
  ].join("\u001d");
}

export function reconcileSettlementSummaryUpdate(input: {
  current: SettlementResolutionSyncState;
  summary: LocalSettlementSummary | null;
  targets: readonly ContributionAllocationTarget[];
}): SettlementResolutionSyncState {
  const nextSignature = settlementSummarySignature(input.summary);
  if (input.current.resolutionEdited) {
    const updated =
      Boolean(nextSignature) &&
      nextSignature !== input.current.baselineSummarySignature;
    return updated === input.current.summaryUpdatedWhileEdited
      ? input.current
      : {
          ...input.current,
          summaryUpdatedWhileEdited: updated,
        };
  }

  const nextDefaults = input.summary
    ? percentInputDefaultsFromRatios(input.targets, input.summary.ratios, {})
    : percentInputDefaults(input.targets, input.current.resolutionInputs);
  const inputsUnchanged = stringRecordShallowEqual(
    input.current.resolutionInputs,
    nextDefaults,
  );
  if (
    inputsUnchanged &&
    input.current.baselineSummarySignature === nextSignature &&
    !input.current.summaryUpdatedWhileEdited
  ) {
    return input.current;
  }

  return {
    baselineSummarySignature: nextSignature,
    resolutionEdited: false,
    resolutionInputs: inputsUnchanged
      ? input.current.resolutionInputs
      : nextDefaults,
    summaryUpdatedWhileEdited: false,
  };
}

export function applyManualSettlementInput(
  current: SettlementResolutionSyncState,
  targetKey: string,
  value: string,
): SettlementResolutionSyncState {
  if (!targetKey) return current;
  return {
    ...current,
    resolutionEdited: true,
    resolutionInputs: {
      ...current.resolutionInputs,
      [targetKey]: value,
    },
  };
}

export function adoptSettlementSummaryDefaults(input: {
  summary: LocalSettlementSummary | null;
  targets: readonly ContributionAllocationTarget[];
}): SettlementResolutionSyncState {
  return {
    baselineSummarySignature: settlementSummarySignature(input.summary),
    resolutionEdited: false,
    resolutionInputs: input.summary
      ? percentInputDefaultsFromRatios(input.targets, input.summary.ratios, {})
      : percentInputDefaults(input.targets, {}),
    summaryUpdatedWhileEdited: false,
  };
}

export function stringRecordShallowEqual(
  left: Record<string, string>,
  right: Record<string, string>,
) {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => left[key] === right[key]);
}

export function contributionAllocationKey(allocation: {
  member: string;
  memberUserId: string;
}) {
  return allocation.memberUserId.trim();
}

export function contributionSubmissionKey(submission: {
  reviewer: string;
  reviewerUserId: string;
}) {
  return submission.reviewerUserId.trim();
}

export function equalContributionAllocations(
  targets: ContributionAllocationTarget[],
) {
  if (targets.length === 0) return [];
  const ratio = 1 / targets.length;
  return targets.map((target) => ({
    member: target.member,
    memberUserId: target.memberUserId,
    ratio,
  }));
}

export function contributionResolutionForSettlement(input: {
  reason: string;
  resolutionResult: ReturnType<typeof percentInputsToAllocations> | null;
  settlementTargets: ContributionAllocationTarget[];
}) {
  if (input.resolutionResult?.status === "ok") {
    return {
      ratios: input.resolutionResult.allocations,
      reason: input.reason,
    };
  }

  if (input.settlementTargets.length === 1) {
    return {
      ratios: equalContributionAllocations(input.settlementTargets),
      reason: "单人正式参与",
    };
  }

  return undefined;
}

export function defaultContributionResolutionReason(
  summary: LocalSettlementSummary | null,
) {
  if (!summary) return "指挥官确认最终结算比例";
  return `指挥官确认最终结算比例（已评分 ${summary.reviewers.length}，已弃权 ${summary.abstainedReviewers.length}，未提交 ${summary.missingReviewers.length}）`;
}

export function submissionMap(summary: LocalSettlementSummary) {
  return new Map(
    summary.submissions.map((submission) => [
      contributionSubmissionKey(submission),
      submission,
    ]),
  );
}

export function formatAllocationInline(allocations: ContributionAllocation[]) {
  return allocations
    .map(
      (allocation) =>
        `${allocation.member} ${formatRatioPercent(allocation.ratio)}`,
    )
    .join(" · ");
}

export function submissionHasWarning(
  submission: Extract<LocalSettlementSubmission, { status: "scored" }>,
) {
  return submission.allocations.some((allocation) => allocation.deviationWarning);
}

export function rawScoreAverageByTarget(summary: LocalSettlementSummary) {
  const valuesByMember = new Map<string, number[]>();
  for (const submission of summary.submissions) {
    if (submission.status !== "scored") continue;
    for (const allocation of submission.allocations) {
      const targetKey = contributionAllocationKey(allocation);
      const values = valuesByMember.get(targetKey) ?? [];
      values.push(allocation.ratio);
      valuesByMember.set(targetKey, values);
    }
  }

  return new Map(
    [...valuesByMember.entries()].map(([member, values]) => [
      member,
      values.reduce((sum, value) => sum + value, 0) / values.length,
    ]),
  );
}

export function summaryStatusLabel(status: LocalSettlementSummary["status"]) {
  if (status === "ready") return "可参考";
  if (status === "missing") return "有未提交";
  return "需留意";
}

export function formatSummaryTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

export function formatSettlementPoints(value: number) {
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

export function formatMultiplier(value: number) {
  return `${formatSettlementPoints(value)} 倍`;
}

export function fullCompletionMultiplierConfirmMessage({
  defaultPlan,
  finalDueAt,
  lootSubmittedAt,
  selectedMode,
  selectedPlan,
}: {
  defaultPlan: ObjectiveSettlementEventPlan;
  finalDueAt: string;
  lootSubmittedAt: string;
  selectedMode: SettlementMultiplierMode;
  selectedPlan: ObjectiveSettlementEventPlan;
}) {
  const modeLabel =
    selectedMode === "fullCompletion" ? "完整 1 倍" : "系统默认延期 0.5";
  return [
    "该目标晚于截止日提交。",
    `截止日：${finalDueAt}`,
    `提交时间：${formatSummaryTime(lootSubmittedAt)}`,
    `系统默认：${formatMultiplier(defaultPlan.multiplier)}，结算 ${formatSettlementPoints(defaultPlan.settlementPoints)} 分。`,
    `当前选择：${modeLabel}，将写入 ${formatSettlementPoints(selectedPlan.settlementPoints)} 分。`,
    "确认后会写入公开积分流水。",
  ].join("\n");
}

export function percentInputsToAllocations(
  values: Record<string, string>,
  members: readonly ContributionAllocationTarget[],
) {
  const allocations: ContributionAllocation[] = [];
  for (const target of members) {
    const targetKey = contributionTargetKey(target);
    if (!targetKey) {
      return {
        status: "invalid" as const,
        error: "缺少挑战者身份标识，请刷新后重试",
      };
    }
    const rawValue = values[targetKey]?.trim();
    if (!rawValue) {
      return {
        status: "invalid" as const,
        error: "请填写每个挑战者的贡献百分比",
      };
    }
    const percent = Number(rawValue);
    if (
      !Number.isFinite(percent) ||
      percent < 0 ||
      percent > CONTRIBUTION_PERCENT_TOTAL
    ) {
      return {
        status: "invalid" as const,
        error: "贡献百分比必须在 0 到 100 之间",
      };
    }
    allocations.push({
      member: target.member,
      memberUserId: target.memberUserId,
      ratio: percent / CONTRIBUTION_PERCENT_TOTAL,
    });
  }

  const total =
    allocations.reduce((sum, item) => sum + item.ratio, 0) *
    CONTRIBUTION_PERCENT_TOTAL;
  if (
    Math.abs(total - CONTRIBUTION_PERCENT_TOTAL) >
    CONTRIBUTION_PERCENT_TOLERANCE
  ) {
    return { status: "invalid" as const, error: "贡献百分比合计必须为 100%" };
  }

  return { status: "ok" as const, allocations };
}

export function percentInputTotal(
  values: Record<string, string>,
  targets: readonly ContributionAllocationTarget[],
) {
  return targets.reduce((sum, target) => {
    const targetKey = contributionTargetKey(target);
    const value = targetKey ? Number(values[targetKey] ?? 0) : 0;
    return Number.isFinite(value) ? sum + value : sum;
  }, 0);
}

export function objectiveReviewResultPresentation(
  value: ReturnType<typeof objectiveAcceptedResultFromReviews>,
) {
  if (value === "completed") {
    return {
      description: "全部指标完成；提交后目标进入已验收，挑战者可以继续匿名互评。",
      reasonPlaceholder: "可填写验收说明，例如完成证据确认结果。",
      submitLabel: "确认验收通过",
      title: "目标将验收通过",
    };
  }
  if (value === "falsified") {
    return {
      description:
        "指标全部有效证伪；提交后目标进入已验收，并按有效证伪口径结算。",
      reasonPlaceholder: "可填写有效证伪的验收说明。",
      submitLabel: "确认有效证伪",
      title: "目标将按证伪通过",
    };
  }
  return {
    description:
      "存在未完成、失败或未验收指标；提交后目标进入待返工，挑战者需要继续完成并重新提交。",
    reasonPlaceholder: "建议填写返工原因和需要补充的验收材料。",
    submitLabel: "确认要求返工",
    title: "目标将进入待返工",
  };
}

export function objectiveAcceptanceReviewLabel(
  value: ObjectiveAcceptanceReview["acceptedResult"],
) {
  if (value === "completed") return "验收通过";
  if (value === "falsified") return "有效证伪";
  if (value === "overdelivered") return "超额完成";
  if (value === "overturned") return "结论改判";
  return "验收不通过";
}

export function settlementEventLabel(value: ObjectiveSettlementEvent["kind"]) {
  return value === "deadlinePenalty" ? "逾期惩罚结算" : "最终结算";
}

export function resultReviewLabel(value: ResultAcceptedResult) {
  return (
    resultReviewOptions.find((option) => option.value === value)?.label ?? value
  );
}

export function resultReviewBadgeClass(value: ResultAcceptedResult) {
  if (value === "completed") {
    return "orf-loot-result-badge orf-loot-result-badge-success";
  }
  if (value === "falsified") {
    return "orf-loot-result-badge orf-loot-result-badge-info";
  }
  return "orf-loot-result-badge orf-loot-result-badge-warning";
}

export function lootClaimBadgeClass(value: LootResultClaimStatus | undefined) {
  if (value === "completed") {
    return "orf-loot-result-badge orf-loot-result-badge-success";
  }
  if (value === "falsified") {
    return "orf-loot-result-badge orf-loot-result-badge-info";
  }
  return "orf-loot-result-badge orf-loot-result-badge-warning";
}

export function lootClaimLabel(value: LootResultClaimStatus) {
  if (value === "completed") return "完成";
  if (value === "falsified") return "证伪";
  return "未完成";
}

export function formatInputPercent(value: number) {
  if (!Number.isFinite(value)) return "0";
  const rounded = Number(value.toFixed(2));
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2);
}

export function formatPercentInputText(value: string) {
  const percent = Number(value);
  return Number.isFinite(percent)
    ? `${formatInputPercent(percent)}%`
    : `${value}%`;
}

export function formatRatioPercent(value: number) {
  return `${formatInputPercent(value * CONTRIBUTION_PERCENT_TOTAL)}%`;
}

export function formatSignedRatioPercent(value: number) {
  const percent = value * CONTRIBUTION_PERCENT_TOTAL;
  const prefix = percent > 0 ? "+" : "";
  return `${prefix}${formatInputPercent(percent)}%`;
}
