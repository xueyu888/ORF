import { clsx } from "clsx";
import { CalendarDays, Clock3, FolderKanban } from "lucide-react";
import type { FormEvent } from "react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { DatePicker } from "../../../components/DatePicker";
import { HIERARCHY_TREE_METRICS, HierarchyRootCell, HierarchyTreeOverlay } from "../../../components/OrfHierarchyTree";
import { ObjectiveFlagIcon } from "../../../components/OrfIconAssets";
import { actionButtonClassName } from "../../../components/ui";
import { isOpenObjectiveAlignmentRequest } from "../../../domain/orfAlignment";
import { minimumObjectiveDeadlineValue, type ObjectiveDeadlineEditState } from "../../../domain/orfDeadline";
import {
  canReviewObjectiveChallengeApplications,
  isObjectiveReestimatingByFlow,
  objectiveFreezeReadinessAfterReestimate,
  shouldRenderObjectiveAsFrozen,
} from "../../../domain/orfLifecycle";
import { objectiveChallengerUserIds } from "../../../domain/orfObjectiveParticipants";
import {
  canEditObjectiveBasePointsByFlow,
  isValidObjectiveBasePoints,
  OBJECTIVE_BASE_POINTS_MAX,
  OBJECTIVE_BASE_POINTS_MIN,
  objectiveBasePointsLabel,
} from "../../../domain/orfSettlement";
import type { OrfProject } from "../../../types/orf";
import { commentCountFor } from "../model/challengeComments";
import { deadlineRemainingTime, formatDateTimeMinute, reestimateWindowRemainingTime, type RelativeTime } from "../model/challengeDates";
import { objectiveComplete, objectiveStatusLabel, objectiveStatusTone } from "../model/challengeStatus";
import { objectiveFreezeUnavailableMessage, workbenchActionForObjective } from "../model/orfFlowCapabilities";
import type { ChallengeScope, ChallengeTarget, ObjectiveNode } from "../model/types";
import {
  AlignmentActionButton,
  alignmentActionForObjective,
  ObjectiveFlowAction,
  ObjectiveReviewStrips,
} from "./ChallengeReviewModals";
import { DisclosureAction, rowActionLeft, type ChallengeRowMenuItem } from "./ChallengeRowActions";
import { ChallengeRowContextMenu, ObjectiveProjectMenu } from "./ChallengeRowContextMenu";
import { AvatarStack, CommentCountBadge, EditableTitlePreview, ProgressValue, StatusChip, TimeValue } from "./ChallengeTreeCells";
import { handleRowDoubleClick, InlineTitleEditor, isSameTarget } from "./InlineTitleEditor";
import { MetricTreeRow } from "./MetricTreeRow";
import { TaskTreeRow } from "./TaskTreeRow";
import {
  avatarStackPeople,
  isRowActionOpen,
  objectivePanelHasOpenRowMenu,
  objectiveProjectPickerActionId,
  type RowHandlers,
} from "./treeShared";

