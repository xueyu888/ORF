import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, RefreshCw, SlidersHorizontal } from "lucide-react";
import { useLocation, useNavigate } from "react-router-dom";
import { canShowFrontend } from "../config/frontendVisibility";
import { canApplyForObjectiveChallenge } from "../domain/orfLifecycle";
import { latestObjectiveTrialReview } from "../domain/orfTrialReview";
import { BountyButton, BountyEmptyState } from "../features/bounty-hall/BountyHallSkin";
import { BountyHallTabs } from "../features/bounty-hall/components/BountyHallTabs";
import { BountyObjectiveList } from "../features/bounty-hall/components/BountyObjectiveList";
import { BountyOverview } from "../features/bounty-hall/components/BountyOverview";
import { BountyPeekDrawer } from "../features/bounty-hall/components/BountyPeekDrawer";
import { BountyToolbar } from "../features/bounty-hall/components/BountyToolbar";
import { ChallengeConfirmModal } from "../features/bounty-hall/components/ChallengeConfirmModal";
import { useMinuteNow } from "../features/bounty-hall/hooks/useMinuteNow";
import {
  bountyHallFilterPreferenceKey,
  defaultBountyHallSortKey,
} from "../features/bounty-hall/model/bountyHallFilterPreferences";
import {
  bountyTargetElement,
  buildHallItems,
  compareByUrgency,
  compareHallItems,
  searchableBountyText,
} from "../features/bounty-hall/model/bountyHallItems";
import { bountyCycleLabel } from "../features/bounty-hall/model/bountyHallSummary";
import type { BountyItem, ChallengeConfirmTarget, SortKey } from "../features/bounty-hall/model/bountyHallTypes";
import {
  bountyHallViewPreferenceFromRecord,
  bountyHallViewPreferenceToRecord,
  bountyPrimaryViews,
  bountyStatusSubFilterForItem,
  bountyStatusSubFilterLabel,
  bountyStatusSubFiltersForView,
  buildBountyPrimaryViewBuckets,
  defaultBountyPrimaryView,
  filterBountyItemsByStatusSubFilter,
  preferredPrimaryViewForBountyItem,
  type BountyHallViewPreference,
  type BountyPrimaryView,
  type BountyStatusSubFilter,
} from "../features/bounty-hall/model/bountyHallViews";
import { challengePathForTarget, parseChallengeTargetHash } from "../features/challenge/model/challengeLinks";
import { readModelInvalidationKey } from "../features/realtime/readModelInvalidations";
import { getUserPreferences, saveUserPreferences } from "../state/apiClient";
import { useAuthSession, useOrfDomainData, useRealtimeInvalidations } from "../state/contexts";
import { bountyHallQuery } from "../state/readModelQueries";
import { useReadModelQuery } from "../state/useReadModelQuery";
import "../features/bounty-hall/bounty-hall-skin.css";
import "../styles/pages/bounty.css";

