import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useConfirmDialog } from "../../components/ConfirmDialog";
import { Button, Card, Field } from "../../components/ui";
import { suggestedAchievementPeriod } from "../../domain/achievementPeriod";
import {
  canUseFullCompletionSettlementMultiplier,
  planObjectiveSettlementEvent,
  type ObjectiveSettlementEventPlan,
  type SettlementMultiplierMode,
} from "../../domain/orfSettlement";
import {
  fetchLocalSettlementSummary,
  type LocalSettlementSummary,
} from "../../services/localSettlementClient";
import {
  getActiveAuthSessionSnapshot,
  isAuthSessionSnapshotCurrent,
} from "../../state/authSessionGuard";
import { LocalSettlementSummaryView } from "./SettlementPeerReviewSummary";
import {
  buildSettlementSubmissionSnapshot,
  createManualSettlementEligibility,
  createSettlementSummaryRequestCoordinator,
  isManualSettlementEligibilityMatching,
  runSettlementSubmissionFlow,
  settlementPayloadFromSnapshot,
  type ManualSettlementEligibility,
  type SettlementSubmissionMode,
} from "./settlementSubmissionFlow";
import {
  adoptSettlementSummaryDefaults,
  applyManualSettlementInput,
  contributionTargetKey,
  contributionTargetsDisplaySignature,
  contributionTargetsIdentityKey,
  formatInputPercent,
  formatMultiplier,
  formatPercentInputText,
  formatSettlementPoints,
  formatSummaryTime,
  fullCompletionMultiplierConfirmMessage,
  initialSettlementResolutionSyncState,
  isContributionPercentTotalValid,
  percentInputDefaults,
  percentInputDefaultsFromRatios,
  percentInputTotal,
  reconcileSettlementSummaryUpdate,
  settlementEditContextKey,
  settlementSummarySignature,
  type SettlementResolutionSyncState,
} from "./shared";
import type { ContributionAllocationTarget, SettlementStageProps } from "./types";

