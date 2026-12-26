import type { OrfUserDisplayProfile } from "../types/orf";

export const POINT_GRADE_VALUES = [
  "L0.5", "L1", "L1.5", "L2", "L2.5", "L3", "L3.5", "L4", "L4.5", "L5",
  "L5.5", "L6", "L6.5", "L7", "L7.5", "L8", "L8.5", "L9", "L9.5", "L10",
] as const;
export const SPECIAL_POINT_CATEGORY_PRESETS = ["管理分", "出差分"] as const;
export const POINT_MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;
export const MAX_POINT_VALUE = 9_999_999_999.99;
export function isPointValue(value: number) {
  return value !== 0 && Math.abs(value) <= MAX_POINT_VALUE && Math.round(value * 100) / 100 === value;
}

export type PointGrade = typeof POINT_GRADE_VALUES[number];
export type PointTimeRange = "month" | "quarter" | "year" | "all";

type PointFields = { billingMonth: string; userId: string; points: number; note: string };
export type PointRecordInput = PointFields & (
  | { sourceKind: "issue"; issueId: string | null; grade: PointGrade | null }
  | { sourceKind: "special"; specialCategory: string }
);

export type PointRecordEntry = PointFields & {
  id: string;
  createdAt: string;
  updatedAt: string;
} & (
  | { sourceKind: "issue"; issueId: string | null; issueKey: string; issueTitle: string;
      issueStage: string | null; issueResolution: string | null; grade: PointGrade | null }
  | { sourceKind: "special"; specialCategory: string }
);

export type LegacyPointEntry = {
  sourceKind: "legacy";
  id: string;
  userId: string;
  memberName: string;
  objectiveTitle: string | null;
  points: number;
  achievementStart: string | null;
  achievementEnd: string | null;
  createdAt: string;
};

export type PointsReportData = {
  records: PointRecordEntry[];
  legacyEntries: LegacyPointEntry[];
  assignableMembers: OrfUserDisplayProfile[];
  userProfiles: OrfUserDisplayProfile[];
  canManage: boolean;
};

export type PointsLeaderboardDetailItem = PointRecordEntry | LegacyPointEntry;
type Breakdown = { totalPoints: number; issuePoints: number; specialPoints: number; legacyPoints: number };
export type PointsLeaderboardRow = Breakdown & {
  userId: string;
  memberName: string;
  avatarUrl?: string | null;
  rank: number;
  rankChange: "new" | "flat" | "up" | "down" | "unavailable";
  previousRank: number | null;
  entries: PointsLeaderboardDetailItem[];
};
export type PointsLeaderboardResult = {
  range: PointTimeRange;
  periodLabel: string;
  rows: PointsLeaderboardRow[];
  summary: Breakdown & { memberCount: number; entryCount: number };
  crossingLegacyEntries: LegacyPointEntry[];
  unassignedLegacyEntries: LegacyPointEntry[];
};

function yearMonth(year: number, month: number) {
  return String(year).padStart(4, "0") + "-" + String(month).padStart(2, "0");
}

export function currentYearMonth(date = new Date()) {
  return yearMonth(date.getFullYear(), date.getMonth() + 1);
}

const periodLength = { month: 1, quarter: 3, year: 12, all: 0 };

export function shiftPointsAnchorMonth(range: PointTimeRange, anchorMonth: string, delta: number) {
  const [year, month] = anchorMonth.split("-").map(Number);
  const index = year * 12 + month - 1 + periodLength[range] * delta;
  return index < 0 || index >= 120000 ? anchorMonth : yearMonth(Math.floor(index / 12), index % 12 + 1);
}

export function resolvePointsRangeBounds(range: PointTimeRange, anchorMonth: string) {
  if (range === "all") return { start: null, end: null, label: "全部时间" };
  const [year, month] = anchorMonth.split("-").map(Number);
  const length = periodLength[range];
  const first = month - (month - 1) % length;
  const last = first + length - 1;
  const lastDate = new Date(0);
  lastDate.setUTCFullYear(year, last, 0);
  const label = range === "year" ? year + "年" : range === "quarter"
    ? year + "年 第" + Math.ceil(month / 3) + "季度" : anchorMonth;
  return { start: yearMonth(year, first) + "-01", end: yearMonth(year, last) + "-" + lastDate.getUTCDate(), label };
}

type Bounds = ReturnType<typeof resolvePointsRangeBounds>;

function entriesForPeriod(data: PointsReportData, bounds: Bounds) {
  const { start, end } = bounds;
  const included: PointsLeaderboardDetailItem[] = data.records.filter(({ billingMonth }) =>
    !start || (billingMonth >= start.slice(0, 7) && billingMonth <= end.slice(0, 7)));
  const crossingLegacyEntries: LegacyPointEntry[] = [];
  const unassignedLegacyEntries: LegacyPointEntry[] = [];
  for (const entry of data.legacyEntries) {
    const { achievementStart: from, achievementEnd: to } = entry;
    if (!from || !to) {
      unassignedLegacyEntries.push(entry);
      if (!start) included.push(entry);
    } else if (!start || (from >= start && to <= end)) {
      included.push(entry);
    } else if (from <= end && to >= start) {
      crossingLegacyEntries.push(entry);
    }
  }
  return { included, crossingLegacyEntries, unassignedLegacyEntries };
}

