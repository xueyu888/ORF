import type { ManualOrder } from "./model/manualOrder";
import { useVirtualRows, type VirtualRowsOptions } from "./model/useVirtualRows";
import { IssueMergeRequestBadge } from "./IssueExternalLinks";
import { IssueGitLabSourceBadge } from "./IssueGitLabSyncPanel";
import { GripVertical, CalendarDays, Check, ChevronDown, ChevronRight, CircleDashed, Layers, Ellipsis, CornerDownRight, Plus, Tag, UserRound, X } from "lucide-react";
import { memo, useRef, useState, type HTMLAttributes, type PointerEvent } from "react";
import type { FeedbackIssueListItem, FeedbackWebIssue } from "../contracts";
import { feedbackLifecycleLabel } from "../contracts/labels";
import { feedbackIssueHref } from "../contracts/links";
import { dateFields, issueDateValue, issueTime, type DateField } from "./model/issue";
import { groupAction, stageName, type MoveAction } from "./model/workbench";
import { IssuePicker, canBulkEdit, canEditIssueField, issueFieldLabels, type IssueField } from "./IssueProperties";
import { columnNames, type Column } from "./model/columns";
import type { QuickTarget } from "./IssueQuickMenu";
import { IssuePriorityGlyph, IssueStageGlyph, LabelDot } from "./IssueGlyphs";
import { useFeedbackWebHost } from "./runtime";
import { openIssueComposer } from "./compose";

export type EditSelection = {
  anchor: HTMLElement;
  issues: FeedbackWebIssue[];
  point?: QuickTarget["point"];
} & (
  | { field: IssueField; mode?: "bulk" }
  | { field: "stage"; mode: "duplicate" }
  | { field: "assignee"; mode: "triageAssign" }
);

export type BoardDropPosition = "before" | "after";

type RowProps = {
  hidden: Set<Column>;
  focus: (id: string) => void;
  hover: (id?: string) => void;
  quick: (target: QuickTarget) => void;
  item: FeedbackIssueListItem;
  selected: boolean;
  active: boolean;
  layout: VirtualRowsOptions["layout"];
  selecting: boolean;
  now: number;
  due: { today: string; through: string };
  order: ManualOrder | undefined;
  dropPosition?: BoardDropPosition;
  toggle: (id: string, shift?: boolean) => void;
  open: (issue: FeedbackWebIssue, fullPage?: boolean, hash?: string) => void;
  edit: (selection: EditSelection) => void;
};

