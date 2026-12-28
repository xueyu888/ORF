import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { IssueGroup } from "./workbench";

const VIRTUAL_THRESHOLD = 80;
const OVERSCAN = 12;
const MIN_WINDOW = 32;

type Group = IssueGroup & { folded: boolean };
type Heights = { row: number; header: number; empty: number };

function indexGroups(groups: Group[], ungrouped: boolean, heights: Heights) {
  // The viewport counts headers and hints. Keyboard navigation counts only visible issues.
  const offsets = [0];
  const issueTops: number[] = [];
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
      if (!group.items.length) append(heights.empty);
      for (let i = 0; i < group.items.length; i++) {
        issueTops.push(top);
        append(heights.row);
      }
    }
    return { group, start, firstRow, end: offsets.length - 1 };
  });
  return { sections, offsets, issueTops };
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
  groups: Group[];
  ungrouped: boolean;
  scrollContainerRef: RefObject<HTMLElement | null>;
  scrollToIndexRef: RefObject<((index: number) => void) | null>;
  initialScrollTop?: number;
};

export function useVirtualRows({
  groups, ungrouped, enabled, columnKey, scrollContainerRef, scrollToIndexRef, initialScrollTop,
}: VirtualRowsOptions & { enabled: boolean; columnKey: string }) {
  const [heights, setHeights] = useState<Heights>({ row: 44, header: 36, empty: 320 });
  const [range, setRange] = useState({ start: 0, end: MIN_WINDOW });
  const layout = useMemo(() => {
    if (!enabled) return;
    const index = indexGroups(groups, ungrouped, heights);
    if (index.offsets.length - 1 > VIRTUAL_THRESHOLD) return index;
  }, [enabled, groups, ungrouped, heights]);
  const restoreTop = useRef(layout ? initialScrollTop : undefined);

  useLayoutEffect(() => {
    const node = scrollContainerRef.current;
    if (!node || !layout) return;

    const syncWindow = () => {
      const { offsets } = layout;
      const first = indexAt(offsets, node.scrollTop);
      const last = indexAt(offsets, node.scrollTop + node.clientHeight);
      const size = Math.min(offsets.length - 1, Math.max(MIN_WINDOW, last - first + 1 + 2 * OVERSCAN));
      const start = Math.max(0, Math.min(first - OVERSCAN, offsets.length - 1 - size));
      const end = start + size;
      setRange(prev => prev.start === start && prev.end === end ? prev : { start, end });
    };
    scrollToIndexRef.current = index => {
      const top = layout.issueTops[index];
      if (top === undefined) return;
      const bottom = top + heights.row;
      if (top < node.scrollTop) node.scrollTop = top;
      else if (bottom > node.scrollTop + node.clientHeight) node.scrollTop = bottom - node.clientHeight;
      syncWindow();
    };

    const measure = () => {
      const row = node.querySelector(".iw-row")?.getBoundingClientRect().height || heights.row;
      const header = parseFloat(getComputedStyle(node).getPropertyValue("--iw-group-height")) || heights.header;
      const empty = node.querySelector(".iw-quiet")?.getBoundingClientRect().height || heights.empty;
      if (row !== heights.row || header !== heights.header || empty !== heights.empty) {
        setHeights({ row, header, empty });
        return;
      }
      // Restoring before the measured spacers commit would clamp a deep link to the estimated height.
      if (restoreTop.current !== undefined) {
        node.scrollTop = restoreTop.current;
        restoreTop.current = undefined;
      }
      syncWindow();
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    if (observer) observer.observe(node);
    else window.addEventListener("resize", measure);
    node.addEventListener("scroll", syncWindow, { passive: true });
    return () => {
      scrollToIndexRef.current = null;
      observer?.disconnect();
      window.removeEventListener("resize", measure);
      node.removeEventListener("scroll", syncWindow);
    };
  }, [layout, heights, columnKey, scrollContainerRef, scrollToIndexRef]);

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
