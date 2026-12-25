import {
  canApplyForObjectiveChallenge,
  canReviewObjectiveLootByFlow,
  canSettleObjectiveLootByFlow,
  canSubmitObjectiveContributionReviewByFlow,
  canSubmitObjectiveLootByFlow,
} from "../../../domain/orfLifecycle";
import { objectiveChallengerTargets } from "../../../domain/orfObjectiveParticipants";
import { objectiveSettlementReviewWindow } from "../../../domain/orfSettlement";
import { canReviewObjectiveTrialReview } from "../../../domain/orfTrialReview";
import type { FilterPreferenceRecord } from "../../../domain/settings/filterPreferences";
import { filterPreferenceStringValue } from "../../../domain/settings/filterPreferences";
import type {
  ChallengeApplicationStatus,
  ObjectiveFlowStatus,
  ObjectiveSettlementEvent,
  ObjectiveTrialReview,
  OrfUser,
} from "../../../types/orf";
import { localDateString } from "../../../utils/date";
import { challengePathForTarget } from "../../challenge/model/challengeLinks";
import { defaultBountyHallSortKey } from "./bountyHallFilterPreferences";
import { isCurrentUserRelatedBounty } from "./bountyHallItems";
import type { BountyItem, SortKey } from "./bountyHallTypes";

export type BountyPrimaryView =
  | "all"
  | "inProgress"
  | "pendingAction"
  | "related"
  | "completed";

export type BountyStatusSubFilter =
  | "open"
  | "frozen"
  | "submitted"
  | "revisionRequired"
  | "accepted"
  | "settled"
  | "closed";

export type BountyStatusSubFilterOption = {
  count: number;
  key: BountyStatusSubFilter;
  label: string;
};

export type BountyHallViewPreference = {
  sortKey: SortKey;
  statusFilter: BountyStatusSubFilter | null;
  view: BountyPrimaryView;
};

export const bountyPrimaryViews: ReadonlyArray<{
  key: BountyPrimaryView;
  label: string;
}> = [
  { key: "all", label: "全部" },
  { key: "inProgress", label: "进行中" },
  { key: "pendingAction", label: "待处理" },
  { key: "related", label: "我的相关" },
  { key: "completed", label: "已完结" },
];

export const defaultBountyPrimaryView = "all" satisfies BountyPrimaryView;

const primaryViewValues = new Set<BountyPrimaryView>(
  bountyPrimaryViews.map((view) => view.key),
);

const statusSubFilterLabels: Record<BountyStatusSubFilter, string> = {
  open: "开放中",
  frozen: "已冻结",
  submitted: "待验收",
  revisionRequired: "待返工",
  accepted: "待结算",
  settled: "已结算",
  closed: "已关闭",
};

const statusSubFilterValues = new Set<BountyStatusSubFilter>(
  Object.keys(statusSubFilterLabels) as BountyStatusSubFilter[],
);

const sortKeyValues = new Set<SortKey>([
  defaultBountyHallSortKey,
  "points",
  "published",
]);

const subFilterByFlowStatus: Partial<
  Record<ObjectiveFlowStatus, BountyStatusSubFilter>
> = {
  open: "open",
  applying: "open",
  recruiting: "open",
  reestimating: "open",
  frozen: "frozen",
  submitted: "submitted",
  revisionRequired: "revisionRequired",
  accepted: "accepted",
  settled: "settled",
  closed: "closed",
};

const primaryViewByFlowStatus: Partial<
  Record<ObjectiveFlowStatus, Exclude<BountyPrimaryView, "all" | "related">>
> = {
  open: "inProgress",
  applying: "inProgress",
  recruiting: "inProgress",
  reestimating: "inProgress",
  frozen: "inProgress",
  submitted: "pendingAction",
  revisionRequired: "pendingAction",
  accepted: "pendingAction",
  settled: "completed",
  closed: "completed",
};

const candidateSubFiltersByView: Record<
  BountyPrimaryView,
  readonly BountyStatusSubFilter[]
> = {
  all: ["open", "frozen", "submitted", "revisionRequired", "accepted", "settled"],
  inProgress: ["open", "frozen"],
  pendingAction: ["submitted", "revisionRequired", "accepted"],
  related: ["open", "frozen", "submitted", "revisionRequired", "accepted", "settled"],
  completed: ["settled"],
};

export function bountyStatusSubFilterForItem(
  item: BountyItem,
): BountyStatusSubFilter | null {
  return subFilterByFlowStatus[item.objective.flowStatus] ?? null;
}

export function bountyPrimaryViewForItem(
  item: BountyItem,
): Exclude<BountyPrimaryView, "all" | "related"> | null {
  return primaryViewByFlowStatus[item.objective.flowStatus] ?? null;
}

