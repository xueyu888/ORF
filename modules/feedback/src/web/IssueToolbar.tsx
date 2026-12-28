import {
  Check, Bookmark, ChartNoAxesColumn, Columns3, Download, Ellipsis,
  List, ListFilter, PanelRight, Plus, Search, SlidersHorizontal, Upload,
} from "lucide-react";
import { useRef, useState, type ReactNode, type RefObject } from "react";
import { useNavigate } from "react-router-dom";
import { FilterStrip, IssueFilters } from "./IssueFilters";
import { activeFilters, changeFilter, sortOptions, type FilterChip } from "./model/filters";
import { columnNames, type Column, type useIssueColumns } from "./model/columns";
import {
  feedbackIssueListEffectiveSort, parseFeedbackIssueListQuery, resolveIssueTerms,
  type FeedbackIssueReadModelData, type IssueSavedView,
} from "../contracts";
import { useFeedbackWebHost, type FeedbackWebSession } from "./runtime";
import {
  groupingNames, issueViews, personalViews, triageViews, viewNames, type QueryChanges, type WorkbenchLocation,
} from "./model/workbench";
import { openIssueComposer } from "./compose";
import { FeedbackImportDialog } from "./components/transfer";
import { SaveIssueView } from "./IssueViews";

type ToolbarProps = {
  columns: ReturnType<typeof useIssueColumns>;
  state: WorkbenchLocation;
  session: FeedbackWebSession;
  matchedCount: number;
  data: FeedbackIssueReadModelData;
  mobile: boolean;
  saved?: IssueSavedView;
  searchButton: RefObject<HTMLButtonElement | null>;
  filterButton: RefObject<HTMLButtonElement | null>;
  update: (changes: QueryChanges) => void;
};

const destinations = [
  { path: "/my-issues", label: "我的工作", views: personalViews },
  { path: "/issues", label: "全部问题", views: issueViews },
  { path: "/triage", label: "分诊", views: triageViews },
];

function ViewNavigation({ state, mobile, update }: Pick<ToolbarProps, "state" | "mobile" | "update">) {
  const { view, views, triage, projectId } = state;
  const navigate = useNavigate();
  function select(name: string) {
    if (name !== view) update({ view: name, saved: null, hiddenColumns: null });
  }
  if (mobile && !triage) {
    return <select className="iw-control iw-status" aria-label={projectId ? "项目问题状态" : "问题视图"} value={view}
      onChange={event => {
        const name = event.target.value;
        if (name === "projects") return navigate("/projects");
        if (views.some(id => id === name)) return select(name);
        const destination = destinations.find(item => item.views.some(id => id === name));
        if (destination) navigate(`${destination.path}?view=${name}`);
      }}>
      {projectId ? views.map(name => <option key={name} value={name}>{viewNames[name]}</option>) : <>
        {destinations.map(item => <optgroup key={item.path} label={item.label}>
          {item.views.map(name => <option key={name} value={name}>{viewNames[name]}</option>)}
        </optgroup>)}
        <option value="projects">项目</option>
      </>}
    </select>;
  }
  return <div className="iw-tabs" role="group" aria-label="问题状态">
    {views.map(name => <button key={name} type="button" aria-pressed={view === name} onClick={() => select(name)}>
      {viewNames[name]}
    </button>)}
  </div>;
}

