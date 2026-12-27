import { useCallback, useLayoutEffect, useRef } from "react";
import type { FeedbackIssueListItem } from "../../contracts";

export function rangeSelection(
  rows: readonly FeedbackIssueListItem[], selected: ReadonlySet<string>, targetId: string, anchorId?: string, extend = false,
) {
  const target = rows.findIndex(row => row.feedback.id === targetId);
  if (target < 0) return new Set(selected);
  const anchor = anchorId ? rows.findIndex(row => row.feedback.id === anchorId) : -1;
  const start = anchor < 0 ? target : Math.min(anchor, target);
  const end = Math.max(target, anchor);
  const remove = !extend && selected.has(targetId);
  const next = new Set(selected);
  for (let i = start; i <= end; i++) {
    const id = rows[i].feedback.id;
    if (remove) next.delete(id);
    else next.add(id);
  }
  return next;
}

export function useRangeSelect(
  rows: readonly FeedbackIssueListItem[], selected: Set<string>, setSelected: (ids: Set<string>) => void,
  query: string,
) {
  const anchor = useRef<string | undefined>(undefined);
  const range = useRef<{ start: string; base: Set<string> } | null>(null);
  function reset() {
    range.current = null;
    anchor.current = undefined;
  }
  useLayoutEffect(reset, [query]);
  const toggle = useCallback((id: string, shift = false) => {
    range.current = null;
    setSelected(rangeSelection(rows, selected, id, shift ? anchor.current : undefined));
    if (!shift || !anchor.current) anchor.current = id;
  }, [rows, selected, setSelected]);
  function extend(from: string, to: string) {
    range.current ??= { start: from, base: selected };
    anchor.current = range.current.start;
    setSelected(rangeSelection(rows, range.current.base, to, range.current.start, true));
  }
  return { toggle, extend, reset };
}
