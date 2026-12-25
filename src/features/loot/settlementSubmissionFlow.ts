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

export type ManualSettlementEligibility = Readonly<{
  authSession: Readonly<AuthSessionSnapshot>;
  contextKey: string;
  draftRevision: number;
  errorMessage: string;
  objectiveId: string;
  requestSeq: number;
  summaryRevision: number;
  summarySignature: string;
}>;

export type SettlementSubmissionMode = "auto" | "manual";

export function createManualSettlementEligibility(input: {
  authSession: AuthSessionSnapshot;
  contextKey: string;
  draftRevision: number;
  errorMessage: string;
  objectiveId: string;
  requestSeq: number;
  summaryRevision: number;
  summarySignature: string;
}): ManualSettlementEligibility {
  return Object.freeze({
    authSession: Object.freeze({
      generation: input.authSession.generation,
      userId: input.authSession.userId,
    }),
    contextKey: input.contextKey,
    draftRevision: input.draftRevision,
    errorMessage: input.errorMessage,
    objectiveId: input.objectiveId,
    requestSeq: input.requestSeq,
    summaryRevision: input.summaryRevision,
    summarySignature: input.summarySignature,
  });
}

export function isManualSettlementEligibilityMatching(
  current: ManualSettlementEligibility | null,
  expected: ManualSettlementEligibility | null,
): boolean {
  if (!current || !expected) return false;
  return (
    current.draftRevision === expected.draftRevision &&
    current.summaryRevision === expected.summaryRevision &&
    current.requestSeq === expected.requestSeq &&
    current.summarySignature === expected.summarySignature &&
    current.objectiveId === expected.objectiveId &&
    current.contextKey === expected.contextKey &&
    current.authSession.generation === expected.authSession.generation &&
    current.authSession.userId === expected.authSession.userId
  );
}

export type SettlementSubmissionAbortReason =
  | "sessionOrContextChanged"
  | "draftMutated"
  | "multiplierDeclined"
  | "manualOverrideNotConfirmed";

export type SettlementSubmissionOutcome =
  | {
      snapshot: SettlementSubmissionSnapshot;
      status: "settled";
      targetStillActive: boolean;
    }
  | { status: "submitFailed" }
  | { reason: SettlementSubmissionAbortReason; status: "aborted" }
  | { latestSummary: LocalSettlementSummary; status: "stale" }
  | {
      errorMessage: string;
      phase: "preConfirm" | "postConfirm";
      status: "unavailable";
    };

