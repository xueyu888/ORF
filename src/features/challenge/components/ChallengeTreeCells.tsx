import { clsx } from "clsx";
import { MessageSquare, type LucideIcon } from "lucide-react";
import { createPortal } from "react-dom";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { CompletionCircleIcon } from "../../../components/OrfIconAssets";
import { UserAvatar } from "../../../components/UserAvatar";
import type { AvatarStackPerson } from "./treeShared";

export function CompletionCheckbox({ checked, onChange }: { checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <button type="button" aria-label={checked ? "标记为未完成" : "标记为已完成"} aria-pressed={checked} className="orf-completion-toggle" onClick={() => onChange(!checked)}>
      <CompletionCircleIcon checked={checked} />
    </button>
  );
}

export function CommentCountBadge({ count, onClick }: { count: number; onClick: () => void }) {
  const hasComments = count > 0;
  const label = hasComments ? `打开 ${count} 条评论` : "添加评论";

  return (
    <button
      type="button"
      aria-label={label}
      className="orf-comment-count-badge"
      data-empty={hasComments ? undefined : "true"}
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
      title={label}
    >
      <MessageSquare className="h-3.5 w-3.5" />
      {hasComments && <span>{count}</span>}
    </button>
  );
}

export function StatusChip({ tone, children }: { tone: "accepted" | "active" | "done" | "open" | "review" | "settled" | "success" | "warning"; children: ReactNode }) {
  const className =
    tone === "settled" || tone === "done" || tone === "success"
      ? "orf-status-chip-done"
      : tone === "review" || tone === "accepted"
        ? "orf-status-chip-review"
        : tone === "active"
          ? "orf-status-chip-accent"
          : tone === "warning"
            ? "orf-status-chip-warning"
            : "orf-status-chip-neutral";

  return (
    <span className={clsx("orf-status-chip", className)}>
      <span className="orf-status-chip-dot" aria-hidden="true" />
      {children}
    </span>
  );
}

export function EditableTitlePreview({
  className,
  editable,
  selected = false,
  title,
}: {
  className: string;
  editable: boolean;
  selected?: boolean;
  title: string;
}) {
  return (
    <div
      className={clsx("orf-editable-title-preview", className)}
      data-editable={editable ? "true" : undefined}
      data-selected={selected ? "true" : undefined}
      data-title-edit-target="true"
      title={editable ? `${title}\n双击编辑标题` : title}
    >
      {title}
    </div>
  );
}

export function ProgressValue({ value }: { value: number }) {
  const bounded = Math.max(0, Math.min(100, Math.round(value)));

  return (
    <div className="orf-progress-value orf-progress-value-neutral">
      <div className="orf-progress-track orf-progress-value-track">
        <div className="orf-progress-fill orf-progress-value-fill" style={{ width: `${bounded}%` }} />
      </div>
      <span className="orf-progress-value-label orf-text-primary">{bounded}%</span>
    </div>
  );
}

export function TimeValue({ className, icon: Icon, subtle, title, value }: { className?: string; icon: LucideIcon; subtle?: boolean; title?: string; value: string }) {
  return (
    <span
      aria-label={title ? title.replace(/\n/g, "；") : undefined}
      className={clsx("orf-time-value min-w-0", subtle ? "orf-text-muted" : "orf-text-secondary", className)}
      tabIndex={title ? 0 : undefined}
      title={title ?? value}
    >
      <Icon className={clsx("h-4 w-4", subtle ? "orf-text-faint" : "orf-text-muted")} />
      <span className="orf-time-value-text">{value}</span>
    </span>
  );
}

type AvatarStackPopoverPosition = {
  left: number;
  maxHeight: number;
  top: number;
  width: number;
};