export function buildBountyPrimaryViewBuckets(
  items: BountyItem[],
  currentUserId: string,
): Record<BountyPrimaryView, BountyItem[]> {
  const buckets: Record<BountyPrimaryView, BountyItem[]> = {
    all: [],
    inProgress: [],
    pendingAction: [],
    related: [],
    completed: [],
  };

  for (const item of items) {
    buckets.all.push(item);
    const lifecycleView = bountyPrimaryViewForItem(item);
    if (lifecycleView) {
      buckets[lifecycleView].push(item);
    }
    if (isCurrentUserRelatedBounty(item, currentUserId)) {
      buckets.related.push(item);
    }
  }

  return buckets;
}

export function bountyStatusSubFiltersForView(
  view: BountyPrimaryView,
  viewItems: BountyItem[],
): BountyStatusSubFilterOption[] {
  const counts: Record<BountyStatusSubFilter, number> = {
    open: 0,
    frozen: 0,
    submitted: 0,
    revisionRequired: 0,
    accepted: 0,
    settled: 0,
    closed: 0,
  };

  for (const item of viewItems) {
    const subFilter = bountyStatusSubFilterForItem(item);
    if (subFilter) counts[subFilter] += 1;
  }

  const keys: BountyStatusSubFilter[] = [...candidateSubFiltersByView[view]];
  if (
    counts.closed > 0 &&
    (view === "all" || view === "related" || view === "completed")
  ) {
    keys.push("closed");
  }

  return keys.map((key) => ({
    count: counts[key],
    key,
    label: statusSubFilterLabels[key],
  }));
}

export function filterBountyItemsByStatusSubFilter(
  items: BountyItem[],
  statusFilter: BountyStatusSubFilter | null,
): BountyItem[] {
  if (!statusFilter) return items;
  return items.filter(
    (item) => bountyStatusSubFilterForItem(item) === statusFilter,
  );
}

export function preferredPrimaryViewForBountyItem(
  item: BountyItem,
  currentUserId: string,
): BountyPrimaryView {
  if (isCurrentUserRelatedBounty(item, currentUserId)) return "related";
  return bountyPrimaryViewForItem(item) ?? defaultBountyPrimaryView;
}

export function bountyStatusSubFilterLabel(
  statusFilter: BountyStatusSubFilter,
): string {
  return statusSubFilterLabels[statusFilter];
}

export function bountyHallViewPreferenceFromRecord(
  record: FilterPreferenceRecord | null | undefined,
): BountyHallViewPreference {
  const sortKey = normalizeSortKey(filterPreferenceStringValue(record, "sort"));
  const rawView = filterPreferenceStringValue(record, "view");
  const rawStatus = filterPreferenceStringValue(record, "status");

  if (rawView && primaryViewValues.has(rawView as BountyPrimaryView)) {
    const view = rawView as BountyPrimaryView;
    const statusFilter = normalizeStatusFilterForView(view, rawStatus);
    return { sortKey, statusFilter, view };
  }

  const legacyTab = filterPreferenceStringValue(record, "tab");
  if (!rawView && !rawStatus && legacyTab) {
    return migrateLegacyHallTabPreference(legacyTab, sortKey);
  }

  return {
    sortKey,
    statusFilter: normalizeStatusFilterForView(
      defaultBountyPrimaryView,
      rawStatus,
    ),
    view: defaultBountyPrimaryView,
  };
}

export function bountyHallViewPreferenceToRecord(
  preference: BountyHallViewPreference,
): FilterPreferenceRecord | null {
  const values: FilterPreferenceRecord["values"] = {};
  const view = primaryViewValues.has(preference.view)
    ? preference.view
    : defaultBountyPrimaryView;
  const statusFilter = normalizeStatusFilterForView(
    view,
    preference.statusFilter,
  );
  const sortKey = normalizeSortKey(preference.sortKey);

  if (view !== defaultBountyPrimaryView) values.view = view;
  if (statusFilter) values.status = statusFilter;
  if (sortKey !== defaultBountyHallSortKey) values.sort = sortKey;

  return Object.keys(values).length > 0 ? { values, version: 1 } : null;
}

export type BountyPeekPrimaryAction =
  | { kind: "accept"; label: "接受挑战"; tone: "primary" }
  | { kind: "apply"; label: "申请挑战" | "再次申请"; tone: "primary" }
  | {
      kind: "navigateChallenge";
      label: "进入目标" | "查看目标";
      to: string;
      tone: "primary" | "secondary";
    }
  | {
      kind: "navigateLoot";
      label:
        | "提交战利品"
        | "提交匿名互评"
        | "验收战利品"
        | "去结算"
        | "处理试验收";
      to: string;
      tone: "primary";
    }
  | { kind: "pendingNote"; label: "申请审核中" };

