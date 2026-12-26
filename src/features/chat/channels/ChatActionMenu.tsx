import { type KeyboardEvent, type ReactNode, useId, useRef, useState } from "react";
import { Popover } from "../../../components/primitives/Popover";
import { actionButtonClassName } from "../../../components/ui";

const enabledItems = '[role="menuitem"]:not(:disabled)';

export function navigateChatMenu(event: KeyboardEvent<HTMLDivElement>) {
  const { key } = event;
  if (key !== "ArrowDown" && key !== "ArrowUp" && key !== "Home" && key !== "End") return;
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(enabledItems));
  if (items.length === 0) return;
  const index = items.findIndex((item) => item === document.activeElement);
  const last = items.length - 1;
  const next = {
    Home: 0,
    End: last,
    ArrowDown: index === last ? 0 : index + 1,
    ArrowUp: index <= 0 ? last : index - 1,
  }[key];
  event.preventDefault();
  event.stopPropagation();
  items[next].focus();
}

function focusFirstItem(menu: HTMLDivElement | null) {
  menu?.querySelector<HTMLElement>(enabledItems)?.focus({ preventScroll: true });
}

export function ChatActionMenu({ children, icon, label, className }: {
  children: ReactNode;
  icon: ReactNode;
  label: string;
  className: string;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={actionButtonClassName({ iconOnly: true, variant: "ghost" })}
        aria-controls={open ? id : undefined}
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={label}
        title={label}
        onClick={() => setOpen((value) => !value)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        {icon}
      </button>
      <Popover align="end" anchorRef={trigger} onClose={() => setOpen(false)} open={open} role="presentation">
        <div
          id={id}
          ref={focusFirstItem}
          role="menu"
          aria-label={label}
          className={className}
          onKeyDown={navigateChatMenu}
          onClick={(event) => {
            if (!(event.target instanceof Element && event.target.closest(enabledItems))) return;
            trigger.current?.focus({ preventScroll: true });
            setOpen(false);
          }}
        >
          {children}
        </div>
      </Popover>
    </>
  );
}
