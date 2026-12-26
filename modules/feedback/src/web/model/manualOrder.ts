import { useLayoutEffect, useRef, type ButtonHTMLAttributes, type HTMLAttributes } from "react";
import { feedbackIssueListEffectiveSort, type FeedbackIssueListItem, type FeedbackOrderInput, type FeedbackWebIssue } from "../../contracts";
import { apiRequest, feedbackMutationFailureMessage, FeedbackWebApiError } from "../api";
import { activeFilters } from "./filters";
import type { WorkbenchLocation } from "./workbench";

export function manualOrderInput(
  rows: readonly FeedbackIssueListItem[], from: number, to: number, filtered: boolean,
): FeedbackOrderInput | null {
  if (from === to || !rows[from] || !rows[to]) return null;
  const down = from < to;
  const target = rows[to].feedback;
  return {
    expectedVersion: rows[from].feedback.version,
    beforeIssueId: rows[down ? to : to - 1]?.feedback.id ?? null,
    afterIssueId: rows[down ? to + 1 : to]?.feedback.id ?? null,
    filtered,
    ...(filtered ? {
      anchorMode: down ? "after_before" : "before_after",
      expectedAnchorSortOrder: target.sortOrder ?? null,
    } : {}),
  };
}

export type ManualOrder = {
  row(id: string): HTMLAttributes<HTMLElement>;
  handle(issue: FeedbackWebIssue): ButtonHTMLAttributes<HTMLButtonElement>;
};

type Drag = { pointer: number; from: number; target?: HTMLElement };

export function useManualOrder(
  rows: readonly FeedbackIssueListItem[], state: WorkbenchLocation, notify: (message: string) => void, refresh: () => void,
): ManualOrder | undefined {
  const drag = useRef<Drag | null>(null);
  const pending = useRef(false);
  function cancel() {
    if (drag.current?.target) delete drag.current.target.dataset.orderDrop;
    drag.current = null;
  }
  useLayoutEffect(() => cancel, [rows, state.query]);
  if (state.board || state.group !== "none" || feedbackIssueListEffectiveSort(state.filters) !== "manual") return;
  const filtered = state.view !== "all" || Boolean(state.projectId) || activeFilters(state).length > 0;
  const position = (id?: string) => rows.findIndex(item => item.feedback.id === id);

  async function move(from: number, to: number) {
    const input = manualOrderInput(rows, from, to, filtered);
    if (pending.current || !input || !rows[from].feedback.capabilities.canSetPriority) return;
    pending.current = true;
    try {
      await apiRequest(`/api/issues/${encodeURIComponent(rows[from].feedback.id)}/order`, {
        method: "PATCH", body: JSON.stringify(input),
      });
    } catch (error) {
      notify(error instanceof FeedbackWebApiError && error.status === 409
        ? "问题顺序已变化，正在刷新列表，请重新调整" : feedbackMutationFailureMessage(error, "无法调整问题顺序"));
    } finally {
      pending.current = false;
      refresh();
    }
  }

  return {
    row: id => ({
      onKeyDown(event) {
        if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
          (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
        event.preventDefault();
        if (event.repeat) return;
        const from = position(id);
        void move(from, from + (event.key === "ArrowDown" ? 1 : -1));
      },
    }),
    handle: issue => ({
      className: "iw-order-handle",
      disabled: !issue.capabilities.canSetPriority,
      title: "拖动调整团队共享顺序，也可按 Alt + ↑ / ↓",
      "aria-label": `调整 ${issue.issueKey} 的团队顺序`,
      "aria-keyshortcuts": "Alt+ArrowUp Alt+ArrowDown",
      onContextMenu(event) { event.preventDefault(); event.stopPropagation(); },
      onPointerDown(event) {
        if (!event.isPrimary || event.button !== 0 || pending.current) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { pointer: event.pointerId, from: position(issue.id) };
      },
      onPointerMove(event) {
        const active = drag.current;
        if (!active || active.pointer !== event.pointerId) return;
        const list = event.currentTarget.closest(".iw-list");
        const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>(".iw-row");
        if (active.target) delete active.target.dataset.orderDrop;
        const to = position(target?.dataset.issue);
        active.target = target && list?.contains(target) && to >= 0 && to !== active.from ? target : undefined;
        if (active.target) active.target.dataset.orderDrop = to > active.from ? "after" : "before";
        if (list) {
          const bounds = list.getBoundingClientRect();
          if (event.clientY > bounds.bottom - 24) list.scrollTop += 16;
          if (event.clientY < bounds.top + 24) list.scrollTop -= 16;
        }
      },
      onPointerUp(event) {
        const active = drag.current;
        if (!active || active.pointer !== event.pointerId) return;
        if (active.target) void move(active.from, position(active.target.dataset.issue));
        cancel();
      },
      onLostPointerCapture: cancel,
      onPointerCancel: cancel,
    }),
  };
}
