import type { CSSProperties } from "react";
import type { MetricIconTone } from "../../../components/OrfIconAssets";
import type { ObjectiveDeadlineEditState } from "../../../domain/orfDeadline";
import type {
  ObjectiveAlignmentRequest,
  ObjectiveAlignmentRequestKind,
  ObjectiveAlignmentRequestStatus,
  ObjectiveSettlementEvent,
  ObjectiveTrialReview,
  OrfProject,
  OrfUser,
  Task,
  TaskChecklistItem,
} from "../../../types/orf";
import { childCreationDraftId, type ChildCreationTemporaryRow } from "../model/childCreationSession";
import type { ObjectiveProjectGroup } from "../model/projectGroups";
import type { TitleSubmissionContext } from "../model/titleSubmission";
import type { BountyNode, ChallengeRowAction, ChallengeTarget, DragDropController, ObjectiveNode } from "../model/types";

export type RowHandlers = {
  activeActionId: string | null;
  alignmentRequests: ObjectiveAlignmentRequest[];
  collapsedActionIds: Set<string>;
  collapsedBountyIds: Set<string>;
  commentCounts: Map<string, number>;
  temporaryChildRow: ChildCreationTemporaryRow | null;
  dragDrop: DragDropController;
  editingTarget: ChallengeTarget | null;
  trialReviews: ObjectiveTrialReview[];
  canManageFlow: boolean;
  notify: (message: string) => void;
  canEditTargetTitle: (target: ChallengeTarget) => boolean;
  peerReviewActionLabel: (objectiveId: string) => string | null;
  settlementEventsForObjective: (objectiveId: string) => readonly ObjectiveSettlementEvent[];
  today: string;
  objectiveDeadlineEditState: (objective: ObjectiveNode["objective"]) => ObjectiveDeadlineEditState;
  canMutateMetrics: (objectiveId: string) => boolean;
  canToggleMetricCompletion: (objectiveId: string) => boolean;
  canMutateWorkItems: (objectiveId: string) => boolean;
  currentUser: OrfUser | null;
  draftObjectiveId?: string;
  canCreateObjective: boolean;
  canManageProjects: boolean;
  metricActionLabel: (objective: ObjectiveNode["objective"]) => string | null;
  canPublishObjective: (objective: ObjectiveNode["objective"]) => boolean;
  canRecruitObjective: (objective: ObjectiveNode["objective"]) => boolean;
  canReinforceObjective: (objective: ObjectiveNode["objective"]) => boolean;
  onActionDoneChange: (actionId: string, done: boolean) => void;
  onActionRowAction: (action: ChallengeRowAction, target: ChallengeTarget) => void;
  onActiveActionChange: (id: string | null) => void;
  onAddAction: (objectiveId: string) => void;
  onAddBounty: (objectiveId: string) => void;
  onAddObjective: (projectId: string | null) => void;
  onAddSubAction: (actionId: string, afterItemId?: string) => void;
  onApproveApplication: (objectiveId: string, applicationId: string) => Promise<boolean>;
  onCancelEdit: () => void;
  onTemporaryChildTitleChange: (title: string) => void;
  onDraftTitleChange: (title: string) => void;
  onEditTarget: (target: ChallengeTarget) => void;
  onFreezeObjective: (objectiveId: string) => Promise<boolean>;
  onMetricCompletionChange: (resultId: string, completed: boolean) => void;
  onRequestAlignment: (objectiveId: string, input: { kind: ObjectiveAlignmentRequestKind; note?: string | null }) => Promise<boolean>;
  onReviewAlignment: (
    objectiveId: string,
    requestId: string,
    input: {
      status: Extract<ObjectiveAlignmentRequestStatus, "completed" | "needsWork">;
      commanderFeedback?: string | null;
      confirmationDueAt?: string | null;
    },
  ) => Promise<boolean>;
  onOpenActionChange: (id: string | null) => void;
  onPublishObjective: (objectiveId: string) => Promise<boolean>;
  onRecruitObjective: (objectiveId: string) => void;
  onReinforceObjective: (objectiveId: string) => void;
  onRejectApplication: (objectiveId: string, applicationId: string) => Promise<boolean>;
  onCreateProject: (name: string) => Promise<OrfProject | null>;
  onDeleteProject: (projectId: string) => Promise<boolean>;
  onSaveObjectiveDeadline: (objectiveId: string, finalDueAt: string) => Promise<boolean>;
  onSaveObjectiveBasePoints: (objectiveId: string, objectiveBasePoints: number) => Promise<boolean>;
  onSetObjectiveProject: (objectiveId: string, projectId: string | null) => Promise<boolean>;
  onUnavailableObjectiveDeadline: (objective: ObjectiveNode["objective"]) => void;
  onSelectMetric: (target: Extract<ChallengeTarget, { type: "bounty" }>) => void;
  onUnavailableMetricEdit: (objectiveId: string) => void;
  onSaveTitle: (target: ChallengeTarget, title: string, context: TitleSubmissionContext) => boolean | void;
  onSubActionDoneChange: (actionId: string, itemId: string, done: boolean) => void;
  onToggleAction: (actionId: string) => void;
  onToggleBounty: (bountyId: string) => void;
  openActionId: string | null;
  selectedMetricId: string | null;
};

