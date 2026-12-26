import { useCallback, useLayoutEffect, useRef } from "react";
import { bulkLimit, type FeedbackIssueListItem } from "../../contracts";

export function rangeSelection(
  rows: readonly FeedbackIssueListItem[], selected: ReadonlySet<string>, targetId: string, anchorId?: string,
) {
  const target = rows.findIndex(row => row.feedback.id === targetId);
  if (target < 0) return new Set(selected);
  const anchor = anchorId ? rows.findIndex(row => row.feedback.id === anchorId) : -1;
  const start = anchor < 0 ? target : Math.min(anchor, target);
  const end = Math.max(target, anchor);
  const remove = selected.has(targetId);
  const next = new Set(selected);
  for (let i = start; i <= end; i++) {
    const id = rows[i].feedback.id;
    if (remove) next.delete(id);
    else next.add(id);
    if (next.size > bulkLimit) return null;
  }
  return next;
}

export function useRangeSelect(
  rows: readonly FeedbackIssueListItem[], selected: Set<string>, setSelected: (ids: Set<string>) => void,
  notify: (message: string) => void, locationKey: string, collapsed: ReadonlySet<string>,
) {
  const anchor = useRef<string | undefined>(undefined);
  useLayoutEffect(() => { anchor.current = undefined; }, [locationKey, collapsed, rows]);
  return useCallback((id: string, shift = false) => {
    const next = rangeSelection(rows, selected, id, shift ? anchor.current : undefined);
    if (!next) return notify(`每次最多选择 ${bulkLimit} 个问题，本次选择未生效`);
    if (!shift || !anchor.current) anchor.current = id;
    setSelected(next);
  }, [rows, selected, setSelected, notify]);
}
