import type { FeedbackResolution, FeedbackStage } from "../contracts";

export type MrAutoTransitionDecision = {
  readonly stage: FeedbackStage;
  readonly resolution: FeedbackResolution | null;
  readonly reason: "mr_opened" | "mr_merged_close" | "mr_merged_verify";
} | null;

export function deriveMrAutoTransition(input: {
  readonly currentStage: FeedbackStage;
  readonly hasOpenClosingMr: boolean;
  readonly linkKind: "merge_request" | "commit";
  readonly state: "opened" | "merged" | "closed" | "committed";
  readonly hasClosingKeyword: boolean;
  readonly targetsDefaultBranch: boolean;
}): MrAutoTransitionDecision {
  if (input.linkKind !== "merge_request") return null;

  if (input.state === "opened") {
    if (input.currentStage === "triage" || input.currentStage === "open") {
      return { stage: "in_progress", resolution: null, reason: "mr_opened" };
    }
    return null;
  }

  if (input.state === "merged" && input.targetsDefaultBranch) {
    if (input.currentStage === "closed") return null;
    if (input.hasClosingKeyword) {
      if (input.hasOpenClosingMr) return null;
      return { stage: "closed", resolution: "resolved", reason: "mr_merged_close" };
    }
    if (input.currentStage !== "pending_verification") {
      return { stage: "pending_verification", resolution: null, reason: "mr_merged_verify" };
    }
    return null;
  }

  return null;
}
