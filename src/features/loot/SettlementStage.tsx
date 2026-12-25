import { useEffect, useMemo, useRef, useState } from "react";
import { useConfirmDialog } from "../../components/ConfirmDialog";
import { Button, Card, Field } from "../../components/ui";
import {
  isAchievementPeriod,
  suggestedAchievementPeriod,
} from "../../domain/achievementPeriod";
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
import { LocalSettlementSummaryView } from "./SettlementPeerReviewSummary";
import {
  adoptSettlementSummaryDefaults,
  applyManualSettlementInput,
  contributionResolutionForSettlement,
  contributionTargetKey,
  contributionTargetsDisplaySignature,
  contributionTargetsIdentityKey,
  defaultContributionResolutionReason,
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
  percentInputsToAllocations,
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
  const [manualSummaryRefreshCount, setManualSummaryRefreshCount] = useState(0);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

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
      setSettlementMultiplierMode("default");
    }
  }, [canUseFullCompletionMultiplier, settlementMultiplierMode]);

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

  const mountedRef = useRef(true);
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

  const summaryRequestSeqRef = useRef(0);
  const previousSettlementContextKeyRef = useRef(settlementContextKey);
  useEffect(() => {
    if (previousSettlementContextKeyRef.current === settlementContextKey) return;
    previousSettlementContextKeyRef.current = settlementContextKey;
    summaryRequestSeqRef.current += 1;
    setResolutionSyncState(initialSettlementResolutionSyncState());
    setSettlementSummary(null);
    setSettlementSummaryError("");
    setError("");
  }, [settlementContextKey]);

  useEffect(() => {
    if (!canLoadSettlementSummary) {
      summaryRequestSeqRef.current += 1;
      setSettlementSummary(null);
      setSettlementSummaryError("");
      setSettlementSummaryLoading(false);
      return;
    }

    let cancelled = false;
    const requestSeq = ++summaryRequestSeqRef.current;
    const requestUserId = currentUserId;
    const requestObjectiveId = objective.id;
    const requestContextKey = settlementContextKey;
    setSettlementSummaryLoading(true);
    setSettlementSummaryError("");
    void fetchLocalSettlementSummary({
      objectiveId: requestObjectiveId,
      participantUserIds: settlementParticipantUserIdsRef.current,
    })
      .then((summary) => {
        if (
          cancelled ||
          !mountedRef.current ||
          requestSeq !== summaryRequestSeqRef.current ||
          activeIdentityRef.current.currentUserId !== requestUserId ||
          activeIdentityRef.current.objectiveId !== requestObjectiveId ||
          activeIdentityRef.current.settlementContextKey !== requestContextKey
        ) {
          return;
        }
        setSettlementSummary(summary);
        setResolutionSyncState((current) =>
          reconcileSettlementSummaryUpdate({
            current,
            summary,
            targets: stableTargetsRef.current,
          }),
        );
      })
      .catch((summaryError) => {
        if (
          cancelled ||
          !mountedRef.current ||
          requestSeq !== summaryRequestSeqRef.current ||
          activeIdentityRef.current.currentUserId !== requestUserId ||
          activeIdentityRef.current.objectiveId !== requestObjectiveId ||
          activeIdentityRef.current.settlementContextKey !== requestContextKey
        ) {
          return;
        }
        setSettlementSummaryError(
          summaryError instanceof Error
            ? summaryError.message
            : "匿名互评数据读取失败",
        );
      })
      .finally(() => {
        if (
          !cancelled &&
          mountedRef.current &&
          requestSeq === summaryRequestSeqRef.current
        ) {
          setSettlementSummaryLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    canLoadSettlementSummary,
    currentUserId,
    manualSummaryRefreshCount,
    objective,
    settlementContextKey,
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
    setResolutionSyncState(
      adoptSettlementSummaryDefaults({
        summary: settlementSummaryRef.current,
        targets: stableTargetsRef.current,
      }),
    );
    if (error) setError("");
  };

  const settle = async () => {
    if (submitting) return;
    if (!canSettle || !latestLoot) {
      setError("只有指挥官能结算已验收的战利品");
      return;
    }
    if (stableTargets.length === 0) {
      setError("缺少可结算的参与人");
      return;
    }

    const initialResolutionResult = needsContributionResolution
      ? percentInputsToAllocations(resolutionInputs, stableTargets)
      : null;
    if (initialResolutionResult?.status === "invalid") {
      setError(initialResolutionResult.error);
      return;
    }
    if (!isAchievementPeriod(achievementPeriod)) {
      setError("请选择有效的成果归属区间，开始日期不能晚于结束日期");
      return;
    }

    const submitUserId = currentUserId;
    const submitObjectiveId = objective.id;
    const submitContextKey = settlementContextKey;
    const isStillActiveSubmitTarget = () =>
      mountedRef.current &&
      activeIdentityRef.current.currentUserId === submitUserId &&
      activeIdentityRef.current.objectiveId === submitObjectiveId &&
      activeIdentityRef.current.settlementContextKey === submitContextKey;

    const verifyLatestSummaryFreshness = async (
      expectedSignature: string,
      currentSummaryFallback: LocalSettlementSummary | null,
    ) => {
      try {
        const latestSummary = await fetchLocalSettlementSummary({
          objectiveId: submitObjectiveId,
          participantUserIds: settlementParticipantUserIdsRef.current,
        });
        if (!isStillActiveSubmitTarget()) {
          return { status: "aborted" as const };
        }
        summaryRequestSeqRef.current += 1;
        const latestSignature = settlementSummarySignature(latestSummary);
        setSettlementSummary(latestSummary);
        setSettlementSummaryError("");
        setResolutionSyncState((current) =>
          reconcileSettlementSummaryUpdate({
            current,
            summary: latestSummary,
            targets: stableTargetsRef.current,
          }),
        );
        if (latestSignature !== expectedSignature) {
          setError(
            resolutionSyncStateRef.current.resolutionEdited
              ? "匿名互评汇总刚有更新，已保留你的手动修改比例；请核对上方最新互评结果（或采用最新默认值）后再次确认结算。"
              : "匿名互评汇总刚有更新，已同步最新默认比例；请核对后再次确认结算。",
          );
          return { status: "stale" as const };
        }
        return {
          signature: latestSignature,
          status: "fresh" as const,
          summary: latestSummary,
        };
      } catch (summaryError) {
        if (!isStillActiveSubmitTarget()) {
          return { status: "aborted" as const };
        }
        setSettlementSummaryError(
          summaryError instanceof Error
            ? summaryError.message
            : "匿名互评数据读取失败",
        );
        return {
          signature: expectedSignature,
          status: "unavailable" as const,
          summary: currentSummaryFallback,
        };
      }
    };

    setSubmitting(true);
    try {
      let verifiedSummary = settlementSummaryRef.current;
      let verifiedSignature = settlementSummarySignature(verifiedSummary);

      if (canLoadSettlementSummary) {
        const preCheck = await verifyLatestSummaryFreshness(
          verifiedSignature,
          verifiedSummary,
        );
        if (preCheck.status === "aborted" || preCheck.status === "stale") {
          return;
        }
        verifiedSummary = preCheck.summary;
        verifiedSignature = preCheck.signature;
      }

      if (
        canUseFullCompletionMultiplier &&
        defaultSettlementEventPlan &&
        selectedSettlementEventPlan
      ) {
        const confirmed = await confirm({
          title: "确认结算倍率",
          description: fullCompletionMultiplierConfirmMessage({
            defaultPlan: defaultSettlementEventPlan,
            finalDueAt: objective.finalDueAt,
            lootSubmittedAt: latestLoot.submittedAt,
            selectedMode: settlementMultiplierMode,
            selectedPlan: selectedSettlementEventPlan,
          }),
          confirmLabel: "继续结算",
        });
        if (!confirmed || !isStillActiveSubmitTarget()) return;

        if (canLoadSettlementSummary) {
          const postCheck = await verifyLatestSummaryFreshness(
            verifiedSignature,
            verifiedSummary,
          );
          if (postCheck.status === "aborted" || postCheck.status === "stale") {
            return;
          }
          verifiedSummary = postCheck.summary;
        }
      }

      if (!isStillActiveSubmitTarget()) return;

      const latestTargets = stableTargetsRef.current;
      const latestResolutionInputs =
        resolutionSyncStateRef.current.resolutionInputs;
      const finalResolutionResult = needsContributionResolution
        ? percentInputsToAllocations(latestResolutionInputs, latestTargets)
        : null;
      if (finalResolutionResult?.status === "invalid") {
        setError(finalResolutionResult.error);
        return;
      }
      const finalResolutionReason =
        resolutionReason.trim() ||
        defaultContributionResolutionReason(verifiedSummary);
      const contributionResolution = contributionResolutionForSettlement({
        reason: finalResolutionReason,
        resolutionResult: finalResolutionResult,
        settlementTargets: latestTargets,
      });

      const ok = await settleObjectiveLoot(submitObjectiveId, {
        achievementPeriod,
        contributionResolution,
        lootId: latestLoot.id,
        reason: finalResolutionReason,
        settlementMultiplierMode,
        settlementParticipantUserIds: settlementParticipantUserIdsRef.current,
      });
      if (ok && isStillActiveSubmitTarget()) {
        onSettled(achievementPeriod);
      }
    } finally {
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
          void settle();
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
                  value={achievementPeriod.start}
                  onChange={(e) =>
                    setAchievementPeriod((p) => ({
                      ...p,
                      start: e.target.value,
                    }))
                  }
                />
              </label>
              <label>
                结束日期
                <input
                  className="orf-input orf-loot-date-input"
                  aria-label="成果归属结束日期"
                  type="date"
                  required
                  min={achievementPeriod.start}
                  value={achievementPeriod.end}
                  onChange={(e) =>
                    setAchievementPeriod((p) => ({
                      ...p,
                      end: e.target.value,
                    }))
                  }
                />
              </label>
            </div>
          </div>
          {usesLocalContributionSettlement ? (
            <LocalSettlementSummaryView
              error={settlementSummaryError}
              loading={settlementSummaryLoading}
              onRefresh={
                canLoadSettlementSummary
                  ? () => setManualSummaryRefreshCount((count) => count + 1)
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
              finalDueAt={objective.finalDueAt}
              lootSubmittedAt={latestLoot?.submittedAt ?? null}
              mode={settlementMultiplierMode}
              selectedPlan={selectedSettlementEventPlan}
              onModeChange={(mode) => {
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
                    onClick={adoptLatestSummaryDefaults}
                  >
                    采用最新互评默认值
                  </Button>
                </div>
              )}
              <SettlementResolutionTable
                defaultInputs={settlementDefaultInputs}
                targets={stableTargets}
                values={resolutionInputs}
                onChange={(targetKey, value) => {
                  setResolutionSyncState((current) =>
                    applyManualSettlementInput(current, targetKey, value),
                  );
                  if (error) setError("");
                }}
              />
              <Field label="结算比例说明（可选）">
                <textarea
                  className="orf-input orf-loot-textarea orf-loot-textarea-sm"
                  value={resolutionReason}
                  onChange={(event) => {
                    setResolutionReason(event.target.value);
                    if (error) setError("");
                  }}
                />
              </Field>
            </div>
          )}
        </div>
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
  targets,
  values,
  onChange,
}: {
  defaultInputs: Record<string, string>;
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
  finalDueAt,
  lootSubmittedAt,
  mode,
  selectedPlan,
  onModeChange,
}: {
  canUseFullCompletionMultiplier: boolean;
  defaultPlan: ObjectiveSettlementEventPlan;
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