function totals(entries: PointsLeaderboardDetailItem[]): Breakdown {
  const cents = { issue: 0, special: 0, legacy: 0 };
  for (const entry of entries) cents[entry.sourceKind] += Math.round(entry.points * 100);
  return {
    issuePoints: cents.issue / 100, specialPoints: cents.special / 100, legacyPoints: cents.legacy / 100,
    totalPoints: (cents.issue + cents.special + cents.legacy) / 100,
  };
}

function entryDate(entry: PointsLeaderboardDetailItem) {
  return entry.sourceKind === "legacy" ? entry.achievementEnd ?? "" : entry.billingMonth + "-01";
}

function rankedRows(entries: PointsLeaderboardDetailItem[], profiles: Map<string, OrfUserDisplayProfile>) {
  const groups = new Map<string, PointsLeaderboardDetailItem[]>();
  for (const entry of entries) {
    const group = groups.get(entry.userId);
    if (group) group.push(entry);
    else groups.set(entry.userId, [entry]);
  }
  const rows = Array.from(groups, ([userId, items]): PointsLeaderboardRow => {
    const profile = profiles.get(userId);
    const legacy = items.find(item => item.sourceKind === "legacy");
    return {
      userId, memberName: profile?.name ?? legacy?.memberName ?? userId, avatarUrl: profile?.avatarUrl,
      ...totals(items), entries: items, rank: 0, previousRank: null, rankChange: "unavailable",
    };
  });
  rows.sort((a, b) => b.totalPoints - a.totalPoints || a.memberName.localeCompare(b.memberName, "zh-CN")
    || a.userId.localeCompare(b.userId));
  rows.forEach((row, index) => {
    const above = rows[index - 1];
    row.rank = above?.totalPoints === row.totalPoints ? above.rank : index + 1;
  });
  return rows;
}

export function buildPointsLeaderboard(data: PointsReportData, range: PointTimeRange, anchorMonth: string): PointsLeaderboardResult {
  const bounds = resolvePointsRangeBounds(range, anchorMonth);
  const { included, crossingLegacyEntries, unassignedLegacyEntries } = entriesForPeriod(data, bounds);
  const profiles = new Map(data.userProfiles.map(p => [p.id, p]));
  const rows = rankedRows(included, profiles);
  for (const row of rows) {
    row.entries.sort((a, b) => entryDate(b).localeCompare(entryDate(a)) || a.sourceKind.localeCompare(b.sourceKind)
      || b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  }
  const previousMonth = shiftPointsAnchorMonth(range, anchorMonth, -1);
  if (previousMonth !== anchorMonth) {
    const previous = entriesForPeriod(data, resolvePointsRangeBounds(range, previousMonth));
    const ranks = new Map(rankedRows(previous.included, profiles).map(row => [row.userId, row.rank]));
    for (const row of rows) {
      const rank = ranks.get(row.userId);
      row.previousRank = rank ?? null;
      row.rankChange = !rank ? "new" : rank === row.rank ? "flat" : rank > row.rank ? "up" : "down";
    }
  }
  return {
    range, periodLabel: bounds.label, rows, crossingLegacyEntries, unassignedLegacyEntries,
    summary: { ...totals(included), memberCount: rows.length, entryCount: included.length },
  };
}

export function legacyPointsPeriod(entry: LegacyPointEntry) {
  return entry.achievementStart && entry.achievementEnd
    ? entry.achievementStart + " 至 " + entry.achievementEnd : "归属未知";
}

function csvText(value: string) {
  const text = /^[\t\r\n]|^\s*[=+@\-＝＋＠－]/u.test(value) ? "'" + value : value;
  return '"' + text.replaceAll('"', '""') + '"';
}

export function buildPointsLeaderboardCsv(result: PointsLeaderboardResult) {
  const lines = ["周期,排名,成员,归属月份/区间,来源类型,关联对象,等级,积分,备注"];
  for (const row of result.rows) {
    for (const item of row.entries) {
      const label = item.sourceKind === "issue" ? item.issueKey + " " + item.issueTitle
        : item.sourceKind === "special" ? item.specialCategory : item.objectiveTitle ?? "旧目标";
      lines.push([
        csvText(result.periodLabel), row.rank, csvText(row.memberName),
        csvText(item.sourceKind === "legacy" ? legacyPointsPeriod(item) : item.billingMonth),
        { issue: "Issue", special: "特殊分", legacy: "旧目标" }[item.sourceKind],
        csvText(label), item.sourceKind === "issue" ? item.grade ?? "" : "",
        (Math.round(item.points * 100) / 100).toFixed(2), csvText(item.sourceKind === "legacy" ? "" : item.note),
      ].join(","));
    }
  }
  return "\uFEFF" + lines.join("\r\n");
}
