import { CircleAlert, ListChecks, RotateCcw } from "lucide-react";
import { startTransition, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useOptimistic, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { activeIssueStages, emptyFeedbackIssueListProjection, feedbackIssueListEffectiveSort, issueDueWindow } from "../contracts/issueList";
import { feedbackIssueHref } from "../contracts/links";
import type { FeedbackEditReceipt, FeedbackIssueReadModelData, FeedbackOrderInput, FeedbackWebIssue, IssueSavedView } from "../contracts";
import { apiJson, bulkEditIssues, FeedbackWebApiError, feedbackMutationFailureMessage, submitFeedbackFollowUp } from "./api";
import { canAddChild, newChild } from "./IssueChildren";
import { activeFilters, changeFilter } from "./model/filters";
import { inboxSelection } from "./model/inboxSelection";
import { registerIssueCommandContext, type IssueCommandActionId } from "./model/issueCommandContext";
import { invalidateCachedIssue, prefetchIssueDetail } from "./model/issueDetailCache";
import { bulkActionPatch, bulkSummary, milestonesToClear } from "./model/issueEdits";
import { applyIssueOptimisticWrites, enqueueIssueWrite, runSerializedBulkWrite, runSerializedIssueWrite, useIssueWriteRevision } from "./model/issueWriteQueue";
import { useFeedbackWebHost, type FeedbackWebSession } from "./runtime";
import { IssueSkeleton } from "./IssueGlyphs";
import { useIssueColumns } from "./model/columns";
import { IssueToolbar } from "./IssueToolbar";
import { IssueRows, IssueSelection, type BoardDropPosition, type EditSelection } from "./IssueRows";
import { canBulkEdit, canEditIssueField, issueFields, IssuePropertyMenu, useIssueMobile } from "./IssueProperties";
import { IssueDetailPanel } from "./IssueDetailPanel";
import { IssueInsightsPanel } from "./IssueInsightsPanel";
import { SavedViews, useSavedViews } from "./IssueViews";
import {
  issueGroups, optimisticItems, type MoveAction, withChanges, workbenchLocation, type QueryChanges, type WorkbenchLocation,
} from "./model/workbench";
import { copyIssue, copyIssueBranch, IssueQuickMenu, type QuickTarget } from "./IssueQuickMenu";
import { useManualOrder } from "./model/manualOrder";
import { useRangeSelect } from "./model/rangeSelect";
import { issueShortcut, shortcutField } from "./shortcuts";

function useWorkbenchList(query: string, invalidationKey: string, userId: string) {
  const [snapshot, setSnapshot] = useState<{ query: string; data: FeedbackIssueReadModelData }>();
  const data = snapshot?.data;
  const switching = Boolean(snapshot && snapshot.query !== query);
  const [error, setError] = useState("");
  const [version, setVersion] = useState(0);
  const writeRevision = useIssueWriteRevision();
  const revision = String(version);
  const timer = useRef<number | undefined>(undefined);
  const refresh = useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setVersion(value => value + 1), 120);
  }, []);

  const previousKey = useRef(invalidationKey);
  useEffect(() => {
    if (previousKey.current !== invalidationKey) refresh();
    previousKey.current = invalidationKey;
  }, [invalidationKey, refresh]);
  useEffect(() => {
    window.addEventListener("orf:issues-changed", refresh);
    return () => {
      window.removeEventListener("orf:issues-changed", refresh);
      window.clearTimeout(timer.current);
    };
  }, [refresh]);

  useEffect(() => {
    const controller = new AbortController();
    setError("");
    // A single projected result keeps collapsed counts, board columns and keyboard order complete.
    apiJson<FeedbackIssueReadModelData>(`/api/issues?${query}`, { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        if (!result.list) throw new Error("Missing list projection");
        setSnapshot({ query, data: result });
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setError("读取问题失败，请检查网络后重试");
      });
    return () => controller.abort();
  }, [query, revision]);

  const items = useMemo(
    () => (data ? optimisticItems(data, (issue) => applyIssueOptimisticWrites(userId, issue)) : []),
    [data, userId, writeRevision],
  );
  return { data, error, items, refresh, revision, switching };
}

