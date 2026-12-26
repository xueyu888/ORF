import { clsx } from "clsx";
import { useEffect, useRef } from "react";
import { Clock3 } from "lucide-react";
import { Button } from "../../../components/ui";
import { HierarchyCell } from "../../../components/OrfHierarchyTree";
import { MetricSquareIcon, type MetricIconTone } from "../../../components/OrfIconAssets";
import { commentCountFor } from "../model/challengeComments";
import { bountyDropTargetForEvent, dropTargetClass, handleRowDragLeave, handleRowDragOver, handleRowDrop } from "../model/challengeDragDrop";
import { bountyStatusLabel } from "../model/challengeStatus";
import { childCreationTarget } from "../model/childCreationSession";
import type { ChallengeTarget } from "../model/types";
import { ChallengeRowContextMenu } from "./ChallengeRowContextMenu";
import { CommentCountBadge, EditableTitlePreview, EmptySlot, ProgressValue, StatusChip, TimeValue } from "./ChallengeTreeCells";
import { handleRowDoubleClick, InlineTitleEditor, isSameTarget } from "./InlineTitleEditor";
import {
  isRowActionOpen,
  metricToneForBountyStatus,
  shouldIgnoreMetricSelection,
  type MetricTreeRowData,
  type RowHandlers,
} from "./treeShared";

function MetricCompletionToggle({
  checked,
  onChange,
  title,
  tone,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  title: string;
  tone: MetricIconTone;
}) {
  const label = checked ? `取消标记指标已完成：${title}` : `标记指标已完成：${title}`;

  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={checked}
      className="orf-metric-icon-button"
      title={label}
      onClick={(event) => {
        event.stopPropagation();
        onChange(!checked);
      }}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <MetricSquareIcon checked={checked} interactive tone={tone} />
    </button>
  );
}

