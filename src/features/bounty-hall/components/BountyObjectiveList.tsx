import { ChevronDown, ChevronUp, ShieldAlert } from "lucide-react";
import { type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, useState } from "react";
import { canApplyForObjectiveChallenge } from "../../../domain/orfLifecycle";
import { remainingTime } from "../../challenge/model/challengeDates";
import { BountyBadge } from "../BountyHallSkin";
import { bountyOptionalText, bountyPointsLabel, currentUserApplication, publishedDateLabel, resultCountLabel } from "../model/bountyHallItems";
import type { BountyItem, ChallengeAction } from "../model/bountyHallTypes";
import { BountyRowActions } from "./BountyRowActions";
import { ParticipationPreview } from "./ParticipationPreview";

type OpenBounty = (objectiveId: string, resultId?: string) => void;

export function BountyObjectiveList({
  activeObjectiveId,
  currentUserId,
  items,
  now,
  onOpenChallengeWork,
  onOpenObjective,
  onPeekBounty,
  peekObjectiveId = null,
  processingBountyId,
  showDeclinedApplicationState = false,
  onAction,
}: {
  activeObjectiveId: string | null;
  currentUserId: string;
  items: BountyItem[];
  now: Date;
  onOpenChallengeWork: (objectiveId: string) => void;
  onOpenObjective?: (objectiveId: string) => void;
  onPeekBounty: OpenBounty;
  peekObjectiveId?: string | null;
  processingBountyId: string | null;
  showDeclinedApplicationState?: boolean;
  onAction: (item: BountyItem, action: ChallengeAction) => void;
}) {
  return (
    <div className="bounty-list-table" role="table" aria-label="悬赏目标">
      <div className="bounty-list-head" role="row">
        {["奖励", "悬赏目标", "参与状态", "指标", "发布时间", "剩余时间", "操作"].map((label) => (
          <span key={label} role="columnheader">{label}</span>
        ))}
      </div>
      {items.map((item) => (
        <BountyListRow
          key={item.objective.id}
          active={item.objective.id === activeObjectiveId}
          currentUserId={currentUserId}
          item={item}
          now={now}
          onOpenChallengeWork={onOpenChallengeWork}
          onOpenObjective={onOpenObjective}
          onPeekBounty={onPeekBounty}
          peekSelected={item.objective.id === peekObjectiveId}
          processing={processingBountyId === item.objective.id}
          showDeclinedApplicationState={showDeclinedApplicationState}
          onAction={(action) => onAction(item, action)}
        />
      ))}
    </div>
  );
}

function BountyListRow({
  item,
  currentUserId,
  now,
  onOpenChallengeWork,
  onOpenObjective,
  onPeekBounty,
  peekSelected,
  processing,
  showDeclinedApplicationState,
  onAction,
  active,
}: {
  active: boolean;
  currentUserId: string;
  item: BountyItem;
  now: Date;
  onOpenChallengeWork: (objectiveId: string) => void;
  onOpenObjective?: (objectiveId: string) => void;
  onPeekBounty: OpenBounty;
  peekSelected: boolean;
  processing: boolean;
  showDeclinedApplicationState: boolean;
  onAction: (action: ChallengeAction) => void;
}) {
  const currentApplication = currentUserApplication(item, currentUserId, { includeDeclined: showDeclinedApplicationState });
  const canApply = item.isRecruitment || canApplyForObjectiveChallenge(item.objective);
  const openable = Boolean(onOpenObjective);
  const preview = [
    item.source === "memberProposed" && item.definer ? `提出人：${item.definer}` : "",
    bountyOptionalText(item.objective.description),
  ].filter(Boolean).join(" · ");
  const openObjective = () => onOpenObjective?.(item.objective.id);
  const openChallengeWork = () => onOpenChallengeWork(item.objective.id);
  const handleRowClick = (event: ReactMouseEvent<HTMLElement>) => {
    if (window.getSelection()?.toString().trim()) return;
    if (
      event.target instanceof Element &&
      event.target.closest("button, a, input, select, textarea, [role='button']")
    ) {
      return;
    }
    event.currentTarget.focus({ preventScroll: true });
    onPeekBounty(item.objective.id);
  };
  const handleRowKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key !== "Enter" && event.key !== " ") return;

    event.preventDefault();
    onPeekBounty(item.objective.id);
  };

  return (
    <article
      role="row"
      className="bounty-list-row"
      data-bounty-objective-id={item.objective.id}
      data-linked-target={active ? "true" : undefined}
      data-peek-selected={peekSelected ? "true" : undefined}
      tabIndex={0}
      aria-label={`${item.objective.title}，点击查看详情抽屉`}
      onClick={handleRowClick}
      onKeyDown={handleRowKeyDown}
    >
      <div className="bounty-row-reward" role="cell" data-label="奖励">
        {item.isRecruitment && (
          <BountyBadge tone="warning">
            <ShieldAlert className="h-3.5 w-3.5" />
            征召令
          </BountyBadge>
        )}
        <BountyBadge tone="gold">{bountyPointsLabel(item)}</BountyBadge>
      </div>
      <div className="bounty-row-main" role="cell" data-label="悬赏目标">
        <h3>{item.objective.title}</h3>
        {preview && <p className="bounty-row-revealed">{preview}</p>}
      </div>
      <div className="bounty-row-participants" role="cell" data-label="参与状态">
        <ParticipationPreview currentUserId={currentUserId} item={item} />
      </div>
      <div className="bounty-row-results" role="cell" data-label="指标">
        <ResultPreview item={item} onPeekBounty={onPeekBounty} />
      </div>
      <div className="bounty-row-published" role="cell" data-label="发布时间">
        {publishedDateLabel(item)}
      </div>
      <div className="bounty-row-time" role="cell" data-label="剩余时间">
        <strong>{item.deadline ? remainingTime(item.deadline, now) : "未设置"}</strong>
      </div>
      <div className="bounty-row-actions" role="cell" data-label="操作">
        <BountyRowActions
          canApply={canApply}
          currentApplicationStatus={currentApplication?.status ?? null}
          isCurrentChallenger={item.isCurrentChallenger}
          isRecruitment={item.isRecruitment}
          openable={openable}
          processing={processing}
          onAccept={() => onAction("accept")}
          onApply={() => onAction("apply")}
          onOpenChallengeWork={openChallengeWork}
          onOpenObjective={openObjective}
        />
      </div>
    </article>
  );
}

function ResultPreview({ item, onPeekBounty }: { item: BountyItem; onPeekBounty: OpenBounty }) {
  const [expanded, setExpanded] = useState(false);
  const visibleResults = expanded ? item.results : item.results.slice(0, 2);

  return (
    <>
      {item.results.length > 2 ? (
        <button
          type="button"
          className="bounty-result-summary"
          aria-expanded={expanded}
          aria-label={expanded ? `收起${resultCountLabel(item)}` : `展开全部${resultCountLabel(item)}`}
          onClick={() => setExpanded(!expanded)}
        >
          {resultCountLabel(item)}
          {expanded ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
        </button>
      ) : (
        <span className="bounty-result-summary">{resultCountLabel(item)}</span>
      )}
      {visibleResults.map((result) => (
        <button
          key={result.id}
          type="button"
          className="bounty-result-preview-item"
          aria-label={`查看指标详情：${result.title}`}
          title={result.title}
          onClick={() => onPeekBounty(item.objective.id, result.id)}
        >
          <span>{result.title}</span>
        </button>
      ))}
    </>
  );
}