export function SettlementStage({
  canSettle,
  currentMemberName,
  currentUserId,
  latestLoot,
  objective,
  objectiveSettlementEvents,
  settlementEventKind,
  settlementWindowOpen,
  summaryRefreshToken = "",
  targets,
  onCancel,
  onSettled,
  onSettlementSummaryChange,
  settleObjectiveLoot,
}: SettlementStageProps) {
  const confirm = useConfirmDialog();
  const [resolutionSyncState, setResolutionSyncState] =
    useState<SettlementResolutionSyncState>(initialSettlementResolutionSyncState);
  const [resolutionReason, setResolutionReason] = useState("");
  const [achievementPeriod, setAchievementPeriod] = useState(
    () => suggestedAchievementPeriod(objective.cycle) ?? { start: "", end: "" },
  );
  const [settlementMultiplierMode, setSettlementMultiplierMode] =
    useState<SettlementMultiplierMode>("default");
  const [settlementSummary, setSettlementSummary] =
    useState<LocalSettlementSummary | null>(null);
  const [settlementSummaryError, setSettlementSummaryError] = useState("");
  const [settlementSummaryLoading, setSettlementSummaryLoading] =
    useState(false);
  const [manualEligibility, setManualEligibility] =
    useState<ManualSettlementEligibility | null>(null);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  const draftRevisionRef = useRef(0);
  const summaryRevisionRef = useRef(0);
  const manualEligibilityRef = useRef<ManualSettlementEligibility | null>(null);
  const settlementSummaryLoadingRef = useRef(false);

  const clearManualEligibility = useCallback(() => {
    manualEligibilityRef.current = null;
    if (mountedRef.current) {
      setManualEligibility(null);
    }
  }, []);

  const updateManualEligibility = useCallback(
    (next: ManualSettlementEligibility | null) => {
      manualEligibilityRef.current = next;
      if (mountedRef.current) {
        setManualEligibility(next);
      }
    },
    [],
  );

  const markDraftEdited = useCallback(() => {
    draftRevisionRef.current += 1;
    clearManualEligibility();
  }, [clearManualEligibility]);

  const {
    resolutionEdited,
    resolutionInputs,
    summaryUpdatedWhileEdited,
  } = resolutionSyncState;

  useEffect(() => {
    setAchievementPeriod(
      suggestedAchievementPeriod(objective.cycle) ?? { start: "", end: "" },
    );
  }, [objective.id, objective.cycle]);

  const hasDeadlinePenaltySettlementEvent = useMemo(
    () =>
      objectiveSettlementEvents.some(
        (event) => event.kind === "deadlinePenalty",
      ),
    [objectiveSettlementEvents],
  );

  const latestLootId = latestLoot?.id ?? "";
  const latestLootSubmittedAt = latestLoot?.submittedAt ?? null;

  const settlementMultiplierInput = useMemo(
    () =>
      latestLootSubmittedAt && settlementEventKind && objective.acceptedResult
        ? {
            acceptedResult: objective.acceptedResult,
            finalDueAt: objective.finalDueAt,
            hasDeadlinePenaltyEvent: hasDeadlinePenaltySettlementEvent,
            kind: settlementEventKind,
            lootSubmittedAt: latestLootSubmittedAt,
          }
        : null,
    [
      hasDeadlinePenaltySettlementEvent,
      latestLootSubmittedAt,
      objective.acceptedResult,
      objective.finalDueAt,
      settlementEventKind,
    ],
  );

  const canUseFullCompletionMultiplier = useMemo(
    () =>
      settlementMultiplierInput
        ? canUseFullCompletionSettlementMultiplier(settlementMultiplierInput)
        : false,
    [settlementMultiplierInput],
  );

  useEffect(() => {
    if (
      !canUseFullCompletionMultiplier &&
      settlementMultiplierMode !== "default"
    ) {
      markDraftEdited();
      setSettlementMultiplierMode("default");
    }
  }, [canUseFullCompletionMultiplier, markDraftEdited, settlementMultiplierMode]);

  const defaultSettlementEventPlan = useMemo(
    () =>
      settlementMultiplierInput
        ? planObjectiveSettlementEvent({
            ...settlementMultiplierInput,
            basePoints: objective.objectiveBasePoints,
            settlementMultiplierMode: "default",
          })
        : null,
    [objective.objectiveBasePoints, settlementMultiplierInput],
  );

  const selectedSettlementEventPlan = useMemo(
    () =>
      settlementMultiplierInput
        ? planObjectiveSettlementEvent({
            ...settlementMultiplierInput,
            basePoints: objective.objectiveBasePoints,
            settlementMultiplierMode,
          })
        : defaultSettlementEventPlan,
    [
      defaultSettlementEventPlan,
      objective.objectiveBasePoints,
      settlementMultiplierInput,
      settlementMultiplierMode,
    ],
  );

  const participantsKey = contributionTargetsIdentityKey(targets);
  const targetsDisplaySignature = contributionTargetsDisplaySignature(targets);
  const targetsRef = useRef(targets);
  targetsRef.current = targets;

  const stableTargets = useMemo(
    () => targetsRef.current,
    // Keep stable reference unless participant IDs or display names actually change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [targetsDisplaySignature],
  );

  const settlementParticipantUserIds = useMemo(
    () =>
      stableTargets
        .map((target) => target.memberUserId)
        .filter((userId): userId is string => Boolean(userId)),
    [stableTargets],
  );

  const settlementParticipantUserIdsRef = useRef(settlementParticipantUserIds);
  settlementParticipantUserIdsRef.current = settlementParticipantUserIds;

  const stableTargetsRef = useRef(stableTargets);
  stableTargetsRef.current = stableTargets;

  const usesLocalContributionSettlement = stableTargets.length > 1;
  const needsContributionResolution = usesLocalContributionSettlement;
  const canLoadSettlementSummary = Boolean(
    canSettle &&
      settlementWindowOpen &&
      latestLootId &&
      usesLocalContributionSettlement,
  );
  const settlementContextKey = settlementEditContextKey({
    latestLootId,
    objectiveId: objective.id,
    participantsKey,
    settlementEventKind,
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const activeIdentityRef = useRef({
    currentUserId,
    objectiveId: objective.id,
    settlementContextKey,
  });
  activeIdentityRef.current = {
    currentUserId,
    objectiveId: objective.id,
    settlementContextKey,
  };

  const settlementSummaryRef = useRef(settlementSummary);
  settlementSummaryRef.current = settlementSummary;

  const resolutionSyncStateRef = useRef(resolutionSyncState);
  resolutionSyncStateRef.current = resolutionSyncState;

  const summaryCoordinatorRef = useRef<
    ReturnType<typeof createSettlementSummaryRequestCoordinator> | null
  >(null);
  if (!summaryCoordinatorRef.current) {
    summaryCoordinatorRef.current = createSettlementSummaryRequestCoordinator({
      onLoadingChange: (loading) => {
        settlementSummaryLoadingRef.current = loading;
        if (mountedRef.current) {
          setSettlementSummaryLoading(loading);
        }
      },
    });
  }

  const beginSummaryFetch = useCallback(() => {
    summaryRevisionRef.current += 1;
    clearManualEligibility();
    return summaryRevisionRef.current;
  }, [clearManualEligibility]);

  const commitValidSettlementSummary = useCallback(
    (nextSummary: LocalSettlementSummary) => {
      summaryRevisionRef.current += 1;
      settlementSummaryRef.current = nextSummary;
      clearManualEligibility();
      if (!mountedRef.current) return;
      setSettlementSummary(nextSummary);
      setSettlementSummaryError("");
      setResolutionSyncState((current) =>
        reconcileSettlementSummaryUpdate({
          current,
          summary: nextSummary,
          targets: stableTargetsRef.current,
        }),
      );
    },
    [clearManualEligibility],
  );

  const refreshSettlementSummary = useCallback(
    async (options?: {
      clearErrorOnSuccess?: boolean;
      isNotCancelled?: () => boolean;
      preserveUnavailableGateOnError?: boolean;
    }) => {
      if (!canLoadSettlementSummary) {
        summaryCoordinatorRef.current?.invalidate();
        summaryRevisionRef.current += 1;
        settlementSummaryRef.current = null;
        clearManualEligibility();
        if (mountedRef.current) {
          setSettlementSummary(null);
          setSettlementSummaryError("");
        }
        return false;
      }

      const requestAuthSession = getActiveAuthSessionSnapshot();
      const requestUserId = currentUserId;
      const requestObjectiveId = objective.id;
      const requestContextKey = settlementContextKey;
      const capturedDraftRevision = draftRevisionRef.current;
      const capturedSummaryRevision = beginSummaryFetch();
      const capturedSummarySignature = settlementSummarySignature(
        settlementSummaryRef.current,
      );
      if (mountedRef.current) {
        setSettlementSummaryError("");
      }

      const isStillActive = () =>
        mountedRef.current &&
        options?.isNotCancelled?.() !== false &&
        isAuthSessionSnapshotCurrent(requestAuthSession) &&
        activeIdentityRef.current.currentUserId === requestUserId &&
        activeIdentityRef.current.objectiveId === requestObjectiveId &&
        activeIdentityRef.current.settlementContextKey === requestContextKey;

      const result = await summaryCoordinatorRef.current!.run(
        () =>
          fetchLocalSettlementSummary({
            objectiveId: requestObjectiveId,
            participantUserIds: settlementParticipantUserIdsRef.current,
          }),
        { isStillActive },
      );

      if (result.status === "superseded" || !isStillActive()) {
        return false;
      }

      if (result.status === "error") {
        const message =
          result.error instanceof Error
            ? result.error.message
            : "匿名互评数据读取失败";
        setSettlementSummaryError(message);
        if (
          options?.preserveUnavailableGateOnError &&
          result.seq === summaryCoordinatorRef.current?.getCurrentSeq() &&
          draftRevisionRef.current === capturedDraftRevision &&
          summaryRevisionRef.current === capturedSummaryRevision &&
          settlementSummarySignature(settlementSummaryRef.current) ===
            capturedSummarySignature
        ) {
          updateManualEligibility(
            createManualSettlementEligibility({
              authSession: requestAuthSession,
              contextKey: requestContextKey,
              draftRevision: capturedDraftRevision,
              errorMessage: message,
              objectiveId: requestObjectiveId,
              requestSeq: result.seq,
              summaryRevision: capturedSummaryRevision,
              summarySignature: capturedSummarySignature,
            }),
          );
        }
        return false;
      }

      commitValidSettlementSummary(result.value);
      if (options?.clearErrorOnSuccess && mountedRef.current) {
        setError("");
      }
      return true;
    },
    [
      beginSummaryFetch,
      canLoadSettlementSummary,
      clearManualEligibility,
      commitValidSettlementSummary,
      currentUserId,
      objective.id,
      settlementContextKey,
      updateManualEligibility,
    ],
  );

  const previousSettlementContextKeyRef = useRef(settlementContextKey);
  useEffect(() => {
    if (previousSettlementContextKeyRef.current === settlementContextKey) return;
    previousSettlementContextKeyRef.current = settlementContextKey;
    summaryCoordinatorRef.current?.invalidate();
    draftRevisionRef.current += 1;
    summaryRevisionRef.current += 1;
    settlementSummaryRef.current = null;
    clearManualEligibility();
    setResolutionSyncState(initialSettlementResolutionSyncState());
    setSettlementSummary(null);
    setSettlementSummaryError("");
    setError("");
  }, [clearManualEligibility, settlementContextKey]);

  useEffect(() => {
    if (!canLoadSettlementSummary) {
      summaryCoordinatorRef.current?.invalidate();
      summaryRevisionRef.current += 1;
      settlementSummaryRef.current = null;
      clearManualEligibility();
      setSettlementSummary(null);
      setSettlementSummaryError("");
      return;
    }

    let cancelled = false;
    void refreshSettlementSummary({
      isNotCancelled: () => !cancelled,
    });

    return () => {
      cancelled = true;
      summaryCoordinatorRef.current?.invalidate();
    };
  }, [
    canLoadSettlementSummary,
    clearManualEligibility,
    refreshSettlementSummary,
    summaryRefreshToken,
  ]);

  const onSettlementSummaryChangeRef = useRef(onSettlementSummaryChange);
  onSettlementSummaryChangeRef.current = onSettlementSummaryChange;

  useEffect(() => {
    onSettlementSummaryChangeRef.current?.(settlementSummary);
  }, [settlementSummary]);

  useEffect(
    () => () => {
      onSettlementSummaryChangeRef.current?.(null);
    },
    [],
  );

  useEffect(() => {
    if (resolutionEdited) return;
    setResolutionSyncState((current) =>
      reconcileSettlementSummaryUpdate({
        current,
        summary: settlementSummary,
        targets: stableTargets,
      }),
    );
  }, [resolutionEdited, stableTargets, settlementSummary]);

  const settlementDefaultInputs = useMemo(
    () =>
      settlementSummary
        ? percentInputDefaultsFromRatios(
            stableTargets,
            settlementSummary.ratios,
            {},
          )
        : percentInputDefaults(stableTargets, {}),
    [stableTargets, settlementSummary],
  );

  const settlementTitle =
    settlementEventKind === "deadlinePenalty"
      ? "逾期惩罚互评结果"
      : "匿名互评贡献结果";
  const settlementRatioTitle =
    settlementEventKind === "deadlinePenalty" ? "惩罚结算比例" : "最终结算比例";
  const settlementRatioDescription =
    settlementEventKind === "deadlinePenalty"
      ? "默认来自当前互评平均值。确认后只写入逾期未通过验收的惩罚积分，目标仍需继续返工。"
      : "默认来自当前互评平均值。缺评、弃权和偏离只作为提示，指挥官确认合计为 100% 后即可结算。";
  const settlementSubmitLabel =
    settlementEventKind === "deadlinePenalty" ? "确认惩罚结算" : "确认结算";

  const resolutionTotalPercent = percentInputTotal(
    resolutionInputs,
    stableTargets,
  );

  const adoptLatestSummaryDefaults = () => {
    if (submittingRef.current) return;
    markDraftEdited();
    setResolutionSyncState(
      adoptSettlementSummaryDefaults({
        summary: settlementSummaryRef.current,
        targets: stableTargetsRef.current,
      }),
    );
    if (error) setError("");
  };

  const settle = async (options?: { mode?: SettlementSubmissionMode }) => {
    if (submittingRef.current) return;
    if (!canSettle || !latestLoot) {
      setError("只有指挥官能结算已验收的战利品");
      return;
    }

    const mode: SettlementSubmissionMode = options?.mode ?? "auto";
    const submitUserId = currentUserId;
    const capturedManualEligibility =
      mode === "manual" ? manualEligibilityRef.current : null;
    const snapshotResult = buildSettlementSubmissionSnapshot({
      attributionPeriod: achievementPeriod,
      authSession: getActiveAuthSessionSnapshot(),
      draftRevision: draftRevisionRef.current,
      eventKind: settlementEventKind,
      lootId: latestLoot.id,
      multiplierMode: settlementMultiplierMode,
      multiplierValue: selectedSettlementEventPlan?.multiplier ?? null,
      needsContributionResolution,
      objectiveId: objective.id,
      participantIds: settlementParticipantUserIdsRef.current,
      resolutionInputs,
      resolutionReason,
      settlementContextKey,
      summary: settlementSummaryRef.current,
      targets: stableTargets,
    });
    if (snapshotResult.status === "invalid") {
      setError(snapshotResult.error);
      return;
    }

    const snapshot = snapshotResult.snapshot;
    const isStillActiveSubmitTarget = () =>
      mountedRef.current &&
      isAuthSessionSnapshotCurrent(snapshot.authSession) &&
      activeIdentityRef.current.currentUserId === submitUserId &&
      activeIdentityRef.current.objectiveId === snapshot.objectiveId &&
      activeIdentityRef.current.settlementContextKey ===
        snapshot.settlementContextKey;

    const isManualEligibilityCurrent = (token: ManualSettlementEligibility) =>
      isStillActiveSubmitTarget() &&
      !settlementSummaryLoadingRef.current &&
      !summaryCoordinatorRef.current?.isLoading() &&
      isManualSettlementEligibilityMatching(manualEligibilityRef.current, token) &&
      draftRevisionRef.current === token.draftRevision &&
      summaryRevisionRef.current === token.summaryRevision &&
      summaryCoordinatorRef.current?.getCurrentSeq() === token.requestSeq &&
      settlementSummarySignature(settlementSummaryRef.current) ===
        token.summarySignature;

    const confirmDialogPlan =
      canUseFullCompletionMultiplier &&
      defaultSettlementEventPlan &&
      selectedSettlementEventPlan
        ? {
            defaultPlan: defaultSettlementEventPlan,
            finalDueAt: objective.finalDueAt,
            lootSubmittedAt: latestLoot.submittedAt,
            selectedMode: snapshot.multiplier.mode,
            selectedPlan: selectedSettlementEventPlan,
          }
        : null;

    submittingRef.current = true;
    setSubmitting(true);
    try {
      const outcome = await runSettlementSubmissionFlow({
        canLoadSettlementSummary,
        confirmMultiplier: confirmDialogPlan
          ? () =>
              confirm({
                title: "确认结算倍率",
                description:
                  fullCompletionMultiplierConfirmMessage(confirmDialogPlan),
                confirmLabel: "继续结算",
              })
          : undefined,
        fetchSummary: (currentSnapshot) =>
          fetchLocalSettlementSummary({
            objectiveId: currentSnapshot.objectiveId,
            participantUserIds: [...currentSnapshot.participantIds],
          }),
        getCurrentDraftRevision: () => draftRevisionRef.current,
        getCurrentSummaryRevision: () => summaryRevisionRef.current,
        isManualEligibilityCurrent,
        isTargetContextCurrent: (currentSnapshot) =>
          mountedRef.current &&
          activeIdentityRef.current.currentUserId === submitUserId &&
          activeIdentityRef.current.objectiveId === currentSnapshot.objectiveId &&
          activeIdentityRef.current.settlementContextKey ===
            currentSnapshot.settlementContextKey,
        manualEligibility: capturedManualEligibility,
        mode,
        onFreshnessStale: () => {
          clearManualEligibility();
          if (!isStillActiveSubmitTarget()) return;
          setError(
            resolutionSyncStateRef.current.resolutionEdited
              ? "匿名互评汇总刚有更新，已保留你的手动修改比例；请核对上方最新互评结果（或采用最新默认值）后再次确认结算。"
              : "匿名互评汇总刚有更新，已同步最新默认比例；请核对后再次确认结算。",
          );
        },
        onFreshnessUnavailable: (eligibility) => {
          if (!isStillActiveSubmitTarget()) return;
          setSettlementSummaryError(eligibility.errorMessage);
          updateManualEligibility(eligibility);
          setError(
            "匿名互评最新汇总复核失败，本次已中止自动结算。你可以重试复核，或在核对当前结算比例后明确选择按当前比例手动结算。",
          );
        },
        onSummaryFetchStart: () => beginSummaryFetch(),
        onSummaryRefreshed: (latestSummary) => {
          if (!isStillActiveSubmitTarget()) return;
          commitValidSettlementSummary(latestSummary);
        },
        snapshot,
        submitSettlement: (immutableSnapshot) =>
          settleObjectiveLoot(
            immutableSnapshot.objectiveId,
            settlementPayloadFromSnapshot(immutableSnapshot),
          ),
        summaryCoordinator: summaryCoordinatorRef.current!,
      });

      if (outcome.status === "settled") {
        if (outcome.targetStillActive && isStillActiveSubmitTarget()) {
          clearManualEligibility();
          onSettled({
            end: outcome.snapshot.attributionPeriod.end,
            start: outcome.snapshot.attributionPeriod.start,
          });
        }
      } else if (
        outcome.status === "aborted" &&
        outcome.reason === "draftMutated"
      ) {
        if (isStillActiveSubmitTarget()) {
          setError(
            "结算表单内容在复核期间发生变化，已中止本次提交，请核对后重新确认。",
          );
        }
      } else if (
        outcome.status === "aborted" &&
        outcome.reason === "manualOverrideNotConfirmed"
      ) {
        if (isStillActiveSubmitTarget()) {
          setError(
            "匿名互评汇总或结算状态已变化，当前手动结算资格已失效，请重新核对后再确认结算。",
          );
        }
      }
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  };

  return (
    <Card className="orf-loot-review-card orf-loot-settlement-card orf-card-padding">
      <form
        className="orf-loot-review-form"
        onSubmit={(event) => {
          event.preventDefault();
          void settle({ mode: "auto" });
        }}
      >
        <div className="orf-loot-settlement-stack">
          <div className="orf-loot-settlement-title">{settlementTitle}</div>
          <div className="orf-loot-panel">
            <div className="orf-loot-panel-title">成果归属区间</div>
            <p className="orf-loot-panel-subtitle orf-text-secondary">
              包含首尾两天；决定积分统计归属，与实际验收和结算时间无关。请确认建议日期。
            </p>
            <div className="orf-loot-date-grid">
              <label>
                开始日期
                <input
                  className="orf-input orf-loot-date-input"
                  aria-label="成果归属开始日期"
                  type="date"
                  required
                  disabled={submitting}
                  value={achievementPeriod.start}
                  onChange={(e) => {
                    if (submittingRef.current) return;
                    markDraftEdited();
                    setAchievementPeriod((p) => ({
                      ...p,
                      start: e.target.value,
                    }));
                    if (error) setError("");
                  }}
                />
              </label>
              <label>
                结束日期
                <input
                  className="orf-input orf-loot-date-input"
                  aria-label="成果归属结束日期"
                  type="date"
                  required
                  disabled={submitting}
                  min={achievementPeriod.start}
                  value={achievementPeriod.end}
                  onChange={(e) => {
                    if (submittingRef.current) return;
                    markDraftEdited();
                    setAchievementPeriod((p) => ({
                      ...p,
                      end: e.target.value,
                    }));
                    if (error) setError("");
                  }}
                />
              </label>
            </div>
          </div>
          {usesLocalContributionSettlement ? (
            <LocalSettlementSummaryView
              disabled={submitting}
              error={settlementSummaryError}
              loading={settlementSummaryLoading}
              onRefresh={
                canLoadSettlementSummary
                  ? () => {
                      if (submittingRef.current) return;
                      void refreshSettlementSummary({
                        clearErrorOnSuccess: true,
                      });
                    }
                  : undefined
              }
              refreshing={settlementSummaryLoading}
              summary={settlementSummary}
              targets={stableTargets}
            />
          ) : (
            <SingleContributionSummaryView
              member={stableTargets[0]?.member ?? currentMemberName}
            />
          )}
          {defaultSettlementEventPlan && selectedSettlementEventPlan && (
            <SettlementMultiplierPanel
              canUseFullCompletionMultiplier={canUseFullCompletionMultiplier}
              defaultPlan={defaultSettlementEventPlan}
              disabled={submitting}
              finalDueAt={objective.finalDueAt}
              lootSubmittedAt={latestLoot?.submittedAt ?? null}
              mode={settlementMultiplierMode}
              selectedPlan={selectedSettlementEventPlan}
              onModeChange={(mode) => {
                if (submittingRef.current) return;
                markDraftEdited();
                setSettlementMultiplierMode(mode);
                if (error) setError("");
              }}
            />
          )}
          {needsContributionResolution && (
            <div className="orf-loot-panel orf-loot-settlement-panel">
              <div className="orf-loot-panel-heading">
                <div>
                  <div className="orf-loot-panel-title orf-text-primary">
                    {settlementRatioTitle}
                  </div>
                  <div className="orf-loot-panel-subtitle orf-text-secondary">
                    {settlementRatioDescription}
                  </div>
                </div>
                <div className="orf-loot-panel-heading-actions">
                  <span
                    className={
                      isContributionPercentTotalValid(resolutionTotalPercent)
                        ? "orf-loot-total-pill"
                        : "orf-loot-total-pill orf-loot-total-pill-warning"
                    }
                  >
                    合计 {formatInputPercent(resolutionTotalPercent)}%
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={submitting}
                    onClick={adoptLatestSummaryDefaults}
                  >
                    恢复默认
                  </Button>
                </div>
              </div>
              {summaryUpdatedWhileEdited && (
                <div
                  className="orf-loot-peer-review-notice orf-loot-peer-review-notice-warning"
                  role="status"
                >
                  <span className="orf-loot-peer-review-notice-inline">
                    匿名互评汇总已更新，当前仍保留你的手动修改比例。
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={submitting}
                    onClick={adoptLatestSummaryDefaults}
                  >
                    采用最新互评默认值
                  </Button>
                </div>
              )}
              <SettlementResolutionTable
                defaultInputs={settlementDefaultInputs}
                disabled={submitting}
                targets={stableTargets}
                values={resolutionInputs}
                onChange={(targetKey, value) => {
                  if (submittingRef.current) return;
                  markDraftEdited();
                  setResolutionSyncState((current) =>
                    applyManualSettlementInput(current, targetKey, value),
                  );
                  if (error) setError("");
                }}
              />
              <Field label="结算比例说明（可选）">
                <textarea
                  className="orf-input orf-loot-textarea orf-loot-textarea-sm"
                  disabled={submitting}
                  value={resolutionReason}
                  onChange={(event) => {
                    if (submittingRef.current) return;
                    markDraftEdited();
                    setResolutionReason(event.target.value);
                    if (error) setError("");
                  }}
                />
              </Field>
            </div>
          )}
        </div>
        {manualEligibility && (
          <div
            className="orf-loot-peer-review-notice orf-loot-peer-review-notice-warning"
            role="alert"
          >
            <span className="orf-loot-peer-review-notice-inline">
              无法复核最新匿名互评汇总（{manualEligibility.errorMessage}
              ），本次已中止自动结算。请重试复核，或核对当前比例后选择继续手动结算。
            </span>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={submitting || settlementSummaryLoading}
              onClick={() => {
                if (submittingRef.current) return;
                void refreshSettlementSummary({
                  clearErrorOnSuccess: true,
                  preserveUnavailableGateOnError: true,
                });
              }}
            >
              {settlementSummaryLoading ? "复核中..." : "重试复核互评"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="primary"
              disabled={submitting || settlementSummaryLoading}
              onClick={() => void settle({ mode: "manual" })}
            >
              确认按当前比例手动结算
            </Button>
          </div>
        )}
        {error && <div className="orf-loot-error orf-danger-text">{error}</div>}
        <div className="orf-loot-form-actions">
          <Button type="button" variant="secondary" onClick={onCancel}>
            取消
          </Button>
          <Button type="submit" disabled={submitting}>
            {settlementSubmitLabel}
          </Button>
        </div>
      </form>
    </Card>
  );
}

function SettlementResolutionTable({
  defaultInputs,
  disabled = false,
  targets,
  values,
  onChange,
}: {
  defaultInputs: Record<string, string>;
  disabled?: boolean;
  targets: ContributionAllocationTarget[];
  values: Record<string, string>;
  onChange: (targetKey: string, value: string) => void;
}) {
  return (
    <div className="orf-loot-table-wrap orf-loot-settlement-table-wrap">
      <table className="orf-loot-table orf-loot-settlement-table">
        <thead className="orf-surface-muted orf-text-secondary">
          <tr>
            <th>成员</th>
            <th>默认比例</th>
            <th>最终比例</th>
          </tr>
        </thead>
        <tbody>
          {targets.map((target) => {
            const targetKey = contributionTargetKey(target);
            const value = values[targetKey] ?? defaultInputs[targetKey] ?? "0";
            return (
              <tr key={targetKey}>
                <td className="orf-loot-table-member orf-text-primary">
                  {target.member}
                </td>
                <td className="orf-text-secondary">
                  {formatPercentInputText(defaultInputs[targetKey] ?? "0")}
                </td>
                <td className="orf-text-secondary">
                  <input
                    className="orf-input orf-loot-percent-input"
                    aria-label={`${target.member} 最终结算比例`}
                    type="number"
                    min="0"
                    max="100"
                    step="0.01"
                    inputMode="decimal"
                    disabled={disabled}
                    value={value}
                    onChange={(event) => onChange(targetKey, event.target.value)}
                  />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function SingleContributionSummaryView({ member }: { member: string }) {
  return (
    <div className="orf-loot-single-summary">
      <div className="orf-loot-single-summary-row">
        <span className="orf-text-primary">{member}</span>
        <span className="orf-text-secondary">100%</span>
      </div>
    </div>
  );
}

function SettlementMultiplierPanel({
  canUseFullCompletionMultiplier,
  defaultPlan,
  disabled = false,
  finalDueAt,
  lootSubmittedAt,
  mode,
  selectedPlan,
  onModeChange,
}: {
  canUseFullCompletionMultiplier: boolean;
  defaultPlan: ObjectiveSettlementEventPlan;
  disabled?: boolean;
  finalDueAt: string;
  lootSubmittedAt: string | null;
  mode: SettlementMultiplierMode;
  selectedPlan: ObjectiveSettlementEventPlan;
  onModeChange: (mode: SettlementMultiplierMode) => void;
}) {
  const isUsingFullCompletion = mode === "fullCompletion";
  return (
    <div
      className={
        canUseFullCompletionMultiplier
          ? "orf-loot-panel orf-loot-multiplier-panel orf-loot-multiplier-panel-warning"
          : "orf-loot-panel orf-loot-multiplier-panel"
      }
    >
      <div className="orf-loot-panel-heading">
        <div>
          <div className="orf-loot-panel-title orf-text-primary">结算倍率</div>
          <div className="orf-loot-panel-subtitle orf-text-secondary">
            截止 {finalDueAt} · 提交{" "}
            {lootSubmittedAt ? formatSummaryTime(lootSubmittedAt) : "-"}
          </div>
        </div>
        <span className="orf-loot-total-pill">
          本次 {formatMultiplier(selectedPlan.multiplier)}
        </span>
      </div>
      <div className="orf-loot-multiplier-grid">
        <div>
          <span>目标基础分</span>
          <strong>{formatSettlementPoints(defaultPlan.basePoints)}</strong>
        </div>
        <div>
          <span>系统默认</span>
          <strong>
            {formatMultiplier(defaultPlan.multiplier)} ·{" "}
            {formatSettlementPoints(defaultPlan.settlementPoints)}
          </strong>
        </div>
        <div>
          <span>本次写入</span>
          <strong>
            {formatMultiplier(selectedPlan.multiplier)} ·{" "}
            {formatSettlementPoints(selectedPlan.settlementPoints)}
          </strong>
        </div>
      </div>
      {canUseFullCompletionMultiplier ? (
        <label className="orf-loot-multiplier-option">
          <input
            type="checkbox"
            disabled={disabled}
            checked={isUsingFullCompletion}
            onChange={(event) =>
              onModeChange(event.target.checked ? "fullCompletion" : "default")
            }
          />
          <span>不使用延期 0.5，本次按完整 1 倍结算</span>
        </label>
      ) : (
        <div className="orf-loot-panel-subtitle orf-text-secondary">
          当前目标不触发延期 0.5 选择，按系统默认倍率结算。
        </div>
      )}
    </div>
  );
}