export function resolveBountyPeekPrimaryAction(input: {
  canOpenChallengeTarget: boolean;
  currentApplicationStatus: ChallengeApplicationStatus | null;
  currentUser: OrfUser | null;
  hasLatestLoot?: boolean;
  item: BountyItem;
  latestTrialReview?: ObjectiveTrialReview | null;
  settlementEvents?: readonly Pick<ObjectiveSettlementEvent, "kind">[];
  settlementFactsReady?: boolean;
  today?: string;
}): BountyPeekPrimaryAction | null {
  const {
    canOpenChallengeTarget,
    currentApplicationStatus,
    currentUser,
    hasLatestLoot = true,
    item,
    latestTrialReview = null,
    settlementEvents = [],
    settlementFactsReady = true,
    today = localDateString(new Date()),
  } = input;
  const challengePath = challengePathForTarget({
    id: item.objective.id,
    type: "objective",
  });
  const lootPath = `/tasks/objectives/${encodeURIComponent(item.objective.id)}/loot`;
  const settlementWindow = objectiveSettlementReviewWindow({
    objective: item.objective,
    settlementEvents,
    today,
  });
  const challengerCount =
    objectiveChallengerTargets(item.objective).length || item.challengers.length;

  if (item.isRecruitment) {
    return { kind: "accept", label: "接受挑战", tone: "primary" };
  }

  if (item.isCurrentChallenger || currentApplicationStatus === "approved") {
    if (
      settlementFactsReady &&
      currentUser?.role === "member" &&
      challengerCount > 1 &&
      canSubmitObjectiveContributionReviewByFlow(item.objective) &&
      settlementWindow.open
    ) {
      return {
        kind: "navigateLoot",
        label: "提交匿名互评",
        to: lootPath,
        tone: "primary",
      };
    }
    if (
      currentUser?.role === "member" &&
      canSubmitObjectiveLootByFlow(item.objective)
    ) {
      return {
        kind: "navigateLoot",
        label: "提交战利品",
        to: lootPath,
        tone: "primary",
      };
    }
    return {
      kind: "navigateChallenge",
      label: "进入目标",
      to: challengePath,
      tone: "primary",
    };
  }

  if (currentUser?.role === "admin" && settlementFactsReady) {
    if (canReviewObjectiveLootByFlow(item.objective) && hasLatestLoot) {
      return {
        kind: "navigateLoot",
        label: "验收战利品",
        to: lootPath,
        tone: "primary",
      };
    }
    if (
      canSettleObjectiveLootByFlow(item.objective) &&
      settlementWindow.open &&
      hasLatestLoot
    ) {
      return {
        kind: "navigateLoot",
        label: "去结算",
        to: lootPath,
        tone: "primary",
      };
    }
    if (
      latestTrialReview &&
      canReviewObjectiveTrialReview(
        item.objective,
        currentUser,
        latestTrialReview,
      )
    ) {
      return {
        kind: "navigateLoot",
        label: "处理试验收",
        to: lootPath,
        tone: "primary",
      };
    }
  }

  if (currentApplicationStatus === "pending") {
    return { kind: "pendingNote", label: "申请审核中" };
  }

  if (canApplyForObjectiveChallenge(item.objective)) {
    return {
      kind: "apply",
      label: currentApplicationStatus === "declined" ? "再次申请" : "申请挑战",
      tone: "primary",
    };
  }

  if (canOpenChallengeTarget) {
    return {
      kind: "navigateChallenge",
      label: "查看目标",
      to: challengePath,
      tone: "secondary",
    };
  }

  return null;
}

function normalizeSortKey(value: string | null): SortKey {
  return value && sortKeyValues.has(value as SortKey)
    ? (value as SortKey)
    : defaultBountyHallSortKey;
}

function normalizeStatusFilterForView(
  view: BountyPrimaryView,
  value: string | null,
): BountyStatusSubFilter | null {
  if (!value || !statusSubFilterValues.has(value as BountyStatusSubFilter)) {
    return null;
  }
  const status = value as BountyStatusSubFilter;
  if (view === "all" || view === "related") return status;
  if (view === "completed") {
    return status === "settled" || status === "closed" ? status : null;
  }
  return candidateSubFiltersByView[view].includes(status) ? status : null;
}

function migrateLegacyHallTabPreference(
  legacyTab: string,
  sortKey: SortKey,
): BountyHallViewPreference {
  switch (legacyTab) {
    case "open":
      return { sortKey, statusFilter: "open", view: "inProgress" };
    case "frozen":
      return { sortKey, statusFilter: "frozen", view: "inProgress" };
    case "submitted":
      return { sortKey, statusFilter: "submitted", view: "pendingAction" };
    case "revisionRequired":
      return {
        sortKey,
        statusFilter: "revisionRequired",
        view: "pendingAction",
      };
    case "accepted":
      return { sortKey, statusFilter: "accepted", view: "pendingAction" };
    case "settled":
      return { sortKey, statusFilter: null, view: "completed" };
    case "related":
      return { sortKey, statusFilter: null, view: "related" };
    default:
      return {
        sortKey,
        statusFilter: null,
        view: defaultBountyPrimaryView,
      };
  }
}
