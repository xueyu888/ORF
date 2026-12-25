import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { ObjectiveLifecycleStepper } from "../../components/ObjectiveLifecycleStepper";
import { actionButtonClassName } from "../../components/ui";
import { canShowFrontend } from "../../config/frontendVisibility";
import { hasPermission } from "../../config/permissions";
import { objectiveChallengerTargets } from "../../domain/orfObjectiveParticipants";
import { latestObjectiveTrialReview } from "../../domain/orfTrialReview";
import { getUserPreferences, saveUserPreferences } from "../../state/apiClient";
import { useOrf } from "../../state/OrfProvider";
import type { OrfProject, OrfState, Result } from "../../types/orf";
import { localDateString } from "../../utils/date";
import { ChallengeCommentModal, useObjectivePeerReviewActionLabels } from "./components/ChallengeReviewModals";
import { ChallengeToolbar } from "./components/ChallengeToolbar";
import { ChallengeTree } from "./components/ChallengeTree";
import { MetricInspectorPanel } from "./components/MetricInspectorPanel";
import { MobileChallengeFocusBar, MobileChallengeOverview } from "./components/MobileChallengeOverview";
import { TeamDashboard } from "./components/TeamDashboard";
import { useChallengeMobileViewport } from "./hooks/useChallengeMobileViewport";
import { useChallengePlanActions } from "./hooks/useChallengePlanActions";
import { useChallengeReadModelData } from "./hooks/useChallengeReadModelData";
import { commentCountsByTarget, commentTargetForChallengeTarget } from "./model/challengeComments";
import {
  defaultCollapsedObjectiveIdsForChallengeTree,
  mergeNewDefaultCollapsedObjectiveIds,
} from "./model/challengeDefaultCollapse";
import {
  challengePlanFilterPreferenceFromRecord,
  challengePlanFilterPreferenceKey,
  challengePlanFilterPreferenceToRecord,
  type ChallengePlanFilterPreference,
} from "./model/challengeFilterPreferences";
import {
  challengeCycleOptions,
  challengeMemberOptions,
  normalizeChallengeStatusFilterSelection,
  type ChallengeCycleFilter,
  type ChallengeMemberFilter,
  type ChallengeProjectFilter,
  type ChallengeStatusFilterSelection,
} from "./model/challengeFilters";
import { parseChallengeTargetHash, type ChallengeUrlTarget } from "./model/challengeLinks";
import { draftObjectiveId, type DraftReturnContext } from "./model/objectiveCreationSession";
import { workbenchActionForObjective } from "./model/orfFlowCapabilities";
import { unassignedObjectiveProjectName } from "./model/projectGroups";
import type { ChallengeCommentTarget, ChallengeScope, ChallengeTarget, ObjectiveNode } from "./model/types";

