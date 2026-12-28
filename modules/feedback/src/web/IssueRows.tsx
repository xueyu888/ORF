import type { ManualOrder } from "./model/manualOrder";
import { useVirtualRows, type VirtualRowsOptions } from "./model/useVirtualRows";
import { IssueMergeRequestBadge } from "./IssueExternalLinks";
import { IssueGitLabSourceBadge } from "./IssueGitLabSyncPanel";
import { GripVertical, CalendarDays, Check, ChevronDown, ChevronRight, CircleDashed, Layers, Ellipsis, CornerDownRight, Plus, Tag, UserRound, X } from "lucide-react";
import { memo, useRef, useState, type HTMLAttributes, type PointerEvent } from "react";
import type { FeedbackIssueListItem, FeedbackWebIssue } from "../contracts";
import { feedbackLifecycleLabel } from "../contracts/labels";
import { feedbackIssueHref } from "../contracts/links";
import { dateFields, issueDateValue, issueTime } from "./model/issue";
import { groupAction, type MoveAction } from "./model/workbench";
import { canBulkEdit, canEditIssueField, issueFieldLabels, type IssueField } from "./IssueProperties";
import { columnNames, type Column } from "./model/columns";
import type { QuickTarget } from "./IssueQuickMenu";
import { IssuePriorityGlyph, IssueStageGlyph, LabelDot } from "./IssueGlyphs";
import { useFeedbackWebHost } from "./runtime";
import { openIssueComposer } from "./compose";

export type EditSelection = {
  anchor: HTMLElement;
  field: IssueField;
  issues: FeedbackWebIssue[];
  duplicate?: boolean;
  bulk?: boolean;
  point?: QuickTarget["point"];
};

export type BoardDropPosition = "before" | "after";

type RowProps = {
  hidden: Set<Column>;
  hover: (id?: string) => void;
  quick: (target: QuickTarget) => void;
  item: FeedbackIssueListItem;
  selected: boolean;
  active: boolean;
  board: boolean;
  now: number;
  due: { today: string; through: string };
  order: ManualOrder | undefined;
  dropPosition?: BoardDropPosition;
  toggle: (id: string, shift?: boolean) => void;
  open: (issue: FeedbackWebIssue, fullPage?: boolean, hash?: string) => void;
  edit: (selection: EditSelection) => void;
};

const IssueRow = memo(function IssueRow({
  item, hidden, hover, quick, selected, active, board, now, due, order,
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
  const visibleDates = dateFields.filter(field => !hidden.has(field));
  const dates = <div className="iw-dates">
    {visibleDates.map(field => {
      const date = issueDateValue(issue, field);
      const empty = field === "closedAt" ? "未完成" : "未设置";
      const name = issueFieldLabels[field];
      const compact = field === "dueDate" && visibleDates.length === 1;
      const display = date === due.today ? "今天" : date.slice(5).replace("-", "/");
      return <button key={field} {...trigger(field, name + " · " + (date || empty))}
        disabled={!canEditIssueField(issue, field)} data-due={field === "dueDate" ? urgency : undefined}>
        {field === "closedAt" && !date ? empty : <>
          {compact ? <CalendarDays size={13} className={date ? undefined : "iw-hint"} /> : <span>{name.slice(0, 2)}</span>}
          {display || (compact ? null : "—")}
        </>}
      </button>;
    })}
  </div>;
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
      data-drop-position={dropPosition}
      tabIndex={-1} draggable={board} data-unread={issue.unread}
      onMouseEnter={() => hover(id)} onMouseLeave={() => hover()}
      onClickCapture={event => {
        if (!(event.shiftKey || event.ctrlKey || event.metaKey)) return;
        if ((event.target as Element).closest("button, a:not(.iw-title), input, label")) return;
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
      {board ? <>
        <div className="iw-card-header">
          <span className="iw-board-grip" aria-hidden="true"><GripVertical size={16} /></span>
          {keyLabel}{time}{check}{more}{assigneeButton}
        </div>
        {heading}
        <div className="iw-card-meta">
          {stageButton}{priorityButton}{labelButton}{projectButton}{badges}{dates}
        </div>
      </> : <>
        {order && <button type="button" {...order.handle(issue)}><GripVertical size={16} /></button>}
        {check}{priorityButton}{keyLabel}{stageButton}{heading}{more}
        {labelButton}{projectButton}{dates}{assigneeButton}{time}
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

type GroupsProps = VirtualRowsOptions & Omit<RowProps, "item" | "active" | "selected" | "dropPosition"> & {
  activeId?: string;
  collapse: (key: string) => void;
  selectedIds: Set<string>;
  move: (issue: FeedbackWebIssue, action: MoveAction) => void;
  reorderInColumn: (dragged: FeedbackWebIssue, target: FeedbackWebIssue, position: BoardDropPosition) => void;
};

export function IssueRows({
  groups, activeId, selectedIds, ungrouped, collapse,
  scrollContainerRef, scrollToIndexRef, initialScrollTop, move, reorderInColumn, ...row
}: GroupsProps) {
  const [drop, setDrop] = useState<BoardDrop>();
  const dragged = useRef<string | undefined>(undefined);
  const edge = useRef(0);

  const virtual = useVirtualRows({
    // Mobile date columns can wrap without changing the scroll container's size.
    columnKey: [...row.hidden].join(","),
    groups, ungrouped, enabled: !row.board && !row.order, scrollContainerRef, scrollToIndexRef, initialScrollTop,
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
    if (!row.board) return;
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
              active={activeId === item.feedback.id} selected={selectedIds.has(item.feedback.id)} />
          ))}
          {!items.length && <div className="iw-quiet">暂无问题</div>}
        </div>;
        if (ungrouped) return content;
        return (
          <section key={key} className="iw-group" data-column={key} data-drop={drop?.column === key && !drop.card}
            {...boardHandlers(key)}>
            {showHeader && <header>
              <button type="button" disabled={row.board} aria-expanded={!folded} onClick={() => collapse(key)}>
                {!row.board && (folded ? <ChevronRight size={14} /> : <ChevronDown size={14} />)}
                {stage ? <IssueStageGlyph stage={stage} size={15} />
                  : priority !== undefined ? <IssuePriorityGlyph priority={priority} size={15} /> : <CircleDashed size={14} />}
                <strong>{name}</strong><span>{items.length}</span>
              </button>
              <button type="button" className="iw-control" title="新建问题" aria-label={`新建问题 · ${name}`}
                onClick={() => openIssueComposer({ stage, priority, assigneeUserId })}><Plus size={15} /></button>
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
  return (
    <div className="iw-selection" role="toolbar" aria-label="批量操作">
      <strong>已选 {issues.length} 项</strong>
      {([
        ["stage", "状态", "S", CircleDashed], ["assignee", "指派", "A", UserRound], ["priority", "优先级", "P", ChevronDown],
        ["labels", "标签", "L", Tag], ["project", "项目", "", Layers], ...dateFields.map(field => [field, columnNames[field], "", CalendarDays] as const),
      ] as const).map(([field, label, key, Icon]) => (
        <button type="button" key={field} data-field={field} className="iw-control" aria-label={label}
          disabled={!canBulkEdit(issues, field)}
          onClick={(event) => edit({ field, bulk: true, issues, anchor: event.currentTarget })}>
          <Icon size={14}/>{label}{key && <kbd>{key}</kbd>}
        </button>
      ))}
      <button type="button" aria-label="清除选择" className="iw-control" onClick={clear}><X size={15} /></button>
    </div>
  );
}

