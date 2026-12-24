import { clsx } from "clsx";
import { Clock3 } from "lucide-react";
import { HIERARCHY_TREE_METRICS, HierarchyCell } from "../../../components/OrfHierarchyTree";
import { CompletionCircleIcon } from "../../../components/OrfIconAssets";
import type { Task } from "../../../types/orf";
import { commentCountFor } from "../model/challengeComments";
import {
  actionDropTargetForEvent,
  dropTargetClass,
  handleRowDragLeave,
  handleRowDragOver,
  handleRowDrop,
  objectiveActionsDropTargetForEvent,
  subActionDropTargetForEvent,
} from "../model/challengeDragDrop";
import { actionVisualStatus, subActionVisualStatus } from "../model/challengeStatus";
import { childCreationTarget } from "../model/childCreationSession";
import type { ChallengeTarget } from "../model/types";
import { DisclosureAction, rowActionLeft } from "./ChallengeRowActions";
import { ChallengeRowContextMenu } from "./ChallengeRowContextMenu";
import { AvatarStack, CommentCountBadge, CompletionCheckbox, EditableTitlePreview, EmptySlot, StatusChip, TimeValue } from "./ChallengeTreeCells";
import { handleRowDoubleClick, InlineTitleEditor, isSameTarget } from "./InlineTitleEditor";
import {
  avatarStackPeople,
  isRowActionOpen,
  subActionRows,
  type ActionTreeRowData,
  type RowHandlers,
  type SubActionTreeRowData,
} from "./treeShared";