function toggleMembership(ids: Set<string>, id: string) {
  const next = new Set(ids);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

// Values are keyed by the router's unique history entry. Returning from a detail
// restores the exact scroll coordinates without serializing issue data to disk.
type ListPosition = {
  top: number;
  left: number;
  columns: number[];
  collapsed: Set<string>;
  active?: string;
};
const positions = new Map<string, ListPosition>();

export function IssueWorkbench({ projectId }: { projectId?: string }) {
  const session = useFeedbackWebHost().useSession();
  if (!session.currentUser) return null;
  return <WorkbenchRoute key={session.currentUser.id} session={session} projectId={projectId} />;
}

function WorkbenchRoute({ session, projectId }: { session: FeedbackWebSession; projectId?: string }) {
  const { pathname } = useLocation();
  const [search, setParams] = useSearchParams();
  // Consecutive display changes must compose even while the router is rendering the first one.
  const [params, preview] = useOptimistic(search);
  const state = workbenchLocation(pathname, params, projectId);
  const savedId = params.get("saved");
  const views = useSavedViews(Boolean(savedId), session.currentUser?.id);
  const update = (changes: QueryChanges) => startTransition(() => {
    const next = withChanges(params, { state: null, view: state.view, ...changes });
    preview(next);
    setParams(next, { replace: true });
  });
  const showViews = savedId && (savedId === "1" || !(params.has("state") || params.has("view")));
  return (
    <div className="issue-workbench">
      {showViews ? <SavedViews savedId={savedId} data={views} /> : (
        <WorkbenchContent state={state} session={session} update={update}
          saved={views.views?.find((view) => view.id === savedId)} />
      )}
    </div>
  );
}

function WorkbenchContent({ state, session, update, saved }: {
  state: WorkbenchLocation;
  session: FeedbackWebSession;
  update: (changes: QueryChanges) => void;
  saved?: IssueSavedView;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const { board, group, insights, projectId, query, triage } = state;
  const userId = session.currentUser!.id;
  const { data, error, items, refresh, revision, switching } = useWorkbenchList(query, session.feedbackInvalidationKey, userId);
  const list = data?.list ?? emptyFeedbackIssueListProjection;
  const columns = useIssueColumns(userId, state.hiddenColumns, update, projectId);
  const mobile = useIssueMobile();
  const split = state.split && !mobile;
  const positionKey = `${session.currentUser?.id}/${location.key}`;
  const position = positions.get(positionKey);
  const [collapsed, setCollapsed] = useState(() => position?.collapsed ?? new Set<string>());
  const [cursor, setCursor] = useState(position?.active);
  const hoveredId = useRef<string | undefined>(undefined);
  const hover = useCallback((id?: string) => { hoveredId.current = id; }, []);
  const [selected, setSelected] = useState(new Set<string>());
  const [quick, setQuick] = useState<QuickTarget>();
  const [menu, setMenu] = useState<EditSelection>();
  const [now, setNow] = useState(Date.now);
  const [pendingOrder, setPendingOrder] = useState<{
    draggedId: string;
    targetId: string;
    position: BoardDropPosition;
    baseData: FeedbackIssueReadModelData | undefined;
  }>();
  const boardOrderPending = useRef(false);
  const container = useRef<HTMLDivElement>(null);
  const scrollToIndexRef = useRef<((index: number) => void) | null>(null);
  const search = useRef<HTMLButtonElement>(null);
  const ungrouped = !board && group === "none";
  const rowById = useCallback((id: string) => {
    const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(id)
      : id.replace(/["\\]/g, "\\$&");
    return container.current?.querySelector<HTMLElement>(`[data-issue="${escaped}"]`) ?? null;
  }, []);
  const visible = useMemo(() => {
    const filtered = items.filter(({ feedback }) => {
      if (projectId && feedback.projectId !== projectId) return false;
      if (state.view === "triage" || state.view === "closed") return feedback.stage === state.view;
      return state.view !== "open" || activeIssueStages.includes(feedback.stage);
    });
    if (!pendingOrder || pendingOrder.baseData !== data) return filtered;
    const fromIndex = filtered.findIndex(item => item.feedback.id === pendingOrder.draggedId);
    if (fromIndex < 0) return filtered;
    const reordered = [...filtered];
    const [dragged] = reordered.splice(fromIndex, 1);
    const targetIndex = reordered.findIndex(item => item.feedback.id === pendingOrder.targetId);
    if (targetIndex < 0) return filtered;
    reordered.splice(pendingOrder.position === "after" ? targetIndex + 1 : targetIndex, 0, dragged);
    return reordered;
  }, [items, projectId, state.view, pendingOrder, data]);
  const groups = useMemo(() => issueGroups(visible, group, board, state.triageColumn, data, projectId).map(section => ({
    ...section, folded: !board && !ungrouped && collapsed.has(section.key),
  })), [visible, group, board, state.triageColumn, data, projectId, ungrouped, collapsed]);
  const rows = useMemo(() => groups.flatMap(section => section.folded ? [] : section.items), [groups]);
  const issues = useMemo(() => rows.map(row => row.feedback), [rows]);
  const navKeys = useMemo(() => issues.map(issue => issue.issueKey), [issues]);
  const selectedIssues = useMemo(() => issues.filter(issue => selected.has(issue.id)), [issues, selected]);
  const quickSelection = quick && selected.has(quick.issue.id) ? selectedIssues : [];
  const activeIndex = issues.findIndex(issue => issue.id === cursor);
  const active = issues[!cursor && split ? 0 : activeIndex];
  const commandTargets = useMemo(
    () => (selectedIssues.length ? selectedIssues : active ? [active] : []),
    [selectedIssues, active],
  );
  const previous = useRef<FeedbackWebIssue[]>([]);
  const due = useMemo(() => issueDueWindow(new Date(now)), [now]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (pendingOrder && pendingOrder.baseData !== data) setPendingOrder(undefined);
  }, [data, pendingOrder]);

  const ready = Boolean(data && !(switching && error));
  useLayoutEffect(() => {
    setMenu(undefined);
    setQuick(undefined);
    setSelected(new Set());
    previous.current = [];
    hoveredId.current = undefined;
    setCursor(position?.active);
    container.current?.scrollTo(0, 0);
  }, [query]);
  useLayoutEffect(() => {
    if (switching || !ready) return;
    if (cursor && activeIndex < 0) {
      const adjacent = previous.current.length ? inboxSelection(cursor, previous.current, issues) : undefined;
      setCursor(adjacent ?? undefined);
    }
    previous.current = issues;
    if (selectedIssues.length !== selected.size) setSelected(new Set(selectedIssues.map(issue => issue.id)));
  }, [issues, switching, ready, cursor, activeIndex, selected]);

  const keyboardTarget = useRef<string | null>(cursor ?? null);
  const revealRow = useCallback((id: string, index: number) => {
    const reveal = () => {
      const row = rowById(id);
      if (!row) return false;
      row.scrollIntoView({ block: "nearest", inline: "nearest" });
      if (keyboardTarget.current === id) {
        keyboardTarget.current = null;
        row.focus({ preventScroll: true });
      }
      return true;
    };
    if (reveal()) return;
    scrollToIndexRef.current?.(index);
    const frameId = window.requestAnimationFrame(reveal);
    return () => window.cancelAnimationFrame(frameId);
  }, [rowById]);
  useLayoutEffect(() => {
    // Folding changes issue ordinals without moving focus away from the group button.
    if (!keyboardTarget.current && document.activeElement?.closest(".iw-group > header")) return;
    if (cursor && activeIndex >= 0) return revealRow(cursor, activeIndex);
  }, [cursor, activeIndex, split, revealRow]);
  useEffect(() => {
    if (!split || !active || switching) return;
    const index = activeIndex < 0 ? 0 : activeIndex;
    for (const key of [navKeys[index - 1], navKeys[index + 1]]) {
      if (key) void prefetchIssueDetail(userId, key);
    }
  }, [split, switching, active, activeIndex, navKeys, userId]);

  useLayoutEffect(() => {
    const node = container.current;
    if (!node || !position || !ready || switching || scrollToIndexRef.current) return;
    node.scrollTop = position.top;
    node.scrollLeft = position.left;
    node.querySelectorAll(".iw-items").forEach((column, i) => { column.scrollTop = position.columns[i] ?? 0; });
  }, [position, ready, switching]);

  const open = useCallback((issue: FeedbackWebIssue, fullPage = false, hash = "") => {
    if (split && !fullPage) {
      setCursor(issue.id);
      rowById(issue.id)?.focus({ preventScroll: true });
      return;
    }
    const node = container.current;
    if (node) {
      if (positions.size >= 20) positions.delete(positions.keys().next().value!);
      positions.set(positionKey, {
        top: node.scrollTop, left: node.scrollLeft, active: issue.id, collapsed,
        columns: Array.from(node.querySelectorAll(".iw-items"), (column) => column.scrollTop),
      });
    }
    navigate(feedbackIssueHref(issue.issueKey) + hash, { state: { issueReturn: location.pathname + location.search, issueListKeys: navKeys } });
  }, [collapsed, location.pathname, location.search, navigate, positionKey, split, navKeys, rowById]);

  const range = useRangeSelect(rows, selected, setSelected, query);
  const toggle = useCallback((id: string, shift = false) => {
    setCursor(id);
    range.toggle(id, shift);
  }, [range.toggle]);
  function clearSelection() {
    range.reset();
    setSelected(new Set());
  }
  const order = useManualOrder(rows, state, session.notify, refresh);
  const edit = useCallback((next: EditSelection) => {
    if (next.issues.length === 1) setCursor(next.issues[0].id);
    setMenu(next);
  }, []);

  async function move(issue: FeedbackWebIssue, action: MoveAction) {
    if (action.type === "setProject" && milestonesToClear([issue], action.projectId)) {
      if (!window.confirm("移至其他项目将清除原里程碑，确认移动？")) return;
      action = { ...action, clearMismatchedMilestone: true };
    }
    setCursor(issue.id);
    try {
      // The same serialized write queue handles board moves, triage shortcuts, and property edits.
      await enqueueIssueWrite({
        userId,
        issue,
        patch: bulkActionPatch(action, userId),
        execute: async (expectedVersion) => {
          const result = await bulkEditIssues({ items: [{ id: issue.id, expectedVersion }], action });
          const receipt = result.results[0];
          if (!receipt?.ok) throw new Error(receipt?.message ?? "更新失败，已撤回本次修改");
          return receipt;
        },
      });
    } catch (error) {
      session.notify(issue.issueKey + " " + feedbackMutationFailureMessage(error, "更新失败，已撤回本次修改"));
    } finally {
      window.dispatchEvent(new Event("orf:issues-changed"));
    }
  }

  async function assignToMe(targets: readonly FeedbackWebIssue[]) {
    if (!targets.length) return;
    if (targets.length === 1) {
      const [issue] = targets;
      if (!issue.capabilities.canChangeAssignee) {
        session.notify("当前账号没有权限指派负责人");
        return;
      }
      if (issue.assigneeUserId === userId) {
        session.notify("已指派给你");
        return;
      }
      setCursor(issue.id);
      try {
        const receipt = await enqueueIssueWrite({
          userId,
          issue,
          patch: (current) => ({ ...current, assigneeUserId: userId }),
          execute: (expectedVersion) => submitFeedbackFollowUp(issue.id, { expectedVersion, assigneeUserId: userId }),
        });
        session.notify(receipt.changed ? `已将 ${issue.issueKey} 指派给你` : "已指派给你");
      } catch (error) {
        session.notify(issue.issueKey + " " + feedbackMutationFailureMessage(error, "指派失败，请重试"));
      } finally {
        window.dispatchEvent(new Event("orf:issues-changed"));
      }
      return;
    }
    const action = { type: "setAssignee" as const, assigneeUserId: userId };
    try {
      const result = await runSerializedBulkWrite({
        userId,
        items: targets.map(({ id, version }) => ({ id, version })),
        patch: bulkActionPatch(action),
        execute: (resolvedItems) => bulkEditIssues({ items: resolvedItems, action }),
      });
      for (const item of targets) invalidateCachedIssue(userId, item.id);
      range.reset();
      setSelected(new Set(result.failed.map((item) => item.id)));
      session.notify(bulkSummary(result));
    } catch (error) {
      session.notify(feedbackMutationFailureMessage(error, "指派失败，请重试"));
    } finally {
      window.dispatchEvent(new Event("orf:issues-changed"));
    }
  }

  async function reorderInColumn(dragged: FeedbackWebIssue, target: FeedbackWebIssue, position: BoardDropPosition) {
    if (boardOrderPending.current || dragged.id === target.id) return;
    if (!dragged.capabilities.canSetPriority) {
      session.notify("当前账号没有权限调整问题顺序");
      return;
    }
    const effectiveSort = feedbackIssueListEffectiveSort(state.filters);
    if (effectiveSort === "manual") {
      const groupItems = groups.find(section => section.items.some(item => item.feedback.id === dragged.id))?.items;
      if (groupItems) {
        const fromIndex = groupItems.findIndex(item => item.feedback.id === dragged.id);
        const targetIndex = groupItems.findIndex(item => item.feedback.id === target.id);
        if (
          (position === "before" && fromIndex + 1 === targetIndex)
          || (position === "after" && fromIndex - 1 === targetIndex)
        ) {
          return;
        }
      }
    }
    boardOrderPending.current = true;
    setCursor(dragged.id);
    setPendingOrder({ draggedId: dragged.id, targetId: target.id, position, baseData: data });
    try {
      await runSerializedIssueWrite({
        userId,
        issueId: dragged.id,
        issueKey: dragged.issueKey,
        baseVersion: dragged.version,
        kind: "latest",
        execute: (expectedVersion) => apiJson<FeedbackEditReceipt>(
          `/api/issues/${encodeURIComponent(dragged.id)}/order`,
          {
            method: "PATCH",
            body: JSON.stringify({
              expectedVersion,
              beforeIssueId: position === "after" ? target.id : null,
              afterIssueId: position === "before" ? target.id : null,
              filtered: true,
              anchorMode: position === "after" ? "after_before" : "before_after",
              expectedAnchorSortOrder: target.sortOrder ?? null,
            } satisfies FeedbackOrderInput),
          },
        ),
      });
      if (effectiveSort !== "manual") {
        update(changeFilter(state, "sort", "manual"));
        session.notify("已调整顺序并切换为手动排序");
      } else {
        refresh();
      }
    } catch (error) {
      setPendingOrder(undefined);
      session.notify(error instanceof FeedbackWebApiError && error.status === 409
        ? "问题顺序已变化，正在刷新列表，请重新调整"
        : feedbackMutationFailureMessage(error, "无法调整问题顺序"));
      refresh();
    } finally {
      boardOrderPending.current = false;
    }
  }

  const executeCommandAction = useEffectEvent((action: IssueCommandActionId) => {
    const targets = commandTargets;
    if (switching || !targets.length) return;
    const bulk = targets.length > 1;
    const primary = targets[0];
    if (action === "assignToMe") {
      void assignToMe(targets);
      return;
    }
    if (action === "copyBranch") {
      void copyIssueBranch(primary, session.notify);
      return;
    }
    if (action === "copyKey") {
      void copyIssue(primary, false, session.notify);
      return;
    }
    if (action === "copyLink") {
      void copyIssue(primary, true, session.notify);
      return;
    }
    if (action === "addSubIssue") {
      if (!bulk && canAddChild(primary)) newChild(primary);
      return;
    }
    const row = !bulk ? rowById(primary.id) : null;
    const candidate = bulk
      ? container.current?.parentElement?.querySelector<HTMLElement>(`.iw-selection [data-field="${action}"]`)
        ?? container.current?.parentElement?.querySelector<HTMLElement>(".iw-selection")
      : row?.querySelector<HTMLElement>(`[data-field="${action}"]`) ?? row;
    const anchor = (candidate && candidate.offsetWidth ? candidate : candidate?.parentElement)
      ?? search.current
      ?? container.current;
    if (anchor) setMenu({ field: action, issues: targets, bulk, anchor });
  });

  useLayoutEffect(() => {
    if (switching || !commandTargets.length) return;
    const bulk = commandTargets.length > 1;
    const single = commandTargets[0];
    const availableActions: IssueCommandActionId[] = [];
    if (commandTargets.some((item) => item.capabilities.canChangeAssignee && item.assigneeUserId !== userId)) {
      availableActions.push("assignToMe");
    }
    for (const field of issueFields) {
      const allowed = bulk
        ? canBulkEdit(commandTargets, field)
        : canEditIssueField(single, field);
      if (allowed) availableActions.push(field);
    }
    if (!bulk) {
      availableActions.push("copyBranch", "copyKey", "copyLink");
      if (canAddChild(single)) availableActions.push("addSubIssue");
    }
    return registerIssueCommandContext({
      id: `workbench:${commandTargets.map((item) => item.id).join(",")}`,
      label: bulk ? `已选 ${commandTargets.length} 个问题` : `当前问题 · ${single.issueKey}`,
      availableActions,
      execute: executeCommandAction,
    });
  }, [commandTargets, switching, userId]);

  const onKey = useEffectEvent((event: KeyboardEvent) => {
    const key = issueShortcut(event);
    if (!key || menu || quick) return;
    if (key === "f" || key === "/") {
      event.preventDefault();
      search.current?.click();
      return;
    }
    if (key === "escape") {
      event.preventDefault();
      if (split) update({ split: "0" });
      else if (selected.size) clearSelection();
      else setCursor(undefined);
      return;
    }
    if (switching || !issues.length) return;
    // In split/triage preview mode, shortcuts always target the explicit previewed issue (never a stray hovered row).
    const index = activeIndex >= 0
      ? activeIndex
      : split
        ? 0
        : issues.findIndex(issue => issue.id === hoveredId.current);
    const current = issues[index];
    const rowAt = (i: number) => {
      const target = issues[i];
      return target ? rowById(target.id) : null;
    };
    if (key === "mod+a") {
      event.preventDefault();
      range.reset();
      setSelected(new Set(issues.map(issue => issue.id)));
      return;
    }
    if (key === "j" || key === "k" || key === "arrowdown" || key === "arrowup") {
      event.preventDefault();
      const step = key === "k" || key === "arrowup" ? -1 : 1;
      const start = index;
      const next = start < 0 ? (step < 0 ? issues.length - 1 : 0)
        : Math.min(issues.length - 1, Math.max(0, start + step));
      const id = issues[next].id;
      if (event.shiftKey) range.extend(issues[start]?.id ?? id, id);
      else range.reset();
      keyboardTarget.current = id;
      if (id === cursor) revealRow(id, next);
      else setCursor(id);
      return;
    }
    if (key === " " && !mobile && (current || split)) {
      event.preventDefault();
      if (current) setCursor(current.id);
      update({ split: split ? "0" : "1" });
      return;
    }
    if (key === "enter" && current) {
      event.preventDefault();
      open(current, true);
      return;
    }
    if (key === "x" && current) {
      event.preventDefault();
      toggle(current.id);
      return;
    }
    if (key === "i") {
      const targets = selectedIssues.length ? selectedIssues : current ? [current] : [];
      if (!targets.length) return;
      event.preventDefault();
      void assignToMe(targets);
      return;
    }
    if (key === "mod+shift+." || key === "mod+shift+c") {
      const target = selectedIssues.length === 1 ? selectedIssues[0] : current;
      if (!target) return;
      event.preventDefault();
      if (key === "mod+shift+.") void copyIssueBranch(target, session.notify);
      else void copyIssue(target, false, session.notify);
      return;
    }
    if (triage && current?.stage === "triage" && !selectedIssues.length && ["1", "2", "3"].includes(key)) {
      event.preventDefault();
      if (key === "2") {
        const anchor = rowAt(index) ?? search.current ?? container.current;
        if (anchor) edit({ field: "stage", issues: [current], anchor, duplicate: true });
      } else {
        void move(current, key === "1" ? { type: "setStatus", stage: "open" }
          : { type: "setStatus", stage: "closed", resolution: "not_needed" });
      }
      return;
    }
    const field = shortcutField(key);
    const bulk = selectedIssues.length > 0;
    if (!field || !(bulk ? selectedIssues : current ? [current] : []).some((item) => canEditIssueField(item, field))) return;
    event.preventDefault();
    const row = rowAt(index);
    const anchor = bulk
      ? container.current?.parentElement?.querySelector<HTMLElement>(`.iw-selection [data-field="${field}"]`)
      : row?.querySelector<HTMLElement>(`[data-field="${field}"]`) ?? row ?? search.current;
    if (anchor) edit({ field, bulk, anchor: anchor.offsetWidth ? anchor : anchor.parentElement!, issues: bulk ? selectedIssues : [current] });
  });
  useEffect(() => {
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const quickTargets = quick ? (quickSelection.length ? quickSelection : [quick.issue]) : [];
  const canQuickAssignToMe = quickTargets.some((item) => item.capabilities.canChangeAssignee && item.assigneeUserId !== userId);

  return (
    <>
      <IssueToolbar columns={columns} state={state} session={session} matchedCount={board ? rows.length : visible.length} data={data ?? {
        comments: [], feedback: [], projects: [...session.projects], users: [],
      }} mobile={mobile} saved={saved} update={update} searchButton={search} />
      {insights && <IssueInsightsPanel query={query} revision={revision} users={data?.users ?? []} />}
      {error && <div className="iw-error" role="alert">
        <CircleAlert size={16} /> {error}
        <button type="button" className="iw-control" onClick={refresh}><RotateCcw size={14} />重试</button>
      </div>}
      <div className="iw-panes" inert={switching} aria-busy={switching && !error} data-board={board} data-split={split && Boolean(active)} data-selecting={Boolean(selectedIssues.length)}>
        <div className={board ? "iw-board" : "iw-list"} ref={container} tabIndex={-1} aria-label={state.title}>
          {!ready && !error && <IssueSkeleton />}
          {ready && !visible.length && !board && (
            <div className="iw-quiet"><ListChecks size={28} />
              {projectId && !list.counts.all && !activeFilters(state).length ? "还没有项目问题，点击新建规划下一步工作"
                : triage && !list.counts.triage && state.view === "triage" ? "待分诊已清空" : "没有符合条件的问题"}
            </div>
          )}
          {ready && (visible.length > 0 || board) && <IssueRows order={order}
            quick={setQuick} hidden={columns.hidden} groups={groups} activeId={active?.id} selectedIds={selected} ungrouped={ungrouped}
            collapse={(key) => setCollapsed((current) => toggleMembership(current, key))}
            board={board} now={now} due={due} move={move}
            reorderInColumn={reorderInColumn}
            scrollContainerRef={container}
            initialScrollTop={position?.top}
            scrollToIndexRef={scrollToIndexRef}
            hover={hover}
            toggle={toggle}
            open={open} edit={edit} />}
        </div>
        {ready && split && active && <div className="iw-preview">
          <IssueDetailPanel key={active.id} idOrKey={active.issueKey} navKeys={navKeys} onClose={() => update({ split: "0" })} />
        </div>}
        {selectedIssues.length > 0 && <IssueSelection issues={selectedIssues} edit={edit} clear={clearSelection} />}
      </div>
      {quick && <IssueQuickMenu target={quick} selection={quickSelection} select={() => toggle(quick.issue.id)}
        assignToMe={canQuickAssignToMe ? () => void assignToMe(quickTargets) : undefined}
        close={() => setQuick(undefined)}
        edit={field => edit({ field, bulk: !!quickSelection.length, issues: quickSelection.length ? quickSelection : [quick.issue], anchor: quick.anchor, point: quick.point })} />}
      {menu && <IssuePropertyMenu {...menu} projects={data?.projects} labels={list.labelOptions.map(({ value }) => value)}
        onBulkSaved={failed => {
          range.reset();
          setSelected(new Set(failed));
        }}
        onClose={() => {
          if (document.activeElement === menu.anchor || document.activeElement?.closest(".issue-picker")) {
            menu.anchor.closest<HTMLElement>(".iw-row")?.focus({ preventScroll: true });
          }
          setMenu(undefined);
        }} />}
    </>
  );
}

