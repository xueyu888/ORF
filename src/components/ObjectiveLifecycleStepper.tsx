import { clsx } from "clsx";
import { Check, ChevronDown, Minus, RotateCcw, X } from "lucide-react";
import { type ReactNode, useState } from "react";
import {
  objectiveFlowLabel,
  objectiveFlowPolicyFor,
  objectiveFlowTone,
  type ObjectiveLifecycleTone,
} from "../domain/orfLifecycle";
import type {
  Objective,
  ObjectiveFlowStatus,
  ObjectiveTrialReviewStatus,
} from "../types/orf";
import "../styles/lifecycle-stepper.css";

export type ObjectiveLifecycleStepKey =
  | "publish"
  | "challenge"
  | "freeze"
  | "loot"
  | "peerReview"
  | "settlement";

export type ObjectiveLifecycleStepState =
  | "completed"
  | "current"
  | "revision"
  | "upcoming"
  | "skipped"
  | "closed";

export type ObjectiveLifecycleStageHint =
  | "submit"
  | "trialReview"
  | "review"
  | "peerReview"
  | "settle"
  | "inactive";

export type ObjectiveLifecycleStepItem = {
  index: number;
  key: ObjectiveLifecycleStepKey;
  label: string;
  state: ObjectiveLifecycleStepState;
  subLabel?: string;
};

export type ObjectiveLifecycleStepperModel = {
  currentStepIndex: number;
  currentStepLabel: string;
  flowStatus: ObjectiveFlowStatus;
  isClosed: boolean;
  isRevisionRequired: boolean;
  statusLabel: string;
  steps: ObjectiveLifecycleStepItem[];
  tone: ObjectiveLifecycleTone;
};

const STEP_DEFINITIONS: ReadonlyArray<{
  key: ObjectiveLifecycleStepKey;
  label: string;
}> = [
  { key: "publish", label: "发布" },
  { key: "challenge", label: "挑战" },
  { key: "freeze", label: "冻结" },
  { key: "loot", label: "战利品/试审" },
  { key: "peerReview", label: "匿名互评" },
  { key: "settlement", label: "验收结算" },
];

export type DeriveObjectiveLifecycleStepperInput = {
  activeStageHint?: ObjectiveLifecycleStageHint | null;
  challengerCount?: number | null;
  objective: Pick<Objective, "flowStatus"> &
    Partial<Pick<Objective, "challengerUserIds" | "challengers">>;
  trialReviewStatus?: ObjectiveTrialReviewStatus | null;
};

