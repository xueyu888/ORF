import { ArrowLeftRight, CalendarDays, ChevronLeft, Milestone, CircleDashed, Flag, Layers, Search, Tag, UserRound, X } from "lucide-react";
import { useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  feedbackImpactLabel, feedbackIssueHref, feedbackNumberFromKey, feedbackPriorityValues, feedbackResolutionLabel,
  canNegateIssueFilter, feedbackStageValues, type FeedbackIssueReadModelData,
} from "../contracts";
import { IssueChoices, priorityNames, type Choice } from "./IssueProperties";
import { IssuePriorityGlyph, IssueStageGlyph, LabelDot } from "./IssueGlyphs";
import { type activeFilters, freeQuery, editFilter, clearFilters, isDateFilter, filterNames, filterOptions, type Dimension, type FilterChip } from "./model/filters";
import { stageName, type QueryChanges, type WorkbenchLocation } from "./model/workbench";
import { useFeedbackWebHost } from "./runtime";

type Props = {
  chips: ReturnType<typeof activeFilters>;
  state: WorkbenchLocation;
  data: FeedbackIssueReadModelData;
  update: (changes: QueryChanges) => void;
};

function useOptions({ data }: Props) {
  const { ProjectMark, UserAvatar } = useFeedbackWebHost().components;
  return (key: Dimension): Choice[] => {
    switch (key) {
      case "priority": return [...feedbackPriorityValues, null].map(priority => ({
        value: priority ?? "untriaged", label: priority ? priority.toUpperCase() + " · " + priorityNames[priority] : "无优先级",
        icon: <IssuePriorityGlyph priority={priority} />,
      }));
      case "stage": return feedbackStageValues.map(stage => ({
        value: stage, label: stageName(stage), icon: <IssueStageGlyph stage={stage} />,
      }));
      case "resolution": return Object.entries(feedbackResolutionLabel).map(([value, label]) => ({
        value, label, icon: <IssueStageGlyph stage="closed" resolution={value as keyof typeof feedbackResolutionLabel} />,
      }));
      case "impact": return Object.entries(feedbackImpactLabel).map(([value, label]) => ({ value, label }));
      case "project": return [{ value: "unassigned", label: "无项目" }, ...data.projects.map(({ id, name }) => ({
        value: id, label: name, icon: <ProjectMark id={id} size={12} />,
      }))];
      case "milestone": return [{ value: "none", label: "无里程碑" },
        ...data.projects.flatMap(project => (project.milestones ?? []).map(item => ({
          value: item.id, label: item.name, hint: project.name, icon: <Milestone size={14} />,
        })))];
      case "start":
      case "due":
      case "completed": return Object.entries(filterOptions[key]).map(([value, label]) => ({ value, label }));
      case "label": return (data.list?.labelOptions ?? []).map(item => ({ ...item, icon: <LabelDot name={item.label} /> }));
      case "author":
      case "assignee": return [
        ...key === "assignee" ? [{ value: "me", label: "我负责" }, { value: "none", label: "未指派" }] : [],
        ...data.users.map(({ id, name, avatarUrl }) => ({
          value: id, label: name, icon: <UserAvatar className="issue-avatar" frame={false} name={name} avatarUrl={avatarUrl} />,
        })),
      ];
      default: return [];
    }
  };
}