export function BountyHallPage() {
  const { currentUser } = useAuthSession();
  const { readModelInvalidations } = useRealtimeInvalidations();
  const {
    acceptBountyChallenge,
    applyForBounty,
    state,
    taskManagementLoaded,
    taskManagementStatus,
  } = useOrfDomainData();
  const settlementFactsReady =
    taskManagementLoaded && taskManagementStatus === "ready";
  const location = useLocation();
  const navigate = useNavigate();
  const filterPreferenceTouchedRef = useRef(false);
  const bountyInvalidationKey = useMemo(
    () => readModelInvalidationKey(readModelInvalidations, "bountyHall"),
    [readModelInvalidations],
  );
  const {
    data: bountyData,
    error: bountyError,
    loading: loadingBounties,
    refreshing: refreshingBounties,
    refresh: refreshBountyData,
  } = useReadModelQuery(bountyHallQuery, {
    failureMessage: "悬赏大厅加载失败",
    invalidationKey: bountyInvalidationKey,
  });
  const [query, setQuery] = useState("");
  const [sortKey, setSortKey] = useState<SortKey>(defaultBountyHallSortKey);
  const [activeView, setActiveView] = useState<BountyPrimaryView>(defaultBountyPrimaryView);
  const [statusFilter, setStatusFilter] = useState<BountyStatusSubFilter | null>(null);
  const [peekObjectiveId, setPeekObjectiveId] = useState<string | null>(null);
  const [confirmTarget, setConfirmTarget] = useState<ChallengeConfirmTarget | null>(null);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const [processingBountyId, setProcessingBountyId] = useState<string | null>(null);
  const now = useMinuteNow();
  const currentUserId = currentUser?.id ?? "";
  const challengeActionsBlocked = currentUser?.role !== "member";
  const canOpenChallengeTarget = canShowFrontend(currentUser, "challenge.scope.all");
  const linkedBountyObjectiveId = useMemo(() => {
    const target = parseChallengeTargetHash(location.hash);
    return target?.type === "objective" ? target.id : null;
  }, [location.hash]);

  const applyBountyHallFilterPreference = useCallback((preference: BountyHallViewPreference) => {
    setActiveView(preference.view);
    setStatusFilter(preference.statusFilter);
    setSortKey(preference.sortKey);
  }, []);

  const persistBountyHallFilterPreference = useCallback((preference: BountyHallViewPreference) => {
    if (!currentUserId) return;
    void saveUserPreferences({
      filterPreferences: {
        [bountyHallFilterPreferenceKey]: bountyHallViewPreferenceToRecord(preference),
      },
    }).catch(() => undefined);
  }, [currentUserId]);

  useEffect(() => {
    let cancelled = false;
    if (!currentUserId) return () => {
      cancelled = true;
    };
    filterPreferenceTouchedRef.current = false;

    void getUserPreferences({ userId: currentUserId })
      .then((preferences) => {
        if (cancelled || filterPreferenceTouchedRef.current || linkedBountyObjectiveId) return;
        applyBountyHallFilterPreference(
          bountyHallViewPreferenceFromRecord(preferences.filterPreferences[bountyHallFilterPreferenceKey]),
        );
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [applyBountyHallFilterPreference, currentUserId, linkedBountyObjectiveId]);

  const recruitmentItems = useMemo(
    () => [...(bountyData?.recruitmentItems ?? [])].sort(compareByUrgency),
    [bountyData],
  );

  const publicBounties = bountyData?.publicItems ?? [];
  const availableBounties = bountyData?.availableItems ?? [];
  const objectiveOptions = bountyData?.objectiveOptions ?? [];
  const hallItems = useMemo(
    () => buildHallItems({ availableBounties, publicBounties, recruitmentItems }),
    [availableBounties, publicBounties, recruitmentItems],
  );
  const pageObjectives = useMemo(() => {
    const objectives = hallItems.map((item) => item.objective);
    return objectives.length > 0 ? objectives : objectiveOptions;
  }, [hallItems, objectiveOptions]);
  const primaryViewBuckets = useMemo(
    () => buildBountyPrimaryViewBuckets(hallItems, currentUserId),
    [currentUserId, hallItems],
  );
  const activeViewItems = primaryViewBuckets[activeView];
  const statusOptions = useMemo(
    () => bountyStatusSubFiltersForView(activeView, activeViewItems),
    [activeView, activeViewItems],
  );
  const openCount = useMemo(
    () => hallItems.filter((item) => bountyStatusSubFilterForItem(item) === "open").length,
    [hallItems],
  );
  const activeViewLabel = statusFilter
    ? bountyStatusSubFilterLabel(statusFilter)
    : bountyPrimaryViews.find((view) => view.key === activeView)?.label ?? "全部";

  const filteredHallItems = useMemo(() => {
    const statusScoped = filterBountyItemsByStatusSubFilter(activeViewItems, statusFilter);
    const normalizedQuery = query.trim().toLowerCase();
    const filtered = statusScoped.filter((item) => {
      const queryMatch = !normalizedQuery || searchableBountyText(item).includes(normalizedQuery);
      return queryMatch;
    });

    return [...filtered].sort((left, right) => compareHallItems(left, right, sortKey));
  }, [activeViewItems, query, sortKey, statusFilter]);

  const peekItem = useMemo(
    () => (peekObjectiveId ? hallItems.find((item) => item.objective.id === peekObjectiveId) ?? null : null),
    [hallItems, peekObjectiveId],
  );
  const peekSettlementEvents = useMemo(
    () =>
      peekItem && settlementFactsReady
        ? state.objectiveSettlementEvents.filter(
            (event) => event.objectiveId === peekItem.objective.id,
          )
        : [],
    [peekItem, settlementFactsReady, state.objectiveSettlementEvents],
  );
  const peekHasLatestLoot = useMemo(
    () =>
      peekItem && settlementFactsReady
        ? state.objectiveLoot.some(
            (loot) => loot.objectiveId === peekItem.objective.id,
          )
        : false,
    [peekItem, settlementFactsReady, state.objectiveLoot],
  );
  const peekLatestTrialReview = useMemo(
    () =>
      peekItem && settlementFactsReady
        ? latestObjectiveTrialReview(
            peekItem.objective.id,
            state.objectiveTrialReviews,
          )
        : null,
    [peekItem, settlementFactsReady, state.objectiveTrialReviews],
  );

  useEffect(() => {
    if (peekObjectiveId && !peekItem) {
      setPeekObjectiveId(null);
    }
  }, [peekItem, peekObjectiveId]);

  const hasFilters = Boolean(query.trim() || statusFilter !== null);
  const hasInitialLoadError = Boolean(bountyError) && bountyData === undefined;
  const hasRefreshError = Boolean(bountyError) && bountyData !== undefined;
  const bountyErrorDescription =
    bountyError && bountyError !== "悬赏大厅加载失败"
      ? bountyError
      : "读取悬赏大厅数据时发生错误，请稍后重试。";

  const updateQuery = (next: string) => {
    filterPreferenceTouchedRef.current = true;
    setQuery(next);
  };

  const updateSortKey = (next: SortKey) => {
    filterPreferenceTouchedRef.current = true;
    setSortKey(next);
    persistBountyHallFilterPreference({ sortKey: next, statusFilter, view: activeView });
  };

  const updateActiveView = (next: BountyPrimaryView) => {
    filterPreferenceTouchedRef.current = true;
    setActiveView(next);
    setStatusFilter(null);
    persistBountyHallFilterPreference({ sortKey, statusFilter: null, view: next });
  };

  const updateStatusFilter = (next: BountyStatusSubFilter | null) => {
    filterPreferenceTouchedRef.current = true;
    setStatusFilter(next);
    persistBountyHallFilterPreference({ sortKey, statusFilter: next, view: activeView });
  };

  useEffect(() => {
    if (!linkedBountyObjectiveId) return;
    setQuery("");
    setStatusFilter(null);
  }, [linkedBountyObjectiveId]);

  useEffect(() => {
    if (!linkedBountyObjectiveId) return;
    const linkedItem = hallItems.find((item) => item.objective.id === linkedBountyObjectiveId);
    if (linkedItem) {
      setActiveView(preferredPrimaryViewForBountyItem(linkedItem, currentUserId));
      setStatusFilter(null);
    }
  }, [currentUserId, hallItems, linkedBountyObjectiveId]);

  useEffect(() => {
    if (!linkedBountyObjectiveId) return undefined;

    const frameId = window.requestAnimationFrame(() => {
      const element = bountyTargetElement(linkedBountyObjectiveId);
      if (!element) return;

      element.scrollIntoView({ behavior: "smooth", block: "center" });
      element.focus({ preventScroll: true });
    });

    return () => window.cancelAnimationFrame(frameId);
  }, [filteredHallItems, linkedBountyObjectiveId]);

  const clearFilters = () => {
    filterPreferenceTouchedRef.current = true;
    setQuery("");
    setStatusFilter(null);
    setMobileFiltersOpen(false);
    persistBountyHallFilterPreference({ sortKey, statusFilter: null, view: activeView });
  };

  const applyChallenge = async (item: BountyItem, reason: string) => {
    if (item.isRecruitment) {
      await refreshBountyData();
      setConfirmTarget(null);
      return;
    }
    if (!canApplyForObjectiveChallenge(item.objective)) {
      await refreshBountyData();
      setConfirmTarget(null);
      return;
    }

    setProcessingBountyId(item.objective.id);
    const ok = await applyForBounty(item.objective.id, reason);
    setProcessingBountyId(null);
    if (ok) {
      setActiveView("related");
      setStatusFilter(null);
      await refreshBountyData();
      setConfirmTarget(null);
    }
  };

  const acceptChallenge = async (item: BountyItem) => {
    setProcessingBountyId(item.objective.id);
    const ok = await acceptBountyChallenge(item.objective.id);
    setProcessingBountyId(null);
    if (ok) {
      await refreshBountyData();
      setConfirmTarget(null);
      navigate("/tasks");
    }
  };

  const openChallengeTarget = (objectiveId: string) => {
    setPeekObjectiveId(null);
    navigate(challengePathForTarget({ id: objectiveId, type: "objective" }));
  };

  return (
    <div className="bounty-hall-page orf-workbench-surface">
      <BountyOverview
        publicCount={hallItems.length}
        cycle={bountyCycleLabel(pageObjectives)}
        challengerCount={hallItems.reduce((sum, item) => sum + item.challengers.length, 0)}
        openCount={openCount}
        recruitmentCount={recruitmentItems.length}
      />

      <section className="bounty-hall-stack" aria-label="悬赏目标列表">
        <div className="bounty-command-surface">
          <div className="bounty-toolbar-panel" data-mobile-open={mobileFiltersOpen ? "true" : undefined}>
            <BountyToolbar
              query={query}
              sortKey={sortKey}
              onQueryChange={updateQuery}
              onSortChange={updateSortKey}
            />
          </div>

          <div className="bounty-command-header">
            <BountyHallTabs
              activeStatusFilter={statusFilter}
              activeView={activeView}
              counts={{
                all: primaryViewBuckets.all.length,
                inProgress: primaryViewBuckets.inProgress.length,
                pendingAction: primaryViewBuckets.pendingAction.length,
                related: primaryViewBuckets.related.length,
                completed: primaryViewBuckets.completed.length,
              }}
              onStatusFilterChange={updateStatusFilter}
              onViewChange={updateActiveView}
              statusSubFilters={statusOptions}
            />
            <button
              type="button"
              className="bounty-mobile-filter-trigger"
              aria-expanded={mobileFiltersOpen}
              onClick={() => setMobileFiltersOpen((open) => !open)}
            >
              <SlidersHorizontal aria-hidden="true" />
              <span>{mobileFiltersOpen ? "收起" : "筛选"}</span>
              {hasFilters ? <i aria-label="筛选已生效" /> : null}
            </button>
          </div>

          <div className="bounty-list-summary" data-has-filters={hasFilters ? "true" : undefined}>
            <div className="bounty-list-count">
              悬赏目标 <span>{filteredHallItems.length}</span> 条
            </div>
            {hasFilters && (
              <BountyButton onClick={clearFilters} size="sm" variant="secondary">
                清空筛选
              </BountyButton>
            )}
          </div>
        </div>

        {hasRefreshError && (
          <div className="bounty-error-banner" role="alert">
            <div className="bounty-error-banner-copy">
              <AlertTriangle aria-hidden="true" />
              <span>悬赏大厅刷新失败：{bountyErrorDescription}（当前展示最近一次缓存数据）</span>
            </div>
            <BountyButton
              loading={refreshingBounties}
              onClick={() => void refreshBountyData()}
              size="sm"
              variant="secondary"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              重试
            </BountyButton>
          </div>
        )}

        {hasInitialLoadError ? (
          <BountyEmptyState
            tone="danger"
            icon={<AlertTriangle aria-hidden="true" />}
            title="悬赏大厅加载失败"
            description={bountyErrorDescription}
            action={
              <BountyButton
                loading={loadingBounties || refreshingBounties}
                onClick={() => void refreshBountyData()}
                variant="primary"
              >
                <RefreshCw className="h-4 w-4" aria-hidden="true" />
                重试
              </BountyButton>
            }
          />
        ) : filteredHallItems.length > 0 ? (
          <BountyObjectiveList
            activeObjectiveId={linkedBountyObjectiveId}
            currentUserId={currentUserId}
            showDeclinedApplicationState={activeView === "related"}
            items={filteredHallItems}
            now={now}
            onOpenChallengeWork={openChallengeTarget}
            onOpenObjective={canOpenChallengeTarget ? openChallengeTarget : undefined}
            onPeekBounty={(objectiveId) => setPeekObjectiveId(objectiveId)}
            peekObjectiveId={peekObjectiveId}
            processingBountyId={processingBountyId}
            onAction={(item, action) => setConfirmTarget({ action, blocked: challengeActionsBlocked, item })}
          />
        ) : (
          <BountyEmptyState
            title={loadingBounties ? "正在加载悬赏大厅" : hasFilters ? "没有符合条件的悬赏目标" : `${activeViewLabel}暂无悬赏目标`}
            description={loadingBounties ? "正在读取悬赏大厅专用接口。" : hasFilters ? "调整搜索或状态筛选条件后再查看。" : "公开悬赏的进行中、待处理和已完结目标会在这里延续展示；与你有关的目标会进入我的相关。"}
          />
        )}
      </section>

      <BountyPeekDrawer
        canOpenChallengeTarget={canOpenChallengeTarget}
        currentUser={currentUser}
        hasLatestLoot={peekHasLatestLoot}
        item={peekItem}
        latestTrialReview={peekLatestTrialReview}
        now={now}
        onAction={(item, action) => setConfirmTarget({ action, blocked: challengeActionsBlocked, item })}
        onClose={() => setPeekObjectiveId(null)}
        onNavigate={(path) => navigate(path)}
        processing={Boolean(peekItem && processingBountyId === peekItem.objective.id)}
        settlementEvents={peekSettlementEvents}
        settlementFactsReady={settlementFactsReady}
        showDeclinedApplicationState={activeView === "related"}
      />

      {confirmTarget && (
        <ChallengeConfirmModal
          item={confirmTarget}
          processing={processingBountyId === confirmTarget.item.objective.id}
          onCancel={() => setConfirmTarget(null)}
          onConfirm={(reason) =>
            void (
              confirmTarget.action === "accept"
                ? acceptChallenge(confirmTarget.item)
                : applyChallenge(confirmTarget.item, reason ?? "")
            )
          }
        />
      )}
    </div>
  );
}