export function TaskTreeRow({
  row,
  handlers,
  parentAnchorId,
}: {
  row: ActionTreeRowData;
  handlers: RowHandlers;
  parentAnchorId: string;
}) {
  const temporary = row.persistence === "temporary" ? row.temporary : null;
  const placeholderTitle = row.persistence === "temporary" ? row.placeholderTitle : "";
  const action = row.persistence === "persisted" ? row.action : null;
  const temporarySubtask =
    action && handlers.temporaryChildRow?.kind === "subtask" && handlers.temporaryChildRow.taskId === action.id
      ? handlers.temporaryChildRow
      : null;
  const target: ChallengeTarget = temporary
    ? childCreationTarget(temporary)
    : {
        type: "action",
        id: action!.id,
        title: action!.title,
        objectiveId: action!.linkedObjectiveId,
        hasSubActions: action!.checklist.length > 0,
      };
  const open = action ? !handlers.collapsedActionIds.has(action.id) || Boolean(temporarySubtask) : false;
  const status = action ? actionVisualStatus(action) : "todo";
  const complete = status === "done";
  const anchorId = temporary ? `temporary-action:${temporary.id}` : `action:${action!.id}`;
  const actionId = anchorId;
  const rowActive = handlers.activeActionId === actionId || isRowActionOpen(handlers.openActionId, actionId);
  const dropClass = action
    ? dropTargetClass(handlers.dragDrop.dropTarget, [
        { type: "action", actionId: action.id },
        { type: "actionSubActions", actionId: action.id },
      ])
    : dropTargetClass(handlers.dragDrop.dropTarget, [{ type: "objectiveActions", objectiveId: temporary!.objectiveId }]);
  const disabled = temporary?.status === "submitting";
  const title = temporary ? temporary.title || placeholderTitle : action!.title;
  const statusLabel = temporary ? (temporary.status === "submitting" ? "保存中" : "草稿") : null;
  const definitionContributors = action ? avatarStackPeople(action.definitionContributorProfiles, []) : [];

  return (
    <div className="orf-task-row-frame">
      <div
        className={clsx(
          "orf-task-row orf-challenge-row orf-challenge-row-action orf-row-depth-1",
          rowActive && "orf-row-active",
          action && handlers.dragDrop.dragItem?.type === "action" && handlers.dragDrop.dragItem.id === action.id && "orf-row-dragging",
          dropClass,
        )}
        data-challenge-row-target={anchorId}
        onDoubleClick={(event) => {
          if (!disabled) handleRowDoubleClick(event, target, handlers.onEditTarget);
        }}
        onDragLeave={(event) => handleRowDragLeave(event, handlers.dragDrop)}
        onDragOver={(event) =>
          handleRowDragOver(
            event,
            handlers.dragDrop,
            action ? actionDropTargetForEvent(handlers.dragDrop.dragItem, action, event) : objectiveActionsDropTargetForEvent(handlers.dragDrop.dragItem, temporary!.objectiveId),
          )
        }
        onDrop={(event) =>
          handleRowDrop(
            event,
            handlers.dragDrop,
            action ? actionDropTargetForEvent(handlers.dragDrop.dragItem, action, event) : objectiveActionsDropTargetForEvent(handlers.dragDrop.dragItem, temporary!.objectiveId),
          )
        }
        onPointerEnter={() => handlers.onActiveActionChange(actionId)}
        onPointerLeave={() => {
          if (handlers.activeActionId === actionId) handlers.onActiveActionChange(null);
        }}
      >
        {!disabled && (
          <ChallengeRowContextMenu
            actionId={actionId}
            activeActionId={handlers.activeActionId}
            addLabel={action && handlers.canMutateWorkItems(action.linkedObjectiveId) ? "新增子行动项" : null}
            dragItem={action && handlers.canMutateWorkItems(action.linkedObjectiveId) ? { type: "action", id: action.id, objectiveId: action.linkedObjectiveId } : undefined}
            left={rowActionLeft.action}
            onAction={(rowAction) => handlers.onActionRowAction(rowAction, target)}
            onActiveActionChange={handlers.onActiveActionChange}
            onAdd={() => {
              if (action) handlers.onAddSubAction(action.id);
            }}
            onDragEnd={handlers.dragDrop.onDragEnd}
            onDragStart={handlers.dragDrop.onDragStart}
            onOpenActionChange={handlers.onOpenActionChange}
            openActionId={handlers.openActionId}
          />
        )}
        {action && action.checklist.length > 0 && (
          <DisclosureAction
            actionId={actionId}
            activeActionId={handlers.activeActionId}
            className="orf-row-disclosure-anchor"
            expanded={open}
            label={open ? "折叠行动项" : "展开行动项"}
            left={HIERARCHY_TREE_METRICS.disclosureLeftByDepth[1]}
            onActiveActionChange={handlers.onActiveActionChange}
            onOpenActionChange={handlers.onOpenActionChange}
            onToggle={() => handlers.onToggleAction(action.id)}
            openActionId={handlers.openActionId}
          />
        )}
        <HierarchyCell depth={1}>
          <span
            className="orf-hierarchy-anchor-slot"
            data-hierarchy-anchor={anchorId}
            data-hierarchy-branch-end-offset="4"
            data-hierarchy-branch-target={anchorId}
            data-hierarchy-parent={parentAnchorId}
          >
            {action ? <CompletionCheckbox checked={complete} onChange={(checked) => handlers.onActionDoneChange(action.id, checked)} /> : <CompletionCircleIcon checked={false} />}
          </span>
          {isSameTarget(handlers.editingTarget, target) ? (
            <InlineTitleEditor
              ariaLabel="编辑行动项标题"
              className="orf-task-title"
              onCancel={handlers.onCancelEdit}
              onDraftChange={temporary ? handlers.onTemporaryChildTitleChange : undefined}
              onSubmit={(title, context) => handlers.onSaveTitle(target, title, context)}
              value={temporary ? temporary.title : action!.title}
            />
          ) : (
            <EditableTitlePreview
              className={clsx("orf-task-title min-w-0 truncate", complete ? "orf-text-muted orf-is-complete" : status === "active" ? "orf-accent-text" : temporary ? "orf-text-secondary" : "orf-text-primary")}
              editable={handlers.canEditTargetTitle(target)}
              selected={isSameTarget(handlers.editingTarget, target)}
              title={title}
            />
          )}
          {action && <CommentCountBadge count={commentCountFor(handlers.commentCounts, "task", action.id)} onClick={() => handlers.onActionRowAction("comment", target)} />}
        </HierarchyCell>
        <EmptySlot />
        {definitionContributors.length > 0 ? <AvatarStack people={definitionContributors} /> : <EmptySlot />}
        {temporary ? <StatusChip tone="open">{statusLabel}</StatusChip> : <EmptySlot />}
        <EmptySlot />
        <TimeValue icon={Clock3} value={action?.updatedAt || "未设置"} />
        <EmptySlot />
      </div>

      {action && open &&
        subActionRows(action.checklist, temporarySubtask).map((subActionRow) => (
          <SubTaskTreeRow
            key={subActionRow.persistence === "persisted" ? subActionRow.item.id : subActionRow.temporary.id}
            action={action}
            handlers={handlers}
            parentAnchorId={anchorId}
            row={subActionRow}
          />
        ))}
    </div>
  );
}

