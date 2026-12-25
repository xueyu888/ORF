import {
  isAchievementPeriod,
  type AchievementPeriod,
} from "../../domain/achievementPeriod";
import type { SettlementMultiplierMode } from "../../domain/orfSettlement";
import type { LocalSettlementSummary } from "../../services/localSettlementClient";
import {
  getActiveAuthSessionSnapshot,
  isAuthSessionSnapshotCurrent,
  type AuthSessionSnapshot,
} from "../../state/authSessionGuard";
import type { SettleObjectiveLootInput } from "../../state/orfProviderObjectiveActions";
import type {
  ContributionAllocation,
  ObjectiveSettlementEventKind,
} from "../../types/orf";
import {
  contributionResolutionForSettlement,
  defaultContributionResolutionReason,
  equalContributionAllocations,
  percentInputsToAllocations,
  settlementSummarySignature,
} from "./shared";
import type { ContributionAllocationTarget } from "./types";

export type SettlementSummaryRequestResult<T> =
  | { seq: number; status: "ok"; value: T }
  | { error: unknown; seq: number; status: "error" }
  | { seq: number; status: "superseded" };

export type SettlementSummaryRequestCoordinator = {
  getCurrentSeq: () => number;
  invalidate: () => number;
  isLoading: () => boolean;
  run: <T>(
    fetchSummary: () => Promise<T>,
    options?: {
      isStillActive?: () => boolean;
    },
  ) => Promise<SettlementSummaryRequestResult<T>>;
};

export function createSettlementSummaryRequestCoordinator(options?: {
  onLoadingChange?: (loading: boolean) => void;
}): SettlementSummaryRequestCoordinator {
  let latestSeq = 0;
  let loading = false;

  const setLoading = (next: boolean) => {
    if (loading === next) return;
    loading = next;
    options?.onLoadingChange?.(next);
  };

  return {
    getCurrentSeq: () => latestSeq,
    isLoading: () => loading,
    invalidate: () => {
      latestSeq += 1;
      setLoading(false);
      return latestSeq;
    },
    run: async (fetchSummary, runOptions) => {
      const seq = ++latestSeq;
      setLoading(true);
      try {
        const value = await fetchSummary();
        if (seq !== latestSeq || runOptions?.isStillActive?.() === false) {
          return { seq, status: "superseded" };
        }
        return { seq, status: "ok", value };
      } catch (error) {
        if (seq !== latestSeq || runOptions?.isStillActive?.() === false) {
          return { seq, status: "superseded" };
        }
        return { error, seq, status: "error" };
      } finally {
        if (seq === latestSeq) {
          setLoading(false);
        }
      }
    },
  };
}

export type SettlementSubmissionSnapshot = Readonly<{
  allocations: readonly Readonly<ContributionAllocation>[];
  attributionPeriod: Readonly<AchievementPeriod>;
  authSession: Readonly<AuthSessionSnapshot>;
  contributionResolution:
    | Readonly<{
        ratios: readonly Readonly<ContributionAllocation>[];
        reason: string;
      }>
    | undefined;
  draftRevision: number;
  eventKind: ObjectiveSettlementEventKind | null;
  lootId: string;
  multiplier: Readonly<{
    mode: SettlementMultiplierMode;
    value: number | null;
  }>;
  objectiveId: string;
  participantIds: readonly string[];
  reason: string;
  settlementContextKey: string;
  summarySignature: string;
}>;

export type BuildSettlementSubmissionSnapshotResult =
  | { error: string; status: "invalid" }
  | { snapshot: SettlementSubmissionSnapshot; status: "ok" };

