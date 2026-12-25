import {
  ArrowRight,
  CalendarClock,
  Check,
  ClipboardCheck,
  Coins,
  ExternalLink,
  Loader2,
  MessageSquare,
  Send,
  ShieldAlert,
  Target,
  UserRound,
} from "lucide-react";
import { ObjectiveLifecycleStepper } from "../../../components/ObjectiveLifecycleStepper";
import { Sheet } from "../../../components/primitives";
import {
  objectiveFlowLabel,
  shouldRenderObjectiveAsFrozen,
} from "../../../domain/orfLifecycle";
import { objectiveChallengerTargets } from "../../../domain/orfObjectiveParticipants";
import { resultDetailText } from "../../../domain/orfResultDetails";
import type {
  ObjectiveSettlementEvent,
  ObjectiveTrialReview,
  OrfUser,
} from "../../../types/orf";
import { localDateString } from "../../../utils/date";
import { remainingTime } from "../../challenge/model/challengeDates";
import { challengePathForTarget } from "../../challenge/model/challengeLinks";
import { BountyBadge, BountyButton } from "../BountyHallSkin";
import {
  bountyPointsLabel,
  currentUserApplication,
  publishedDateLabel,
  resultCountLabel,
} from "../model/bountyHallItems";
import type { BountyItem, ChallengeAction } from "../model/bountyHallTypes";
import { resolveBountyPeekPrimaryAction } from "../model/bountyHallViews";
import { ParticipationPreview } from "./ParticipationPreview";

const EMPTY_PLACEHOLDER_TEXT = "待补充";

export type BountyPeekDrawerProps = {
  canOpenChallengeTarget: boolean;
  currentUser: OrfUser | null;
  hasLatestLoot?: boolean;
  item: BountyItem | null;
  latestTrialReview?: ObjectiveTrialReview | null;
  now: Date;
  onAction: (item: BountyItem, action: ChallengeAction) => void;
  onClose: () => void;
  onNavigate: (path: string) => void;
  processing: boolean;
  settlementEvents?: readonly Pick<ObjectiveSettlementEvent, "kind">[];
  settlementFactsReady?: boolean;
  showDeclinedApplicationState: boolean;
};

