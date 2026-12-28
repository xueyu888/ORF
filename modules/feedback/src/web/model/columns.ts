import { useState } from "react";
import { issueColumnSchema } from "../../contracts/issueViews";
import { dateFieldNames } from "./issue";

export const columnNames = {
  priority: "优先级", key: "编号", labels: "标签", project: "项目",
  ...dateFieldNames, assignee: "负责人", time: "更新时间",
} satisfies Record<Column, string>;
export type Column = typeof issueColumnSchema.options[number];

export function parseHiddenColumns(value: string | null) {
  return value?.split(",").flatMap(name => {
    const column = issueColumnSchema.safeParse(name);
    return column.success ? [column.data] : [];
  });
}

export function useIssueColumns(userId: string, override: Column[] | undefined, update: (changes: { hiddenColumns: string }) => void, projectId?: string) {
  const legacyKey = "orf.issue.columns." + encodeURIComponent(userId);
  const key = "orf.issue.columns.v2." + encodeURIComponent(userId);
  const [personal, setHidden] = useState(() => {
    const defaults: Column[] = ["startDate", "closedAt"];
    try {
      const saved = parseHiddenColumns(localStorage.getItem(key));
      // Only v2 can distinguish explicitly showing every column from a pre-schedule empty string.
      return new Set(saved ?? [...defaults, ...(parseHiddenColumns(localStorage.getItem(legacyKey)) ?? [])]);
    } catch { return new Set(defaults); }
  });
  const hidden = override ? new Set(override) : projectId ? new Set(personal).add("project") : personal;
  function toggle(id: Column) {
    const next = new Set(hidden);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    if (override || projectId) return update({ hiddenColumns: [...next].join(",") || "none" });
    setHidden(next);
    try { localStorage.setItem(key, [...next].join(",")); } catch { /* Session only when storage is unavailable. */ }
  }
  return { hidden, toggle };
}
