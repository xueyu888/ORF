import type { AchievementPeriod } from "../../domain/achievementPeriod";
import type { ContributionMemberTarget } from "../../domain/orfObjectiveParticipants";
import type { ContributionReviewMatrixInputs } from "../challenge/model/contributionReviewMatrix";
import type { LocalSettlementSummary } from "../../services/localSettlementClient";
import type {
  ReviewObjectiveLootInput,
  ReviewObjectiveTrialReviewInput,
  SettleObjectiveLootInput,
  SubmitContributionReviewInput,
  SubmitLootInput,
} from "../../state/orfProviderObjectiveActions";
import type {
  Objective,
  ObjectiveLoot,
  ObjectiveSettlementEvent,
  ObjectiveSettlementEventKind,
  ObjectiveTrialReview,
  Result,
} from "../../types/orf";

export type ContributionAllocationTarget = ContributionMemberTarget;

export type ContributionReviewMode = "score" | "abstain";

export type ContributionReviewFormSource =
  | "empty"
  | "serverDraft"
  | "submittedReview"
  | "editing";

export type ContributionReviewFormSnapshot = {
  abstentionReason: string;
  matrixInputs: ContributionReviewMatrixInputs;
  peerReviewMode: ContributionReviewMode;
  updatedAt: string;
};

export type LocalSettlementSubmission = LocalSettlementSummary["submissions"][number];

export type LootStageKind =
  | "review"
  | "settle"
  | "trialReview"
  | "peerReview"
  | "submit"
  | "inactive";

export interface LootSubmissionStageProps {
  authorName?: string;
  canRequestTrial: boolean;
  canSubmit: boolean;
  objectiveId: string;
  results: Result[];
  onCancel: () => void;
  onSubmitted: () => void;
  submitLoot: (input: SubmitLootInput) => Promise<boolean>;
  submitObjectiveTrialReview: (input: SubmitLootInput) => Promise<boolean>;
}

export interface TrialReviewStageProps {
  canReviewTrial: boolean;
  latestTrialReview: ObjectiveTrialReview;
  objectiveId: string;
  onCancel: () => void;
  onSubmitted: () => void;
  reviewObjectiveTrialReview: (
    objectiveId: string,
    trialReviewId: string,
    input: ReviewObjectiveTrialReviewInput,
  ) => Promise<boolean>;
}

export interface AcceptanceReviewStageProps {
  canReview: boolean;
  latestLoot: ObjectiveLoot;
  objectiveId: string;
  results: Result[];
  onCancel: () => void;
  onReviewed: () => void;
  reviewObjectiveLoot: (
    objectiveId: string,
    input: ReviewObjectiveLootInput,
  ) => Promise<boolean>;
}

export interface PeerEvaluationStageProps {
  canPeerReview: boolean;
  currentMemberName: string;
  objectiveId: string;
  objectiveTitle: string;
  results: Result[];
  settlementEventKind?: ObjectiveSettlementEventKind | null;
  targets: ContributionAllocationTarget[];
  onCancel: () => void;
  onSubmitted: () => void;
  submitContributionReview: (
    objectiveId: string,
    input: SubmitContributionReviewInput,
  ) => Promise<boolean>;
}

export interface SettlementStageProps {
  canSettle: boolean;
  currentMemberName: string;
  currentUserId: string;
  latestLoot: ObjectiveLoot;
  objective: Objective;
  objectiveSettlementEvents: ObjectiveSettlementEvent[];
  settlementEventKind: ObjectiveSettlementEventKind | null;
  settlementWindowOpen: boolean;
  summaryRefreshToken?: string;
  targets: ContributionAllocationTarget[];
  onCancel: () => void;
  onSettled: (achievementPeriod: AchievementPeriod) => void;
  onSettlementSummaryChange?: (summary: LocalSettlementSummary | null) => void;
  settleObjectiveLoot: (
    objectiveId: string,
    input: SettleObjectiveLootInput,
  ) => Promise<boolean>;
}