export function BountyPeekDrawer({
  canOpenChallengeTarget,
  currentUser,
  hasLatestLoot = true,
  item,
  latestTrialReview = null,
  now,
  onAction,
  onClose,
  onNavigate,
  processing,
  settlementEvents = [],
  settlementFactsReady = true,
  showDeclinedApplicationState,
}: BountyPeekDrawerProps) {
  if (!item) {
    return (
      <Sheet
        open={false}
        onClose={onClose}
        side="right"
        responsiveBottomOnMobile
        ariaLabel="悬赏目标预览"
      >
        {null}
      </Sheet>
    );
  }

  const currentUserId = currentUser?.id ?? "";
  const currentApplication = currentUserApplication(item, currentUserId, {
    includeDeclined: showDeclinedApplicationState,
  });
  const primaryAction = resolveBountyPeekPrimaryAction({
    canOpenChallengeTarget,
    currentApplicationStatus: currentApplication?.status ?? null,
    currentUser,
    hasLatestLoot,
    item,
    latestTrialReview,
    settlementEvents,
    settlementFactsReady,
    today: localDateString(now),
  });
  const canNavigateToObjective =
    item.isCurrentChallenger || canOpenChallengeTarget;
  const canViewLoot =
    canNavigateToObjective && shouldRenderObjectiveAsFrozen(item.objective);
  const challengePath = challengePathForTarget({
    id: item.objective.id,
    type: "objective",
  });
  const lootPath = `/tasks/objectives/${encodeURIComponent(item.objective.id)}/loot`;
  const commentsPath = `/tasks?comment=open#objective:${encodeURIComponent(item.objective.id)}`;
  const challengerCount =
    objectiveChallengerTargets(item.objective).length || item.challengers.length;
  const description = normalizedOptionalCopy(item.objective.description);
  const successDefinition = normalizedOptionalCopy(
    item.objective.successDefinition,
  );
  const flowLabel = objectiveFlowLabel(item.objective);
  const subtitleParts = [
    flowLabel || null,
    item.objective.cycle || null,
    `发布于 ${publishedDateLabel(item)}`,
  ].filter(Boolean);

  const navigateAndClose = (path: string) => {
    onClose();
    onNavigate(path);
  };

  const triggerActionAndClose = (action: ChallengeAction) => {
    onClose();
    onAction(item, action);
  };

  return (
    <Sheet
      open
      onClose={onClose}
      side="right"
      responsiveBottomOnMobile
      className="bounty-peek-drawer"
      bodyClassName="bounty-peek-body"
      title={item.objective.title}
      subtitle={subtitleParts.join(" · ")}
      headerActions={
        item.isRecruitment ? (
          <BountyBadge tone="warning">
            <ShieldAlert className="bounty-peek-badge-icon" aria-hidden="true" />
            征召令
          </BountyBadge>
        ) : undefined
      }
      footer={
        <div className="bounty-peek-footer">
          <BountyButton variant="secondary" onClick={onClose}>
            关闭
          </BountyButton>
          {canNavigateToObjective &&
          primaryAction?.kind !== "navigateChallenge" ? (
            <BountyButton
              variant="secondary"
              onClick={() => navigateAndClose(challengePath)}
            >
              <ExternalLink className="bounty-peek-btn-icon" aria-hidden="true" />
              查看目标
            </BountyButton>
          ) : null}
          {primaryAction ? (
            primaryAction.kind === "pendingNote" ? (
              <span className="bounty-action-note">{primaryAction.label}</span>
            ) : primaryAction.kind === "accept" ? (
              <BountyButton
                disabled={processing}
                onClick={() => triggerActionAndClose("accept")}
              >
                {processing ? (
                  <Loader2 className="bounty-peek-btn-icon bounty-peek-spin" aria-hidden="true" />
                ) : (
                  <Check className="bounty-peek-btn-icon" aria-hidden="true" />
                )}
                {primaryAction.label}
              </BountyButton>
            ) : primaryAction.kind === "apply" ? (
              <BountyButton
                disabled={processing}
                onClick={() => triggerActionAndClose("apply")}
              >
                {processing ? (
                  <Loader2 className="bounty-peek-btn-icon bounty-peek-spin" aria-hidden="true" />
                ) : (
                  <Send className="bounty-peek-btn-icon" aria-hidden="true" />
                )}
                {primaryAction.label}
              </BountyButton>
            ) : (
              <BountyButton
                variant={primaryAction.tone}
                onClick={() => navigateAndClose(primaryAction.to)}
              >
                <ArrowRight className="bounty-peek-btn-icon" aria-hidden="true" />
                {primaryAction.label}
              </BountyButton>
            )
          ) : null}
        </div>
      }
    >
      <div className="bounty-peek-stack">
        <ObjectiveLifecycleStepper
          challengerCount={challengerCount}
          objective={item.objective}
          density="compact"
          trialReviewStatus={latestTrialReview?.status ?? null}
        />

        <div className="bounty-peek-facts" aria-label="目标关键信息">
          <div className="bounty-peek-fact">
            <span className="bounty-peek-fact-label">
              <Coins className="bounty-peek-fact-icon" aria-hidden="true" />
              基础奖励
            </span>
            <strong className="bounty-peek-fact-value">
              {bountyPointsLabel(item)}
            </strong>
          </div>
          <div className="bounty-peek-fact">
            <span className="bounty-peek-fact-label">
              <CalendarClock className="bounty-peek-fact-icon" aria-hidden="true" />
              截止与剩余
            </span>
            <strong className="bounty-peek-fact-value">
              {item.deadline ? remainingTime(item.deadline, now) : "未设置"}
            </strong>
            {item.deadline ? (
              <span className="bounty-peek-fact-sub">截止 {item.deadline}</span>
            ) : null}
          </div>
          {item.source === "memberProposed" && item.definer ? (
            <div className="bounty-peek-fact">
              <span className="bounty-peek-fact-label">
                <UserRound className="bounty-peek-fact-icon" aria-hidden="true" />
                提出人
              </span>
              <strong className="bounty-peek-fact-value">{item.definer}</strong>
            </div>
          ) : null}
        </div>

        {description || successDefinition ? (
          <section className="bounty-peek-section" aria-label="目标说明">
            <h3 className="bounty-peek-section-title">目标说明</h3>
            {description ? (
              <p className="bounty-peek-copy">{description}</p>
            ) : null}
            {successDefinition ? (
              <div className="bounty-peek-subblock">
                <span className="bounty-peek-subblock-label">成功标准</span>
                <p className="bounty-peek-copy">{successDefinition}</p>
              </div>
            ) : null}
          </section>
        ) : null}

        <section className="bounty-peek-section" aria-label="验收指标摘要">
          <div className="bounty-peek-section-head">
            <h3 className="bounty-peek-section-title">
              <Target className="bounty-peek-section-icon" aria-hidden="true" />
              验收指标
            </h3>
            <span className="bounty-peek-section-count">
              {resultCountLabel(item)}
            </span>
          </div>
          {item.results.length > 0 ? (
            <ul className="bounty-peek-metrics">
              {item.results.map((result) => {
                const detail = resultDetailText(result);
                return (
                  <li key={result.id} className="bounty-peek-metric-item">
                    <div className="bounty-peek-metric-title-row">
                      <strong>{result.title}</strong>
                      {result.executionCompleted ? (
                        <BountyBadge tone="success">已标记完成</BountyBadge>
                      ) : null}
                    </div>
                    {detail ? (
                      <p className="bounty-peek-metric-detail">{detail}</p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="bounty-peek-empty">暂未定义验收指标。</p>
          )}
        </section>

        <section
          className="bounty-peek-section bounty-peek-participants"
          aria-label="参与状态"
        >
          <h3 className="bounty-peek-section-title">参与状态</h3>
          <ParticipationPreview currentUserId={currentUserId} item={item} />
        </section>

        {canNavigateToObjective ? (
          <section className="bounty-peek-section" aria-label="快速跳转">
            <h3 className="bounty-peek-section-title">快速跳转</h3>
            <div className="bounty-peek-links">
              <button
                type="button"
                className="bounty-peek-link"
                onClick={() => navigateAndClose(challengePath)}
              >
                <ExternalLink className="bounty-peek-link-icon" aria-hidden="true" />
                <span>前往挑战页</span>
              </button>
              {canViewLoot ? (
                <button
                  type="button"
                  className="bounty-peek-link"
                  onClick={() => navigateAndClose(lootPath)}
                >
                  <ClipboardCheck className="bounty-peek-link-icon" aria-hidden="true" />
                  <span>战利品与验收</span>
                </button>
              ) : null}
              <button
                type="button"
                className="bounty-peek-link"
                onClick={() => navigateAndClose(commentsPath)}
              >
                <MessageSquare className="bounty-peek-link-icon" aria-hidden="true" />
                <span>目标评论</span>
              </button>
            </div>
          </section>
        ) : null}
      </div>
    </Sheet>
  );
}

function normalizedOptionalCopy(value: string | null | undefined): string {
  const trimmed = value?.trim() ?? "";
  return trimmed && trimmed !== EMPTY_PLACEHOLDER_TEXT ? trimmed : "";
}
