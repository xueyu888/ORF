import type { ManualOrder } from "./model/manualOrder";
import { IssueMergeRequestBadge } from "./IssueExternalLinks";
import { IssueGitLabSourceBadge } from "./IssueGitLabSyncPanel";
import { GripVertical, CalendarDays, Check, ChevronDown, ChevronRight, CircleDashed, Layers, Ellipsis, CornerDownRight, Plus, Tag, UserRound, X } from "lucide-react";
import { memo, useState, type DragEvent } from "react";
import type { FeedbackIssueListItem, FeedbackStage, FeedbackWebIssue } from "../contracts";
import { feedbackLifecycleLabel, feedbackStageLabel } from "../contracts/labels";
import { feedbackIssueHref } from "../contracts/links";
import { issueActions, type IssueAction } from "./model/issueActions";
import { issueTime } from "./model/issue";
import type { IssueGroup } from "./model/workbench";
import type { IssueField } from "./IssueProperties";
import type { Column } from "./model/columns";
import type { QuickTarget } from "./IssueQuickMenu";
import { IssuePriorityGlyph, IssueStageGlyph, LabelDot } from "./IssueGlyphs";
import { useFeedbackWebHost } from "./runtime";
import { openIssueComposer } from "./compose";

export type EditSelection = {
  anchor: HTMLElement;
  field: IssueField;
  issues: FeedbackWebIssue[];
  action?: IssueAction;
  bulk?: boolean;
  point?: QuickTarget["point"];
};

type RowProps = {
  hidden: Set<Column>;
  quick: (target: QuickTarget) => void;
  item: FeedbackIssueListItem;
  selected: boolean;
  active: boolean;
  board: boolean;
  now: number;
  due: { today: string; through: string };
  order: ManualOrder | undefined;
  toggle: (id: string, shift?: boolean) => void;
  open: (issue: FeedbackWebIssue, fullPage?: boolean, hash?: string) => void;
  edit: (selection: EditSelection) => void;
};