export function buildSettlementSubmissionSnapshot(input: {
  attributionPeriod: AchievementPeriod;
  authSession?: AuthSessionSnapshot;
  draftRevision: number;
  eventKind: ObjectiveSettlementEventKind | null;
  lootId: string;
  multiplierMode: SettlementMultiplierMode;
  multiplierValue: number | null;
  needsContributionResolution: boolean;
  objectiveId: string;
  participantIds: readonly string[];
  resolutionInputs: Record<string, string>;
  resolutionReason: string;
  settlementContextKey: string;
  summary: LocalSettlementSummary | null;
  targets: readonly ContributionAllocationTarget[];
}): BuildSettlementSubmissionSnapshotResult {
  if (input.targets.length === 0) {
    return { error: "缺少可结算的参与人", status: "invalid" };
  }

  const targetCopies = input.targets.map((target) => ({ ...target }));
  const resolutionResult = input.needsContributionResolution
    ? percentInputsToAllocations(input.resolutionInputs, targetCopies)
    : null;
  if (resolutionResult?.status === "invalid") {
    return { error: resolutionResult.error, status: "invalid" };
  }

  if (!isAchievementPeriod(input.attributionPeriod)) {
    return {
      error: "请选择有效的成果归属区间，开始日期不能晚于结束日期",
      status: "invalid",
    };
  }

  const resolvedReason =
    input.resolutionReason.trim() ||
    defaultContributionResolutionReason(input.summary);
  const rawContributionResolution = contributionResolutionForSettlement({
    reason: resolvedReason,
    resolutionResult,
    settlementTargets: targetCopies,
  });

  const allocationsSource =
    resolutionResult?.status === "ok"
      ? resolutionResult.allocations
      : equalContributionAllocations(targetCopies);
  const frozenAllocations = Object.freeze(
    allocationsSource.map((allocation) => Object.freeze({ ...allocation })),
  );
  const frozenContributionResolution = rawContributionResolution
    ? Object.freeze({
        ratios: Object.freeze(
          rawContributionResolution.ratios.map((ratio) =>
            Object.freeze({ ...ratio }),
          ),
        ),
        reason: rawContributionResolution.reason,
      })
    : undefined;
  const authSession = input.authSession ?? getActiveAuthSessionSnapshot();

  const snapshot: SettlementSubmissionSnapshot = Object.freeze({
    allocations: frozenAllocations,
    attributionPeriod: Object.freeze({
      end: input.attributionPeriod.end,
      start: input.attributionPeriod.start,
    }),
    authSession: Object.freeze({
      generation: authSession.generation,
      userId: authSession.userId,
    }),
    contributionResolution: frozenContributionResolution,
    draftRevision: input.draftRevision,
    eventKind: input.eventKind,
    lootId: input.lootId,
    multiplier: Object.freeze({
      mode: input.multiplierMode,
      value: input.multiplierValue,
    }),
    objectiveId: input.objectiveId,
    participantIds: Object.freeze([...input.participantIds]),
    reason: resolvedReason,
    settlementContextKey: input.settlementContextKey,
    summarySignature: settlementSummarySignature(input.summary),
  });

  return { snapshot, status: "ok" };
}

export function settlementPayloadFromSnapshot(
  snapshot: SettlementSubmissionSnapshot,
): SettleObjectiveLootInput {
  return {
    achievementPeriod: {
      end: snapshot.attributionPeriod.end,
      start: snapshot.attributionPeriod.start,
    },
    contributionResolution: snapshot.contributionResolution
      ? {
          ratios: snapshot.contributionResolution.ratios.map((ratio) => ({
            ...ratio,
          })),
          reason: snapshot.contributionResolution.reason,
        }
      : undefined,
    lootId: snapshot.lootId,
    reason: snapshot.reason,
    settlementMultiplierMode: snapshot.multiplier.mode,
    settlementParticipantUserIds: [...snapshot.participantIds],
  };
}

export type SettlementFreshnessUnavailableState = Readonly<{
  draftRevision: number;
  errorMessage: string;
}>;

export type SettlementSubmissionAbortReason =
  | "sessionOrContextChanged"
  | "draftMutated"
  | "multiplierDeclined"
  | "manualOverrideNotConfirmed";

export type SettlementSubmissionOutcome =
  | { snapshot: SettlementSubmissionSnapshot; status: "settled" }
  | { status: "submitFailed" }
  | { reason: SettlementSubmissionAbortReason; status: "aborted" }
  | { latestSummary: LocalSettlementSummary; status: "stale" }
  | {
      errorMessage: string;
      phase: "preConfirm" | "postConfirm";
      status: "unavailable";
    };

