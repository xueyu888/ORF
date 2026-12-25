import "../styles/pages/loot.css";
import { ArrowLeft, ChevronDown, Circle, ClipboardCheck } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router-dom";
import {
  ObjectiveLifecycleStepper,
  type ObjectivePeerReviewProgress,
} from "../components/ObjectiveLifecycleStepper";
import { PageScaffold } from "../components/PageScaffold";
import { Card, actionButtonClassName } from "../components/ui";
import {
  canReviewObjectiveLootByFlow,
  canSubmitObjectiveLootByFlow,
} from "../domain/orfLifecycle";
import {
  isObjectiveChallenger,
  objectiveChallengerTargets,
} from "../domain/orfObjectiveParticipants";
import { objectiveSettlementReviewWindow } from "../domain/orfSettlement";
import {
  canRequestObjectiveTrialReview,
  canReviewObjectiveTrialReview,
  latestObjectiveTrialReview,
  objectiveTrialReviewStatusLabel,
} from "../domain/orfTrialReview";
import { canViewObjectiveRecord } from "../features/challenge/model/objectiveVisibility";
import { canSubmitObjectivePeerReview } from "../features/challenge/model/orfFlowCapabilities";
import { AcceptanceReviewStage } from "../features/loot/AcceptanceReviewStage";
import {
  InactiveLootActionPanel,
  LatestLootSummaryCard,
} from "../features/loot/LootSharedViews";
import { LootSubmissionStage } from "../features/loot/LootSubmissionStage";
import { PeerEvaluationStage } from "../features/loot/PeerEvaluationStage";
import { SettlementStage } from "../features/loot/SettlementStage";
import { formatSummaryTime } from "../features/loot/shared";
import { readModelInvalidationKey } from "../features/realtime/readModelInvalidations";
import {
  TrialReviewStage,
  TrialReviewSummaryCard,
} from "../features/loot/TrialReviewStage";
import type { LootStageKind } from "../features/loot/types";
import type { LocalSettlementSummary } from "../services/localSettlementClient";
import { useOrf } from "../state/OrfProvider";
import { localDateString } from "../utils/date";

