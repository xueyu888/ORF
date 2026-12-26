import {
  ArrowDownWideNarrow, Bookmark, ChartNoAxesColumn, ChevronDown, Columns3,
  Download, Layers, List, ListFilter, PanelRight, Plus, Search, Upload, X,
} from "lucide-react";
import { useRef, useState, type ReactNode, type RefObject } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { feedbackIssueHref, feedbackNumberFromKey } from "../contracts/links";
import { feedbackPriorityLabel, feedbackResolutionLabel, feedbackStageLabel } from "../contracts/labels";
import { feedbackIssueListEffectiveSort, type FeedbackIssueListProjection } from "../contracts/issueList";
import type { FeedbackIssueReadModelData, IssueSavedView } from "../contracts";
import { useFeedbackWebHost, type FeedbackWebSession } from "./runtime";
import { groupingNames, viewNames, type QueryChanges, type WorkbenchLocation } from "./model/workbench";
import { openIssueComposer } from "./compose";
import { FeedbackImportDialog } from "./components/transfer";
import { SaveIssueView } from "./IssueViews";

const sortOptions = { priority: "优先级", "updated-desc": "最近更新", "created-desc": "最近创建" };
const filterKeys = ["stage", "priority", "resolution", "assignee", "author", "label", "project", "impact", "q"];
const quickFilters = [
  ["assignee:me", "我负责"], ["is:unassigned", "未指派"], ["due:overdue", "已逾期"],
  ["due:soon", "7 天内到期"], ["due:none", "无截止日"],
];

type ToolbarProps = {
  state: WorkbenchLocation;
  session: FeedbackWebSession;
  list: FeedbackIssueListProjection;
  data: FeedbackIssueReadModelData;
  mobile: boolean;
  saved?: IssueSavedView;
  filterButton: RefObject<HTMLButtonElement | null>;
  update: (changes: QueryChanges) => void;
};

function IssueFilterForm({ state, data, list, update, close }: ToolbarProps & { close: () => void }) {
  const { filters, projectId } = state;
  const navigate = useNavigate();
  const location = useLocation();
  const openExact = () => navigate(feedbackIssueHref(query.trim()), { state: { issueReturn: location.pathname + location.search } });
  const [query, setQuery] = useState(filters.query);
  const people = data.users.map(({ id, name }) => [id, name]);
  const options: Array<[string, string, string[][]]> = [
    ["stage", "阶段", Object.entries(feedbackStageLabel)],
    ["priority", "优先级", [...Object.entries(feedbackPriorityLabel), ["none", "无优先级"]]],
    ["assignee", "负责人", people],
    ["author", "创建人", people],
    ["label", "标签", list.labelOptions.map(({ value, label }) => [value, label])],
    ["resolution", "结论", Object.entries(feedbackResolutionLabel)],
  ];
  if (!projectId) options.push(["project", "项目", [...data.projects.map(({ id, name }) => [id, name]), ["unassigned", "无项目"]]]);
  const clear = Object.fromEntries(filterKeys.map((key) => [key, null]));
  return (
    <form className="iw-form" onSubmit={(event) => {
      event.preventDefault();
      const next: QueryChanges = { q: query.trim() };
      for (const [key, value] of new FormData(event.currentTarget)) next[key] = String(value);
      update(next);
      close();
    }}>
      <label className="iw-search">
        <Search size={16} />
        <input aria-label="搜索问题" placeholder="ORF-353、标题或 assignee:姓名" value={query}
          data-autofocus="true" onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229 || !feedbackNumberFromKey(query)) return;
            event.preventDefault();
            openExact();
          }} />
        {query && <button type="button" className="iw-control" aria-label="清除搜索" onClick={() => setQuery("")}><X size={14}/></button>}
      </label>
      {feedbackNumberFromKey(query) && (
        <button type="button" className="iw-control" onClick={openExact}>打开 {query.trim().toUpperCase()} ↗</button>
      )}
      <div className="iw-quick">
        {quickFilters.map(([term, name]) => {
          const active = query.split(/\s+/).includes(term);
          return (
            <button type="button" key={term} className="iw-control" title={term} aria-pressed={active}
              onClick={() => {
                const other = query.replace(term.startsWith("due:") ? /(^|\s)due:\S+/gi : /(^|\s)(assignee:me|is:unassigned)(?=\s|$)/gi, " ").trim();
                setQuery(active ? other : `${other} ${term}`.trim());
              }}>
              {name}
            </button>
          );
        })}
      </div>
      <div className="iw-fields">
        {options.map(([key, name, values]) => {
          const value = key === "priority" && filters.priority === "untriaged" ? "none" : state.params.get(key) ?? "";
          return (
            <label key={key}>{name}
              <select aria-label={name} name={key} defaultValue={value}>
                <option value="">全部</option>
                {value && !values.some(([id]) => id === value) && <option value={value}>{value}</option>}
                {values.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
              </select>
            </label>
          );
        })}
      </div>
      <footer>
        <button type="button" className="iw-control" onClick={() => { update(clear); close(); }}>清空筛选</button>
        <button className="iw-control iw-accent">应用筛选</button>
      </footer>
    </form>
  );
}