const IssueRow = memo(function IssueRow({
  item, hidden, focus, hover, quick, selected, active, layout, selecting, now, due, order,
  dropPosition, toggle, open, edit,
}: RowProps) {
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
  const board = layout === "board";
  const queue = layout === "queue";
  const priorityIcon = !hidden.has("priority") && (layout === "list" || priority) && <IssuePriorityGlyph priority={priority} />;
  const priorityButton = priorityIcon && <button {...trigger("priority", `优先级 · ${priority?.toUpperCase() ?? "无"} (P)`)}>
    {priorityIcon}
  </button>;
  const keyLabel = !hidden.has("key") && <span className="iw-key">{issueKey}</span>;
  const stageIcon = <IssueStageGlyph stage={stage} resolution={resolution} />;
  const stageButton = <button {...trigger("stage", `状态 · ${resolution ? feedbackLifecycleLabel(issue) : stageName(stage)} (S)`)}>{stageIcon}</button>;
  const mr = issue.externalLinks?.some(link => link.linkKind === "merge_request") &&
    <IssueMergeRequestBadge key="mr" links={issue.externalLinks} />;
  const source = issue.gitlabSync && <IssueGitLabSourceBadge key="source" sync={issue.gitlabSync} />;
  const stats = issue.subIssueStats;
  const count = stats && stats.total > 0 && <><CornerDownRight size={13} />{stats.resolved}/{stats.total}</>;
  const progress = count && (queue ? <span key="progress" className="iw-progress">{count}</span>
    : <a key="progress" className="iw-progress" title="查看子问题"
      href={feedbackIssueHref(issueKey) + "#sub-issues"} onClick={event => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        open(issue, true, "#sub-issues");
      }}>{count}</a>);
  const more = <button className="iw-more iw-control" aria-label={issueKey + " 更多操作"} type="button"
    onClick={event => quick({ issue, anchor: event.currentTarget })}><Ellipsis size={17} /></button>;
  const labelContent = !hidden.has("labels") && labels.length > 0 && labels.slice(0, layout === "list" ? 2 : 1).map(label =>
    <span key={label.key}><LabelDot name={label.name} />{label.name}</span>);
  const label = labelContent && (queue ? <span key="labels" className="iw-labels">{labelContent}</span>
    : <button key="labels" {...trigger("labels", `标签 · ${labels.map(label => label.name).join("、")} (L)`)}>
      {labelContent}
    </button>);
  const projectContent = !hidden.has("project") && projectName && issue.projectId &&
    <span><ProjectMark id={issue.projectId} size={12} /><span>{projectName}</span></span>;
  const project = projectContent && (queue ? <span key="project" className="iw-project">{projectContent}</span>
    : <button key="project" {...trigger("project", `项目 · ${projectName}`)}>{projectContent}</button>);
  function dateMark(field: DateField) {
    const date = issueDateValue(issue, field);
    if (hidden.has(field) || !date) return null;
    const name = issueFieldLabels[field];
    const display = date === due.today ? "今天" : date.slice(5).split("-").map(Number).join("/");
    const title = name + " · " + date;
    const risk = field === "dueDate" ? urgency : undefined;
    const mark = <>{field === "dueDate" ? <CalendarDays size={13} /> : <span>{name.slice(0, 2)}</span>}{display}</>;
    return queue
      ? <span key={field} className={`iw-${field}`} title={title} aria-label={title} data-due={risk}>{mark}</span>
      : <button key={field} {...trigger(field, title)} disabled={!canEditIssueField(issue, field)} data-due={risk}>{mark}</button>;
  }
  const avatar = !hidden.has("assignee") && issue.assigneeUserId &&
    <UserAvatar name={assigneeName} avatarUrl={assigneeAvatarUrl} frame={false} className="iw-avatar" />;
  const assigneeButton = !hidden.has("assignee") && <button {...trigger("assignee", `负责人 · ${assigneeName} (A)`)}>
    {avatar || <UserRound size={15} />}
  </button>;
  const time = !hidden.has("time") && <time key="time" dateTime={lastActivityAt} title={new Date(lastActivityAt).toLocaleString("zh-CN")}>{issueTime(lastActivityAt, now)}</time>;
  const link = {
    draggable: false, title: issue.title, href: feedbackIssueHref(issueKey),
    onClick: (event: React.MouseEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      event.preventDefault();
      open(issue, event.detail === 0);
    },
  };
  const heading = <div className="iw-heading"><a className="iw-title" {...link}>{issue.title}</a></div>;
  const handle = order && <button type="button" {...order.handle(issue)}><GripVertical size={16} /></button>;
  const dates = board ? [] : dateFields.map(dateMark).filter(Boolean);

  return (
    <article className="iw-row" data-issue={id} data-selected={selected} data-active={active}
      data-drop-position={dropPosition}
      tabIndex={-1} draggable={board} data-unread={issue.unread}
      onFocus={event => {
        if (!active && event.target.matches(":focus-visible")) focus(id);
      }}
      onMouseEnter={() => hover(id)} onMouseLeave={() => hover()}
      onClickCapture={event => {
        if (!(event.shiftKey || event.ctrlKey || event.metaKey)) return;
        if ((event.target as Element).closest("button, a:not(.iw-title, .iw-queue-link), input, label")) return;
        event.preventDefault();
        event.stopPropagation();
        toggle(id, event.shiftKey);
      }}
      onContextMenu={event => {
        event.preventDefault();
        if ((event.target as Element).closest(".iw-board-grip")) return;
        quick({ issue, anchor: event.currentTarget, point: { x: event.clientX, y: event.clientY } });
      }}
      {...order?.row(id)}
      onClick={(event) => {
        if (!(event.target as HTMLElement).closest("button, a, label, input, .iw-board-grip")) open(issue);
      }}>
      {queue ? <>
        {handle}{selecting && check}
        <a className="iw-queue-link" {...link}>
          <span className="iw-heading">{priorityIcon}<span className="iw-title">{issue.title}</span>{time}{avatar}</span>
          <span className="iw-queue-meta">
            {stageIcon}{keyLabel}{dates}
            {[mr, source, progress, project, label].filter(Boolean).slice(0, dates.length ? 1 : 2)}
          </span>
        </a>
        {!selecting && more}
      </> : board ? <>
        <div className="iw-card-header">
          <span className="iw-board-grip" aria-hidden="true"><GripVertical size={16} /></span>
          {keyLabel}{priorityButton}{check}{more}{assigneeButton}
        </div>
        {heading}
        <div className="iw-card-meta">
          {stageButton}
          {[mr, urgency && dateMark("dueDate"), source, progress, project, label,
            !urgency && dateMark("dueDate"), dateMark("startDate"), dateMark("closedAt"), time].filter(Boolean).slice(0, 2)}
        </div>
      </> : <>
        {handle}{check}{heading}{more}
        <div className="iw-metadata">
          {priorityButton}{keyLabel}{stageButton}
          <div className="iw-signals">{mr}{source}{progress}</div>
          {label}{project}<div className="iw-dates">{dates}</div>{assigneeButton}
        </div>
        {time}
      </>}
    </article>
  );
});