export function deriveObjectiveLifecycleStepperModel({
  activeStageHint = null,
  challengerCount = null,
  objective,
  trialReviewStatus = null,
}: DeriveObjectiveLifecycleStepperInput): ObjectiveLifecycleStepperModel {
  const flowStatus = objective.flowStatus;
  const policy = objectiveFlowPolicyFor(flowStatus);
  const statusLabel = objectiveFlowLabel(flowStatus) || flowStatus;
  const tone = objectiveFlowTone(flowStatus);
  const resolvedChallengerCount =
    challengerCount ??
    (objective.challengerUserIds
      ? objective.challengerUserIds.length
      : objective.challengers
        ? objective.challengers.length
        : null);

  if (flowStatus === "closed") {
    return {
      currentStepIndex: 5,
      currentStepLabel: "已关闭",
      flowStatus,
      isClosed: true,
      isRevisionRequired: false,
      statusLabel,
      steps: STEP_DEFINITIONS.map((step, index) => ({
        index,
        key: step.key,
        label: step.label,
        state: "closed",
      })),
      tone,
    };
  }

  if (flowStatus === "settled") {
    return {
      currentStepIndex: 5,
      currentStepLabel: STEP_DEFINITIONS[5].label,
      flowStatus,
      isClosed: false,
      isRevisionRequired: false,
      statusLabel,
      steps: STEP_DEFINITIONS.map((step, index) => ({
        index,
        key: step.key,
        label: step.label,
        state: "completed",
        subLabel: index === 5 ? statusLabel : undefined,
      })),
      tone,
    };
  }

  const states: ObjectiveLifecycleStepState[] = STEP_DEFINITIONS.map(() => "upcoming");
  const subLabels: Array<string | undefined> = STEP_DEFINITIONS.map(() => undefined);
  let currentStepIndex = 0;

  if (flowStatus === "candidate") {
    currentStepIndex = 0;
    states[0] = "current";
    subLabels[0] = statusLabel;
  } else if (
    flowStatus === "open" ||
    flowStatus === "applying" ||
    flowStatus === "recruiting" ||
    flowStatus === "reestimating"
  ) {
    currentStepIndex = 1;
    states[0] = "completed";
    states[1] = "current";
    subLabels[1] = statusLabel;
  } else if (flowStatus === "frozen") {
    states[0] = "completed";
    states[1] = "completed";
    const inLootOrTrialPhase =
      Boolean(trialReviewStatus) ||
      activeStageHint === "trialReview" ||
      activeStageHint === "submit";
    if (inLootOrTrialPhase) {
      currentStepIndex = 3;
      states[2] = "completed";
      states[3] = "current";
      subLabels[3] =
        trialReviewStatus === "requested"
          ? "待试审"
          : trialReviewStatus === "approved"
            ? "试审通过"
            : trialReviewStatus === "needsWork"
              ? "试审需补充"
              : "待正式提交";
    } else {
      currentStepIndex = 2;
      states[2] = "current";
      subLabels[2] = statusLabel;
    }
  } else if (flowStatus === "submitted") {
    currentStepIndex = 3;
    states[0] = "completed";
    states[1] = "completed";
    states[2] = "completed";
    states[3] = "current";
    subLabels[3] = statusLabel;
  } else if (flowStatus === "revisionRequired") {
    states[0] = "completed";
    states[1] = "completed";
    states[2] = "completed";
    states[3] = "revision";
    subLabels[3] = "返工重提";
    if (activeStageHint === "peerReview") {
      currentStepIndex = 4;
      states[4] = "current";
      subLabels[4] = "逾期惩罚互评";
    } else if (activeStageHint === "settle") {
      currentStepIndex = 5;
      states[4] = "completed";
      states[5] = "current";
      subLabels[5] = "逾期惩罚结算";
    } else {
      currentStepIndex = 3;
    }
  } else if (flowStatus === "accepted") {
    states[0] = "completed";
    states[1] = "completed";
    states[2] = "completed";
    states[3] = "completed";
    const singleChallenger = resolvedChallengerCount === 1;
    if (singleChallenger) {
      currentStepIndex = 5;
      states[4] = "skipped";
      subLabels[4] = "单人免互评";
      states[5] = "current";
      subLabels[5] = "待结算";
    } else if (activeStageHint === "settle") {
      currentStepIndex = 5;
      states[4] = "completed";
      states[5] = "current";
      subLabels[5] = "待结算";
    } else {
      currentStepIndex = 4;
      states[4] = "current";
      subLabels[4] = "互评开放";
      subLabels[5] = "待结算";
    }
  } else if (policy?.settledOrClosed) {
    currentStepIndex = 5;
    for (let idx = 0; idx < states.length; idx += 1) {
      states[idx] = "completed";
    }
  }

  return {
    currentStepIndex,
    currentStepLabel: STEP_DEFINITIONS[currentStepIndex]?.label ?? statusLabel,
    flowStatus,
    isClosed: false,
    isRevisionRequired: flowStatus === "revisionRequired",
    statusLabel,
    steps: STEP_DEFINITIONS.map((step, index) => ({
      index,
      key: step.key,
      label: step.label,
      state: states[index],
      subLabel: subLabels[index],
    })),
    tone,
  };
}

export function deriveObjectiveLifecycleHint(
  flowStatus: ObjectiveFlowStatus,
  trialReviewStatus?: ObjectiveTrialReviewStatus | null,
): string {
  switch (flowStatus) {
    case "candidate":
      return "目标处于候选草稿，确认指标后可发布到悬赏大厅。";
    case "open":
      return "已公开发布，等待挑战者主动申请或指挥官征召。";
    case "applying":
      return "已有成员提交申请，等待指挥官审批确认挑战者。";
    case "recruiting":
      return "已发出征召令，等待被征召成员响应接受挑战。";
    case "reestimating":
      return "挑战者已就位，重估校准指标后由指挥官冻结目标。";
    case "frozen":
      if (trialReviewStatus === "requested") {
        return "试验收已提交，等待指挥官预审并给出反馈。";
      }
      if (trialReviewStatus === "approved") {
        return "试验收已通过，挑战者可直接正式提交战利品。";
      }
      if (trialReviewStatus === "needsWork") {
        return "试验收建议补充材料，完善后再正式提交战利品。";
      }
      return "目标已冻结执行，完成后可发起试验收或正式提交战利品。";
    case "submitted":
      return "战利品已正式提交，等待指挥官逐项验收。";
    case "revisionRequired":
      return "验收要求返工，挑战者补充交付后可重新提交验收。";
    case "accepted":
      return "验收已通过，完成匿名互评后由指挥官确认结算积分。";
    case "settled":
      return "验收结算已完成，积分已写入公开流水与报表。";
    case "closed":
      return "目标已关闭，生命周期流程已结束。";
  }
}

export type ObjectiveLifecycleStepperProps = {
  activeStageHint?: ObjectiveLifecycleStageHint | null;
  challengerCount?: number | null;
  className?: string;
  contextLabel?: ReactNode;
  density?: "default" | "compact";
  dismissLabel?: string;
  nextHint?: string | null;
  objective: Pick<Objective, "flowStatus"> &
    Partial<Pick<Objective, "challengerUserIds" | "challengers">>;
  onDismiss?: () => void;
  primaryAction?: ReactNode;
  trialReviewStatus?: ObjectiveTrialReviewStatus | null;
};