export function FilterStrip(props: Props & {
  mobile: boolean;
  warning?: string | null;
  edit: (key: FilterChip, button: HTMLElement) => void;
}) {
  const { state, update } = props;
  const options = useOptions(props);
  const { chips, warning } = props;
  const switched = useRef<FilterChip | null>(null);
  const [expanded, setExpanded] = useState(false);
  if (!chips.length) return null;
  const collapsible = props.mobile && chips.length > 1;
  const visible = collapsible && !expanded ? chips.slice(0, 1) : chips;
  return <div className="iw-chips" aria-label="当前筛选">
    {warning && <span role="status" className="iw-filter-warning" title={warning}>{warning}</span>}
    {visible.map(item => {
      const { key, value, negated } = item;
      const option = options(key).find(choice => choice.value === value);
      const label = option?.label ?? value;
      const name = filterNames[key];
      const edit = (button: HTMLElement) => props.edit(item, button);
      return <div key={item.id} className="iw-chip">
        {!isDateFilter(key) && <button type="button" onClick={e => edit(e.currentTarget)}>{name}</button>}
        {canNegateIssueFilter(key) && <button type="button" className="iw-operator" aria-pressed={negated}
          aria-label={`${name} ${label} 的筛选方式，当前为「${negated ? "不是" : "是"}」`}
          title={`切换为「${negated ? "是" : "不是"}」`}
          ref={button => {
            const previous = switched.current;
            if (button && previous?.key === key && previous.value === value && previous.negated !== negated) {
              switched.current = null;
              button.focus();
            }
          }}
          onClick={event => {
            if (event.detail === 0) switched.current = item;
            update(editFilter(state, key, value, !negated, item));
          }}>
          {negated ? "不是" : "是"}<ArrowLeftRight size={12} />
        </button>}
        <button type="button" title={label} onClick={e => edit(e.currentTarget)}>{option?.icon}<b>{key === "completed" ? label.split("（")[0] : label}</b></button>
        <button type="button" aria-label={`移除${name} ${negated ? "不是" : ""}${label}`}
          onClick={() => update(editFilter(state, key, null, negated, item))}><X size={12} /></button>
      </div>;
    })}
    {collapsible && <button type="button" className="iw-control" aria-expanded={expanded}
      onClick={() => setExpanded(!expanded)}>{expanded ? "收起" : `另 ${chips.length - 1} 项`}</button>}
    <button type="button" className="iw-control" onClick={() => update(clearFilters(state))}>清空</button>
  </div>;
}

const icons = { stage: CircleDashed, priority: Flag, project: Layers, milestone: Milestone, author: UserRound, assignee: UserRound,
  resolution: CircleDashed, label: Tag, start: CalendarDays, due: CalendarDays, completed: CalendarDays, impact: Flag, q: Search };

export function IssueFilters(props: Props & { initial?: FilterChip; search?: boolean; close: () => void }) {
  const { state, update, close } = props;
  const navigate = useNavigate();
  const location = useLocation();
  const [key, setKey] = useState<Dimension | undefined>(props.search ? "q" : props.initial?.key);
  const [negated, setNegated] = useState(props.initial?.negated ?? false);
  const [query, setQuery] = useState(() => freeQuery(state.filters.query));
  const options = useOptions(props);
  const pick = (key: Dimension, value: string) => {
    if (key === "q") {
      update(editFilter(state, key, value, false));
      close();
    } else {
      const selected = props.chips.find(item => item.key === key && item.negated === negated && item.value === value);
      update(editFilter(state, key, selected ? null : value, negated, selected));
      if (selected && selected.id === props.initial?.id) close();
    }
  };

  return <div className="issue-picker">
    {key && <button type="button" onClick={() => { setKey(undefined); setNegated(false); }}><ChevronLeft size={14} />{filterNames[key]}</button>}
    {!key ? <IssueChoices searchable options={(Object.keys(filterNames) as Dimension[])
      .filter(name => !state.projectId || name !== "project").map(value => {
        const Icon = icons[value];
        return { value, label: value === "q" ? "搜索问题或输入查询语句" : filterNames[value], icon: <Icon size={15} />, hint: "›" };
      })} onPick={name => setKey(name as Dimension)}
      freeSearch={text => feedbackNumberFromKey(text) ? navigate(feedbackIssueHref(text), { state: { issueReturn: location.pathname + location.search } }) : pick("q", text)} />
      : key === "q" ? <>
        <input aria-label="搜索问题" autoFocus data-autofocus="true" placeholder="标题、ORF-123 或 aio#476" value={query}
          onChange={event => setQuery(event.target.value)} onKeyDown={event => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            pick("q", query);
          }} />
        <button type="button" onClick={() => pick("q", query)}>搜索问题 ↵</button>
      </> : <>
        {canNegateIssueFilter(key) && <div className="iw-operator-options" role="group" aria-label="筛选方式">
          <button type="button" className="iw-control" aria-pressed={!negated} onClick={() => setNegated(false)}>是</button>
          <button type="button" className="iw-control" aria-pressed={negated} onClick={() => setNegated(true)}>不是</button>
        </div>}
        {isDateFilter(key) && <small>{negated ? "可多选，排除所选条件" : "可多选，满足任一所选条件即可"}</small>}
        <IssueChoices key={key} searchable options={options(key).map(option => ({
          ...option, selected: props.chips.some(item => item.key === key && item.negated === negated && item.value === option.value),
        }))} onPick={value => pick(key, value)} />
      </>}
  </div>;
}
