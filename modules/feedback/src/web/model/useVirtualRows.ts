import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { IssueGroup } from "./workbench";

const VIRTUAL_THRESHOLD = 80;
const OVERSCAN = 12;
const MIN_WINDOW = 32;

type Group = IssueGroup & { folded: boolean };
type Heights = { row: number; header: number };
type ScrollAnchor = { index: number; offset: number };

function indexGroups(groups: Group[], ungrouped: boolean, heights: Heights) {
  // Issues and group headers share one physical offset index.
  const offsets = [0];
  const issueIndices = new Map<string, number>();
  let top = 0;
  function append(height: number) {
    top += height;
    offsets.push(top);
  }
  const sections = groups.map(group => {
    const start = offsets.length - 1;
    if (!ungrouped) append(heights.header);
    const firstRow = offsets.length - 1;
    if (!group.folded) {
      for (const { feedback } of group.items) {
        issueIndices.set(feedback.id, offsets.length - 1);
        append(heights.row);
      }
    }
    return { group, start, firstRow, end: offsets.length - 1 };
  });
  return { sections, offsets, issueIndices };
}

function indexAt(offsets: number[], y: number) {
  let low = 0;
  let high = offsets.length - 1;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (offsets[mid + 1] <= y) low = mid + 1;
    else high = mid;
  }
  return low;
}

export type VirtualRowsOptions = {
  layout: "list" | "queue" | "board";
  groups: Group[];
  ungrouped: boolean;
  scrollContainerRef: RefObject<HTMLElement | null>;
  scrollToIssueRef: RefObject<((id: string) => void) | null>;
  initialScrollTop?: number;
};

export function useVirtualRows({
  groups, ungrouped, enabled, layout: rowLayout, scrollContainerRef, scrollToIssueRef, initialScrollTop,
}: VirtualRowsOptions & { enabled: boolean }) {
  const [heights, setHeights] = useState<Heights>({ row: 40, header: 36 });
  const [range, setRange] = useState({ start: 0, end: MIN_WINDOW });
  const layout = useMemo(() => {
    if (!enabled) return;
    const index = indexGroups(groups, ungrouped, heights);
    if (index.offsets.length - 1 > VIRTUAL_THRESHOLD) return index;
  }, [enabled, groups, ungrouped, heights]);
  const restore = useRef<ScrollAnchor | undefined>(
    layout && initialScrollTop !== undefined ? { index: 0, offset: initialScrollTop } : undefined,
  );
  // A shorter row can clamp scrollTop before the resize observer sees the new layout.
  const viewport = useRef<{ top: number; height: number } | undefined>(undefined);

  useLayoutEffect(() => {
    const node = scrollContainerRef.current;
    if (!node || !layout) {
      viewport.current = undefined;
      return;
    }

    const syncWindow = () => {
      if (restore.current) return;
      viewport.current = { top: node.scrollTop, height: node.clientHeight };
      const { offsets } = layout;
      const first = indexAt(offsets, node.scrollTop);
      const last = indexAt(offsets, node.scrollTop + node.clientHeight);
      const size = Math.min(offsets.length - 1, Math.max(MIN_WINDOW, last - first + 1 + 2 * OVERSCAN));
      const start = Math.max(0, Math.min(first - OVERSCAN, offsets.length - 1 - size));
      const end = start + size;
      setRange(prev => prev.start === start && prev.end === end ? prev : { start, end });
    };
    scrollToIssueRef.current = id => {
      const index = layout.issueIndices.get(id);
      if (index === undefined) return;
      const top = layout.offsets[index];
      const bottom = top + heights.row;
      if (top < node.scrollTop) node.scrollTop = top;
      else if (bottom > node.scrollTop + node.clientHeight) node.scrollTop = bottom - node.clientHeight;
      syncWindow();
    };

    const measure = () => {
      const style = getComputedStyle(node);
      const row = node.querySelector(".iw-row")?.getBoundingClientRect().height
        || parseFloat(style.getPropertyValue("--iw-row-height")) || heights.row;
      const header = node.querySelector(".iw-group > header")?.getBoundingClientRect().height
        || parseFloat(style.getPropertyValue("--iw-group-height")) || heights.header;
      const { offsets, issueIndices } = layout;
      if (row !== heights.row || header !== heights.header) {
        // Keep a visible cursor at the same screen position. Otherwise anchor the first visible entry.
        const id = node.querySelector<HTMLElement>('.iw-row[data-active="true"]')?.dataset.issue;
        const active = id ? issueIndices.get(id) : undefined;
        const { top, height } = viewport.current ?? { top: node.scrollTop, height: node.clientHeight };
        const focused = active !== undefined && offsets[active] >= top && offsets[active] < top + height;
        const index = focused ? active : indexAt(offsets, top);
        const offset = top - offsets[index];
        const bottom = offsets.length - 1;
        restore.current ??= top > 0 && top + height >= offsets[bottom] - 1
          ? { index: bottom, offset: -node.clientHeight }
          : { index, offset: focused ? Math.max(offset, row - node.clientHeight) : Math.min(offset, row - 1) };
        setHeights({ row, header });
        return;
      }
      // Wait for the measured spacers before restoring deep positions.
      if (restore.current) {
        const { index, offset } = restore.current;
        node.scrollTop = (offsets[index] ?? 0) + offset;
        restore.current = undefined;
      }
      syncWindow();
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    if (observer) {
      observer.observe(node);
      const row = node.querySelector(".iw-row");
      if (row) observer.observe(row);
    }
    // Media queries apply before the browser dispatches the resulting scroll event.
    window.addEventListener("resize", measure);
    node.addEventListener("scroll", syncWindow, { passive: true });
    return () => {
      scrollToIssueRef.current = null;
      observer?.disconnect();
      window.removeEventListener("resize", measure);
      node.removeEventListener("scroll", syncWindow);
    };
  }, [layout, heights, rowLayout, scrollContainerRef, scrollToIssueRef]);

  if (!layout) return {
    sections: groups.map(group => ({ group, showHeader: !ungrouped, items: group.items })),
    topSpacer: 0, bottomSpacer: 0,
  };

  const { offsets, sections } = layout;
  const end = Math.min(range.end, offsets.length - 1);
  const start = Math.min(range.start, end - MIN_WINDOW);
  return {
    sections: sections.filter(section => section.end > start && section.start < end)
      .map(section => ({
        group: section.group,
        showHeader: !ungrouped && section.start >= start,
        items: section.group.items.slice(Math.max(0, start - section.firstRow), Math.max(0, end - section.firstRow)),
      })),
    topSpacer: offsets[start],
    bottomSpacer: offsets[offsets.length - 1] - offsets[end],
  };
}