export function ChallengePlanPage() {
  const { createProject, currentUser, notify, readModelInvalidations, state } = useOrf();
  const canShowAllChallenges = canShowFrontend(currentUser, "challenge.scope.all");
  const canCreateObjective = hasPermission(currentUser, state.permissionRules, "objective.create");
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const hasObjectiveCreationEntry = searchParams.get("create") === "objective";
  const linkedCommentId = useMemo(() => searchParams.get("comment")?.trim() || null, [searchParams]);
  const linkedChallengeTarget = useMemo(() => parseChallengeTargetHash(location.hash), [location.hash]);
  const [scope, setScope] = useState<ChallengeScope>(canShowAllChallenges ? "all" : "mine");
  const [cycleFilter, setCycleFilter] = useState<ChallengeCycleFilter>("all");
  const [memberFilter, setMemberFilter] = useState<ChallengeMemberFilter>("all");
  const [projectFilter, setProjectFilter] = useState<ChallengeProjectFilter>("all");
  const [statusFilters, setStatusFilters] = useState<ChallengeStatusFilterSelection>([]);
  const [collapsedBountyIds, setCollapsedBountyIds] = useState<Set<string>>(() => new Set());
  const [collapsedActionIds, setCollapsedActionIds] = useState<Set<string>>(() => new Set());
  const [mobileFocusedObjectiveId, setMobileFocusedObjectiveId] = useState<string | null>(null);
  const [commentTarget, setCommentTarget] = useState<ChallengeCommentTarget | null>(null);
  const [selectedMetricId, setSelectedMetricId] = useState<string | null>(null);
  const [metricInspectorCollapsed, setMetricInspectorCollapsed] = useState(false);
  const [metricInspectorDirty, setMetricInspectorDirty] = useState(false);
  const [pendingSelectedMetricId, setPendingSelectedMetricId] = useState<string | null>(null);
  const [dismissedLinkedStepperKey, setDismissedLinkedStepperKey] = useState<string | null>(null);
  const appliedDefaultCollapsedObjectiveIdsRef = useRef<Set<string>>(new Set());
  const handledObjectiveCreationEntryRef = useRef(false);
  const appliedLinkedTargetRef = useRef<string | null>(null);
  const appliedLinkedCommentRef = useRef<string | null>(null);
  const filterPreferenceTouchedRef = useRef(false);
  const now = useMinuteNow();
  const today = localDateString(now);
  const mobileViewport = useChallengeMobileViewport();

  useEffect(() => {
    if (!canShowAllChallenges && scope === "all") {
      setScope("mine");
    }
  }, [canShowAllChallenges, scope]);

  const applyChallengePlanFilterPreference = useCallback(
    (preference: ChallengePlanFilterPreference) => {
      setScope(canShowAllChallenges ? preference.scope : "mine");
      setCycleFilter(preference.cycle);
      setMemberFilter(preference.member);
      setProjectFilter(preference.project);
      setStatusFilters(normalizeChallengeStatusFilterSelection(preference.status));
    },
    [canShowAllChallenges],
  );

  const persistChallengePlanFilterPreference = useCallback(
    (preference: ChallengePlanFilterPreference) => {
      if (!currentUser) return;
      void saveUserPreferences({
        filterPreferences: {
          [challengePlanFilterPreferenceKey]: challengePlanFilterPreferenceToRecord({
            ...preference,
            scope: canShowAllChallenges ? preference.scope : "mine",
            status: normalizeChallengeStatusFilterSelection(preference.status),
          }),
        },
      }).catch(() => undefined);
    },
    [canShowAllChallenges, currentUser?.id],
  );

  useEffect(() => {
    let cancelled = false;
    const currentUserId = currentUser?.id ?? null;
    if (!currentUserId) {
      return () => {
        cancelled = true;
      };
    }
    filterPreferenceTouchedRef.current = false;

    void getUserPreferences({ userId: currentUserId })
      .then((preferences) => {
        if (cancelled || filterPreferenceTouchedRef.current || linkedChallengeTarget || hasObjectiveCreationEntry) return;
        applyChallengePlanFilterPreference(
          challengePlanFilterPreferenceFromRecord(
            preferences.filterPreferences[challengePlanFilterPreferenceKey],
            { defaultScope: canShowAllChallenges ? "all" : "mine" },
          ),
        );
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [applyChallengePlanFilterPreference, canShowAllChallenges, currentUser?.id]);

  const showAll = canShowAllChallenges && scope === "all";
  const canFilterByMember = canShowAllChallenges && scope === "all";
  const effectiveMemberFilter = canFilterByMember ? memberFilter : "all";
  const baseChallengeState = useChallengeReadModelData({ readModelInvalidations, showAll, state });

  const enterObjectiveCreationFilters = useCallback(
    (projectId: string | null) => {
      // 创建入口接管筛选状态后，禁止仍在途的偏好读取覆盖“未归属目标”创建上下文。
      filterPreferenceTouchedRef.current = true;
      if (canShowAllChallenges) setScope("all");
      setCycleFilter("all");
      setMemberFilter("all");
      setProjectFilter(projectId ?? "unassigned");
      setStatusFilters(["unassigned"]);
    },
    [canShowAllChallenges],
  );

  const restoreDraftReturnContext = useCallback((returnContext: DraftReturnContext | null) => {
    if (!returnContext) return;
    setScope(returnContext.scope);
    setCycleFilter(returnContext.cycle);
    setMemberFilter(returnContext.member);
    setProjectFilter(returnContext.project);
    setStatusFilters(normalizeChallengeStatusFilterSelection(returnContext.status));
  }, []);

  const handleObjectiveCreatedScopeAll = useCallback(() => {
    if (canShowAllChallenges) setScope("all");
  }, [canShowAllChallenges]);

  const expandAction = useCallback((actionId: string) => {
    setCollapsedActionIds((items) => withoutItem(items, actionId));
  }, []);

  const toggleAction = useCallback((actionId: string) => {
    setCollapsedActionIds((items) => toggleSetItem(items, actionId));
  }, []);

  const toggleBounty = useCallback((bountyId: string) => {
    setCollapsedBountyIds((items) => toggleSetItem(items, bountyId));
  }, []);

  const selectMetric = (target: Extract<ChallengeTarget, { type: "bounty" }>) => {
    if (metricInspectorDirty && selectedMetricId && selectedMetricId !== target.id) {
      setPendingSelectedMetricId(target.id);
      setMetricInspectorCollapsed(false);
      return;
    }
    setSelectedMetricId(target.id);
    setPendingSelectedMetricId(null);
    setMetricInspectorCollapsed(false);
  };

  const actions = useChallengePlanActions({
    baseChallengeState,
    canCreateObjective,
    canShowAllChallenges,
    collapsedActionIds,
    collapsedBountyIds,
    effectiveMemberFilter,
    filters: {
      cycle: cycleFilter,
      member: memberFilter,
      project: projectFilter,
      scope,
      status: statusFilters,
    },
    now,
    onEnterObjectiveCreationFilters: enterObjectiveCreationFilters,
    onExpandAction: expandAction,
    onObjectiveCreatedScopeAll: handleObjectiveCreatedScopeAll,
    onOpenCommentTarget: setCommentTarget,
    onRestoreFilterContext: restoreDraftReturnContext,
    onSelectMetric: selectMetric,
    onToggleAction: toggleAction,
    onToggleBounty: toggleBounty,
  });

  const { challengeState, displaySourceGroups, displayedGroups, draftGroup, filteredGroups } = actions;

  const { peerReviewActionLabel, settlementEventsForObjective } = useObjectivePeerReviewActionLabels({
    currentUser,
    displaySourceGroups,
    objectiveSettlementEvents: challengeState.objectiveSettlementEvents,
    today,
  });

  const cycleOptions = useMemo(() => challengeCycleOptions(displaySourceGroups), [displaySourceGroups]);
  const memberOptions = useMemo(() => challengeMemberOptions(displaySourceGroups, challengeState.users), [challengeState.users, displaySourceGroups]);
  const projectOptions = useMemo(
    () => [
      { label: "全部项目", value: "all" as const, alwaysVisible: true },
      ...challengeState.projects.map((project) => ({ label: project.name, value: project.id })),
      { label: unassignedObjectiveProjectName, value: "unassigned" as const, alwaysVisible: true },
    ],
    [challengeState.projects],
  );
  const defaultCollapsedObjectiveIds = useMemo(
    () => defaultCollapsedObjectiveIdsForChallengeTree(displayedGroups),
    [displayedGroups],
  );
  const mobileFocusedGroup = useMemo(
    () => displayedGroups.find((group) => group.objective.id === mobileFocusedObjectiveId) ?? null,
    [displayedGroups, mobileFocusedObjectiveId],
  );
  const challengeTreeGroups = mobileViewport && mobileFocusedGroup ? [mobileFocusedGroup] : displayedGroups;
  const commentCounts = useMemo(() => commentCountsByTarget(challengeState.comments), [challengeState.comments]);
  const hasContentFilters = cycleFilter !== "all" || effectiveMemberFilter !== "all" || statusFilters.length > 0;
  const hasActiveFilters = hasContentFilters || projectFilter !== "all";
  const visibleProjects = useMemo(
    () => projectsForChallengeTree(challengeState.projects, displayedGroups, hasContentFilters, projectFilter),
    [challengeState.projects, displayedGroups, hasContentFilters, projectFilter],
  );
  const challengeTreeVisibleProjects = useMemo(() => {
    if (!mobileViewport || !mobileFocusedGroup) return visibleProjects;
    const projectId = mobileFocusedGroup.objective.projectId?.trim();
    return projectId ? challengeState.projects.filter((project) => project.id === projectId) : [];
  }, [challengeState.projects, mobileFocusedGroup, mobileViewport, visibleProjects]);
  const displayedMetricIds = useMemo(
    () => new Set(displayedGroups.flatMap((group) => group.bounties.map((bounty) => bounty.result.id))),
    [displayedGroups],
  );
  const emptyText = hasActiveFilters
    ? "没有符合筛选条件的挑战目标。"
    : showAll
      ? "当前还没有挑战内容。"
      : "当前没有与你的挑战目标相关的内容。";

  useEffect(() => {
    if (defaultCollapsedObjectiveIds.size === 0) return;
    setCollapsedBountyIds((currentCollapsedIds) => {
      const next = mergeNewDefaultCollapsedObjectiveIds({
        appliedDefaultCollapsedIds: appliedDefaultCollapsedObjectiveIdsRef.current,
        currentCollapsedIds,
        defaultCollapsedIds: defaultCollapsedObjectiveIds,
      });
      appliedDefaultCollapsedObjectiveIdsRef.current = next.appliedDefaultCollapsedIds;
      return next.collapsedIds;
    });
  }, [defaultCollapsedObjectiveIds]);

  useEffect(() => {
    if (!mobileViewport) {
      setMobileFocusedObjectiveId(null);
      setCollapsedActionIds(new Set());
      return;
    }
    if (mobileFocusedObjectiveId && !mobileFocusedGroup) {
      setMobileFocusedObjectiveId(null);
    }
  }, [mobileFocusedGroup, mobileFocusedObjectiveId, mobileViewport]);

  useEffect(() => {
    if (mobileViewport && draftGroup) setMobileFocusedObjectiveId(draftGroup.objective.id);
  }, [draftGroup, mobileViewport]);

  useEffect(() => {
    if (cycleFilter !== "all" && !cycleOptions.includes(cycleFilter)) {
      setCycleFilter("all");
    }
  }, [cycleFilter, cycleOptions]);

  useEffect(() => {
    if (memberFilter !== "all" && (!canFilterByMember || !memberOptions.some((option) => option.value === memberFilter))) {
      setMemberFilter("all");
    }
  }, [canFilterByMember, memberFilter, memberOptions]);

  useEffect(() => {
    if (projectFilter !== "all" && projectFilter !== "unassigned" && !challengeState.projects.some((project) => project.id === projectFilter)) {
      setProjectFilter("all");
    }
  }, [challengeState.projects, projectFilter]);

  useEffect(() => {
    if (!selectedMetricId || displayedMetricIds.has(selectedMetricId)) return;
    setSelectedMetricId(null);
    setMetricInspectorCollapsed(false);
    setMetricInspectorDirty(false);
    setPendingSelectedMetricId(null);
  }, [displayedMetricIds, selectedMetricId]);

  useEffect(() => {
    if (pendingSelectedMetricId && !displayedMetricIds.has(pendingSelectedMetricId)) {
      setPendingSelectedMetricId(null);
    }
  }, [displayedMetricIds, pendingSelectedMetricId]);

  useEffect(() => {
    if (!linkedChallengeTarget) {
      appliedLinkedTargetRef.current = null;
      return;
    }
    const linkedTargetKey = challengeAnchorIdForLinkedTarget(linkedChallengeTarget);
    if (appliedLinkedTargetRef.current === linkedTargetKey) return;

    const objectiveId = objectiveIdForLinkedChallengeTarget(linkedChallengeTarget, challengeState) ?? objectiveIdForLinkedChallengeTarget(linkedChallengeTarget, state);
    if (!objectiveId) return;
    const parentActionId = parentActionIdForLinkedSubAction(linkedChallengeTarget, challengeState) ?? parentActionIdForLinkedSubAction(linkedChallengeTarget, state);
    if (mobileViewport) {
      const sourceTasks = challengeState.tasks.length > 0 ? challengeState.tasks : state.tasks;
      const collapsedIds = new Set(
        sourceTasks
          .filter((task) => task.linkedObjectiveId === objectiveId && task.checklist.length > 0 && task.id !== parentActionId)
          .map((task) => task.id),
      );
      setCollapsedActionIds(collapsedIds);
      setMobileFocusedObjectiveId(objectiveId);
    }
    appliedLinkedTargetRef.current = linkedTargetKey;
    filterPreferenceTouchedRef.current = true;
    actions.clearObjectiveInteractionAnchor();

    if (canShowAllChallenges && scope !== "all") setScope("all");
    if (cycleFilter !== "all") setCycleFilter("all");
    if (memberFilter !== "all") setMemberFilter("all");
    if (statusFilters.length > 0) setStatusFilters([]);
    if (projectFilter !== "all") setProjectFilter("all");

    if (parentActionId) {
      setCollapsedActionIds((items) => (items.has(parentActionId) ? withoutItem(items, parentActionId) : items));
    }
  }, [actions.clearObjectiveInteractionAnchor, canShowAllChallenges, challengeState, cycleFilter, linkedChallengeTarget, memberFilter, mobileViewport, projectFilter, scope, state, statusFilters]);

  useEffect(() => {
    if (!linkedChallengeTarget) return undefined;
    const anchorId = challengeAnchorIdForLinkedTarget(linkedChallengeTarget);
    const rowActionId = rowActionIdForLinkedChallengeTarget(linkedChallengeTarget, challengeState);
    if (!rowActionId) return undefined;

    const frameId = window.requestAnimationFrame(() => {
      const element = challengeTargetElement(anchorId);
      if (!element) return;

      element.scrollIntoView({ behavior: "smooth", block: "center" });
      actions.setActiveActionId(rowActionId);
    });

    return () => window.cancelAnimationFrame(frameId);
  }, [actions.setActiveActionId, challengeState, displayedGroups, linkedChallengeTarget]);

  useEffect(() => {
    if (!linkedCommentId || !linkedChallengeTarget) {
      appliedLinkedCommentRef.current = null;
      return;
    }

    const linkedCommentKey = `${challengeAnchorIdForLinkedTarget(linkedChallengeTarget)}:${linkedCommentId}`;
    if (appliedLinkedCommentRef.current === linkedCommentKey) return;

    const target = challengeTargetForLinkedChallengeTarget(linkedChallengeTarget, challengeState) ?? challengeTargetForLinkedChallengeTarget(linkedChallengeTarget, state);
    if (!target) return;

    appliedLinkedCommentRef.current = linkedCommentKey;
    setCommentTarget(commentTargetForChallengeTarget(target));
  }, [challengeState, linkedChallengeTarget, linkedCommentId, state]);

  useEffect(() => {
    if (!hasObjectiveCreationEntry) {
      handledObjectiveCreationEntryRef.current = false;
      return;
    }
    if (handledObjectiveCreationEntryRef.current) return;
    handledObjectiveCreationEntryRef.current = true;

    const next = new URLSearchParams(searchParams);
    next.delete("create");
    setSearchParams(next, { replace: true });

    actions.beginObjectiveCreation();
  }, [actions.beginObjectiveCreation, hasObjectiveCreationEntry, searchParams, setSearchParams]);

  const metricTargetForResult = (result: Result): Extract<ChallengeTarget, { type: "bounty" }> => ({
    type: "bounty",
    id: result.id,
    title: result.title,
    objectiveId: result.objectiveId,
  });
  const selectedMetric = selectedMetricId ? challengeState.results.find((item) => item.id === selectedMetricId) ?? null : null;
  const pendingSelectedMetric = pendingSelectedMetricId ? challengeState.results.find((item) => item.id === pendingSelectedMetricId) ?? null : null;
  const selectedMetricObjective = selectedMetric ? challengeState.objectives.find((item) => item.id === selectedMetric.objectiveId) : undefined;
  const linkedTargetKey = linkedChallengeTarget ? challengeAnchorIdForLinkedTarget(linkedChallengeTarget) : null;
  const linkedFocusedObjective = useMemo(() => {
    if (!linkedChallengeTarget || !linkedTargetKey || dismissedLinkedStepperKey === linkedTargetKey) return null;
    const objectiveId = objectiveIdForLinkedChallengeTarget(linkedChallengeTarget, challengeState);
    if (!objectiveId || objectiveId === draftObjectiveId) return null;
    return displayedGroups.find((group) => group.objective.id === objectiveId)?.objective ?? null;
  }, [challengeState, dismissedLinkedStepperKey, displayedGroups, linkedChallengeTarget, linkedTargetKey]);

  const focusedLifecycleObjective =
    mobileViewport && mobileFocusedGroup && mobileFocusedGroup.objective.id !== draftObjectiveId
      ? mobileFocusedGroup.objective
      : selectedMetric && !metricInspectorCollapsed && selectedMetricObjective && selectedMetricObjective.id !== draftObjectiveId
        ? selectedMetricObjective
        : linkedFocusedObjective;

  const canDismissFocusedLifecycle = Boolean(
    focusedLifecycleObjective &&
      linkedTargetKey &&
      focusedLifecycleObjective.id === linkedFocusedObjective?.id &&
      !(mobileViewport && mobileFocusedGroup) &&
      !(selectedMetric && !metricInspectorCollapsed && selectedMetricObjective?.id === focusedLifecycleObjective.id),
  );

  const focusedChallengerCount = focusedLifecycleObjective
    ? objectiveChallengerTargets(focusedLifecycleObjective).length
    : null;
  const focusedTrialReview = focusedLifecycleObjective
    ? latestObjectiveTrialReview(focusedLifecycleObjective.id, challengeState.objectiveTrialReviews)
    : null;
  const rawFocusedWorkbenchAction = focusedLifecycleObjective
    ? workbenchActionForObjective({
        objective: focusedLifecycleObjective,
        currentUser,
        settlementEvents: settlementEventsForObjective(focusedLifecycleObjective.id),
        today,
        trialReviews: challengeState.objectiveTrialReviews,
      })
    : null;
  const focusedWorkbenchAction =
    rawFocusedWorkbenchAction?.kind === "submitPeerReview" &&
    (focusedChallengerCount ?? 0) <= 1
      ? null
      : rawFocusedWorkbenchAction;
  const focusedWorkbenchActionLabel =
    focusedWorkbenchAction?.kind === "submitPeerReview"
      ? peerReviewActionLabel(focusedLifecycleObjective?.id ?? "") ?? focusedWorkbenchAction.label
      : focusedWorkbenchAction?.label;

  const applyPendingMetricSelection = () => {
    if (!pendingSelectedMetricId) return;
    setSelectedMetricId(pendingSelectedMetricId);
    setPendingSelectedMetricId(null);
    setMetricInspectorDirty(false);
    setMetricInspectorCollapsed(false);
  };

  const closeMetricInspector = () => {
    if (metricInspectorDirty) {
      notify("请先保存或取消指标详情修改");
      return;
    }
    setMetricInspectorCollapsed(true);
    setPendingSelectedMetricId(null);
  };

  const updateScope = (next: ChallengeScope) => {
    filterPreferenceTouchedRef.current = true;
    actions.clearTransientSessionsOnFilterChange();
    setScope(next);
    persistChallengePlanFilterPreference({ cycle: cycleFilter, member: memberFilter, project: projectFilter, scope: next, status: statusFilters });
  };

  const updateCycleFilter = (next: ChallengeCycleFilter) => {
    filterPreferenceTouchedRef.current = true;
    actions.clearTransientSessionsOnFilterChange();
    setCycleFilter(next);
    persistChallengePlanFilterPreference({ cycle: next, member: memberFilter, project: projectFilter, scope, status: statusFilters });
  };

  const updateMemberFilter = (next: ChallengeMemberFilter) => {
    filterPreferenceTouchedRef.current = true;
    actions.clearTransientSessionsOnFilterChange();
    setMemberFilter(next);
    persistChallengePlanFilterPreference({ cycle: cycleFilter, member: next, project: projectFilter, scope, status: statusFilters });
  };

  const updateStatusFilters = (next: ChallengeStatusFilterSelection) => {
    filterPreferenceTouchedRef.current = true;
    actions.clearTransientSessionsOnFilterChange();
    const status = normalizeChallengeStatusFilterSelection(next);
    setStatusFilters(status);
    persistChallengePlanFilterPreference({ cycle: cycleFilter, member: memberFilter, project: projectFilter, scope, status });
  };

  const updateProjectFilter = (next: ChallengeProjectFilter) => {
    filterPreferenceTouchedRef.current = true;
    actions.clearTransientSessionsOnFilterChange();
    setProjectFilter(next);
    persistChallengePlanFilterPreference({ cycle: cycleFilter, member: memberFilter, project: next, scope, status: statusFilters });
  };

  const createProjectAndSelect = async (name: string) => {
    const project = await createProject({ name });
    if (!project) return null;
    filterPreferenceTouchedRef.current = true;
    actions.clearTransientSessionsOnFilterChange();
    setCycleFilter("all");
    setMemberFilter("all");
    setProjectFilter(project.id);
    setStatusFilters([]);
    persistChallengePlanFilterPreference({ cycle: "all", member: "all", project: project.id, scope, status: [] });
    return project;
  };

  const treeHandlers = actions.createTreeHandlers({
    commentCounts,
    peerReviewActionLabel,
    selectedMetricId,
    settlementEventsForObjective,
    today,
  });

  return (
    <div
      className="orf-challenge-workbench"
      data-mobile-objective-focus={mobileFocusedGroup ? "true" : undefined}
      onFocusCapture={(event) => actions.releaseObjectiveInteractionAnchorOutside(event.target)}
      onPointerDown={(event) => {
        actions.releaseObjectiveInteractionAnchorOutside(event.target);
        if (!actions.openActionId) return;
        if (event.target instanceof Element && event.target.closest("[data-challenge-row-actions], [data-challenge-disclosure-action]")) return;
        actions.setOpenActionId(null);
      }}
    >
      <div className="orf-challenge-workspace">
        <div className="orf-challenge-tree-pane">
          {showAll && (!mobileViewport || !mobileFocusedGroup) && <TeamDashboard groups={filteredGroups} />}
          <ChallengeToolbar
            canShowAll={canShowAllChallenges}
            canManageProjects={currentUser?.role === "admin"}
            cycle={cycleFilter}
            cycleOptions={cycleOptions}
            member={memberFilter}
            memberOptions={memberOptions}
            onCreateProject={createProjectAndSelect}
            onCycleChange={updateCycleFilter}
            onMemberChange={updateMemberFilter}
            onProjectChange={updateProjectFilter}
            onScopeChange={updateScope}
            onStatusChange={updateStatusFilters}
            project={projectFilter}
            projectOptions={projectOptions}
            showMemberFilter={canFilterByMember}
            scope={scope}
            status={statusFilters}
          />
          {mobileViewport && !mobileFocusedGroup ? (
            <MobileChallengeOverview
              groups={displayedGroups}
              onSelect={(objectiveId) => {
                const group = displayedGroups.find((item) => item.objective.id === objectiveId);
                setCollapsedActionIds(new Set(group?.actions.filter((action) => action.checklist.length > 0).map((action) => action.id) ?? []));
                setMobileFocusedObjectiveId(objectiveId);
                window.requestAnimationFrame(() => document.querySelector(".orf-main-content")?.scrollTo({ behavior: "smooth", top: 0 }));
              }}
              projects={challengeState.projects}
            />
          ) : (
            <>
              {mobileViewport && mobileFocusedGroup ? (
                <MobileChallengeFocusBar objectiveTitle={mobileFocusedGroup.objective.title} onBack={() => setMobileFocusedObjectiveId(null)} />
              ) : null}
              {focusedLifecycleObjective ? (
                <div className="orf-challenge-lifecycle-slot">
                  <ObjectiveLifecycleStepper
                    challengerCount={focusedChallengerCount}
                    contextLabel={mobileViewport && mobileFocusedGroup ? undefined : focusedLifecycleObjective.title}
                    density="compact"
                    objective={focusedLifecycleObjective}
                    onDismiss={
                      canDismissFocusedLifecycle && linkedTargetKey
                        ? () => setDismissedLinkedStepperKey(linkedTargetKey)
                        : undefined
                    }
                    primaryAction={
                      focusedWorkbenchAction ? (
                        <Link
                          className={actionButtonClassName({ size: "sm", variant: "primary" })}
                          to={focusedWorkbenchAction.to}
                        >
                          {focusedWorkbenchActionLabel}
                        </Link>
                      ) : null
                    }
                    trialReviewStatus={focusedTrialReview?.status ?? null}
                  />
                </div>
              ) : null}
              <ChallengeTree
                emptyText={emptyText}
                groups={challengeTreeGroups}
                handlers={treeHandlers}
                now={now}
                projects={challengeState.projects}
                scope={scope}
                visibleProjects={challengeTreeVisibleProjects}
              />
            </>
          )}
        </div>
        {selectedMetric && !metricInspectorCollapsed ? (
          <MetricInspectorPanel
            access={actions.metricEditAccessForObjectiveId(selectedMetric.objectiveId)}
            objectiveTitle={selectedMetricObjective?.title ?? "目标不可用"}
            onCancelPendingSelection={() => setPendingSelectedMetricId(null)}
            onClose={closeMetricInspector}
            onComment={() => setCommentTarget(commentTargetForChallengeTarget(metricTargetForResult(selectedMetric)))}
            onDirtyChange={setMetricInspectorDirty}
            onDiscardPendingSelection={applyPendingMetricSelection}
            onSaveDetails={(details) => actions.saveMetricDetails(metricTargetForResult(selectedMetric), details)}
            onSavePendingSelection={applyPendingMetricSelection}
            pendingSelectionTitle={pendingSelectedMetric?.title ?? null}
            result={selectedMetric}
          />
        ) : null}
      </div>

      <ChallengeCommentModal
        commentTarget={commentTarget}
        comments={challengeState.comments}
        focusedCommentId={linkedCommentId}
        onClose={() => setCommentTarget(null)}
      />
    </div>
  );
}

function challengeAnchorIdForLinkedTarget(target: ChallengeUrlTarget) {
  return `${target.type}:${target.id}`;
}

function challengeTargetElement(anchorId: string) {
  return (
    Array.from(document.querySelectorAll<HTMLElement>("[data-challenge-row-target]")).find((element) => element.dataset.challengeRowTarget === anchorId) ??
    null
  );
}

function objectiveIdForLinkedChallengeTarget(target: ChallengeUrlTarget, state: OrfState) {
  if (target.type === "objective") return state.objectives.some((objective) => objective.id === target.id) ? target.id : null;
  if (target.type === "bounty") return state.results.find((result) => result.id === target.id)?.objectiveId ?? null;
  if (target.type === "action") return state.tasks.find((task) => task.id === target.id)?.linkedObjectiveId ?? null;
  return state.tasks.find((task) => task.checklist.some((item) => item.id === target.id))?.linkedObjectiveId ?? null;
}

function challengeTargetForLinkedChallengeTarget(target: ChallengeUrlTarget, state: OrfState): ChallengeTarget | null {
  if (target.type === "objective") {
    const objective = state.objectives.find((item) => item.id === target.id);
    return objective ? { id: objective.id, title: objective.title, type: "objective" } : null;
  }

  if (target.type === "bounty") {
    const result = state.results.find((item) => item.id === target.id);
    return result ? { id: result.id, objectiveId: result.objectiveId, title: result.title, type: "bounty" } : null;
  }

  if (target.type === "action") {
    const task = state.tasks.find((item) => item.id === target.id);
    return task ? { hasSubActions: task.checklist.length > 0, id: task.id, objectiveId: task.linkedObjectiveId, title: task.title, type: "action" } : null;
  }

  for (const task of state.tasks) {
    const item = task.checklist.find((checklistItem) => checklistItem.id === target.id);
    if (item) {
      return { actionId: task.id, id: item.id, objectiveId: task.linkedObjectiveId, title: item.label, type: "subAction" };
    }
  }

  return null;
}

function parentActionIdForLinkedSubAction(target: ChallengeUrlTarget, state: OrfState) {
  if (target.type !== "subAction") return null;
  return state.tasks.find((task) => task.checklist.some((item) => item.id === target.id))?.id ?? null;
}

function rowActionIdForLinkedChallengeTarget(target: ChallengeUrlTarget, state: OrfState) {
  if (!objectiveIdForLinkedChallengeTarget(target, state)) return null;
  if (target.type !== "subAction") return challengeAnchorIdForLinkedTarget(target);

  const parentActionId = parentActionIdForLinkedSubAction(target, state);
  return parentActionId ? `subAction:${parentActionId}:${target.id}` : null;
}

function useMinuteNow() {
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  return now;
}

function toggleSetItem<T>(items: Set<T>, item: T) {
  const next = new Set(items);
  if (next.has(item)) next.delete(item);
  else next.add(item);
  return next;
}

function withoutItem<T>(items: Set<T>, item: T) {
  const next = new Set(items);
  next.delete(item);
  return next;
}

function projectsForChallengeTree(
  projects: readonly OrfProject[],
  groups: readonly ObjectiveNode[],
  hasContentFilters: boolean,
  projectFilter: ChallengeProjectFilter,
) {
  if (projectFilter === "unassigned") return [];

  const visibleProjectIds = new Set(
    groups
      .map((group) => group.objective.projectId?.trim())
      .filter((projectId): projectId is string => Boolean(projectId)),
  );

  if (projectFilter !== "all") {
    return projects.filter((project) => project.id === projectFilter && (!hasContentFilters || visibleProjectIds.has(project.id)));
  }

  if (!hasContentFilters) return [...projects];
  return projects.filter((project) => visibleProjectIds.has(project.id));
}