const IssueRow = memo(function IssueRow({ item, hidden, quick, selected, active, board, now, due, order, toggle, open, edit }: RowProps) {
  const { UserAvatar, ProjectMark } = useFeedbackWebHost().components;
  const { feedback: issue, assigneeName, assigneeAvatarUrl, labels, projectName, lastActivityAt } = item;
  const { id, stage, priority, dueDate, resolution, issueKey } = issue;
  const urgency = !dueDate || stage === "closed" ? undefined : dueDate < due.today ? "overdue" : dueDate <= due.through ? "soon" : undefined;
  const trigger = (field: IssueField, name: string) => ({
    type: "button" as const,
    className: `iw-prop iw-${field}`,
    title: name,
    "aria-label": `${issueKey} ${name}`,
    "data-field": field,
    onClick: (event: React.MouseEvent<HTMLElement>) => edit({ field, anchor: event.currentTarget, issues: [issue] }),
  });

  const check = <button className="iw-check" type="button" role="checkbox" aria-label={`选择 ${issueKey}`}
    aria-checked={selected} onClick={event => toggle(id, event.shiftKey)}>
    <span>{selected && <Check size={12} strokeWidth={2.5} />}</span>
  </button>;
  const priorityButton = !hidden.has("priority") && <button {...trigger("priority", `优先级 · ${priority?.toUpperCase() ?? "无"} (P)`)}>
    <IssuePriorityGlyph priority={priority} />
  </button>;
  const keyLabel = !hidden.has("key") && <span className="iw-key">{issueKey}</span>;
  const stageButton = <button {...trigger("stage", `状态 · ${feedbackLifecycleLabel(issue)} (S)`)}>
    <IssueStageGlyph stage={stage} resolution={resolution} />
  </button>;
  const badges = <>
    <IssueGitLabSourceBadge sync={issue.gitlabSync} />
    <IssueMergeRequestBadge links={issue.externalLinks} />
    {Boolean(issue.subIssueStats?.total) && <a className="iw-progress" title="查看子问题"
      href={feedbackIssueHref(issueKey) + "#sub-issues"} onClick={event => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        open(issue, true, "#sub-issues");
      }}><CornerDownRight size={13} />{issue.subIssueStats?.resolved}/{issue.subIssueStats?.total}</a>}
  </>;
  const more = <button className="iw-more iw-control" aria-label={issueKey + " 更多操作"} type="button"
    onClick={event => quick({ issue, anchor: event.currentTarget })}><Ellipsis size={17} /></button>;
  const labelButton = !hidden.has("labels") && <button {...trigger("labels", `标签 · ${labels.map((label) => label.name).join("、") || "添加"} (L)`)}>
    {labels.length ? labels.slice(0, 2).map((label) => <span key={label.key}><LabelDot name={label.name} />{label.name}</span>) : <Tag size={13} className="iw-hint" />}
  </button>;
  const projectButton = !hidden.has("project") && <button {...trigger("project", `项目 · ${projectName ?? "无"}`)}>
    {projectName ? <span><ProjectMark id={issue.projectId!} size={12} /><span>{projectName}</span></span> : <Layers size={13} className="iw-hint" />}
  </button>;
  const dueButton = !hidden.has("dueDate") && <button {...trigger("dueDate", `截止日期 · ${dueDate ?? "无"}`)} data-due={urgency}>
    <CalendarDays size={13} className={dueDate ? "" : "iw-hint"} />
    {dueDate && (dueDate === due.today ? "今天" : dueDate.slice(5).replace("-", "/"))}
  </button>;
  const assigneeButton = !hidden.has("assignee") && <button {...trigger("assignee", `负责人 · ${assigneeName} (A)`)}>
    {issue.assigneeUserId
      ? <UserAvatar name={assigneeName} avatarUrl={assigneeAvatarUrl} frame={false} className="iw-avatar" />
      : <UserRound size={15} />}
  </button>;
  const time = !hidden.has("time") && <time dateTime={lastActivityAt} title={new Date(lastActivityAt).toLocaleString("zh-CN")}>{issueTime(lastActivityAt, now)}</time>;
  const heading = <div className="iw-heading">
    <a className="iw-title" draggable={false} title={issue.title} href={feedbackIssueHref(issueKey)}
      onClick={(event) => {
        if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
        event.preventDefault();
        open(issue);
      }}><span>{issue.title}</span></a>
    {!board && badges}
  </div>;

  return (
    <article className="iw-row" data-issue={id} data-selected={selected} data-active={active}
      tabIndex={-1} draggable={board} data-unread={issue.unread}
      onContextMenu={event => {
        event.preventDefault();
        quick({ issue, anchor: event.currentTarget, point: { x: event.clientX, y: event.clientY } });
      }}
      onDragStart={(event) => {
        event.dataTransfer.setData("application/x-orf-issue", id);
        event.dataTransfer.effectAllowed = "move";
      }}
      {...order?.row(id)}
      onClick={(event) => {
        if (!(event.target as HTMLElement).closest("button, a, label, input")) open(issue);
      }}>
      {board ? <>
        <div className="iw-card-header">{keyLabel}{time}{check}{more}{assigneeButton}</div>
        {heading}
        <div className="iw-card-meta">
          {stageButton}{priorityButton}{labelButton}{projectButton}{badges}{dueButton}
        </div>
      </> : <>
        {order && <button type="button" {...order.handle(issue)}><GripVertical size={16} /></button>}
        {check}{priorityButton}{keyLabel}{stageButton}{heading}{more}
        {labelButton}{projectButton}{dueButton}{assigneeButton}{time}
      </>}
    </article>
  );
});

type GroupsProps = Omit<RowProps, "item" | "active" | "selected"> & {
  groups: (IssueGroup & { folded: boolean })[];
  activeId?: string;
  ungrouped: boolean;
  collapse: (key: string) => void;
  selectedIds: Set<string>;
  projectId?: string;
  notify: (text: string) => void;
};