function SubTaskTreeRow({
  action,
  handlers,
  parentAnchorId,
  row,
}: {
  action: Task;
  handlers: RowHandlers;
  parentAnchorId: string;
  row: SubActionTreeRowData;
}) {
  const temporary = row.persistence === "temporary" ? row.temporary : null;
  const item = row.persistence === "persisted" ? row.item : null;
  const itemIndex = row.persistence === "persisted" ? row.itemIndex : -1;
  const target: ChallengeTarget = temporary
    ? childCreationTarget(temporary)
    : {
        type: "subAction",
        id: item!.id,
        title: item!.label,
        actionId: action.id,
        objectiveId: action.linkedObjectiveId,
      };
  const status = item ? subActionVisualStatus(action, item, itemIndex) : "todo";
  const complete = status === "done";
  const actionId = temporary ? `temporary-subtask:${temporary.id}` : `subAction:${action.id}:${item!.id}`;
  const anchorId = temporary ? `temporary-subtask:${temporary.id}` : `subAction:${item!.id}`;
  const rowActive = handlers.activeActionId === actionId || isRowActionOpen(handlers.openActionId, actionId);
  const dropClass = item ? dropTargetClass(handlers.dragDrop.dropTarget, [{ type: "subAction", actionId: action.id, itemId: item.id }]) : "";
  const disabled = temporary?.status === "submitting";
  const title = temporary ? temporary.title || "新增子行动项" : item!.label;

  return (
    <div
      className={clsx(
        "orf-subtask-row orf-challenge-row orf-challenge-row-action orf-row-depth-2",
        rowActive && "orf-row-active",
        item && handlers.dragDrop.dragItem?.type === "subAction" && handlers.dragDrop.dragItem.id === item.id && "orf-row-dragging",
        dropClass,
      )}
      data-challenge-row-target={anchorId}
      onDoubleClick={(event) => {
        if (!disabled) handleRowDoubleClick(event, target, handlers.onEditTarget);
      }}
      onDragLeave={item ? (event) => handleRowDragLeave(event, handlers.dragDrop) : undefined}
      onDragOver={item ? (event) => handleRowDragOver(event, handlers.dragDrop, subActionDropTargetForEvent(handlers.dragDrop.dragItem, action, item, event)) : undefined}
      onDrop={item ? (event) => handleRowDrop(event, handlers.dragDrop, subActionDropTargetForEvent(handlers.dragDrop.dragItem, action, item, event)) : undefined}
      onPointerEnter={() => handlers.onActiveActionChange(actionId)}
      onPointerLeave={() => {
        if (handlers.activeActionId === actionId) handlers.onActiveActionChange(null);
      }}
    >
      {!disabled && (
        <ChallengeRowContextMenu
          actionId={actionId}
          activeActionId={handlers.activeActionId}
          dragItem={item && handlers.canMutateWorkItems(action.linkedObjectiveId) ? { type: "subAction", id: item.id, actionId: action.id } : undefined}
          left={rowActionLeft.subAction}
          onAction={(rowAction) => handlers.onActionRowAction(rowAction, target)}
          onActiveActionChange={handlers.onActiveActionChange}
          onDragEnd={handlers.dragDrop.onDragEnd}
          onDragStart={handlers.dragDrop.onDragStart}
          onOpenActionChange={handlers.onOpenActionChange}
          openActionId={handlers.openActionId}
        />
      )}
      <HierarchyCell depth={2}>
        <span
          className="orf-hierarchy-anchor-slot"
          data-hierarchy-anchor={anchorId}
          data-hierarchy-branch-end-offset="4"
          data-hierarchy-branch-target={anchorId}
          data-hierarchy-parent={parentAnchorId}
        >
          {item ? <CompletionCheckbox checked={complete} onChange={(checked) => handlers.onSubActionDoneChange(action.id, item.id, checked)} /> : <CompletionCircleIcon checked={false} />}
        </span>
        {isSameTarget(handlers.editingTarget, target) ? (
          <InlineTitleEditor
            ariaLabel="编辑子行动项标题"
            className="orf-subtask-title"
            onCancel={handlers.onCancelEdit}
            onDraftChange={temporary ? handlers.onTemporaryChildTitleChange : undefined}
            onSubmit={(title, context) => handlers.onSaveTitle(target, title, context)}
            value={temporary ? temporary.title : item!.label}
          />
        ) : (
          <EditableTitlePreview
            className={clsx("orf-subtask-title truncate", complete ? "orf-text-muted orf-is-complete" : status === "active" ? "orf-accent-text" : temporary ? "orf-text-secondary" : "orf-text-secondary")}
            editable={handlers.canEditTargetTitle(target)}
            selected={isSameTarget(handlers.editingTarget, target)}
            title={title}
          />
        )}
        {item && <CommentCountBadge count={commentCountFor(handlers.commentCounts, "subtask", item.id)} onClick={() => handlers.onActionRowAction("comment", target)} />}
      </HierarchyCell>
      <EmptySlot />
      <EmptySlot />
      {temporary ? <StatusChip tone="open">{temporary.status === "submitting" ? "保存中" : "草稿"}</StatusChip> : <EmptySlot />}
      <EmptySlot />
      <TimeValue icon={Clock3} value={item?.updatedAt || action.updatedAt || "未设置"} />
      <EmptySlot />
    </div>
  );
}