export function LootSubmitPage() {
  const { objectiveId } = useParams();
  const navigate = useNavigate();
  const {
    currentUser,
    dataReady,
    readModelInvalidations,
    reviewObjectiveLoot,
    reviewObjectiveTrialReview,
    settleObjectiveLoot,
    state,
    submitContributionReview,
    submitLoot,
    submitObjectiveTrialReview,
  } = useOrf();
  const taskManagementInvalidationKey = useMemo(
    () => readModelInvalidationKey(readModelInvalidations, "taskManagement"),
    [readModelInvalidations],
  );

  const objective = state.objectives.find((item) => item.id === objectiveId);
  const results = useMemo(
    () =>
      objective
        ? state.results.filter((result) => result.objectiveId === objective.id)
        : [],
    [objective, state.results],
  );
  const latestLoot = useMemo(
    () =>
      state.objectiveLoot
        .filter((item) => item.objectiveId === objectiveId)
        .sort((left, right) =>
          right.submittedAt.localeCompare(left.submittedAt),
        )[0],
    [objectiveId, state.objectiveLoot],
  );
  const latestTrialReview = useMemo(
    () =>
      latestObjectiveTrialReview(
        objectiveId ?? "",
        state.objectiveTrialReviews,
      ),
    [objectiveId, state.objectiveTrialReviews],
  );
  const latestAcceptanceReview = useMemo(
    () =>
      state.objectiveAcceptanceReviews
        .filter((item) => item.objectiveId === objectiveId)
        .sort((left, right) =>
          right.reviewedAt.localeCompare(left.reviewedAt),
        )[0] ?? null,
    [objectiveId, state.objectiveAcceptanceReviews],
  );
  const challengerAllocationTargets = useMemo(
    () => (objective ? objectiveChallengerTargets(objective) : []),
    [objective],
  );
  const currentMemberId = currentUser?.id ?? "";
  const currentMemberName = currentUser?.name ?? "";
  const todayDate = localDateString(new Date());
  const objectiveSettlementEvents = useMemo(
    () =>
      objective
        ? state.objectiveSettlementEvents.filter(
            (event) => event.objectiveId === objective.id,
          )
        : [],
    [objective, state.objectiveSettlementEvents],
  );
  const settlementReviewWindow = useMemo(
    () =>
      objectiveSettlementReviewWindow({
        objective,
        settlementEvents: objectiveSettlementEvents,
        today: todayDate,
      }),
    [objective, objectiveSettlementEvents, todayDate],
  );
  const settlementEventKind = settlementReviewWindow.kind;
  const settlementWindowOpen = settlementReviewWindow.open;
  const hasCurrentSettlementEvent =
    settlementReviewWindow.reason === "alreadySettled";
  const currentSettlementEvent = useMemo(
    () =>
      settlementEventKind
        ? objectiveSettlementEvents.find(
            (event) => event.kind === settlementEventKind,
          ) ?? null
        : null,
    [objectiveSettlementEvents, settlementEventKind],
  );
  const isChallenger = Boolean(
    objective &&
      currentUser?.role === "member" &&
      isObjectiveChallenger(objective, currentMemberId),
  );
  const canPeerReview = Boolean(
    challengerAllocationTargets.length > 1 &&
      canSubmitObjectivePeerReview({
        objective,
        currentUser,
        settlementEvents: objectiveSettlementEvents,
        today: todayDate,
      }),
  );
  const [settlementPeerReviewProgress, setSettlementPeerReviewProgress] =
    useState<ObjectivePeerReviewProgress | null>(null);
  const handleSettlementSummaryChange = useCallback(
    (summary: LocalSettlementSummary | null) => {
      if (!summary) {
        setSettlementPeerReviewProgress(null);
        return;
      }
      const submittedCount =
        summary.reviewers.length + summary.abstainedReviewers.length;
      const totalCount = submittedCount + summary.missingReviewers.length;
      setSettlementPeerReviewProgress(
        totalCount > 0 ? { submittedCount, totalCount } : null,
      );
    },
    [],
  );

  useEffect(() => {
    setSettlementPeerReviewProgress(null);
  }, [objectiveId]);

  if (!objective) {
    return dataReady ? (
      <Navigate to="/tasks" replace />
    ) : (
      <PageScaffold title="加载中" subtitle="正在加载目标数据。">
        <Card className="orf-card-padding orf-loot-loading-copy orf-text-secondary">
          正在加载。
        </Card>
      </PageScaffold>
    );
  }

  if (!canViewObjectiveRecord(objective, currentUser)) {
    return <Navigate to="/tasks" replace />;
  }

  const canSubmit = canSubmitObjectiveLootByFlow(objective) && isChallenger;
  const canReview = Boolean(
    currentUser?.role === "admin" &&
      canReviewObjectiveLootByFlow(objective) &&
      latestLoot,
  );
  const canSettle = Boolean(
    currentUser?.role === "admin" && settlementWindowOpen && latestLoot,
  );
  const canRequestTrial = canRequestObjectiveTrialReview(
    objective,
    currentUser,
    latestTrialReview,
  );
  const canReviewTrial = canReviewObjectiveTrialReview(
    objective,
    currentUser,
    latestTrialReview,
  );

  const inactiveActionMessage =
    hasCurrentSettlementEvent && objective.flowStatus === "revisionRequired"
      ? "逾期惩罚结算已完成，目标仍需返工。挑战者重新正式提交后，指挥官再次验收；验收通过后才会开放最终匿名互评和最终结算。"
      : settlementReviewWindow.reason === "deadlinePending"
        ? "目标仍在返工期内；到达截止日后才会开放逾期惩罚互评和结算。"
        : objective.flowStatus === "accepted" &&
            challengerAllocationTargets.length === 1 &&
            isChallenger
          ? "单人目标免匿名互评，等待指挥官确认结算。"
          : "当前状态没有可提交的验收动作。";

  const activeStage: LootStageKind =
    canReview && latestLoot
      ? "review"
      : canSettle && latestLoot
        ? "settle"
        : canReviewTrial && latestTrialReview
          ? "trialReview"
          : canPeerReview
            ? "peerReview"
            : canSubmit
              ? "submit"
              : "inactive";

  const pageTitle = canReview
    ? "验收战利品"
    : canSettle
      ? "确认结算"
      : canReviewTrial
        ? "处理试验收"
        : canPeerReview
          ? "提交匿名互评"
          : canSubmit
            ? "提交战利品"
            : "战利品进度";

  const trialSummaryActiveContext =
    activeStage === "trialReview" || activeStage === "submit";
  const showHistoricalLatestLoot = Boolean(
    latestLoot && !canReview && !canSettle && !canPeerReview,
  );

  const handleReturnToTasks = () => navigate("/tasks");

  return (
    <PageScaffold
      title={pageTitle}
      subtitle="查看目标提交、验收与结算进度。"
      action={
        <Link
          className={actionButtonClassName({ variant: "secondary" })}
          to="/tasks"
        >
          <ArrowLeft className="h-4 w-4" />
          返回挑战
        </Link>
      }
    >
      <div className="orf-loot-page-grid">
        <Card className="orf-loot-context-card orf-card-padding">
          <div className="orf-loot-context-main">
            <div className="orf-loot-eyebrow">当前目标</div>
            <h2>{objective.title}</h2>
            <div className="orf-loot-context-meta">
              <span>
                <Circle aria-hidden="true" />
                {results.length} 个验收指标
              </span>
              <span>
                <ClipboardCheck aria-hidden="true" />
                {pageTitle}
              </span>
            </div>
          </div>
          <div className="orf-loot-stepper-slot">
            <ObjectiveLifecycleStepper
              activeStageHint={activeStage}
              challengerCount={challengerAllocationTargets.length}
              density="default"
              objective={objective}
              peerReviewProgress={
                activeStage === "settle" ? settlementPeerReviewProgress : null
              }
              trialReviewStatus={latestTrialReview?.status ?? null}
            />
          </div>
        </Card>

        {latestTrialReview && trialSummaryActiveContext && (
          <details className="orf-lifecycle-disclosure" open>
            <summary className="orf-lifecycle-disclosure-summary">
              <span className="orf-lifecycle-disclosure-summary-main">
                <span className="orf-lifecycle-disclosure-title">
                  试验收记录与反馈
                </span>
                <span className="orf-lifecycle-disclosure-meta">
                  {objectiveTrialReviewStatusLabel(latestTrialReview.status)} ·{" "}
                  {formatSummaryTime(
                    latestTrialReview.reviewedAt ?? latestTrialReview.requestedAt,
                  )}
                </span>
              </span>
              <span className="orf-lifecycle-disclosure-chevron" aria-hidden="true">
                <span>折叠</span>
                <ChevronDown />
              </span>
            </summary>
            <div className="orf-lifecycle-disclosure-body">
              <TrialReviewSummaryCard
                latestTrialReview={latestTrialReview}
                results={results}
              />
            </div>
          </details>
        )}

        {activeStage === "review" && latestLoot ? (
          <AcceptanceReviewStage
            key={objective.id}
            canReview={canReview}
            latestLoot={latestLoot}
            objectiveId={objective.id}
            onCancel={handleReturnToTasks}
            onReviewed={handleReturnToTasks}
            results={results}
            reviewObjectiveLoot={reviewObjectiveLoot}
          />
        ) : activeStage === "settle" && latestLoot ? (
          <SettlementStage
            key={objective.id}
            canSettle={canSettle}
            currentMemberName={currentMemberName}
            currentUserId={currentMemberId}
            latestLoot={latestLoot}
            objective={objective}
            objectiveSettlementEvents={objectiveSettlementEvents}
            onCancel={handleReturnToTasks}
            onSettled={(achievementPeriod) =>
              navigate(
                `/reports?start=${achievementPeriod.start}&end=${achievementPeriod.end}&objective=${encodeURIComponent(objective.id)}`,
              )
            }
            onSettlementSummaryChange={handleSettlementSummaryChange}
            settleObjectiveLoot={settleObjectiveLoot}
            settlementEventKind={settlementEventKind}
            settlementWindowOpen={settlementWindowOpen}
            summaryRefreshToken={taskManagementInvalidationKey}
            targets={challengerAllocationTargets}
          />
        ) : activeStage === "trialReview" && latestTrialReview ? (
          <TrialReviewStage
            key={objective.id}
            canReviewTrial={canReviewTrial}
            latestTrialReview={latestTrialReview}
            objectiveId={objective.id}
            onCancel={handleReturnToTasks}
            onSubmitted={handleReturnToTasks}
            reviewObjectiveTrialReview={reviewObjectiveTrialReview}
          />
        ) : activeStage === "peerReview" ? (
          <PeerEvaluationStage
            key={objective.id}
            canPeerReview={canPeerReview}
            currentMemberName={currentMemberName}
            objectiveId={objective.id}
            objectiveTitle={objective.title}
            onCancel={handleReturnToTasks}
            onSubmitted={handleReturnToTasks}
            results={results}
            settlementEventKind={settlementEventKind}
            submitContributionReview={submitContributionReview}
            targets={challengerAllocationTargets}
          />
        ) : activeStage === "submit" ? (
          <LootSubmissionStage
            key={objective.id}
            authorName={currentUser?.name}
            canRequestTrial={canRequestTrial}
            canSubmit={canSubmit}
            objectiveId={objective.id}
            onCancel={handleReturnToTasks}
            onSubmitted={handleReturnToTasks}
            results={results}
            submitLoot={submitLoot}
            submitObjectiveTrialReview={submitObjectiveTrialReview}
          />
        ) : (
          <InactiveLootActionPanel
            currentSettlementEvent={currentSettlementEvent}
            latestAcceptanceReview={latestAcceptanceReview}
            latestLoot={latestLoot}
            message={inactiveActionMessage}
            results={results}
          />
        )}

        {showHistoricalLatestLoot && latestLoot && (
          <details className="orf-lifecycle-disclosure">
            <summary className="orf-lifecycle-disclosure-summary">
              <span className="orf-lifecycle-disclosure-summary-main">
                <span className="orf-lifecycle-disclosure-title">
                  历史正式提交记录
                </span>
                <span className="orf-lifecycle-disclosure-meta">
                  {latestLoot.submittedBy} ·{" "}
                  {formatSummaryTime(latestLoot.submittedAt)}
                </span>
              </span>
              <span className="orf-lifecycle-disclosure-chevron" aria-hidden="true">
                <span>展开</span>
                <ChevronDown />
              </span>
            </summary>
            <div className="orf-lifecycle-disclosure-body">
              <LatestLootSummaryCard latestLoot={latestLoot} results={results} />
            </div>
          </details>
        )}

        {latestTrialReview && !trialSummaryActiveContext && (
          <details className="orf-lifecycle-disclosure">
            <summary className="orf-lifecycle-disclosure-summary">
              <span className="orf-lifecycle-disclosure-summary-main">
                <span className="orf-lifecycle-disclosure-title">
                  历史试验收记录
                </span>
                <span className="orf-lifecycle-disclosure-meta">
                  {objectiveTrialReviewStatusLabel(latestTrialReview.status)} ·{" "}
                  {formatSummaryTime(
                    latestTrialReview.reviewedAt ?? latestTrialReview.requestedAt,
                  )}
                </span>
              </span>
              <span className="orf-lifecycle-disclosure-chevron" aria-hidden="true">
                <span>展开</span>
                <ChevronDown />
              </span>
            </summary>
            <div className="orf-lifecycle-disclosure-body">
              <TrialReviewSummaryCard
                latestTrialReview={latestTrialReview}
                results={results}
              />
            </div>
          </details>
        )}
      </div>
    </PageScaffold>
  );
}
