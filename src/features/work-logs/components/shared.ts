import type {
  DriveNode,
  WorkLogActivityItem,
  WorkLogClassificationSuggestion,
  WorkLogEntry,
  WorkLogReportDayCell,
} from "../../../types/orf";
import {
  addCalendarDays,
  isDateOnlyString,
  localDateString,
} from "../../../utils/date";
import {
  formatWorkLogDurationMinutes,
  workLogProgressEstimatePercentFromRemaining,
} from "../workLogEditorModel";

export type WorkLogViewMode = "report" | "today";

export type WorkLogClassificationObservation = {
  bodyMarkdown: string;
  suggestion: WorkLogClassificationSuggestion;
};

export type WorkLogReportCellPopoverState = {
  key: string;
  cell: WorkLogReportDayCell;
  userName: string;
  rect: {
    height: number;
    left: number;
    top: number;
    width: number;
  };
};

export type WorkLogActivityGroup = {
  date: string;
  entries: WorkLogActivityItem[];
};

export type WorkLogDayResourceItem = {
  entry: WorkLogEntry;
  node: DriveNode;
};

export const weekdayLabels = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];

export const todayValue = () => localDateString(new Date());

export function dateFromSearch(search: string) {
  const value = new URLSearchParams(search).get("date") ?? "";
  return isDateOnlyString(value) ? value : todayValue();
}

export function workLogEntryIdFromSearch(search: string) {
  const value = new URLSearchParams(search).get("entry")?.trim();
  return value || null;
}

export function commentIdFromSearch(search: string) {
  const value = new URLSearchParams(search).get("comment")?.trim();
  return value || null;
}

export function viewFromSearch(search: string): WorkLogViewMode {
  const value = new URLSearchParams(search).get("view");
  return value === "report" ? "report" : "today";
}

export function workLogReportCellKey(userId: string, date: string) {
  return `${userId}:${date}`;
}

export function monthFromDate(date: string) {
  return date.slice(0, 7);
}

export function monthRange(month: string) {
  const [yearText, monthText] = month.split("-");
  const year = Number(yearText);
  const monthIndex = Number(monthText) - 1;
  const first = new Date(year, monthIndex, 1);
  const last = new Date(year, monthIndex + 1, 0);
  return {
    from: localDateString(first),
    to: localDateString(last),
  };
}

export function addReportMonths(month: string, offset: number) {
  const [yearText, monthText] = month.split("-");
  const date = new Date(Number(yearText), Number(monthText) - 1 + offset, 1);
  return monthFromDate(localDateString(date));
}

export function formatReportMonth(month: string) {
  const [yearText, monthText] = month.split("-");
  return `${yearText}年${Number(monthText)}月`;
}

export function mondayWeekdayIndex(date: Date) {
  return (date.getDay() + 6) % 7;
}

export function monthCalendarSlots(month: string) {
  const range = monthRange(month);
  const dates = dateRangeValues(range.from, range.to);
  const leadingBlankCount = mondayWeekdayIndex(
    new Date(`${range.from}T00:00:00`),
  );
  const trailingBlankCount = (7 - ((leadingBlankCount + dates.length) % 7)) % 7;
  return [
    ...Array.from({ length: leadingBlankCount }, () => ({
      date: null as string | null,
    })),
    ...dates.map((date) => ({ date })),
    ...Array.from({ length: trailingBlankCount }, () => ({
      date: null as string | null,
    })),
  ];
}

export function dateRangeValues(from: string, to: string) {
  const values: string[] = [];
  const cursor = new Date(`${from}T00:00:00`);
  const end = new Date(`${to}T00:00:00`);
  while (
    !Number.isNaN(cursor.getTime()) &&
    !Number.isNaN(end.getTime()) &&
    cursor.getTime() <= end.getTime() &&
    values.length <= 120
  ) {
    values.push(localDateString(cursor));
    cursor.setDate(cursor.getDate() + 1);
  }
  return values;
}

export function shortWeekdayLabel(date: string) {
  const weekday =
    weekdayLabels[mondayWeekdayIndex(new Date(`${date}T00:00:00`))];
  return weekday.replace("周", "");
}

export function formatOptionalPercent(value: number | null | undefined) {
  return value === null || value === undefined ? "--" : `${value}%`;
}

export function workLogReportDensity(count: number) {
  if (count <= 0) return "empty";
  if (count === 1) return "light";
  if (count === 2) return "steady";
  return "busy";
}

export function workLogReportCellTitle(cell?: WorkLogReportDayCell) {
  if (!cell || cell.entryCount === 0) return "未写";
  const classifications = cell.classifications
    .map((classification) => `${classification.title} ${classification.entryCount}条`)
    .join("，");
  const estimate =
    cell.latestRemainingEstimatePercent === null ||
    cell.latestRemainingEstimatePercent === undefined
      ? ""
      : `，最新进度估计 ${workLogProgressEstimatePercentFromRemaining(cell.latestRemainingEstimatePercent)}%`;
  const duration = cell.totalDurationMinutes > 0
    ? `，记录时间 ${formatWorkLogDurationMinutes(cell.totalDurationMinutes)}`
    : "";
  return `${cell.entryCount} 条日志，${cell.classificationCount} 个归类${duration}${estimate}${classifications ? `：${classifications}` : ""}`;
}

export function groupActivityByDate(entries: WorkLogActivityItem[]): WorkLogActivityGroup[] {
  const groups = new Map<string, WorkLogActivityItem[]>();
  for (const entry of entries) {
    const items = groups.get(entry.workDate) ?? [];
    items.push(entry);
    groups.set(entry.workDate, items);
  }
  return Array.from(groups.entries()).map(([date, groupEntries]) => ({
    date,
    entries: groupEntries,
  }));
}

export function mergeWorkLogActivityEntries(
  priorityEntries: WorkLogActivityItem[],
  entries: WorkLogActivityItem[],
) {
  const seen = new Set<string>();
  const merged: WorkLogActivityItem[] = [];
  for (const entry of [...priorityEntries, ...entries]) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    merged.push(entry);
  }
  return merged;
}

export function activityDateLabel(date: string) {
  if (date === todayValue()) return "今天";
  if (date === addCalendarDays(todayValue(), -1, date)) return "昨天";
  return date;
}

export function formatActivityTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}