export async function runSettlementSubmissionFlow(input: {
  canLoadSettlementSummary: boolean;
  confirmMultiplier?: (
    snapshot: SettlementSubmissionSnapshot,
  ) => Promise<boolean>;
  fetchSummary: (
    snapshot: SettlementSubmissionSnapshot,
  ) => Promise<LocalSettlementSummary>;
  getCurrentDraftRevision: () => number;
  getCurrentSummaryRevision: () => number;
  isManualEligibilityCurrent?: (token: ManualSettlementEligibility) => boolean;
  isTargetContextCurrent: (snapshot: SettlementSubmissionSnapshot) => boolean;
  manualEligibility: ManualSettlementEligibility | null;
  mode: SettlementSubmissionMode;
  onFreshnessStale?: (latestSummary: LocalSettlementSummary) => void;
  onFreshnessUnavailable?: (eligibility: ManualSettlementEligibility) => void;
  onSummaryFetchStart?: () => number;
  onSummaryRefreshed?: (latestSummary: LocalSettlementSummary) => void;
  snapshot: SettlementSubmissionSnapshot;
  submitSettlement: (snapshot: SettlementSubmissionSnapshot) => Promise<boolean>;
  summaryCoordinator: SettlementSummaryRequestCoordinator;
}): Promise<SettlementSubmissionOutcome> {
  const { snapshot } = input;
  const isManualMode = input.mode === "manual";

  const isActiveSubmitTarget = (): boolean =>
    isAuthSessionSnapshotCurrent(snapshot.authSession) &&
    input.isTargetContextCurrent(snapshot);

  const checkManualEligibility = (): boolean => {
    if (!isManualMode || !input.canLoadSettlementSummary) {
      return true;
    }
    const token = input.manualEligibility;
    if (!token || typeof input.isManualEligibilityCurrent !== "function") {
      return false;
    }
    if (
      token.draftRevision !== snapshot.draftRevision ||
      token.summarySignature !== snapshot.summarySignature ||
      token.objectiveId !== snapshot.objectiveId ||
      token.contextKey !== snapshot.settlementContextKey ||
      token.authSession.generation !== snapshot.authSession.generation ||
      token.authSession.userId !== snapshot.authSession.userId
    ) {
      return false;
    }
    if (
      input.summaryCoordinator.isLoading() ||
      token.requestSeq !== input.summaryCoordinator.getCurrentSeq() ||
      token.summaryRevision !== input.getCurrentSummaryRevision()
    ) {
      return false;
    }
    return input.isManualEligibilityCurrent(token);
  };

  const checkStillValid = ():
    | { ok: true }
    | {
        ok: false;
        reason:
          | "sessionOrContextChanged"
          | "draftMutated"
          | "manualOverrideNotConfirmed";
      } => {
    if (!isActiveSubmitTarget()) {
      return { ok: false, reason: "sessionOrContextChanged" };
    }
    if (input.getCurrentDraftRevision() !== snapshot.draftRevision) {
      return { ok: false, reason: "draftMutated" };
    }
    if (!checkManualEligibility()) {
      return { ok: false, reason: "manualOverrideNotConfirmed" };
    }
    return { ok: true };
  };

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
    | {
        reason:
          | "sessionOrContextChanged"
          | "draftMutated"
          | "manualOverrideNotConfirmed";
        status: "aborted";
      }
  > => {
    const capturedSummaryRevision =
      input.onSummaryFetchStart?.() ?? input.getCurrentSummaryRevision();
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
      if (
        fetchResult.seq !== input.summaryCoordinator.getCurrentSeq() ||
        input.getCurrentSummaryRevision() !== capturedSummaryRevision
      ) {
        return { reason: "sessionOrContextChanged", status: "aborted" };
      }
      const errorMessage =
        fetchResult.error instanceof Error
          ? fetchResult.error.message
          : "匿名互评数据读取失败";
      input.onFreshnessUnavailable?.(
        createManualSettlementEligibility({
          authSession: snapshot.authSession,
          contextKey: snapshot.settlementContextKey,
          draftRevision: snapshot.draftRevision,
          errorMessage,
          objectiveId: snapshot.objectiveId,
          requestSeq: fetchResult.seq,
          summaryRevision: capturedSummaryRevision,
          summarySignature: expectedSignature,
        }),
      );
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
  if (input.canLoadSettlementSummary && !isManualMode) {
    const preCheck = await verifyFreshness(verifiedSignature, "preConfirm");
    if (preCheck.status !== "fresh") {
      return preCheck;
    }
    verifiedSignature = preCheck.signature;
  }

  if (input.confirmMultiplier) {
    const preConfirmValidity = checkStillValid();
    if (!preConfirmValidity.ok) {
      return { reason: preConfirmValidity.reason, status: "aborted" };
    }
    const confirmed = await input.confirmMultiplier(snapshot);
    if (!confirmed) {
      return { reason: "multiplierDeclined", status: "aborted" };
    }
    const postConfirmValidity = checkStillValid();
    if (!postConfirmValidity.ok) {
      return { reason: postConfirmValidity.reason, status: "aborted" };
    }

    if (input.canLoadSettlementSummary && !isManualMode) {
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
  if (!ok) {
    return { status: "submitFailed" };
  }
  return {
    snapshot,
    status: "settled",
    targetStillActive: isActiveSubmitTarget(),
  };
}