type BoardDrop = { column: string; card?: { id: string; position: BoardDropPosition } };

const issueDragType = "application/x-orf-issue";

function resolveBoardDrop(group: HTMLElement, target: Element, y: number, draggedId: string): BoardDrop | undefined {
  const column = group.dataset.column!;
  const source = group.querySelector(`[data-issue="${CSS.escape(draggedId)}"]`);
  if (!source) return { column };
  const direct = target.closest<HTMLElement>(".iw-row");
  if (direct === source) return;
  const aboveMiddle = (card: HTMLElement) => {
    const rect = card.getBoundingClientRect();
    return y < rect.top + rect.height / 2;
  };
  if (direct) return { column, card: { id: direct.dataset.issue!, position: aboveMiddle(direct) ? "before" : "after" } };
  const cards = Array.from(group.querySelectorAll<HTMLElement>(".iw-row")).filter(card => card !== source);
  const next = cards.find(aboveMiddle);
  const anchor = next ?? cards.at(-1);
  if (anchor) return { column, card: { id: anchor.dataset.issue!, position: next ? "before" : "after" } };
}

type GroupsProps = VirtualRowsOptions & Omit<RowProps, "item" | "active" | "selected" | "selecting" | "dropPosition"> & {
  activeId?: string;
  collapse: (key: string) => void;
  selectedIds: Set<string>;
  move: (issue: FeedbackWebIssue, action: MoveAction) => void;
  reorderInColumn: (dragged: FeedbackWebIssue, target: FeedbackWebIssue, position: BoardDropPosition) => void;
};

