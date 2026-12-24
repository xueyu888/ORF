import { clsx } from "clsx";
import { X } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";
import { IconButton } from "../ui";
import {
  captureActiveElement,
  focusFirstInteractiveElement,
  lockBodyScroll,
  trapFocusInContainer,
} from "./overlayUtils";

export type SheetSide = "bottom" | "right" | "left";

export type SheetProps = {
  ariaLabel?: string;
  bodyClassName?: string;
  children: ReactNode;
  className?: string;
  closeLabel?: string;
  footer?: ReactNode;
  headerActions?: ReactNode;
  onClose: () => void;
  open: boolean;
  responsiveBottomOnMobile?: boolean;
  side?: SheetSide;
  subtitle?: ReactNode;
  title?: ReactNode;
};

export function Sheet({
  ariaLabel,
  bodyClassName,
  children,
  className,
  closeLabel = "关闭",
  footer,
  headerActions,
  onClose,
  open,
  responsiveBottomOnMobile = true,
  side = "bottom",
  subtitle,
  title,
}: SheetProps) {
  const panelRef = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return undefined;
    const returnFocusTo = captureActiveElement();
    const unlockScroll = lockBodyScroll();
    const frame = window.requestAnimationFrame(() => {
      if (panelRef.current && !panelRef.current.contains(document.activeElement)) {
        focusFirstInteractiveElement(panelRef.current);
      }
    });

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        onCloseRef.current();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("keydown", handleKeyDown);
      unlockScroll();
      returnFocusTo?.focus({ preventScroll: true });
    };
  }, [open]);

  if (!open || typeof document === "undefined") {
    return null;
  }

  const labelText = ariaLabel ?? (typeof title === "string" ? title : undefined);

  return createPortal(
    <div
      className={clsx(
        "orf-primitive-sheet-backdrop",
        `orf-primitive-sheet-backdrop-${side}`,
        responsiveBottomOnMobile && "orf-primitive-sheet-responsive-bottom",
      )}
      role="presentation"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <section
        ref={panelRef}
        className={clsx(
          "orf-primitive-sheet",
          `orf-primitive-sheet-${side}`,
          responsiveBottomOnMobile && "orf-primitive-sheet-responsive-bottom",
          className,
        )}
        role="dialog"
        aria-modal="true"
        aria-label={labelText}
        aria-labelledby={!labelText && title ? titleId : undefined}
        tabIndex={-1}
        onKeyDown={(event) => trapFocusInContainer(event, panelRef.current)}
        onPointerDown={(event) => event.stopPropagation()}
      >
        {(side === "bottom" || responsiveBottomOnMobile) && (
          <span className="orf-primitive-sheet-grabber" aria-hidden="true" />
        )}
        <header className="orf-primitive-sheet-header">
          <div className="orf-primitive-sheet-heading">
            {title && <h2 id={titleId} className="orf-primitive-sheet-title">{title}</h2>}
            {subtitle && <p className="orf-primitive-sheet-subtitle">{subtitle}</p>}
          </div>
          <div className="orf-primitive-sheet-header-actions">
            {headerActions}
            <IconButton
              className="orf-primitive-sheet-close"
              icon={X}
              label={closeLabel}
              size="sm"
              onClick={onClose}
              type="button"
            />
          </div>
        </header>
        <div className={clsx("orf-primitive-sheet-body", bodyClassName)}>{children}</div>
        {footer && <footer className="orf-primitive-sheet-footer">{footer}</footer>}
      </section>
    </div>,
    document.body,
  );
}

export type DrawerProps = Omit<SheetProps, "side"> & {
  side?: SheetSide;
};

export function Drawer({ side = "right", ...props }: DrawerProps) {
  return <Sheet side={side} {...props} />;
}
