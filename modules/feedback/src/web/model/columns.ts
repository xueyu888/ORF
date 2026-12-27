import { useState } from "react";
export const columnNames = {
  priority: "优先级", key: "编号", labels: "标签", project: "项目", dueDate: "截止日期", assignee: "负责人", time: "更新时间",
};
export type Column = keyof typeof columnNames;

export function useIssueColumns(userId: string, override: Column[] | undefined, update: (changes: { hiddenColumns: string }) => void, projectId?: string) {
  const key = "orf.issue.columns." + encodeURIComponent(userId);
  const [personal, setHidden] = useState(() => {
    try {
      const columns = localStorage.getItem(key)?.split(",") ?? [];
      return new Set(columns.filter((id): id is Column => Object.hasOwn(columnNames, id)));
    } catch { return new Set<Column>(); }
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