export function IssueRows({ groups, activeId, selectedIds, ungrouped, collapse, projectId, notify, ...row }: GroupsProps) {
  const [dropStage, setDropStage] = useState<FeedbackStage>();
  function drop(event: DragEvent<HTMLElement>, stage: FeedbackStage) {
    event.preventDefault();
    setDropStage(undefined);
    const id = event.dataTransfer.getData("application/x-orf-issue");
    const issue = groups.flatMap((group) => group.items).find((item) => item.feedback.id === id)?.feedback;
    if (!issue || issue.stage === stage) return;
    const actions = issueActions(issue).filter((option) => option.stage === stage);
    if (!actions.length) {
      notify(`${issue.issueKey} 当前不能直接移至「${feedbackStageLabel[stage]}」，请点状态图标查看可用操作`);
      return;
    }
    // Never silently pick a rejection/withdrawal when more than one legal action closes a card.
    row.edit({
      field: "stage", anchor: event.currentTarget.querySelector("header") ?? event.currentTarget,
      issues: [issue], action: actions.length === 1 ? actions[0] : undefined,
    });
    if (actions.length > 1) notify("有多种处理方式，请选择本次操作");
  }
  return (
    <>
      {groups.map(({ name, key, stage, priority, projectId: groupProject, assigneeUserId, items, folded }) => {
        const content = !folded && <div key={key} className="iw-items" data-column={stage}>
          {items.map((item) => (
            <IssueRow key={item.feedback.id} {...row} item={item}
              active={activeId === item.feedback.id} selected={selectedIds.has(item.feedback.id)} />
          ))}
          {!items.length && <div className="iw-quiet">暂无问题</div>}
        </div>;
        if (ungrouped) return content;
        return (
          <section key={key} className="iw-group" data-drop={Boolean(stage && dropStage === stage)}
            onDragOver={row.board && stage ? (event) => {
              if (!event.dataTransfer.types.includes("application/x-orf-issue")) return;
              event.preventDefault();
              setDropStage(stage);
            } : undefined}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropStage(undefined);
            }}
            onDrop={row.board && stage ? (event) => drop(event, stage) : undefined}>
            <header>
              <button type="button" disabled={row.board} aria-expanded={!folded} onClick={() => collapse(key)}>
                {!row.board && (folded ? <ChevronRight size={14} /> : <ChevronDown size={14} />)}
                {stage ? <IssueStageGlyph stage={stage} size={15} />
                  : priority !== undefined ? <IssuePriorityGlyph priority={priority} size={15} /> : <CircleDashed size={14} />}
                <strong>{name}</strong><span>{items.length}</span>
              </button>
              <button type="button" className="iw-control" title="新建问题" aria-label={`新建问题 · ${name}`}
                onClick={() => openIssueComposer({ projectId: projectId ?? groupProject, priority, assigneeUserId })}><Plus size={15} /></button>
            </header>
            {content}
          </section>
        );
      })}
    </>
  );
}

export function IssueSelection({ issues, clear, edit }: {
  issues: FeedbackWebIssue[];
  clear: () => void;
  edit: (selection: EditSelection) => void;
}) {
  return (
    <div className="iw-selection" role="toolbar" aria-label="批量操作">
      <strong>{issues.length}<span> 项</span></strong>
      {([
        ["assignee", "指派", "A", UserRound], ["priority", "优先级", "P", ChevronDown],
        ["labels", "标签", "L", Tag], ["project", "项目", "", Layers], ["dueDate", "截止日", "", CalendarDays],
      ] as const).map(([field, label, key, Icon]) => (
        <button type="button" key={field} data-field={field} className="iw-control" aria-label={label}
          onClick={(event) => edit({ field, bulk: true, issues, anchor: event.currentTarget })}>
          <Icon size={14}/>{label}{key && <kbd>{key}</kbd>}
        </button>
      ))}
      <button type="button" aria-label="清除选择" className="iw-control" onClick={clear}><X size={15} /></button>
    </div>
  );
}