export function MetricTreeRow({
  row,
  handlers,
  parentAnchorId,
}: {
  row: MetricTreeRowData;
  handlers: RowHandlers;
  parentAnchorId: string;
}) {
  const temporary = row.persistence === "temporary" ? row.temporary : null;
  const placeholderTitle = row.persistence === "temporary" ? row.placeholderTitle : "";
  const bounty = row.persistence === "persisted" ? row.bounty : null;
  const target: ChallengeTarget = temporary
    ? childCreationTarget(temporary)
    : { type: "bounty", id: bounty!.result.id, title: bounty!.result.title, objectiveId: bounty!.result.objectiveId };
  const complete = bounty?.status === "settled";
  const openTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(openTimer.current), []);
  const openDetails = () => {
    if (target.type === "bounty") handlers.onSelectMetric(target);
  };
  const anchorId = temporary ? `temporary-metric:${temporary.id}` : `bounty:${bounty!.result.id}`;
  const actionId = anchorId;
  const rowActive = handlers.activeActionId === actionId || isRowActionOpen(handlers.openActionId, actionId);
  const isEditingTarget = isSameTarget(handlers.editingTarget, target);
  const selected = bounty ? handlers.selectedMetricId === bounty.result.id : false;
  const dropClass = bounty
    ? dropTargetClass(handlers.dragDrop.dropTarget, [
        { type: "bounty", bountyId: bounty.result.id },
      ])
    : "";
  const disabled = temporary?.status === "submitting";
  const title = temporary ? temporary.title || placeholderTitle : bounty!.result.title;
  const statusLabel = temporary ? (temporary.status === "submitting" ? "保存中" : "草稿") : bountyStatusLabel[bounty!.status];
  const metricTone = bounty ? metricToneForBountyStatus(bounty.status) : "todo";
  const metricChecked = Boolean(complete || bounty?.result.executionCompleted);
  const canToggleMetricCompletion = Boolean(bounty && handlers.canToggleMetricCompletion(bounty.result.objectiveId) && !disabled && !complete);

  return (
    <div className="orf-result-row-frame">
      <div
        className={clsx(
          "orf-result-row orf-challenge-row orf-challenge-row-bounty orf-row-depth-1",
          rowActive && "orf-row-active",
          selected && "orf-row-selected",
          bounty && handlers.dragDrop.dragItem?.type === "bounty" && handlers.dragDrop.dragItem.id === bounty.result.id && "orf-row-dragging",
          dropClass,
        )}
        data-challenge-row-target={anchorId}
        data-selected={selected ? "true" : undefined}
        onClick={(event) => {
          if (disabled || !bounty || shouldIgnoreMetricSelection(event.target)) return;
          // Only editable titles need to wait for the double-click edit gesture.
          window.clearTimeout(openTimer.current);
          if (event.target instanceof Element && event.target.closest('[data-editable="true"]')) {
            if (event.detail === 1) openTimer.current = window.setTimeout(openDetails, 300);
          } else {
            openDetails();
          }
        }}
        onDoubleClick={(event) => {
          if (!disabled) handleRowDoubleClick(event, target, handlers.onEditTarget);
        }}
        onDragLeave={bounty ? (event) => handleRowDragLeave(event, handlers.dragDrop) : undefined}
        onDragOver={bounty ? (event) => handleRowDragOver(event, handlers.dragDrop, bountyDropTargetForEvent(handlers.dragDrop.dragItem, bounty.result, event)) : undefined}
        onDrop={bounty ? (event) => handleRowDrop(event, handlers.dragDrop, bountyDropTargetForEvent(handlers.dragDrop.dragItem, bounty.result, event)) : undefined}
        onPointerEnter={() => handlers.onActiveActionChange(actionId)}
        onPointerLeave={() => {
          if (handlers.activeActionId === actionId) handlers.onActiveActionChange(null);
        }}
      >
        {!disabled && (
          <ChallengeRowContextMenu
            actionId={actionId}
            activeActionId={handlers.activeActionId}
            dragItem={bounty && handlers.canMutateMetrics(bounty.result.objectiveId) ? { type: "bounty", id: bounty.result.id, objectiveId: bounty.result.objectiveId } : undefined}
            onAction={(action) => handlers.onActionRowAction(action, target)}
            onActiveActionChange={handlers.onActiveActionChange}
            onDragEnd={handlers.dragDrop.onDragEnd}
            onDragStart={handlers.dragDrop.onDragStart}
            onOpenActionChange={handlers.onOpenActionChange}
            openActionId={handlers.openActionId}
          />
        )}
        <HierarchyCell depth={1}>
          <span
            className="orf-hierarchy-anchor-slot"
            data-hierarchy-anchor={anchorId}
            data-hierarchy-branch-end-offset="0"
            data-hierarchy-branch-target={anchorId}
            data-hierarchy-parent={parentAnchorId}
          >
            {canToggleMetricCompletion && bounty ? (
              <MetricCompletionToggle
                checked={metricChecked}
                onChange={(checked) => handlers.onMetricCompletionChange(bounty.result.id, checked)}
                title={bounty.result.title}
                tone={metricTone}
              />
            ) : (
              <MetricSquareIcon checked={metricChecked} tone={metricTone} />
            )}
          </span>
          {isEditingTarget ? (
            <InlineTitleEditor
              ariaLabel="编辑指标标题"
              className="orf-result-title"
              onCancel={handlers.onCancelEdit}
              onDraftChange={temporary ? handlers.onTemporaryChildTitleChange : undefined}
              onSubmit={(title, context) => handlers.onSaveTitle(target, title, context)}
              value={temporary ? temporary.title : bounty!.result.title}
            />
          ) : (
            <EditableTitlePreview
              className={clsx("orf-result-title truncate", complete ? "orf-text-muted orf-is-complete" : temporary ? "orf-text-secondary" : "orf-text-primary")}
              editable={handlers.canEditTargetTitle(target)}
              selected={selected || isEditingTarget}
              title={title}
            />
          )}
          {bounty && <CommentCountBadge count={commentCountFor(handlers.commentCounts, "result", bounty.result.id)} onClick={() => handlers.onActionRowAction("comment", target)} />}
        </HierarchyCell>
        <EmptySlot />
        <EmptySlot />
        <StatusChip tone={bounty ? bounty.status : "open"}>{statusLabel}</StatusChip>
        <EmptySlot />
        <TimeValue icon={Clock3} value={bounty ? bounty.updatedAt || "未设置" : "未设置"} />
        <ProgressValue value={bounty ? bounty.progress : 0} />
        {bounty && (
          <Button type="button" variant="ghost" size="sm" aria-label={`查看指标详情：${title}`} onClick={openDetails}>
            详情
          </Button>
        )}
      </div>
    </div>
  );
}