export function ObjectiveTreeRow({
  group,
  handlers,
  now,
  projects,
  scope,
}: {
  group: ObjectiveNode;
  handlers: RowHandlers;
  now: Date;
  projects: OrfProject[];
  scope: ChallengeScope;
}) {
  const target: ChallengeTarget = { type: "objective", id: group.objective.id, title: group.objective.title };
  const [objectiveElement, setObjectiveElement] = useState<HTMLElement | null>(null);
  const complete = objectiveComplete(group.objective);
  const actionId = `objective:${group.objective.id}`;
  const projectPickerActionId = objectiveProjectPickerActionId(group.objective.id);
  const anchorId = `objective:${group.objective.id}`;
  const rowActive = handlers.activeActionId === actionId || isRowActionOpen(handlers.openActionId, actionId);
  const hasOpenRowMenu = objectivePanelHasOpenRowMenu(group, handlers.openActionId);
  const projectPickerOpen = handlers.openActionId === projectPickerActionId;
  const isDraftObjective = group.objective.id === handlers.draftObjectiveId;
  const isEditingTarget = isSameTarget(handlers.editingTarget, target);
  const draftObjectiveIsSubmitting = isDraftObjective && !isEditingTarget;
  const isFrozen = shouldRenderObjectiveAsFrozen(group.objective);
  const activeTemporaryChild = handlers.temporaryChildRow?.objectiveId === group.objective.id ? handlers.temporaryChildRow : null;
  const metricAddLabel = isDraftObjective ? null : handlers.metricActionLabel(group.objective);
  const canCreateAction = !isDraftObjective && handlers.canMutateWorkItems(group.objective.id);
  const metricTemporaryRow = activeTemporaryChild?.kind === "metric" ? activeTemporaryChild : null;
  const actionTemporaryRow = activeTemporaryChild?.kind === "action" ? activeTemporaryChild : null;
  const hasObjectiveChildren =
    group.bounties.length > 0 ||
    group.actions.length > 0 ||
    Boolean(metricTemporaryRow || actionTemporaryRow);
  const objectiveContentCollapsed = hasObjectiveChildren && handlers.collapsedBountyIds.has(group.objective.id) && !activeTemporaryChild;
  const challengerUserIdSet = new Set(objectiveChallengerUserIds(group.objective));
  const assignedChallengers = avatarStackPeople(group.objective.assignedChallengerProfiles, group.objective.assignedChallengers)
    .filter((person) => !person.userId || !challengerUserIdSet.has(person.userId));
  const pendingApplications = group.objective.challengeApplications.filter((application) => application.status === "pending");
  const objectiveAlignmentRequests = (handlers.alignmentRequests ?? []).filter((request) => request.objectiveId === group.objective.id);
  const openAlignmentRequests = objectiveAlignmentRequests.filter(isOpenObjectiveAlignmentRequest);
  const objectiveResults = group.bounties.map((bounty) => bounty.result);
  const freezeReadiness = objectiveFreezeReadinessAfterReestimate(group.objective, objectiveResults);
  const freezeUnavailableMessage = objectiveFreezeUnavailableMessage(freezeReadiness);
  const statusChip = isDraftObjective ? (
    <StatusChip tone="open">{draftObjectiveIsSubmitting ? "保存中" : "草稿"}</StatusChip>
  ) : (
    <StatusChip tone={objectiveStatusTone(group.objective)}>{objectiveStatusLabel(group.objective)}</StatusChip>
  );
  const workbenchAction = workbenchActionForObjective({
    objective: group.objective,
    currentUser: handlers.currentUser,
    settlementEvents: handlers.settlementEventsForObjective(group.objective.id),
    today: handlers.today,
    trialReviews: handlers.trialReviews,
  });
  const workbenchActionLabel =
    workbenchAction?.kind === "submitPeerReview"
      ? handlers.peerReviewActionLabel(group.objective.id) ?? workbenchAction.label
      : workbenchAction?.label;
  const alignmentAction = isDraftObjective ? null : alignmentActionForObjective(group.objective, handlers.currentUser, objectiveAlignmentRequests);
  const frozenReestimateAction = alignmentAction?.kind === "frozenReestimate" ? alignmentAction : null;
  const headerAlignmentAction = alignmentAction?.kind === "frozenReestimate" ? null : alignmentAction;
  const showApplicationReview =
    handlers.canManageFlow &&
    canReviewObjectiveChallengeApplications(group.objective) &&
    pendingApplications.length > 0;
  const layoutKey = [
    ...group.bounties.map((bounty) => bounty.result.id),
    ...(metricTemporaryRow ? [metricTemporaryRow.id] : []),
    ...group.actions.map((action) => {
      const temporarySubtaskKey = activeTemporaryChild?.kind === "subtask" && activeTemporaryChild.taskId === action.id ? `,${activeTemporaryChild.id}` : "";
      return handlers.collapsedActionIds.has(action.id)
        ? `${action.id}:closed${temporarySubtaskKey}`
        : `${action.id}:${action.checklist.map((item) => item.id).join(",")}${temporarySubtaskKey}`;
    }),
    ...(actionTemporaryRow ? [actionTemporaryRow.id] : []),
  ].join(";");
  const objectiveAddActions =
    activeTemporaryChild || isDraftObjective
      ? []
      : [
          ...(metricAddLabel ? [{ label: metricAddLabel, onAdd: () => handlers.onAddBounty(group.objective.id) }] : []),
          ...(canCreateAction ? [{ label: "新增行动项", onAdd: () => handlers.onAddAction(group.objective.id) }] : []),
        ];
  const objectiveMenuItems: ChallengeRowMenuItem[] =
    !isDraftObjective && handlers.canManageProjects
      ? [
          {
            id: "move-objective-project",
            icon: FolderKanban,
            label: "移动到项目",
            onAction: () => projectPickerActionId,
          },
        ]
      : [];

  return (
    <section
      ref={setObjectiveElement}
      className={clsx("orf-objective-panel", isFrozen ? "orf-objective-panel-frozen" : "orf-objective-panel-editable", isDraftObjective && "orf-objective-panel-draft")}
      data-objective-panel-id={group.objective.id}
      data-has-open-row-menu={hasOpenRowMenu ? "true" : undefined}
    >
      <HierarchyTreeOverlay container={objectiveElement} layoutKey={layoutKey} />
      <div
        className={clsx("orf-objective-header orf-challenge-row orf-challenge-row-objective", rowActive && "orf-row-active")}
        data-challenge-row-target={anchorId}
        data-has-workbench-action={workbenchAction ? "true" : undefined}
        data-scope={scope}
        aria-busy={draftObjectiveIsSubmitting ? "true" : undefined}
        onDoubleClick={(event) => handleRowDoubleClick(event, target, handlers.onEditTarget)}
        onPointerEnter={() => handlers.onActiveActionChange(actionId)}
        onPointerLeave={() => {
          if (handlers.activeActionId === actionId) handlers.onActiveActionChange(null);
        }}
      >
        {hasObjectiveChildren && (
          <DisclosureAction
            actionId={actionId}
            activeActionId={handlers.activeActionId}
            className="orf-row-disclosure-anchor"
            expanded={!objectiveContentCollapsed}
            label={objectiveContentCollapsed ? "展开目标内容" : "折叠目标内容"}
            left={HIERARCHY_TREE_METRICS.disclosureLeftByDepth[1]}
            onActiveActionChange={handlers.onActiveActionChange}
            onOpenActionChange={handlers.onOpenActionChange}
            onToggle={() => handlers.onToggleBounty(group.objective.id)}
            openActionId={handlers.openActionId}
          />
        )}
        <ChallengeRowContextMenu
          actionId={actionId}
          activeActionId={handlers.activeActionId}
          addActions={objectiveAddActions}
          addForceMenu
          dragItem={!isDraftObjective && handlers.canManageProjects ? { type: "objective", id: group.objective.id, projectId: group.objective.projectId ?? null } : undefined}
          extraMenuItems={objectiveMenuItems}
          left={rowActionLeft.objective}
          onAction={(action) => handlers.onActionRowAction(action, target)}
          onActiveActionChange={handlers.onActiveActionChange}
          onDragEnd={handlers.dragDrop.onDragEnd}
          onDragStart={handlers.dragDrop.onDragStart}
          onOpenActionChange={handlers.onOpenActionChange}
          openActionId={handlers.openActionId}
        />
        <HierarchyRootCell anchor={<ObjectiveFlagIcon complete={complete} />} anchorId={anchorId}>
          {isEditingTarget ? (
            <InlineTitleEditor
              ariaLabel="编辑目标标题"
              className="orf-objective-title"
              onDraftChange={isDraftObjective ? handlers.onDraftTitleChange : undefined}
              onCancel={handlers.onCancelEdit}
              onSubmit={(title, context) => handlers.onSaveTitle(target, title, context)}
              value={group.objective.title}
            />
          ) : (
            <EditableTitlePreview
              className={clsx("orf-objective-title min-w-0 truncate", complete ? "orf-text-muted orf-is-complete" : "orf-text-primary")}
              editable={handlers.canEditTargetTitle(target)}
              selected={isEditingTarget}
              title={group.objective.title}
            />
          )}
          <CommentCountBadge count={commentCountFor(handlers.commentCounts, "objective", group.objective.id)} onClick={() => handlers.onActionRowAction("comment", target)} />
          <ObjectiveProjectMenu
            objectiveId={group.objective.id}
            onCreateProject={handlers.onCreateProject}
            onSetObjectiveProject={handlers.onSetObjectiveProject}
            open={projectPickerOpen}
            onOpenChange={(open) => {
              handlers.onActiveActionChange(actionId);
              handlers.onOpenActionChange(open ? projectPickerActionId : null);
            }}
            projectId={group.objective.projectId ?? null}
            projects={projects}
          />
          <ObjectiveBasePointsControl
            canManage={handlers.currentUser?.role === "admin"}
            draft={isDraftObjective}
            notify={handlers.notify}
            objective={group.objective}
            onSave={handlers.onSaveObjectiveBasePoints}
          />
        </HierarchyRootCell>
        <ObjectiveFlowAction disabled={isDraftObjective} freezeReadiness={freezeReadiness} group={group} handlers={handlers} />
        <AvatarStack people={avatarStackPeople(group.objective.challengerProfiles, group.challengers)} />
        {statusChip}
        <ObjectiveTimeSummary deadline={group.deadline} now={now} objective={group.objective} />
        <ObjectiveDeadlineCell
          editState={handlers.objectiveDeadlineEditState(group.objective)}
          objective={group.objective}
          onSave={handlers.onSaveObjectiveDeadline}
          onUnavailable={handlers.onUnavailableObjectiveDeadline}
        />
        <ProgressValue value={group.objective.progress} />
        {workbenchAction ? (
          <Link className={actionButtonClassName({ className: "orf-row-loot-action", size: "sm", variant: "primary" })} to={workbenchAction.to}>
            {workbenchActionLabel}
          </Link>
        ) : null}
        {headerAlignmentAction ? (
          <AlignmentActionButton
            action={headerAlignmentAction}
            objectiveId={group.objective.id}
            onRequestAlignment={handlers.onRequestAlignment}
          />
        ) : null}
      </div>

      <ObjectiveReviewStrips
        assignedChallengers={assignedChallengers}
        freezeReadiness={freezeReadiness}
        freezeUnavailableMessage={freezeUnavailableMessage}
        frozenReestimateAction={frozenReestimateAction}
        group={group}
        handlers={handlers}
        now={now}
        openAlignmentRequests={openAlignmentRequests}
        pendingApplications={pendingApplications}
        showApplicationReview={showApplicationReview}
      />

      {!objectiveContentCollapsed && (
        <div className="orf-objective-body">
          {group.bounties.map((bounty) => (
            <MetricTreeRow
              key={bounty.result.id}
              handlers={handlers}
              parentAnchorId={anchorId}
              row={{ bounty, persistence: "persisted" }}
              scope={scope}
            />
          ))}
          {metricTemporaryRow && (
            <MetricTreeRow
              handlers={handlers}
              parentAnchorId={anchorId}
              row={{ persistence: "temporary", placeholderTitle: metricAddLabel ?? "新增指标", temporary: metricTemporaryRow }}
              scope={scope}
            />
          )}
          {(group.actions.length > 0 || actionTemporaryRow) && (
            <div className="orf-objective-actions-list">
              {group.actions.map((action) => (
                <TaskTreeRow
                  key={action.id}
                  handlers={handlers}
                  parentAnchorId={anchorId}
                  row={{ action, persistence: "persisted" }}
                />
              ))}
              {actionTemporaryRow && (
                <TaskTreeRow
                  handlers={handlers}
                  parentAnchorId={anchorId}
                  row={{ persistence: "temporary", placeholderTitle: "新增行动项", temporary: actionTemporaryRow }}
                />
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function ObjectiveBasePointsControl({
  canManage,
  draft,
  notify,
  objective,
  onSave,
}: {
  canManage: boolean;
  draft: boolean;
  notify: (message: string) => void;
  objective: ObjectiveNode["objective"];
  onSave: (objectiveId: string, objectiveBasePoints: number) => Promise<boolean>;
}) {
  const persistedValue = objective.objectiveBasePoints > 0 ? String(objective.objectiveBasePoints) : "";
  const [value, setValue] = useState(persistedValue);
  const [editing, setEditing] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const lifecycleEditable = canEditObjectiveBasePointsByFlow(objective);
  const canEdit = canManage && !draft && lifecycleEditable;
  const label = objectiveBasePointsLabel(objective);

  useEffect(() => {
    setValue(persistedValue);
    setEditing(false);
    setIsSaving(false);
  }, [objective.id, persistedValue]);

  const unavailableMessage = objectiveBasePointsUnavailableMessage({ canManage, draft, lifecycleEditable });

  const startEditing = () => {
    if (!canEdit) {
      notify(unavailableMessage);
      return;
    }
    setValue(persistedValue);
    setEditing(true);
  };

  const cancelEditing = () => {
    setValue(persistedValue);
    setEditing(false);
  };

  const saveValue = async () => {
    if (!canEdit || isSaving) return;

    const trimmedValue = value.trim();
    if (!trimmedValue) {
      cancelEditing();
      return;
    }

    const nextValue = Number(trimmedValue);
    if (!isValidObjectiveBasePoints(nextValue)) {
      notify("目标分数必须为正数，最多两位小数");
      cancelEditing();
      return;
    }
    if (nextValue === objective.objectiveBasePoints) {
      setEditing(false);
      return;
    }

    setIsSaving(true);
    try {
      const saved = await onSave(objective.id, nextValue);
      if (!saved) setValue(persistedValue);
      setEditing(false);
    } finally {
      setIsSaving(false);
    }
  };

  if (canEdit && editing) {
    return (
      <form
        className="orf-objective-base-points-editor"
        data-challenge-row-actions="true"
        data-no-row-edit="true"
        onSubmit={(event: FormEvent<HTMLFormElement>) => {
          event.preventDefault();
          void saveValue();
        }}
        onPointerDown={(event) => event.stopPropagation()}
      >
        <input
          aria-label={`目标分数，当前 ${label}`}
          autoFocus
          className="orf-objective-base-points-input"
          disabled={isSaving}
          inputMode="decimal"
          min={OBJECTIVE_BASE_POINTS_MIN}
          max={OBJECTIVE_BASE_POINTS_MAX}
          step={0.01}
          onBlur={() => void saveValue()}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              cancelEditing();
            }
          }}
          placeholder="待定"
          title="目标分数"
          type="number"
          value={value}
        />
        <span className="orf-objective-base-points-unit">分</span>
      </form>
    );
  }

  return (
    <button
      aria-label={`目标分数 ${label}`}
      className={clsx("orf-objective-base-points-chip", canEdit && "orf-objective-base-points-chip-editable")}
      data-no-row-edit="true"
      onClick={startEditing}
      onDoubleClick={(event) => event.stopPropagation()}
      title={canEdit ? "点击编辑目标分数" : unavailableMessage}
      type="button"
    >
      {label}
    </button>
  );
}

function objectiveBasePointsUnavailableMessage({
  canManage,
  draft,
  lifecycleEditable,
}: {
  canManage: boolean;
  draft: boolean;
  lifecycleEditable: boolean;
}) {
  if (draft) return "请先完成目标标题，再设置目标分数";
  if (!canManage) return "只有指挥官可以修改目标分数";
  if (!lifecycleEditable) return "目标完成结算后，目标分数已锁定";
  return "当前不能修改目标分数";
}

function ObjectiveDeadlineCell({
  editState,
  objective,
  onSave,
  onUnavailable,
}: {
  editState: ObjectiveDeadlineEditState;
  objective: ObjectiveNode["objective"];
  onSave: (objectiveId: string, finalDueAt: string) => Promise<boolean>;
  onUnavailable: (objective: ObjectiveNode["objective"]) => void;
}) {
  const [value, setValue] = useState(objective.finalDueAt);
  const [isSaving, setIsSaving] = useState(false);
  const minimumValue = minimumObjectiveDeadlineValue(objective);
  const canEdit = editState.status === "editable";

  useEffect(() => {
    setValue(objective.finalDueAt);
  }, [objective.finalDueAt]);

  const saveSelectedDate = async (nextValue: string) => {
    if (!nextValue || isSaving) return;
    setValue(nextValue);
    if (nextValue === objective.finalDueAt) return;

    setIsSaving(true);
    try {
      const saved = await onSave(objective.id, nextValue);
      if (!saved) setValue(objective.finalDueAt);
    } finally {
      setIsSaving(false);
    }
  };

  if (canEdit) {
    return (
      <DatePicker
        ariaLabel={`修改目标截止日期，当前 ${value || "未设置"}`}
        disabled={isSaving}
        min={minimumValue}
        onChange={(nextValue) => void saveSelectedDate(nextValue)}
        stopPropagation
        title={objectiveDeadlineTitle(editState)}
        triggerClassName="orf-objective-deadline-display orf-objective-deadline-display-editable"
        value={value}
      >
        <DateStack primary={value || "未设置"} />
      </DatePicker>
    );
  }

  return (
    <button
      className={clsx("orf-objective-deadline-display", canEdit ? "orf-objective-deadline-display-editable" : "orf-objective-deadline-display-blocked")}
      data-no-row-edit="true"
      onClick={() => {
        onUnavailable(objective);
      }}
      onDoubleClick={(event) => event.stopPropagation()}
      title={objectiveDeadlineTitle(editState)}
      type="button"
    >
      <DateStack primary={objective.finalDueAt || "未设置"} />
    </button>
  );
}

function objectiveDeadlineTitle(editState: ObjectiveDeadlineEditState) {
  if (editState.status === "editable") {
    return editState.mode === "extendFrozen" ? "点击延后冻结目标截止日期" : "点击修改目标截止日期";
  }

  if (editState.reason === "noPermission") {
    return "只有指挥官可以修改截止日期";
  }

  if (editState.reason === "lifecycleLocked") {
    return "当前状态不允许修改截止日期";
  }

  return "目标不可用，不能修改截止日期";
}

function DateStack({ primary, secondary }: { primary: string; secondary?: string }) {
  return (
    <div className="orf-date-stack">
      <TimeValue icon={CalendarDays} value={primary} />
      {secondary && <TimeValue icon={Clock3} subtle value={secondary} />}
    </div>
  );
}

function ObjectiveTimeSummary({ deadline, now, objective }: { deadline: string; now: Date; objective: ObjectiveNode["objective"] }) {
  const finalRemaining = deadlineRemainingTime(deadline, now);
  const finalRemainingValue = finalRemaining?.value ?? (deadline || "未设置");
  const reestimateRemaining = isObjectiveReestimatingByFlow(objective) ? reestimateWindowRemainingTime(objective.confirmationDueAt, now) : null;
  const startTitle = `开始时间：${objective.acceptedAt ? formatDateTimeMinute(objective.acceptedAt) : "未开始"}`;
  const frozenTitle = `冻结时间：${objective.confirmedAt ? formatDateTimeMinute(objective.confirmedAt) : "未冻结"}`;

  if (!reestimateRemaining) {
    const title = [startTitle, frozenTitle, `最终剩余：${finalRemainingValue}`, `最终截止：${deadline || "未设置"}`].join("\n");
    return <TimeValue icon={Clock3} title={title} value={finalRemainingValue} />;
  }

  const title = [
    startTitle,
    frozenTitle,
    `重估截止：${formatDateTimeMinute(objective.confirmationDueAt)}`,
    `重估窗口：${reestimateRemaining.value}`,
    `最终剩余：${finalRemainingValue}`,
    `最终截止：${deadline || "未设置"}`,
  ].join("\n");
  const finalShortValue = finalRemaining ? compactTimeSummaryLabel("最终", finalRemaining) : "最终 未设置";

  return (
    <span
      aria-label={title.replace(/\n/g, "；")}
      className={clsx("orf-objective-time-summary", reestimateRemaining.overdue && "orf-objective-time-summary-overdue")}
      tabIndex={0}
      title={title}
    >
      <span className="orf-objective-time-icon" aria-hidden="true">
        <Clock3 />
      </span>
      <span className="orf-objective-time-lines">
        <span className="orf-objective-time-line orf-objective-time-primary">{compactTimeSummaryLabel("重估", reestimateRemaining)}</span>
        <span className="orf-objective-time-line orf-objective-time-secondary">{finalShortValue}</span>
      </span>
    </span>
  );
}

function compactTimeSummaryLabel(label: string, time: RelativeTime) {
  return time.overdue ? `${label}超 ${time.compactDuration}` : `${label} ${time.compactDuration}`;
}