export function IssueToolbar(props: ToolbarProps) {
  const { state, list, mobile, update, saved, session, filterButton } = props;
  const { board, filters, group, insights, personal, projectId, query, split, title, triage, view, views } = state;
  const { Popover, Sheet } = useFeedbackWebHost().components;
  const [importing, setImporting] = useState(false);
  const [popup, setPopup] = useState<"筛选" | "显示设置" | "保存当前视图" | null>(null);
  const anchor = useRef<HTMLElement | null>(null);
  const activeFilters = filterKeys.filter((key) => state.params.get(key) && !(projectId && key === "project")).length;
  const close = () => setPopup(null);
  const toggle = (kind: NonNullable<typeof popup>, button: HTMLElement) => {
    anchor.current = button;
    setPopup(popup === kind ? null : kind);
  };
  const sort = feedbackIssueListEffectiveSort(filters);
  const viewChange = (name: string) => update({ view: name, saved: null });
  let panel: ReactNode;
  if (popup === "筛选") panel = <IssueFilterForm {...props} close={close} />;
  if (popup === "保存当前视图" && session.currentUser) {
    panel = <SaveIssueView state={state} user={session.currentUser} notify={session.notify} saved={saved} onClose={close} />;
  }
  if (popup === "显示设置") panel = (
    <div className="iw-form">
      {mobile && <label>查看
        <select aria-label="查看" value={view} onChange={(event) => viewChange(event.target.value)}>
          {views.map((name) => <option key={name} value={name}>{viewNames[name]}</option>)}
        </select>
      </label>}
      <label>分组
        <select aria-label="分组" data-autofocus="true" value={board ? "stage" : group} disabled={board} onChange={(event) => update({ group: event.target.value })}>
          {Object.entries(groupingNames).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
        </select>
      </label>
      <label>排序
        <select aria-label="排序" value={sort} onChange={(event) => update({
          sort: event.target.value, q: filters.query.replace(/(^|\s)sort:\S+/gi, " ").trim(),
        })}>
          {Object.entries(sortOptions).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
        </select>
      </label>
      {board && view !== "triage" && <label>待分诊列
        <select aria-label="待分诊列" value={state.triageColumn} onChange={(event) => update({ triageColumn: event.target.value })}>
          <option value="auto">有内容时显示</option>
          <option value="show">始终显示</option>
          <option value="hide">隐藏</option>
        </select>
      </label>}
      <button type="button" className="iw-control" onClick={() => { close(); setImporting(true); }}>
        <Upload size={15} /> 导入问题 CSV
      </button>
      {mobile && <a className="iw-control" download href={`/api/issues/export.csv?${query}`} onClick={close}>
        <Download size={15} /> 导出 CSV
      </a>}
    </div>
  );

  return (
    <>
      {mobile && !projectId && (
        <nav className="iw-tabs iw-mobile" aria-label="问题视图">
          <Link aria-current={view === "verification" ? "page" : undefined} to="/my-issues?view=verification">待我验证</Link>
          <Link aria-current={personal && view !== "verification" ? "page" : undefined} to="/my-issues">
            {personal && view !== "verification" ? viewNames[view] : "我负责的"}
          </Link>
          <Link aria-current={triage ? "page" : undefined} to="/triage">待分诊</Link>
          <Link aria-current={!personal && !triage ? "page" : undefined} to="/issues">全部</Link>
          <Link to="/projects">项目</Link>
        </nav>
      )}
      <header className="iw-toolbar">
        {!mobile && <h1 title={saved?.name ?? title}>{saved?.name ?? title}</h1>}
        <span className="iw-count" title="匹配问题数">{list.matchedCount}</span>
        {mobile && triage && <button type="button" className="iw-control iw-legacy" aria-pressed={view === "legacy_review"}
          onClick={() => viewChange(view === "legacy_review" ? "triage" : "legacy_review")}>存量复核</button>}
        {!mobile && (
          <div className="iw-tabs">
            {views.map((name) => <button key={name} type="button" aria-pressed={view === name} onClick={() => viewChange(name)}>
              {viewNames[name]}
            </button>)}
          </div>
        )}
        {!mobile && <label className="iw-view-menu">
          <select aria-label="查看" value={view} onChange={(event) => viewChange(event.target.value)}>
            {views.map((name) => <option key={name} value={name}>{viewNames[name]}</option>)}
          </select>
          <ChevronDown size={13} />
        </label>}
        <div className="iw-tools">
          <button type="button" className="iw-control iw-filter" aria-label="筛选" ref={filterButton} title="搜索与筛选 (F)"
            aria-pressed={Boolean(activeFilters) || popup === "筛选"} onClick={(event) => toggle("筛选", event.currentTarget)}>
            <ListFilter size={16} /><span>{filters.query || "筛选"}</span>{activeFilters > 0 && <b>{activeFilters}</b>}
          </button>
          <button type="button" className="iw-control" aria-label="分组和排序" title={`${groupingNames[board ? "stage" : group]}分组 · ${sortOptions[sort]}排序`}
            onClick={(event) => toggle("显示设置", event.currentTarget)}>
            <Layers size={15} /><span>{groupingNames[board ? "stage" : group]}</span><ArrowDownWideNarrow className="iw-sort-icon" size={14} />
          </button>
          <div className="iw-layout">
            <button type="button" className="iw-control" title="列表" aria-label="列表" aria-pressed={!board} onClick={() => update({ layout: null })}><List size={16} /></button>
            <button type="button" className="iw-control" title="看板" aria-label="看板" aria-pressed={board} onClick={() => update({ layout: "board" })}><Columns3 size={15} /></button>
          </div>
          {triage && !board && !mobile && (
            <button type="button" className="iw-control" aria-label="分栏" title="快速分诊" aria-pressed={split}
              onClick={() => update({ split: split ? "0" : null })}><PanelRight size={15} /></button>
          )}
          <button type="button" className="iw-control" title="洞察" aria-label="洞察" aria-pressed={insights}
            onClick={() => update({ insights: insights ? null : "1" })}><ChartNoAxesColumn size={16} /><span>洞察</span></button>
          <button type="button" className="iw-control" aria-label="保存当前视图" title="保存当前视图" aria-pressed={Boolean(saved)}
            onClick={(event) => toggle("保存当前视图", event.currentTarget)}><Bookmark size={16} /></button>
          {!mobile && <a className="iw-control" title="导出 CSV" aria-label="导出 CSV" download href={`/api/issues/export.csv?${query}`}>
            <Download size={15} />
          </a>}
          {!mobile && !projectId && <button type="button" className="iw-control iw-accent" aria-label="新建问题" title="新建问题 (C)"
            onClick={() => openIssueComposer({ projectId: session.projects.find((project) => project.id === filters.projectId)?.id })}>
            <Plus size={16} /><span>新建</span><kbd>C</kbd>
          </button>}
        </div>
      </header>
      {importing && <FeedbackImportDialog notify={session.notify} onClose={() => setImporting(false)}
        onCommitted={() => { window.dispatchEvent(new Event("orf:issues-changed")); }} />}
      {popup && (mobile
        ? <Sheet open side="bottom" title={popup} ariaLabel={popup} initialFocus="panel" closeLabel="关闭" headerActions={null} onClose={close}>{panel}</Sheet>
        : <Popover open role="menu" align="end" anchorRef={anchor} className="iw-popover" onClose={close}>
          <strong>{popup}</strong>{panel}
        </Popover>
      )}
    </>
  );
}

