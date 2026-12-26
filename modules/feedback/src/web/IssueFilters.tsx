import { CalendarDays, ChevronLeft, CircleDashed, Flag, Layers, Search, Tag, UserRound, X } from "lucide-react";
import { useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  feedbackImpactLabel, feedbackIssueHref, feedbackNumberFromKey, feedbackPriorityValues, feedbackResolutionLabel,
  feedbackStageLabel, feedbackStageValues, type FeedbackIssueReadModelData,
} from "../contracts";
import { IssueChoices, priorityNames, type Choice } from "./IssueProperties";
import { IssuePriorityGlyph, IssueStageGlyph, LabelDot } from "./IssueGlyphs";
import { type activeFilters, changeFilter, clearFilters, filterNames, type Dimension } from "./model/filters";
import type { QueryChanges, WorkbenchLocation } from "./model/workbench";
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
        value: stage, label: feedbackStageLabel[stage], icon: <IssueStageGlyph stage={stage} />,
      }));
      case "resolution": return Object.entries(feedbackResolutionLabel).map(([value, label]) => ({
        value, label, icon: <IssueStageGlyph stage="closed" resolution={value as keyof typeof feedbackResolutionLabel} />,
      }));
      case "impact": return Object.entries(feedbackImpactLabel).map(([value, label]) => ({ value, label }));
      case "project": return [{ value: "unassigned", label: "无项目" }, ...data.projects.map(({ id, name }) => ({
        value: id, label: name, icon: <ProjectMark id={id} size={12} />,
      }))];
      case "due": return [{ value: "overdue", label: "已逾期" }, { value: "soon", label: "7 天内到期" }, { value: "none", label: "无截止日" }];
      case "label": return (data.list?.labelOptions ?? []).map(item => ({ ...item, icon: <LabelDot name={item.label} /> }));
      case "author":
      case "assignee": return [
        ...key === "assignee" ? [{ value: "assignee:me", label: "我负责" }, { value: "is:unassigned", label: "未指派" }] : [],
        ...data.users.map(({ id, name, avatarUrl }) => ({
          value: id, label: name, icon: <UserAvatar className="issue-avatar" frame={false} name={name} avatarUrl={avatarUrl} />,
        })),
      ];
      default: return [];
    }
  };
}

export function FilterStrip(props: Props & {
  edit: (key: Dimension, button: HTMLElement) => void;
  save: (button: HTMLElement) => void;
}) {
  const { state, update } = props;
  const options = useOptions(props);
  const { chips } = props;
  if (!chips.length) return null;
  return <div className="iw-chips" aria-label="当前筛选">
    {chips.map(({ key, values }) => {
      const choices = options(key);
      const selected = values.map(value => choices.find(item => item.value === value) ?? { value, label: value });
      const label = selected.map(item => item.label).join(" · ");
      return <div key={key} className="iw-chip">
        <button type="button" title={label} onClick={e => props.edit(key, e.currentTarget)}>
          {filterNames[key]}{selected[0]?.icon}<b>{label}</b>
        </button>
        <button type="button" aria-label={"移除" + filterNames[key]} onClick={() => update(changeFilter(state, key, null))}><X size={12} /></button>
      </div>;
    })}
    <button type="button" className="iw-control" onClick={() => update(clearFilters(state))}>清空</button>
    <button type="button" className="iw-control" onClick={e => props.save(e.currentTarget)}>保存视图</button>
  </div>;
}

const icons = { stage: CircleDashed, priority: Flag, project: Layers, author: UserRound, assignee: UserRound,
  resolution: CircleDashed, label: Tag, due: CalendarDays, impact: Flag, q: Search };

export function IssueFilters(props: Props & { initial?: Dimension; close: () => void }) {
  const { state, update, close } = props;
  const navigate = useNavigate();
  const location = useLocation();
  const [key, setKey] = useState(props.initial);
  const [query, setQuery] = useState(state.filters.query);
  const options = useOptions(props);
  const pick = (key: Dimension, value: string) => {
    update(changeFilter(state, key, value));
    close();
  };
  const exact = feedbackNumberFromKey(query);
  const openExact = () => navigate(feedbackIssueHref(query.trim()), { state: { issueReturn: location.pathname + location.search } });
  const current = props.chips.find(chip => chip.key === key);
  return <div className="issue-picker">
    {key && <button type="button" onClick={() => setKey(undefined)}><ChevronLeft size={14} />{filterNames[key]}</button>}
    {!key ? <IssueChoices searchable options={(Object.keys(filterNames) as Dimension[])
      .filter(name => !state.projectId || name !== "project").map(value => {
        const Icon = icons[value];
        return { value, label: value === "q" ? "搜索问题或输入查询语句" : filterNames[value], icon: <Icon size={15} />, hint: "›" };
      })} onPick={name => setKey(name as Dimension)}
      freeSearch={text => feedbackNumberFromKey(text) ? navigate(feedbackIssueHref(text), { state: { issueReturn: location.pathname + location.search } }) : pick("q", text)} />
      : key === "q" ? <>
        <input aria-label="搜索问题" autoFocus data-autofocus="true" placeholder="标题、编号或 assignee:me" value={query}
          onChange={event => setQuery(event.target.value)} onKeyDown={event => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            if (exact) openExact();
            else pick("q", query);
          }} />
        <button type="button" onClick={() => exact ? openExact() : pick("q", query)}>{exact ? "打开 " + query : "搜索问题"} ↵</button>
      </> : <IssueChoices key={key} searchable options={options(key).map(option => ({
        ...option, selected: current?.values.includes(option.value),
      }))} onPick={value => pick(key, value)} />}
  </div>;
}