export function IssueRows({
  groups, activeId, selectedIds, ungrouped, collapse,
  scrollContainerRef, scrollToIssueRef, initialScrollTop, move, reorderInColumn, ...row
}: GroupsProps) {
  const board = row.layout === "board";
  const [drop, setDrop] = useState<BoardDrop>();
  const dragged = useRef<string | undefined>(undefined);
  const edge = useRef(0);

  const virtual = useVirtualRows({
    layout: row.layout,
    groups, ungrouped, enabled: !board && !row.order, scrollContainerRef, scrollToIssueRef, initialScrollTop,
  });

  function clearDrag() {
    dragged.current = undefined;
    edge.current = 0;
    setDrop(undefined);
  }

  function preview(next?: BoardDrop) {
    setDrop(previous => previous?.column === next?.column && previous?.card?.id === next?.card?.id &&
      previous?.card?.position === next?.card?.position ? previous : next);
  }

  function finish(id: string, target?: BoardDrop) {
    clearDrag();
    if (!target) return;
    const destination = groups.find(group => group.key === target.column);
    if (!destination) return;
    for (const group of groups) {
      const issue = group.items.find(item => item.feedback.id === id)?.feedback;
      if (!issue) continue;
      if (group !== destination) return move(issue, groupAction(destination));
      const { card } = target;
      if (!card) return;
      const anchor = group.items.find(item => item.feedback.id === card.id);
      if (anchor) reorderInColumn(issue, anchor.feedback, card.position);
      return;
    }
  }

  // Only the grip captures touch. The rest of the card still scrolls the board.
  function touchTarget(event: PointerEvent<HTMLElement>, id: string) {
    const board = scrollContainerRef.current;
    if (!board) return;
    const { clientX: x, clientY: y } = event;
    const bounds = board.getBoundingClientRect();
    if (y < bounds.top || y > bounds.bottom || x < bounds.left || x > bounds.right) return;
    const direction = x < bounds.left + 24 ? -1 : x > bounds.right - 24 ? 1 : 0;
    if (direction && edge.current !== direction) {
      board.scrollBy({ left: direction * event.currentTarget.offsetWidth, behavior: "instant" });
    }
    edge.current = direction;
    const hit = document.elementFromPoint(Math.max(bounds.left + 26, Math.min(x, bounds.right - 26)), y);
    const column = hit?.closest<HTMLElement>(".iw-group");
    if (!hit || !column || !board.contains(column)) return;
    const list = column.querySelector<HTMLElement>(".iw-items");
    if (list && y > bounds.bottom - 24) list.scrollTop += 16;
    if (list && y < bounds.top + 48) list.scrollTop -= 16;
    return resolveBoardDrop(column, hit, y, id);
  }

  function boardHandlers(key: string): HTMLAttributes<HTMLElement> | undefined {
    if (!board) return;
    return {
      onDragStart: event => {
        const id = (event.target as Element).closest<HTMLElement>(".iw-row")?.dataset.issue;
        if (!id || dragged.current) return event.preventDefault();
        dragged.current = id;
        event.dataTransfer.setData(issueDragType, id);
        event.dataTransfer.effectAllowed = "move";
      },
      onDragEnd: clearDrag,
      onDragOver: event => {
        if (!event.dataTransfer.types.includes(issueDragType)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        preview(dragged.current
          ? resolveBoardDrop(event.currentTarget, event.target as Element, event.clientY, dragged.current)
          : { column: key });
      },
      onDragLeave: event => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null) && drop?.column === key) setDrop(undefined);
      },
      onDrop: event => {
        const id = event.dataTransfer.getData(issueDragType);
        if (!id) return;
        event.preventDefault();
        finish(id, resolveBoardDrop(event.currentTarget, event.target as Element, event.clientY, id));
      },
      onPointerDown: event => {
        if (!event.isPrimary || event.pointerType === "mouse" || event.button !== 0) return;
        const grip = (event.target as Element).closest(".iw-board-grip");
        const id = grip?.closest<HTMLElement>(".iw-row")?.dataset.issue;
        if (!id) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        dragged.current = id;
      },
      onPointerMove: event => {
        if (dragged.current && event.currentTarget.hasPointerCapture(event.pointerId)) {
          preview(touchTarget(event, dragged.current));
        }
      },
      onPointerUp: event => {
        if (dragged.current && event.currentTarget.hasPointerCapture(event.pointerId)) {
          finish(dragged.current, drop && touchTarget(event, dragged.current));
        }
      },
      onLostPointerCapture: event => { if (event.target === event.currentTarget) clearDrag(); },
    };
  }

  return (
    <>
      {virtual.topSpacer > 0 && <div className="iw-virtual-spacer" aria-hidden="true" style={{ height: virtual.topSpacer }} />}
      {virtual.sections.map(({ group, showHeader, items: visibleItems }) => {
        const { name, key, stage, priority, assigneeUserId, items, folded } = group;
        const content = !folded && <div key={key} className="iw-items">
          {visibleItems.map((item) => (
            <IssueRow key={item.feedback.id} {...row} item={item}
              dropPosition={drop?.card?.id === item.feedback.id ? drop.card.position : undefined}
              active={activeId === item.feedback.id} selecting={selectedIds.size > 0} selected={selectedIds.has(item.feedback.id)} />
          ))}
          {!items.length && <div className="iw-quiet">暂无问题</div>}
        </div>;
        if (ungrouped) return content;
        return (
          <section key={key} className="iw-group" data-column={key} data-drop={drop?.column === key && !drop.card}
            {...boardHandlers(key)}>
            {showHeader && <header>
              <button type="button" disabled={board} aria-expanded={!folded} onClick={() => collapse(key)}>
                {!board && (folded ? <ChevronRight size={14} /> : <ChevronDown size={14} />)}
                {stage ? <IssueStageGlyph stage={stage} size={15} />
                  : priority !== undefined ? <IssuePriorityGlyph priority={priority} size={15} /> : <CircleDashed size={14} />}
                <strong>{name}</strong><span>{items.length}</span>
              </button>
              <button type="button" className="iw-control" title="新建问题" aria-label={`新建问题 · ${name}`}
                onClick={() => openIssueComposer({ stage, priority, assigneeUserId, projectId: group.projectId })}><Plus size={15} /></button>
            </header>}
            {content}
          </section>
        );
      })}
      {virtual.bottomSpacer > 0 && <div className="iw-virtual-spacer" aria-hidden="true" style={{ height: virtual.bottomSpacer }} />}
    </>
  );
}

