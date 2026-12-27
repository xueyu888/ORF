import { CircleAlert, ListChecks, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { emptyFeedbackIssueListProjection, issueDueWindow } from "../contracts/issueList";
import { feedbackIssueHref } from "../contracts/links";
import type { FeedbackIssueReadModelData, FeedbackWebIssue, IssueSavedView } from "../contracts";
import { apiJson } from "./api";
import { useFeedbackWebHost, type FeedbackWebSession } from "./runtime";
import { IssueSkeleton } from "./IssueGlyphs";
import { useIssueColumns } from "./model/columns";
import { IssueToolbar } from "./IssueToolbar";
import { IssueRows, IssueSelection, type EditSelection } from "./IssueRows";
import { IssuePropertyMenu, useIssueMobile, type IssueField } from "./IssueProperties";
import { IssueDetailPanel } from "./IssueDetailPanel";
import { IssueInsightsPanel } from "./IssueInsightsPanel";
import { SavedViews, useSavedViews } from "./IssueViews";
import {
  issueGroups, optimisticItems, withChanges, workbenchLocation, type QueryChanges, type WorkbenchLocation,
} from "./model/workbench";
import { IssueQuickMenu, type QuickTarget } from "./IssueQuickMenu";
import { useManualOrder } from "./model/manualOrder";
import { useRangeSelect } from "./model/rangeSelect";
import { issueShortcut, shortcutField } from "./shortcuts";

function useWorkbenchList(query: string, invalidationKey: string) {
  const [snapshot, setSnapshot] = useState<{ query: string; data: FeedbackIssueReadModelData }>();
  const data = snapshot?.data;
  const switching = Boolean(snapshot && snapshot.query !== query);
  const [error, setError] = useState("");
  const [version, setVersion] = useState(0);
  const [optimistic, setOptimistic] = useState<FeedbackWebIssue[]>([]);
  const revision = `${invalidationKey}:${version}`;
  function refresh() { setVersion((value) => value + 1); }

  useEffect(() => {
    window.addEventListener("orf:issues-changed", refresh);
    return () => window.removeEventListener("orf:issues-changed", refresh);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setError("");
    // A single projected result keeps collapsed counts, board columns and keyboard order complete.
    apiJson<FeedbackIssueReadModelData>(`/api/issues?${query}`, { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        if (!result.list) throw new Error("Missing list projection");
        setSnapshot({ query, data: result });
        setOptimistic([]);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setError("读取问题失败，请检查网络后重试");
        setOptimistic([]);
      });
    return () => controller.abort();
  }, [query, revision]);

  const items = useMemo(() => data ? optimisticItems(data, optimistic) : [], [data, optimistic]);
  return { data, error, items, refresh, revision, setOptimistic, switching };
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
  const [params, setParams] = useSearchParams();
  const state = workbenchLocation(pathname, params, projectId);
  const savedId = params.get("saved");
  const views = useSavedViews(Boolean(savedId), session.currentUser?.id);
  const update = (changes: QueryChanges) => setParams(withChanges(params, { state: null, view: state.view, ...changes }), { replace: true });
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
  const { data, error, items, refresh, revision, setOptimistic, switching } = useWorkbenchList(query, session.feedbackInvalidationKey);
  const list = data?.list ?? emptyFeedbackIssueListProjection;
  const columns = useIssueColumns(session.currentUser!.id);
  const mobile = useIssueMobile();
  const split = state.split && !mobile;
  const positionKey = `${session.currentUser?.id}/${location.key}`;
  const [collapsed, setCollapsed] = useState(() => positions.get(positionKey)?.collapsed ?? new Set<string>());
  const [cursor, setCursor] = useState(() => positions.get(positionKey)?.active);
  const [selected, setSelected] = useState(new Set<string>());
  const [quick, setQuick] = useState<QuickTarget>();
  const [menu, setMenu] = useState<EditSelection>();
  const [now, setNow] = useState(Date.now);
  const container = useRef<HTMLDivElement>(null);
  const filter = useRef<HTMLButtonElement>(null);
  const ungrouped = !board && group === "none";
  const groups = useMemo(() => issueGroups(items, group, board, state.triageColumn).map(section => ({
    ...section, folded: !board && !ungrouped && collapsed.has(section.key),
  })), [items, group, board, state.triageColumn, ungrouped, collapsed]);
  const rows = useMemo(() => groups.flatMap(section => section.folded ? [] : section.items), [groups]);
  const selectedIssues = rows.filter((row) => selected.has(row.feedback.id)).map((row) => row.feedback);
  const activeIndex = rows.findIndex(({ feedback }) => feedback.id === cursor);
  const active = rows[activeIndex === -1 && split ? 0 : activeIndex]?.feedback;
  const due = useMemo(() => issueDueWindow(new Date(now)), [now]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  const ready = Boolean(data && !(switching && error));
  useLayoutEffect(() => {
    setMenu(undefined);
    setQuick(undefined);
    setSelected(new Set());
    setCursor(positions.get(positionKey)?.active);
    container.current?.scrollTo(0, 0);
  }, [query]);
  useLayoutEffect(() => {
    const node = container.current;
    const position = positions.get(positionKey);
    if (!node || !position || !ready || switching) return;
    node.scrollTop = position.top;
    node.scrollLeft = position.left;
    node.querySelectorAll(".iw-items").forEach((column, i) => { column.scrollTop = position.columns[i] ?? 0; });
  }, [positionKey, ready, switching]);

  const open = useCallback((issue: FeedbackWebIssue, fullPage = false, hash = "") => {
    if (split && !fullPage) {
      setCursor(issue.id);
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
    navigate(feedbackIssueHref(issue.issueKey) + hash, { state: { issueReturn: location.pathname + location.search } });
  }, [collapsed, location.pathname, location.search, navigate, positionKey, split]);

  const toggle = useRangeSelect(rows, selected, setSelected, session.notify, location.key, collapsed);
  const order = useManualOrder(rows, state, session.notify, refresh);
  const edit = useCallback((next: EditSelection) => {
    if (next.issues.length === 1) setCursor(next.issues[0].id);
    setMenu(next);
  }, []);

  const onKey = useEffectEvent((event: KeyboardEvent) => {
    const key = issueShortcut(event);
    if (!key || menu) return;
    if (key === "f") {
      event.preventDefault();
      filter.current?.click();
      return;
    }
    if (key === "escape") {
      if (selected.size) setSelected(new Set());
      else if (split) update({ split: "0" });
      else setCursor(undefined);
      return;
    }
    if (switching || !rows.length) return;
    if (key === "j" || key === "k") {
      event.preventDefault();
      const index = active ? rows.findIndex((row) => row.feedback.id === active.id) : -1;
      const next = index < 0 ? (key === "k" ? rows.length - 1 : 0) :
        Math.min(rows.length - 1, Math.max(0, index + (key === "k" ? -1 : 1)));
      setCursor(rows[next].feedback.id);
      const target = container.current?.querySelectorAll<HTMLElement>(".iw-row")[next];
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: "nearest", inline: "nearest" });
      return;
    }
    const current = active ?? rows[0].feedback;
    if (key === "enter") {
      event.preventDefault();
      open(current, true);
      return;
    }
    const field = shortcutField(key);
    if (!field) return;
    event.preventDefault();
    const bulk = selectedIssues.length && field !== "stage";
    const row = container.current?.querySelectorAll<HTMLElement>(".iw-row")[Math.max(activeIndex, 0)];
    const anchor = bulk
      ? container.current?.parentElement?.querySelector<HTMLElement>(`.iw-selection [data-field="${field}"]`)
      : row?.querySelector<HTMLElement>(`[data-field="${field}"]`) ?? row;
    if (anchor) edit({ field, bulk: Boolean(bulk), anchor: anchor.offsetWidth ? anchor : anchor.parentElement!, issues: bulk ? selectedIssues : [current] });
  });
  useEffect(() => {
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <>
      <IssueToolbar columns={columns} state={state} session={session} list={list} data={data ?? {
        comments: [], feedback: [], projects: [...session.projects], users: [],
      }} mobile={mobile} saved={saved} update={update} filterButton={filter} />
      {insights && <IssueInsightsPanel query={query} revision={revision} users={data?.users ?? []} />}
      {error && <div className="iw-error" role="alert">
        <CircleAlert size={16} /> {error}
        <button type="button" className="iw-control" onClick={refresh}><RotateCcw size={14} />重试</button>
      </div>}
      <div className="iw-panes" inert={switching} aria-busy={switching && !error} data-split={split && Boolean(active)} data-selecting={Boolean(selectedIssues.length)}>
        <div className={board ? "iw-board" : "iw-list"} ref={container} tabIndex={-1} aria-label={state.title}>
          {!ready && !error && <IssueSkeleton />}
          {ready && !items.length && !board && (
            <div className="iw-quiet"><ListChecks size={28} />
              {triage && !list.counts.triage && state.view === "triage" ? "待分诊已清空" : "没有符合条件的问题"}
            </div>
          )}
          {ready && (items.length > 0 || board) && <IssueRows order={order}
            quick={setQuick} hidden={columns.hidden} groups={groups} activeId={active?.id} selectedIds={selected} ungrouped={ungrouped}
            collapse={(key) => setCollapsed((current) => toggleMembership(current, key))}
            projectId={projectId} board={board} now={now} due={due} notify={session.notify}
            toggle={toggle}
            open={open} edit={edit} />}
        </div>
        {ready && split && active && <div className="iw-preview">
          <IssueDetailPanel key={active.id} idOrKey={active.issueKey} onClose={() => update({ split: "0" })} />
        </div>}
        {selectedIssues.length > 0 && <IssueSelection issues={selectedIssues} edit={edit} clear={() => setSelected(new Set())} />}
      </div>
      {quick && <IssueQuickMenu target={quick} selected={selected.has(quick.issue.id)} select={() => toggle(quick.issue.id)}
        close={() => setQuick(undefined)}
        edit={field => edit({ field, issues: [quick.issue], anchor: quick.anchor, point: quick.point })} />}
      {menu && <IssuePropertyMenu {...menu} projects={data?.projects} labels={list.labelOptions.map(({ value }) => value)}
        onOptimistic={setOptimistic} onBulkSaved={failed => setSelected(new Set(failed))} onClose={() => {
          if (document.activeElement === menu.anchor) {
            menu.anchor.closest<HTMLElement>(".iw-row")?.focus({ preventScroll: true });
          }
          setMenu(undefined);
        }} />}
    </>
  );
}

