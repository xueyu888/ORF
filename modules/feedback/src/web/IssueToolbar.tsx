import {
  Check, Bookmark, ChartNoAxesColumn, ChevronDown, Columns3,
  Download, Layers, List, ListFilter, PanelRight, Plus, Search, Upload,
} from "lucide-react";
import { useRef, useState, type ReactNode, type RefObject } from "react";
import { Link } from "react-router-dom";
import { FilterStrip, IssueFilters } from "./IssueFilters";
import { activeFilters, changeFilter, filterOptions, sortOptions, type FilterChip } from "./model/filters";
import { columnNames, type Column, type useIssueColumns } from "./model/columns";
import {
  feedbackIssueListEffectiveSort, feedbackItemKindValues, parseFeedbackIssueListQuery, resolveIssueTerms,
  type FeedbackIssueReadModelData, type IssueSavedView,
} from "../contracts";
import { useFeedbackWebHost, type FeedbackWebSession } from "./runtime";
import { groupingNames, viewNames, type QueryChanges, type WorkbenchLocation } from "./model/workbench";
import { openIssueComposer } from "./compose";
import { FeedbackImportDialog } from "./components/transfer";
import { SaveIssueView } from "./IssueViews";

function Options({ title, options, value, pick }: {
  title: string; options: Record<string, string>; value: string; pick: (value: string) => void;
}) {
  return <section className="iw-options" aria-label={title}>
    <strong>{title}</strong>
    <div>{Object.entries(options).map(([id, label]) =>
      <button type="button" key={id} className="iw-control" aria-pressed={value === id} onClick={() => pick(id)}>{label}</button>)}</div>
  </section>;
}

type ToolbarProps = {
  columns: ReturnType<typeof useIssueColumns>;
  state: WorkbenchLocation;
  session: FeedbackWebSession;
  matchedCount: number;
  data: FeedbackIssueReadModelData;
  mobile: boolean;
  saved?: IssueSavedView;
  searchButton: RefObject<HTMLButtonElement | null>;
  update: (changes: QueryChanges) => void;
};