export async function runSettlementSubmissionFlow(input: {
  allowUnverifiedManual: boolean;
  canLoadSettlementSummary: boolean;
  confirmMultiplier?: (
    snapshot: SettlementSubmissionSnapshot,
  ) => Promise<boolean>;
  fetchSummary: (
    snapshot: SettlementSubmissionSnapshot,
  ) => Promise<LocalSettlementSummary>;
  freshnessUnavailable: SettlementFreshnessUnavailableState | null;
  getCurrentDraftRevision: () => number;
  isTargetContextCurrent: (snapshot: SettlementSubmissionSnapshot) => boolean;
  onFreshnessStale?: (latestSummary: LocalSettlementSummary) => void;
  onFreshnessUnavailable?: (state: SettlementFreshnessUnavailableState) => void;
  onSummaryRefreshed?: (latestSummary: LocalSettlementSummary) => void;
  snapshot: SettlementSubmissionSnapshot;
  submitSettlement: (snapshot: SettlementSubmissionSnapshot) => Promise<boolean>;
  summaryCoordinator: SettlementSummaryRequestCoordinator;
}): Promise<SettlementSubmissionOutcome> {
  const { snapshot } = input;

  const checkStillValid = ():
    | { ok: true }
    | { ok: false; reason: "sessionOrContextChanged" | "draftMutated" } => {
    if (
      !isAuthSessionSnapshotCurrent(snapshot.authSession) ||
      !input.isTargetContextCurrent(snapshot)
    ) {
      return { ok: false, reason: "sessionOrContextChanged" };
    }
    if (input.getCurrentDraftRevision() !== snapshot.draftRevision) {
      return { ok: false, reason: "draftMutated" };
    }
    return { ok: true };
  };

  if (input.allowUnverifiedManual && input.canLoadSettlementSummary) {
    if (
      !input.freshnessUnavailable ||
      input.freshnessUnavailable.draftRevision !== snapshot.draftRevision
    ) {
      return { reason: "manualOverrideNotConfirmed", status: "aborted" };
    }
  }

  const initialValidity = checkStillValid();
  if (!initialValidity.ok) {
    return { reason: initialValidity.reason, status: "aborted" };
  }

  const verifyFreshness = async (
    expectedSignature: string,
    phase: "preConfirm" | "postConfirm",
  ): Promise<
    | { signature: string; status: "fresh" }
    | { latestSummary: LocalSettlementSummary; status: "stale" }
    | {
        errorMessage: string;
        phase: "preConfirm" | "postConfirm";
        status: "unavailable";
      }
    | { reason: "sessionOrContextChanged" | "draftMutated"; status: "aborted" }
  > => {
    const fetchResult = await input.summaryCoordinator.run(
      () => input.fetchSummary(snapshot),
      { isStillActive: () => checkStillValid().ok },
    );
    const validity = checkStillValid();
    if (!validity.ok) {
      return { reason: validity.reason, status: "aborted" };
    }
    if (fetchResult.status === "superseded") {
      return { reason: "sessionOrContextChanged", status: "aborted" };
    }
    if (fetchResult.status === "error") {
      const errorMessage =
        fetchResult.error instanceof Error
          ? fetchResult.error.message
          : "匿名互评数据读取失败";
      input.onFreshnessUnavailable?.({
        draftRevision: snapshot.draftRevision,
        errorMessage,
      });
      return { errorMessage, phase, status: "unavailable" };
    }

    const latestSummary = fetchResult.value;
    const latestSignature = settlementSummarySignature(latestSummary);
    input.onSummaryRefreshed?.(latestSummary);
    if (latestSignature !== expectedSignature) {
      input.onFreshnessStale?.(latestSummary);
      return { latestSummary, status: "stale" };
    }
    return { signature: latestSignature, status: "fresh" };
  };

  let verifiedSignature = snapshot.summarySignature;
  if (input.canLoadSettlementSummary && !input.allowUnverifiedManual) {
    const preCheck = await verifyFreshness(verifiedSignature, "preConfirm");
    if (preCheck.status !== "fresh") {
      return preCheck;
    }
    verifiedSignature = preCheck.signature;
  }

  if (input.confirmMultiplier) {
    const confirmed = await input.confirmMultiplier(snapshot);
    if (!confirmed) {
      return { reason: "multiplierDeclined", status: "aborted" };
    }
    const postConfirmValidity = checkStillValid();
    if (!postConfirmValidity.ok) {
      return { reason: postConfirmValidity.reason, status: "aborted" };
    }

    if (input.canLoadSettlementSummary && !input.allowUnverifiedManual) {
      const postCheck = await verifyFreshness(verifiedSignature, "postConfirm");
      if (postCheck.status !== "fresh") {
        return postCheck;
      }
    }
  }

  const finalValidity = checkStillValid();
  if (!finalValidity.ok) {
    return { reason: finalValidity.reason, status: "aborted" };
  }

  const ok = await input.submitSettlement(snapshot);
  return ok ? { snapshot, status: "settled" } : { status: "submitFailed" };
}
