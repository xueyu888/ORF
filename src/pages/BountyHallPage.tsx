import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, RefreshCw, SlidersHorizontal } from "lucide-react";
import { useLocation, useNavigate } from "react-router-dom";
import { canShowFrontend } from "../config/frontendVisibility";
import { canApplyForObjectiveChallenge } from "../domain/orfLifecycle";
import { latestObjectiveTrialReview } from "../domain/orfTrialReview";
import { EmptyState, Tabs, type TabItem } from "../components/primitives";
import { Button } from "../components/ui";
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
import "../styles/pages/bounty.css";

type BountyTab = BountyPrimaryView | "open";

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
  const [peek, setPeek] = useState<{ objectiveId: string; resultId?: string } | null>(null);
  const peekObjectiveId = peek?.objectiveId;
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
  // “开放中”直接定位全部悬赏的开放状态，仍沿用同一份筛选偏好。
  const tabs: TabItem<BountyTab>[] = bountyPrimaryViews.map(({ key, label }) => ({
    value: key,
    label,
    badge: primaryViewBuckets[key].length,
  }));
  tabs.splice(1, 0, { value: "open", label: bountyStatusSubFilterLabel("open"), badge: openCount });
  const activeTab = activeView === "all" && statusFilter === "open" ? "open" : activeView;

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
      setPeek(null);
    }
  }, [peekItem, peekObjectiveId]);

  const filterCount = Number(Boolean(query.trim())) + Number(statusFilter !== null);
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

  const changeView = (view: BountyPrimaryView, statusFilter: BountyStatusSubFilter | null) => {
    filterPreferenceTouchedRef.current = true;
    setActiveView(view);
    setStatusFilter(statusFilter);
    persistBountyHallFilterPreference({ sortKey, statusFilter, view });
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
    setQuery("");
    setMobileFiltersOpen(false);
    changeView(activeView, null);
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
    setPeek(null);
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

      <section className="orf-card bounty-hall-stack" aria-label="悬赏目标列表">
        <div className="bounty-command-surface" data-mobile-open={mobileFiltersOpen}>
          <Tabs
            ariaLabel="悬赏目标分组"
            className="bounty-hall-primary-tabs"
            items={tabs}
            value={activeTab}
            variant="underline"
            onChange={tab => tab === "open" ? changeView("all", "open") : changeView(tab, null)}
          />
          <button
            type="button"
            className="bounty-mobile-filter-trigger"
            aria-label={mobileFiltersOpen ? "收起筛选" : "筛选"}
            aria-expanded={mobileFiltersOpen}
            onClick={() => setMobileFiltersOpen((open) => !open)}
          >
            <SlidersHorizontal aria-hidden="true" />
            {filterCount > 0 && <span aria-label="筛选已生效">{filterCount}</span>}
          </button>
          <BountyToolbar
            query={query}
            sortKey={sortKey}
            statusFilter={statusFilter}
            statusOptions={statusOptions}
            onQueryChange={updateQuery}
            onSortChange={updateSortKey}
            onStatusFilterChange={status => changeView(activeView, status)}
          />
        </div>
        {filterCount > 0 && (
          <div className="bounty-list-summary">
            <span role="status">{activeViewLabel} · {filteredHallItems.length} 条悬赏目标</span>
            <Button onClick={clearFilters} size="sm" variant="ghost">清空筛选</Button>
          </div>
        )}

        {hasRefreshError && (
          <div className="bounty-error-banner" role="alert">
            <div className="bounty-error-banner-copy">
              <AlertTriangle aria-hidden="true" />
              <span>悬赏大厅刷新失败：{bountyErrorDescription}（当前展示最近一次缓存数据）</span>
            </div>
            <Button
              loading={refreshingBounties}
              onClick={() => void refreshBountyData()}
              size="sm"
              variant="secondary"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              重试
            </Button>
          </div>
        )}

        {hasInitialLoadError ? (
          <EmptyState
            icon={<AlertTriangle aria-hidden="true" />}
            title={<span role="alert">悬赏大厅加载失败</span>}
            description={bountyErrorDescription}
            action={
              <Button
                loading={loadingBounties || refreshingBounties}
                onClick={() => void refreshBountyData()}
                variant="primary"
              >
                <RefreshCw className="h-4 w-4" aria-hidden="true" />
                重试
              </Button>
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
            onPeekBounty={(objectiveId, resultId) => setPeek({ objectiveId, resultId })}
            peekObjectiveId={peekObjectiveId}
            processingBountyId={processingBountyId}
            onAction={(item, action) => setConfirmTarget({ action, blocked: challengeActionsBlocked, item })}
          />
        ) : (
          <EmptyState
            title={loadingBounties ? "正在加载悬赏大厅" : filterCount > 0 ? "没有符合条件的悬赏目标" : `${activeViewLabel}暂无悬赏目标`}
            description={loadingBounties ? "正在读取悬赏大厅专用接口。" : filterCount > 0 ? "调整搜索或状态筛选条件后再查看。" : "公开悬赏的进行中、待处理和已完结目标会在这里延续展示；与你有关的目标会进入我的相关。"}
          />
        )}
      </section>

      <BountyPeekDrawer
        canOpenChallengeTarget={canOpenChallengeTarget}
        currentUser={currentUser}
        hasLatestLoot={peekHasLatestLoot}
        item={peekItem}
        selectedResultId={peek?.resultId}
        latestTrialReview={peekLatestTrialReview}
        now={now}
        onAction={(item, action) => setConfirmTarget({ action, blocked: challengeActionsBlocked, item })}
        onClose={() => setPeek(null)}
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