export function IssueToolbar(props: ToolbarProps) {
  const { state, matchedCount, mobile, update, saved, session, searchButton } = props;
  const { board, filters, group, insights, personal, projectId, query, split, title, triage, view, views } = state;
  const { Popover, Sheet } = useFeedbackWebHost().components;
  const [importing, setImporting] = useState(false);
  const [popup, setPopup] = useState<"搜索" | "筛选" | "显示设置" | "保存当前视图" | null>(null);
  const anchor = useRef<HTMLElement | null>(null);
  const filter = useRef<HTMLButtonElement>(null);
  const chips = activeFilters(state);
  const { groups, warning } = resolveIssueTerms(filters, parseFeedbackIssueListQuery(filters.query), props.data, session.currentUser?.id);
  const kinds = feedbackItemKindValues.filter(kind => groups.every(group =>
    group.field !== "itemKind" || group.matches.includes(kind) !== group.negated));
  const selectedKind = kinds.length === feedbackItemKindValues.length ? "all" : kinds[0];
  const [dimension, setDimension] = useState<FilterChip>();
  const { columns } = props;
  const close = () => setPopup(null);
  const toggle = (kind: NonNullable<typeof popup>, button: HTMLElement) => {
    const same = popup === kind && anchor.current === button;
    anchor.current = button;
    setPopup(same ? null : kind);
  };
  const sort = feedbackIssueListEffectiveSort(filters);
  const displayedGroup = board && group === "none" ? "stage" : group;
  const viewChange = (name: string) => update({ view: name, saved: null, hiddenColumns: null });
  let panel: ReactNode;
  if (popup === "筛选" || popup === "搜索") panel = <IssueFilters key={dimension?.id ?? popup} search={popup === "搜索"} initial={dimension} chips={chips} {...props} close={() => {
    if (!mobile) anchor.current?.focus({ preventScroll: true });
    close();
  }} />;
  if (popup === "保存当前视图" && session.currentUser) {
    panel = <SaveIssueView hiddenColumns={[...columns.hidden]} state={state} user={session.currentUser} notify={session.notify} saved={saved} onClose={close} />;
  }
  if (popup === "显示设置") panel = (
    <div className="iw-form">
      <Options title="查看" value={view} options={Object.fromEntries(views.map(name => [name, viewNames[name]]))} pick={viewChange} />
      <Options title="分组" value={displayedGroup} options={groupingNames} pick={value => update({ group: value })} />
      <Options title="排序" value={sort} options={sortOptions} pick={value => update(changeFilter(state, "sort", value))} />
      {board && displayedGroup === "stage" && view !== "triage" && <Options title="待分诊列" value={state.triageColumn}
        options={{ auto: "有内容时显示", show: "始终显示", hide: "隐藏" }} pick={value => update({ triageColumn: value })} />}
      <section className="iw-options"><strong>显示属性</strong>
        <div>{(Object.keys(columnNames) as Column[]).map(id =>
          <button type="button" key={id} role="switch" aria-checked={!columns.hidden.has(id)} className="iw-control"
            onClick={() => columns.toggle(id)}><Check size={13} />{columnNames[id]}</button>)}</div>
      </section>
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
          <Link aria-current={!personal && !triage && view === "open" ? "page" : undefined} to="/issues">未关闭</Link>
          <Link aria-current={!personal && !triage && view !== "open" ? "page" : undefined} to="/issues?view=all">
            {!personal && !triage && view === "closed" ? "已关闭" : "全部"}
          </Link>
          <Link to="/projects">项目</Link>
        </nav>
      )}
      <header className="iw-toolbar">
        {!projectId && <h1 title={saved?.name ?? title}>{saved?.name ?? title}</h1>}
        {!triage && <div className="iw-tabs iw-kinds" role="group" aria-label="问题类型">
          {Object.entries(projectId ? { task: "项目任务", feedback: "关联反馈", all: "全部" }
            : { all: "全部类型", ...filterOptions.kind }).map(([kind, label]) =>
            <button key={kind} type="button" aria-pressed={selectedKind === kind}
              onClick={() => update(changeFilter(state, "kind", !projectId && kind === "all" ? null : kind))}>{label}</button>)}
        </div>}
        <span className="iw-count" title="匹配问题数">{matchedCount}</span>
        {mobile && projectId && (
          <select className="iw-control iw-status" aria-label="项目问题状态" value={view} onChange={event => viewChange(event.target.value)}>
            {views.map(name => <option key={name} value={name}>{name === "all" ? "全部状态" : viewNames[name]}</option>)}
          </select>
        )}
        {mobile && triage && <button type="button" className="iw-control iw-legacy" aria-pressed={view === "legacy_review"}
          onClick={() => viewChange(view === "legacy_review" ? "triage" : "legacy_review")}>存量复核</button>}
        {!mobile && (
          <div className="iw-tabs" role="group" aria-label="问题状态">
            {views.map((name) => <button key={name} type="button" aria-pressed={view === name} onClick={() => viewChange(name)}>
              {name === "all" ? "全部状态" : viewNames[name]}
            </button>)}
          </div>
        )}
        <div className="iw-tools">
          <button type="button" className="iw-control" aria-label="搜索问题" ref={searchButton} title="搜索标题、ORF-123 或 aio#476 (/ 或 F)"
            aria-pressed={popup === "搜索"} onClick={event => { setDimension(undefined); toggle("搜索", event.currentTarget); }}>
            <Search size={16} />
          </button>
          <button type="button" className="iw-control iw-filter" ref={filter} aria-label="筛选" title="筛选"
            aria-pressed={chips.length > 0 || popup === "筛选"} onClick={event => { setDimension(undefined); toggle("筛选", event.currentTarget); }}>
            <ListFilter size={16} /><span>筛选</span>{chips.length > 0 && <b>{chips.length}</b>}
          </button>
          <button type="button" className="iw-control" aria-label="显示设置" title={`${groupingNames[displayedGroup]}分组 · ${sortOptions[sort]}排序`}
            onClick={(event) => toggle("显示设置", event.currentTarget)}>
            <Layers size={15} /><span>显示</span><ChevronDown className="iw-sort-icon" size={13} />
          </button>
          <div className="iw-layout">
            <button type="button" className="iw-control" title="列表" aria-label="列表" aria-pressed={!board} onClick={() => update({ layout: null })}><List size={16} /></button>
            <button type="button" className="iw-control" title="看板" aria-label="看板" aria-pressed={board} onClick={() => update({ layout: "board" })}><Columns3 size={15} /></button>
          </div>
          {!mobile && (
            <button type="button" className="iw-control" aria-label="分栏" title="切换预览 (Space)" aria-pressed={split}
              onClick={() => update({ split: split ? "0" : "1" })}><PanelRight size={15} /></button>
          )}
          <button type="button" className="iw-control" title="洞察" aria-label="洞察" aria-pressed={insights}
            onClick={() => update({ insights: insights ? null : "1" })}><ChartNoAxesColumn size={16} /><span>洞察</span></button>
          <button type="button" className="iw-control" aria-label="保存当前视图" title="保存当前视图" aria-pressed={Boolean(saved)}
            onClick={(event) => toggle("保存当前视图", event.currentTarget)}><Bookmark size={16} /></button>
          {!mobile && <a className="iw-control" title="导出 CSV" aria-label="导出 CSV" download href={`/api/issues/export.csv?${query}`}>
            <Download size={15} />
          </a>}
          <button type="button" className="iw-control iw-create" aria-label="新建问题" title="新建问题 (C)"
            onClick={() => openIssueComposer({ projectId })}>
            <Plus size={15} /><span>新建</span>
          </button>
        </div>
      </header>
      <FilterStrip chips={chips} warning={props.data.list && warning} {...props} edit={(key, button) => { setDimension(key); toggle("筛选", filter.current ?? button); }}
        save={button => toggle("保存当前视图", button)} />
      {importing && <FeedbackImportDialog notify={session.notify} onClose={() => setImporting(false)}
        onCommitted={() => { window.dispatchEvent(new Event("orf:issues-changed")); }} />}
      {popup && (mobile
        ? <Sheet open side="bottom" title={popup} ariaLabel={popup} initialFocus="panel" closeLabel="关闭" headerActions={null} onClose={close}>{panel}</Sheet>
        : <Popover open role="menu" align="end" maxHeight={560} anchorRef={anchor} className="iw-popover" onClose={close}>
          <strong>{popup}</strong>{panel}
        </Popover>
      )}
    </>
  );
}