function avatarStackPopoverPosition(trigger: HTMLElement): AvatarStackPopoverPosition {
  const padding = 12;
  const gap = 8;
  const rect = trigger.getBoundingClientRect();
  const width = Math.max(160, Math.min(232, window.innerWidth - padding * 2));
  const belowSpace = window.innerHeight - rect.bottom - gap - padding;
  const aboveSpace = rect.top - gap - padding;
  const placeAbove = belowSpace < 132 && aboveSpace > belowSpace;
  const availableHeight = Math.max(132, placeAbove ? aboveSpace : belowSpace);
  const maxHeight = Math.min(280, availableHeight);
  const left = Math.min(Math.max(padding, rect.right - width), Math.max(padding, window.innerWidth - padding - width));
  const top = placeAbove ? Math.max(padding, rect.top - gap - maxHeight) : Math.min(rect.bottom + gap, window.innerHeight - padding - maxHeight);

  return { left, maxHeight, top, width };
}

export function AvatarStack({ people }: { people: AvatarStackPerson[] }) {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [popoverPosition, setPopoverPosition] = useState<AvatarStackPopoverPosition | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const visiblePeople = people.slice(0, 4);
  const overflowPeople = people.slice(4);

  useEffect(() => {
    if (overflowPeople.length === 0) setPopoverOpen(false);
  }, [overflowPeople.length]);

  useEffect(() => {
    if (!popoverOpen) {
      setPopoverPosition(null);
      return undefined;
    }

    const updatePosition = () => {
      if (!triggerRef.current) return;
      setPopoverPosition(avatarStackPopoverPosition(triggerRef.current));
    };
    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (triggerRef.current?.contains(event.target) || popoverRef.current?.contains(event.target)) return;
      setPopoverOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPopoverOpen(false);
    };

    updatePosition();
    document.addEventListener("pointerdown", closeOnOutsidePointer);
    document.addEventListener("keydown", closeOnEscape);
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);

    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePointer);
      document.removeEventListener("keydown", closeOnEscape);
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [popoverOpen]);

  if (people.length === 0) return <span className="orf-avatar-stack orf-avatar-stack-empty orf-text-muted">未分配</span>;

  return (
    <div className="orf-avatar-stack" title={people.map((person) => person.name).join("、")}>
      {visiblePeople.map((person, index) => (
        <UserAvatar
          key={`${person.userId ?? person.name}-${index}`}
          avatarUrl={person.avatarUrl ?? null}
          className={clsx("orf-avatar-stack-item", index > 0 && "orf-avatar-stack-item-overlap")}
          name={person.name}
          size="sm"
        />
      ))}
      {overflowPeople.length > 0 && (
        <button
          ref={triggerRef}
          type="button"
          className="orf-avatar-overflow-button"
          aria-expanded={popoverOpen}
          aria-label={`查看其余 ${overflowPeople.length} 位参与者`}
          data-no-row-edit="true"
          onClick={(event) => {
            event.stopPropagation();
            setPopoverOpen((current) => !current);
          }}
          onDoubleClick={(event) => event.stopPropagation()}
          onPointerDown={(event) => event.stopPropagation()}
        >
          +{overflowPeople.length}
        </button>
      )}
      {popoverOpen &&
        popoverPosition &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={popoverRef}
            className="orf-avatar-stack-popover"
            data-no-row-edit="true"
            style={{
              left: popoverPosition.left,
              maxHeight: popoverPosition.maxHeight,
              top: popoverPosition.top,
              width: popoverPosition.width,
            }}
            onClick={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
          >
            <div className="orf-avatar-stack-popover-title">其余参与者</div>
            <div className="orf-avatar-stack-popover-list">
              {overflowPeople.map((person, index) => (
                <div key={`${person.userId ?? person.name}-${index}`} className="orf-avatar-stack-popover-row" title={person.name}>
                  <UserAvatar avatarUrl={person.avatarUrl ?? null} className="orf-avatar-stack-popover-avatar" name={person.name} size="sm" />
                  <span className="orf-avatar-stack-popover-name">{person.name}</span>
                </div>
              ))}
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}

export function EmptySlot() {
  return <span className="orf-empty-slot" aria-hidden="true" />;
}
