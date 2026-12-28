import { CircleAlert, ListChecks, Plus, RotateCcw, Sparkles } from "lucide-react";
import { startTransition, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useOptimistic, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { activeIssueStages, emptyFeedbackIssueListProjection, feedbackIssueListEffectiveSort, issueDueWindow } from "../contracts/issueList";
import { feedbackIssueHref } from "../contracts/links";
import type { FeedbackEditReceipt, FeedbackIssueReadModelData, FeedbackOrderInput, FeedbackWebIssue, IssueSavedView } from "../contracts";
import { apiJson, bulkEditIssues, FeedbackWebApiError, feedbackMutationFailureMessage, submitFeedbackFollowUp } from "./api";
import { canAddChild, newChild } from "./IssueChildren";
import { openIssueComposer } from "./compose";
import { activeFilters, changeFilter, clearFilters } from "./model/filters";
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
import {
  canBulkEdit, canEditIssueField, IssueCloseDialog, issueCloseWarning, issueFields, IssuePropertyMenu, useIssueMobile,
  type IssueCloseWarning,
} from "./IssueProperties";
import { IssueDetailPanel } from "./IssueDetailPanel";
import { IssueInsightsPanel } from "./IssueInsightsPanel";
import { SavedViews, useSavedViews } from "./IssueViews";
import {
  adjacentBoardIssue, clearReturnListPositions, consumeListPosition, issueGroups, optimisticItems, saveListPosition,
  type ListPosition, type MoveAction, viewNames, withChanges, workbenchLocation, type QueryChanges, type WorkbenchLocation,
} from "./model/workbench";
import { copyIssue, copyIssueBranch, IssueQuickMenu, type QuickTarget } from "./IssueQuickMenu";
import { useManualOrder } from "./model/manualOrder";
import { useRangeSelect } from "./model/rangeSelect";
import { isTriageAction, issueShortcut, shortcutField, triageActions, triageShortcut, type TriageAction } from "./shortcuts";

type WorkbenchOverlay =
  | { type: "quick"; target: QuickTarget }
  | { type: "property"; selection: EditSelection }
  | { type: "confirmClose"; issue: FeedbackWebIssue; action: Extract<MoveAction, { type: "setStatus" }>; warning: IssueCloseWarning };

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
  const rowLayout = board ? "board" : triage || split ? "queue" : "list";
  const sourceLabel = projectId ? (data?.projects ?? session.projects).find(project => project.id === projectId)?.name ?? "项目"
    : triage ? viewNames[state.view] : state.title;
  const sourcePath = location.pathname + location.search;
  const [initialPosition] = useState<ListPosition | undefined>(() =>
    consumeListPosition(userId, location.key, sourcePath),
  );
  const pendingScrollRestore = useRef<ListPosition | undefined>(initialPosition);
  const [initialScrollTop, setInitialScrollTop] = useState<number | undefined>(() => initialPosition?.top);
  const [collapsed, setCollapsed] = useState(() => initialPosition?.collapsed ? new Set(initialPosition.collapsed) : new Set<string>());
  const [cursor, setCursor] = useState(initialPosition?.active);
  const hoveredId = useRef<string | undefined>(undefined);
  const hover = useCallback((id?: string) => { hoveredId.current = id; }, []);
  const [selected, setSelected] = useState(() => initialPosition?.selected ? new Set(initialPosition.selected) : new Set<string>());
  const [overlay, setOverlay] = useState<WorkbenchOverlay>();
  const quick = overlay?.type === "quick" ? overlay.target : undefined;
  const menu = overlay?.type === "property" ? overlay.selection : undefined;
  const closing = overlay?.type === "confirmClose" ? overlay : undefined;
  const declining = closing?.action.resolution === "not_needed";
  const openQuick = useCallback((target: QuickTarget) => setOverlay({ type: "quick", target }), []);
  const closeOverlay = () => setOverlay(undefined);
  const [now, setNow] = useState(Date.now);
  const [pendingOrder, setPendingOrder] = useState<{
    draggedId: string;
    targetId: string;
    position: BoardDropPosition;
    baseData: FeedbackIssueReadModelData | undefined;
  }>();
  const boardOrderPending = useRef(false);
  const container = useRef<HTMLDivElement>(null);
  const scrollToIssueRef = useRef<((id: string) => void) | null>(null);
  const search = useRef<HTMLButtonElement>(null);
  const filter = useRef<HTMLButtonElement>(null);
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
  const triageTarget = !selectedIssues.length && active?.stage === "triage" && active.capabilities.canView ? active : undefined;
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
  const keyboardTarget = useRef<string | null>(null);
  const mountedQuery = useRef(query);
  useLayoutEffect(() => {
    if (mountedQuery.current === query) return;
    mountedQuery.current = query;
    pendingScrollRestore.current = undefined;
    setInitialScrollTop(undefined);
    setOverlay(undefined);
    setSelected(new Set());
    previous.current = [];
    keyboardTarget.current = null;
    hoveredId.current = undefined;
    setCursor(undefined);
    container.current?.scrollTo(0, 0);
  }, [query]);
  useLayoutEffect(() => {
    if (switching || !ready) return;
    if (!cursor && split && active) {
      // Pin the implicit first preview too, so an arriving or reordered issue cannot replace it.
      setCursor(active.id);
    } else if (cursor && activeIndex < 0) {
      const adjacent = previous.current.length ? inboxSelection(cursor, previous.current, issues) : undefined;
      // A local decision changes the projected stage before the server refresh removes the item.
      if (adjacent && state.view === "triage" && items.some(({ feedback }) =>
        feedback.id === cursor && feedback.stage !== "triage")) keyboardTarget.current = adjacent;
      setCursor(adjacent ?? undefined);
    }
    previous.current = issues;
    if (selectedIssues.length !== selected.size) setSelected(new Set(selectedIssues.map(issue => issue.id)));
  }, [issues, items, switching, ready, cursor, activeIndex, selected, split, active, state.view]);

  const revealRow = useCallback((id: string) => {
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
    scrollToIssueRef.current?.(id);
    const frameId = window.requestAnimationFrame(reveal);
    return () => window.cancelAnimationFrame(frameId);
  }, [rowById]);
  useLayoutEffect(() => {
    if (cursor && keyboardTarget.current === cursor) return revealRow(cursor);
  }, [cursor, revealRow]);
  useEffect(() => {
    if (!split || !active || switching) return;
    const index = activeIndex < 0 ? 0 : activeIndex;
    for (const key of [navKeys[index - 1], navKeys[index + 1]]) {
      if (key) void prefetchIssueDetail(userId, key);
    }
  }, [split, switching, active, activeIndex, navKeys, userId]);

  useLayoutEffect(() => {
    const node = container.current;
    const restore = pendingScrollRestore.current;
    if (!node || !restore || !ready || switching || scrollToIssueRef.current) return;
    pendingScrollRestore.current = undefined;
    node.scrollTop = restore.top;
    node.scrollLeft = restore.left;
    node.querySelectorAll(".iw-items").forEach((column, i) => { column.scrollTop = restore.columns[i] ?? 0; });
  }, [ready, switching]);

  const open = useCallback((issue: FeedbackWebIssue, fullPage = false, hash = "") => {
    if (split && !fullPage) {
      setCursor(issue.id);
      return;
    }
    const node = container.current;
    if (node) {
      saveListPosition(userId, location.key, sourcePath, {
        top: node.scrollTop, left: node.scrollLeft, active: issue.id,
        collapsed: new Set(collapsed), selected: new Set(selected),
        columns: Array.from(node.querySelectorAll(".iw-items"), (column) => column.scrollTop),
      });
    } else {
      clearReturnListPositions(userId, sourcePath);
    }
    navigate(feedbackIssueHref(issue.issueKey) + hash, {
      state: { issueReturn: sourcePath, issueReturnLabel: sourceLabel, issueListKeys: navKeys },
    });
  }, [collapsed, selected, sourcePath, sourceLabel, navigate, userId, location.key, split, navKeys]);

  function updateToolbar(changes: QueryChanges) {
    const node = container.current;
    if (changes.split === "1" && !cursor && node?.scrollTop) {
      const top = node.getBoundingClientRect().top;
      const first = Array.from(node.querySelectorAll<HTMLElement>(".iw-row")).find(row => row.getBoundingClientRect().top >= top);
      if (first) setCursor(first.dataset.issue);
    }
    update(changes);
  }

  const range = useRangeSelect(rows, selected, setSelected, query);
  function clearSelection() {
    range.reset();
    setSelected(new Set());
  }
  const order = useManualOrder(rows, state, session.notify, refresh);
  const edit = useCallback((next: EditSelection) => {
    if (next.mode !== "bulk" && next.issues.length === 1) setCursor(next.issues[0].id);
    setOverlay({ type: "property", selection: next });
  }, []);

  function move(issue: FeedbackWebIssue, action: MoveAction) {
    if (action.type === "setStatus") {
      const warning = issueCloseWarning([issue], action.stage);
      if (warning) return setOverlay({ type: "confirmClose", issue, action, warning });
    }
    if (action.type === "setProject" && milestonesToClear([issue], action.projectId)) {
      if (!window.confirm("移至其他项目将清除原里程碑，确认移动？")) return;
      action = { ...action, clearMismatchedMilestone: true };
    }
    void commitMove(issue, action);
  }

  async function commitMove(issue: FeedbackWebIssue, action: MoveAction) {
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

  function runTriage(action: TriageAction) {
    const issue = triageTarget;
    const focused = document.activeElement?.closest<HTMLElement>(".iw-row")?.dataset.issue;
    if (!issue || (focused && focused !== issue.id)) return;
    switch (action) {
      case "triageAccept":
        return move(issue, { type: "setStatus", stage: "open" });
      case "triageDecline":
        return move(issue, { type: "setStatus", stage: "closed", resolution: "not_needed" });
      case "triageAcceptAndAssign":
      case "triageDuplicate": {
        const anchor = rowById(issue.id) ?? search.current;
        if (!anchor) return;
        const target = { issues: [issue], anchor };
        edit(action === "triageDuplicate"
          ? { ...target, field: "stage", mode: "duplicate" }
          : { ...target, field: "assignee", mode: "triageAssign" });
      }
    }
  }

  function editField(field: EditSelection["field"], targets: FeedbackWebIssue[], bulk: boolean) {
    const owner = bulk
      ? container.current?.parentElement?.querySelector<HTMLElement>(".iw-selection")
      : rowById(targets[0].id);
    const button = owner?.querySelector<HTMLElement>(`[data-field="${field}"]`);
    const anchor = button?.offsetWidth ? button : owner ?? search.current;
    if (anchor) edit({ field, issues: targets, mode: bulk ? "bulk" : undefined, anchor });
  }

  const executeCommandAction = useEffectEvent((action: IssueCommandActionId) => {
    const targets = commandTargets;
    if (switching || !targets.length) return;
    const bulk = targets.length > 1;
    const primary = targets[0];
    if (isTriageAction(action)) return runTriage(action);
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
    editField(action, targets, bulk);
  });

  useLayoutEffect(() => {
    if (switching || !commandTargets.length) return;
    const bulk = commandTargets.length > 1;
    const single = commandTargets[0];
    const availableActions: IssueCommandActionId[] = triageTarget ? [...triageActions] : [];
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
      label: bulk ? `已选 ${commandTargets.length} 个问题`
        : `${selectedIssues.length ? "已选问题" : "当前问题"} · ${single.issueKey}`,
      availableActions,
      execute: executeCommandAction,
    });
  }, [commandTargets, selectedIssues.length, switching, triageTarget, userId]);

  const onKey = useEffectEvent((event: KeyboardEvent) => {
    const key = issueShortcut(event);
    if (!key || overlay) return;
    if (key === "f" || key === "/") {
      event.preventDefault();
      (key === "f" ? filter : search).current?.click();
      return;
    }
    if (key === "escape") {
      event.preventDefault();
      if (selected.size) clearSelection();
      else if (split) update({ split: "0" });
      else {
        const focused = document.activeElement;
        if (cursor && focused instanceof HTMLElement && rowById(cursor)?.contains(focused)) focused.blur();
        setCursor(undefined);
      }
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
    if (key === "mod+a") {
      event.preventDefault();
      range.reset();
      setSelected(new Set(issues.map(issue => issue.id)));
      return;
    }
    const across = board && (key === "arrowleft" || key === "arrowright");
    if (across || key === "j" || key === "k" || key === "arrowdown" || key === "arrowup") {
      event.preventDefault();
      const step = key === "k" || key === "arrowup" || key === "arrowleft" ? -1 : 1;
      const target = !current ? issues[step < 0 ? issues.length - 1 : 0]
        : across ? adjacentBoardIssue(groups, current.id, step)
        : issues[Math.min(issues.length - 1, Math.max(0, index + step))];
      if (!target) return;
      const { id } = target;
      if (event.shiftKey) range.extend(current?.id ?? id, id);
      else range.reset();
      keyboardTarget.current = id;
      if (id === cursor) revealRow(id);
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
      setCursor(current.id);
      range.toggle(current.id);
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
    const action = triageShortcut(key);
    if (action && triageTarget) {
      event.preventDefault();
      runTriage(action);
      return;
    }
    const field = shortcutField(key);
    const bulk = selectedIssues.length > 0;
    if (!field || !(bulk ? canBulkEdit(selectedIssues, field) : current && canEditIssueField(current, field))) return;
    event.preventDefault();
    editField(field, bulk ? selectedIssues : [current], bulk);
  });
  useEffect(() => {
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const quickTargets = quick ? (quickSelection.length ? quickSelection : [quick.issue]) : [];
  const canQuickAssignToMe = quickTargets.some((item) => item.capabilities.canChangeAssignee && item.assigneeUserId !== userId);
  const empty = ready && !switching && !error && !visible.length;
  const filtered = empty && activeFilters(state).length > 0;

  return (
    <>
      <IssueToolbar columns={columns} state={state} session={session} matchedCount={board ? rows.length : visible.length} data={data ?? {
        comments: [], feedback: [], projects: [...session.projects], users: [],
      }} mobile={mobile} saved={saved} update={updateToolbar} searchButton={search} filterButton={filter} />
      {insights && <IssueInsightsPanel query={query} revision={revision} users={data?.users ?? []} />}
      {error && <div className="iw-error" role="alert">
        <CircleAlert size={16} /> {error}
        <button type="button" className="iw-control" onClick={refresh}><RotateCcw size={14} />重试</button>
      </div>}
      <div className="iw-panes" inert={switching} aria-busy={switching && !error} data-board={board} data-split={split && Boolean(active)} data-selecting={Boolean(selectedIssues.length)}>
        <div className={board ? "iw-board" : "iw-list"} data-layout={rowLayout} ref={container} tabIndex={-1} aria-label={state.title}>
          {!ready && !error && <IssueSkeleton />}
          {empty && (
            <div className="iw-quiet" role="status">
              {filtered ? <>
                <ListChecks size={24} />没有符合当前筛选条件的问题
                <button type="button" className="iw-control" onClick={() => update(clearFilters(state))}>清除筛选</button>
              </> : state.view === "triage" ? <>
                <Sparkles size={24} className="iw-celebrate" />待分诊已清空
              </> : !list.counts.all ? <>
                <ListChecks size={24} />{projectId ? "项目还没有问题" : "还没有问题"}
                <button type="button" className="iw-control iw-create" onClick={() => openIssueComposer()}>
                  <Plus size={15} />新建问题
                </button>
              </> : <><ListChecks size={24} />当前视图暂无问题</>}
            </div>
          )}
          {ready && visible.length > 0 && <IssueRows order={order}
            quick={openQuick} hidden={columns.hidden} groups={groups} activeId={active?.id} selectedIds={selected} ungrouped={ungrouped}
            collapse={(key) => setCollapsed((current) => toggleMembership(current, key))}
            layout={rowLayout} now={now} due={due} move={move}
            reorderInColumn={reorderInColumn}
            scrollContainerRef={container}
            initialScrollTop={initialScrollTop}
            scrollToIssueRef={scrollToIssueRef}
            hover={hover} focus={setCursor}
            toggle={range.toggle}
            open={open} edit={edit} />}
        </div>
        {ready && split && active && <div className="iw-preview">
          <IssueDetailPanel key={active.id} idOrKey={active.issueKey} navKeys={navKeys}
            onOpenFullPage={() => open(active, true)}
            breadcrumbContext={{ label: sourceLabel, to: sourcePath }} onClose={() => update({ split: "0" })} />
        </div>}
        {selectedIssues.length > 0 && <IssueSelection issues={selectedIssues} edit={edit} clear={clearSelection} />}
      </div>
      {closing && <IssueCloseDialog warning={closing.warning} subtitle={closing.issue.title}
        title={`${declining ? "拒绝" : "关闭"} ${closing.issue.issueKey}？`}
        confirmLabel={declining ? "确认拒绝（无需解决）" : "确认关闭"}
        onClose={closeOverlay} onConfirm={() => {
          closeOverlay();
          void commitMove(closing.issue, closing.action);
        }} />}
      {quick && <IssueQuickMenu target={quick} selection={quickSelection} select={() => range.toggle(quick.issue.id)}
        assignToMe={canQuickAssignToMe ? () => void assignToMe(quickTargets) : undefined}
        close={closeOverlay}
        edit={field => edit({ field, mode: quickSelection.length ? "bulk" : undefined, issues: quickTargets, anchor: quick.anchor, point: quick.point })} />}
      {menu && <IssuePropertyMenu field={menu.field} issues={menu.issues} anchor={menu.anchor} point={menu.point}
        bulk={menu.mode === "bulk"} duplicate={menu.mode === "duplicate"} triageAssign={menu.mode === "triageAssign"}
        projects={data?.projects} labels={list.labelOptions.map(({ value }) => value)}
        onBulkSaved={failed => {
          range.reset();
          setSelected(new Set(failed));
        }}
        onClose={closeOverlay} />}
    </>
  );
}