function Setting({ title, options, value, pick }: {
  title: string; options: Record<string, string>; value: string; pick: (value: string) => void;
}) {
  return <label><span>{title}</span>
    <select aria-label={title} value={value} onChange={event => pick(event.target.value)}>
      {Object.entries(options).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
    </select>
  </label>;
}

function DisplaySettings({ state, mobile, columns, update }: Pick<ToolbarProps, "state" | "mobile" | "columns" | "update">) {
  const { board, group, filters, triage, split, view } = state;
  return <div className="iw-display">
    {(mobile || triage) && <Setting title="布局" value={board ? "board" : "list"} options={{ list: "列表", board: "看板" }}
      pick={value => update({ layout: value === "board" ? value : null })} />}
    {triage && !mobile && <Setting title="分栏预览" value={split ? "1" : "0"} options={{ 1: "开启", 0: "关闭" }}
      pick={value => update({ split: value })} />}
    <Setting title="分组" value={group} options={state.groupOptions} pick={value => update({ group: value })} />
    <Setting title="排序" value={feedbackIssueListEffectiveSort(filters)} options={sortOptions}
      pick={value => update(changeFilter(state, "sort", value))} />
    {board && group === "stage" && view !== "triage" && <Setting title="待分诊列" value={state.triageColumn}
      options={{ auto: "有内容时显示", show: "始终显示", hide: "隐藏" }} pick={value => update({ triageColumn: value })} />}
    <section className="iw-columns" aria-label="显示属性">
      {(Object.keys(columnNames) as Column[]).map(id =>
        <button type="button" key={id} role="switch" aria-checked={!columns.hidden.has(id)} className="iw-control"
          onClick={() => columns.toggle(id)}><Check size={13} />{columnNames[id]}</button>)}
    </section>
  </div>;
}

export function IssueToolbar(props: ToolbarProps) {
  const { state, matchedCount, mobile, update, saved, session, searchButton, filterButton, columns } = props;
  const { board, filters, group, insights, projectId, query, split, title, triage } = state;
  const { Popover, Sheet } = useFeedbackWebHost().components;
  const [importing, setImporting] = useState(false);
  const [popup, setPopup] = useState<"搜索" | "筛选" | "显示设置" | "更多" | "保存当前视图" | null>(null);
  const anchor = useRef<HTMLElement | null>(null);
  const chips = activeFilters(state);
  const { warning } = resolveIssueTerms(filters, parseFeedbackIssueListQuery(filters.query), props.data, session.currentUser?.id);
  const [dimension, setDimension] = useState<FilterChip>();
  const close = () => setPopup(null);
  const toggle = (kind: NonNullable<typeof popup>, button: HTMLElement, chip?: FilterChip) => {
    const same = popup === kind && anchor.current === button;
    anchor.current = button;
    setDimension(chip);
    setPopup(same ? null : kind);
  };
  let panel: ReactNode;
  if (popup === "筛选" || popup === "搜索") panel = <IssueFilters key={dimension?.id ?? popup} search={popup === "搜索"} initial={dimension} chips={chips} {...props} close={() => {
    if (!mobile) anchor.current?.focus({ preventScroll: true });
    close();
  }} />;
  if (popup === "保存当前视图" && session.currentUser) {
    panel = <SaveIssueView hiddenColumns={[...columns.hidden]} state={state} user={session.currentUser} notify={session.notify} saved={saved} onClose={close} />;
  }
  if (popup === "显示设置") panel = <DisplaySettings {...props} />;
  if (popup === "更多") panel = <div className="iw-actions">
    <button type="button" className="iw-control" aria-pressed={insights}
      onClick={() => { close(); update({ insights: insights ? null : "1" }); }}><ChartNoAxesColumn size={15} />洞察</button>
    <button type="button" className="iw-control" onClick={() => setPopup("保存当前视图")}><Bookmark size={15} />保存当前视图</button>
    <button type="button" className="iw-control" onClick={() => { close(); setImporting(true); }}>
      <Upload size={15} />导入问题 CSV
    </button>
    <a className="iw-control" download href={`/api/issues/export.csv?${query}`} onClick={close}><Download size={15} />导出 CSV</a>
  </div>;

  return (
    <>
      <header className="iw-toolbar" data-triage={triage}>
        {!projectId && (!mobile || triage) && <h1 title={title}>{triage ? title : saved?.name ?? title}</h1>}
        <span className="iw-count" title="匹配问题数">{matchedCount}</span>
        <ViewNavigation {...props} />
        <div className="iw-tools">
          <button type="button" className="iw-control" aria-label="搜索问题" ref={searchButton} title="搜索标题、ORF-123 或 aio#476 (/)"
            aria-pressed={popup === "搜索"} onClick={event => toggle("搜索", event.currentTarget)}>
            <Search size={16} />
          </button>
          <button type="button" className="iw-control iw-filter" ref={filterButton} aria-label="筛选" title="筛选 (F)"
            aria-pressed={chips.length > 0 || popup === "筛选"} onClick={event => toggle("筛选", event.currentTarget)}>
            <ListFilter size={16} /><span>筛选</span>{chips.length > 0 && <b>{chips.length}</b>}
          </button>
          <button type="button" className="iw-control" aria-label="显示设置" aria-pressed={popup === "显示设置"}
            title={`显示设置 · ${groupingNames[group]} · ${sortOptions[feedbackIssueListEffectiveSort(filters)]}`}
            onClick={event => toggle("显示设置", event.currentTarget)}>
            <SlidersHorizontal size={15} /><span>显示</span>
          </button>
          {!triage && !mobile && <>
            <div className="iw-layout">
              <button type="button" className="iw-control" title="列表" aria-label="列表" aria-pressed={!board} onClick={() => update({ layout: null })}><List size={16} /></button>
              <button type="button" className="iw-control" title="看板" aria-label="看板" aria-pressed={board} onClick={() => update({ layout: "board" })}><Columns3 size={15} /></button>
            </div>
            <button type="button" className="iw-control" aria-label="分栏" title="切换预览 (Space)" aria-pressed={split}
              onClick={() => update({ split: split ? "0" : "1" })}><PanelRight size={15} /></button>
          </>}
          <button type="button" className="iw-control" title="更多" aria-label="更多" aria-pressed={popup === "更多" || insights}
            onClick={event => toggle("更多", event.currentTarget)}><Ellipsis size={16} /></button>
          {!triage && !mobile && <button type="button" className="iw-control iw-create" aria-label="新建问题" title="新建问题 (C)"
            onClick={() => openIssueComposer()}><Plus size={15} /><span>新建</span></button>}
        </div>
      </header>
      <FilterStrip chips={chips} warning={props.data.list && warning} {...props}
        edit={(chip, button) => toggle("筛选", button, chip)} />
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