export function IssueSelection({ issues, clear, edit }: {
  issues: FeedbackWebIssue[];
  clear: () => void;
  edit: (selection: EditSelection) => void;
}) {
  const [anchor, setAnchor] = useState<HTMLButtonElement>();
  const primary = [
    ["stage", "状态", "S", CircleDashed], ["assignee", "指派", "A", UserRound], ["priority", "优先级", "P", ChevronDown],
  ] as const;
  const secondary = [
    ["labels", "标签", "L", Tag], ["project", "项目", "", Layers], ...dateFields.map(field => [field, columnNames[field], "", CalendarDays] as const),
  ] as const;
  function action([field, label, key, Icon]: (typeof primary | typeof secondary)[number]) {
    return <button type="button" key={field} data-field={field} className="iw-control" aria-label={label}
      disabled={!canBulkEdit(issues, field)}
      onClick={event => {
        edit({ field, mode: "bulk", issues, anchor: anchor ?? event.currentTarget });
        setAnchor(undefined);
      }}>
      <Icon size={14}/>{label}{key && <kbd>{key}</kbd>}
    </button>;
  }
  return (
    <div className="iw-selection" role="toolbar" aria-label="批量操作">
      <strong>已选 {issues.length} 项</strong>
      {primary.map(action)}
      <div className="iw-secondary">{secondary.map(action)}</div>
      <button type="button" className="iw-control iw-bulk-more" aria-label="更多批量操作" aria-expanded={Boolean(anchor)}
        onClick={event => setAnchor(event.currentTarget)}>更多</button>
      <button type="button" aria-label="清除选择" className="iw-control" onClick={clear}><X size={15} /></button>
      {anchor && <IssuePicker title="更多批量操作" anchor={anchor} onClose={() => setAnchor(undefined)}>
        {secondary.map(action)}
      </IssuePicker>}
    </div>
  );
}