export function ObjectiveLifecycleStepper({
  activeStageHint = null,
  challengerCount = null,
  className,
  contextLabel,
  density = "default",
  dismissLabel = "收起进度栏",
  nextHint,
  objective,
  onDismiss,
  primaryAction,
  trialReviewStatus = null,
}: ObjectiveLifecycleStepperProps) {
  const [mobileExpanded, setMobileExpanded] = useState(false);
  const model = deriveObjectiveLifecycleStepperModel({
    activeStageHint,
    challengerCount,
    objective,
    trialReviewStatus,
  });
  const resolvedHint =
    nextHint === undefined
      ? deriveObjectiveLifecycleHint(model.flowStatus, trialReviewStatus)
      : nextHint;
  const currentStepNumber = model.currentStepIndex + 1;

  return (
    <section
      className={clsx("orf-lifecycle-stepper", className)}
      data-closed={model.isClosed ? "true" : undefined}
      data-density={density}
      data-flow-status={model.flowStatus}
      data-revision={model.isRevisionRequired ? "true" : undefined}
      data-tone={model.tone}
      aria-label="目标生命周期进度"
    >
      <div className="orf-lifecycle-stepper-head">
        <div className="orf-lifecycle-stepper-heading">
          {contextLabel ? (
            <span className="orf-lifecycle-context-label">{contextLabel}</span>
          ) : null}
          <span
            className="orf-lifecycle-status-pill"
            data-closed={model.isClosed ? "true" : undefined}
            data-tone={model.tone}
          >
            {model.statusLabel}
          </span>
          {model.isRevisionRequired ? (
            <span className="orf-lifecycle-loop-pill">
              <RotateCcw className="orf-lifecycle-icon-sm" aria-hidden="true" />
              返工循环
            </span>
          ) : null}
          {resolvedHint ? (
            <p className="orf-lifecycle-hint">{resolvedHint}</p>
          ) : null}
        </div>

        <button
          type="button"
          className="orf-lifecycle-mobile-toggle"
          aria-expanded={mobileExpanded}
          onClick={() => setMobileExpanded((expanded) => !expanded)}
        >
          <span className="orf-lifecycle-mobile-pill-main">
            {!model.isClosed ? (
              <span className="orf-lifecycle-mobile-step-index">
                阶段 {currentStepNumber}/{model.steps.length}
              </span>
            ) : null}
            <span className="orf-lifecycle-mobile-step-title">
              {model.currentStepLabel}
            </span>
            <span
              className="orf-lifecycle-status-pill"
              data-closed={model.isClosed ? "true" : undefined}
              data-tone={model.tone}
            >
              {model.statusLabel}
            </span>
            {model.isRevisionRequired ? (
              <span className="orf-lifecycle-loop-pill">
                <RotateCcw className="orf-lifecycle-icon-sm" aria-hidden="true" />
                返工
              </span>
            ) : null}
          </span>
          <ChevronDown className="orf-lifecycle-mobile-chevron" aria-hidden="true" />
        </button>

        {primaryAction || onDismiss ? (
          <div className="orf-lifecycle-head-actions">
            {primaryAction}
            {onDismiss ? (
              <button
                type="button"
                className="orf-lifecycle-dismiss"
                aria-label={dismissLabel}
                title={dismissLabel}
                onClick={onDismiss}
              >
                <X className="orf-lifecycle-icon" aria-hidden="true" />
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      <ol
        className="orf-lifecycle-steps"
        data-mobile-expanded={mobileExpanded ? "true" : undefined}
      >
        {model.steps.map((step) => (
          <li
            key={step.key}
            className="orf-lifecycle-step"
            data-state={step.state}
            aria-current={
              step.state === "current" || step.state === "revision"
                ? "step"
                : undefined
            }
          >
            <span className="orf-lifecycle-step-node" aria-hidden="true">
              {step.state === "completed" ? (
                <Check className="orf-lifecycle-icon-sm" />
              ) : step.state === "revision" ? (
                <RotateCcw className="orf-lifecycle-icon-sm" />
              ) : step.state === "closed" ? (
                <X className="orf-lifecycle-icon-sm" />
              ) : step.state === "skipped" ? (
                <Minus className="orf-lifecycle-icon-sm" />
              ) : (
                step.index + 1
              )}
            </span>
            <span className="orf-lifecycle-step-copy">
              <span className="orf-lifecycle-step-label">{step.label}</span>
              {step.subLabel ? (
                <span className="orf-lifecycle-step-sublabel">
                  {step.subLabel}
                </span>
              ) : null}
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}