export type MetricTreeRowData =
  | { bounty: BountyNode; persistence: "persisted" }
  | { persistence: "temporary"; placeholderTitle: string; temporary: ChildCreationTemporaryRow };

export type ActionTreeRowData =
  | { action: Task; persistence: "persisted" }
  | { persistence: "temporary"; placeholderTitle: string; temporary: ChildCreationTemporaryRow };

export type SubActionTreeRowData =
  | { item: TaskChecklistItem; itemIndex: number; persistence: "persisted" }
  | { persistence: "temporary"; placeholderTitle: string; temporary: ChildCreationTemporaryRow };

export type ProjectAccentStyle = CSSProperties & {
  "--orf-project-accent": string;
  "--orf-project-accent-deep": string;
  "--orf-project-accent-soft": string;
};

const projectAccentPalette = {
  projects: [
    { accent: "47, 140, 195", deep: "38, 74, 112", soft: "219, 235, 244" },
    { accent: "185, 138, 56", deep: "96, 78, 52", soft: "238, 226, 204" },
    { accent: "69, 184, 191", deep: "43, 103, 118", soft: "218, 238, 235" },
    { accent: "168, 139, 221", deep: "82, 75, 132", soft: "231, 224, 242" },
  ],
  unassigned: { accent: "111, 126, 146", deep: "74, 86, 105", soft: "232, 237, 243" },
} as const;

export function projectSectionDomId(projectId: string) {
  return `orf-project-${encodeURIComponent(projectId)}`;
}

export function projectAccentStyle(project: ObjectiveProjectGroup, index: number): ProjectAccentStyle {
  const palette = project.isUnassigned
    ? projectAccentPalette.unassigned
    : projectAccentPalette.projects[index % projectAccentPalette.projects.length];

  return {
    "--orf-project-accent": palette.accent,
    "--orf-project-accent-deep": palette.deep,
    "--orf-project-accent-soft": palette.soft,
  } as ProjectAccentStyle;
}

export function isRowActionOpen(openActionId: string | null, actionId: string) {
  return openActionId === actionId || openActionId === `${actionId}:add` || openActionId === `${actionId}:project`;
}

export function objectiveProjectPickerActionId(objectiveId: string) {
  return `objective:${objectiveId}:project`;
}

export function objectivePanelHasOpenRowMenu(group: ObjectiveNode, openActionId: string | null): boolean {
  if (!openActionId) return false;
  if (isRowActionOpen(openActionId, `objective:${group.objective.id}`)) return true;
  if (isRowActionOpen(openActionId, `temporary-metric:${childCreationDraftId("metric", group.objective.id)}`)) return true;
  if (isRowActionOpen(openActionId, `temporary-action:${childCreationDraftId("action", group.objective.id)}`)) return true;

  if (group.bounties.some((bounty) => isRowActionOpen(openActionId, `bounty:${bounty.result.id}`))) {
    return true;
  }

  return group.actions.some((action) => {
    if (isRowActionOpen(openActionId, `action:${action.id}`)) return true;
    if (isRowActionOpen(openActionId, `temporary-subtask:${childCreationDraftId("subtask", action.id)}`)) return true;
    return action.checklist.some((item) => isRowActionOpen(openActionId, `subAction:${action.id}:${item.id}`));
  });
}

export function metricToneForBountyStatus(status: BountyNode["status"]): MetricIconTone {
  if (status === "settled") return "done";
  if (status === "review" || status === "accepted") return "review";
  if (status === "active") return "active";
  return "todo";
}

export function subActionRows(items: TaskChecklistItem[], temporarySubtask: ChildCreationTemporaryRow | null): SubActionTreeRowData[] {
  if (!temporarySubtask) {
    return items.map((item, itemIndex) => ({ item, itemIndex, persistence: "persisted" }));
  }

  const rows: SubActionTreeRowData[] = [];
  let inserted = false;
  items.forEach((item, itemIndex) => {
    rows.push({ item, itemIndex, persistence: "persisted" });
    if (temporarySubtask.afterItemId === item.id) {
      rows.push({ persistence: "temporary", placeholderTitle: "新增子行动项", temporary: temporarySubtask });
      inserted = true;
    }
  });
  if (!inserted) {
    rows.push({ persistence: "temporary", placeholderTitle: "新增子行动项", temporary: temporarySubtask });
  }
  return rows;
}

export function shouldIgnoreMetricSelection(target: EventTarget | null) {
  return target instanceof Element && Boolean(
    target.closest(
      [
        "[data-challenge-row-actions]",
        "[data-challenge-disclosure-action]",
        "[data-no-row-edit]",
        "[data-no-row-select]",
        "button",
        "a",
        "input",
        "textarea",
        "select",
        "[role='button']",
        "[role='menuitem']",
      ].join(","),
    ),
  );
}

export type AvatarStackPerson = {
  avatarUrl?: string | null;
  name: string;
  userId?: string | null;
};

export type AvatarStackProfile = {
  avatarUrl?: string | null;
  name: string;
  userId?: string | null;
};

export function avatarStackPeople(profiles: AvatarStackProfile[] | undefined, names: string[]): AvatarStackPerson[] {
  if (profiles && profiles.length > 0) {
    return profiles.map((profile) => ({
      avatarUrl: profile.avatarUrl ?? null,
      name: profile.name,
      userId: profile.userId ?? null,
    }));
  }

  return names.map((name) => ({ name }));
}
