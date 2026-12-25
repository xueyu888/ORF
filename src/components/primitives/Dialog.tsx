import { clsx } from "clsx";
import { X } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";
import { IconButton } from "../ui";
import {
  captureActiveElement,
  focusFirstInteractiveElement,
  lockBodyScroll,
  registerOverlayEscape,
  trapFocusInContainer,
} from "./overlayUtils";

export type DialogProps = {
  ariaLabel?: string;
  backdropClassName?: string;
  bodyClassName?: string;
  children: ReactNode;
  className?: string;
  closeButtonClassName?: string;
  closeLabel?: string;
  closeOnBackdropClick?: boolean;
  closeOnEscape?: boolean;
  footer?: ReactNode;
  footerClassName?: string;
  headerClassName?: string;
  mobileBottomSheet?: boolean;
  onClose: () => void;
  open: boolean;
  role?: "dialog" | "alertdialog";
  showCloseButton?: boolean;
  size?: "sm" | "md" | "lg";
  subtitle?: ReactNode;
  title?: ReactNode;
  unstyled?: boolean;
};

export function Dialog({
  ariaLabel,
  backdropClassName,
  bodyClassName,
  children,
  className,
  closeButtonClassName,
  closeLabel = "关闭",
  closeOnBackdropClick = true,
  closeOnEscape = true,
  footer,
  footerClassName,
  headerClassName,
  mobileBottomSheet = true,
  onClose,
  open,
  role = "dialog",
  showCloseButton = true,
  size = "md",
  subtitle,
  title,
  unstyled = false,
}: DialogProps) {
  const panelRef = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const onCloseRef = useRef(onClose);
  const closeOnEscapeRef = useRef(closeOnEscape);
  onCloseRef.current = onClose;
  closeOnEscapeRef.current = closeOnEscape;

  useEffect(() => {
    if (!open) return undefined;
    const returnFocusTo = captureActiveElement();
    const unlockScroll = lockBodyScroll();
    const unregisterEscape = registerOverlayEscape(() => onCloseRef.current(), {
      isEnabled: () => closeOnEscapeRef.current,
    });
    const frame = window.requestAnimationFrame(() => {
      if (panelRef.current && !panelRef.current.contains(document.activeElement)) {
        focusFirstInteractiveElement(panelRef.current);
      }
    });

    return () => {
      window.cancelAnimationFrame(frame);
      unregisterEscape();
      unlockScroll();
      if (returnFocusTo && returnFocusTo !== document.body && returnFocusTo.isConnected) {
        returnFocusTo.focus({ preventScroll: true });
      }
    };
  }, [open]);

  if (!open || typeof document === "undefined") {
    return null;
  }

  const labelText = ariaLabel ?? (typeof title === "string" ? title : undefined);

  return createPortal(
    <div
      className={clsx(
        !unstyled && "orf-primitive-dialog-backdrop",
        !unstyled && mobileBottomSheet && "orf-primitive-dialog-backdrop-sheet-mobile",
        backdropClassName,
      )}
      role="presentation"
      onPointerDown={(event) => {
        if (closeOnBackdropClick && event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <section
        ref={panelRef}
        className={clsx(
          !unstyled && "orf-primitive-dialog",
          !unstyled && `orf-primitive-dialog-${size}`,
          !unstyled && mobileBottomSheet && "orf-primitive-dialog-sheet-mobile",
          className,
        )}
        role={role}
        aria-modal="true"
        aria-label={labelText}
        aria-labelledby={!labelText && title ? titleId : undefined}
        tabIndex={-1}
        onKeyDown={(event) => trapFocusInContainer(event, panelRef.current)}
        onPointerDown={(event) => event.stopPropagation()}
      >
        {unstyled ? (
          <>
            {showCloseButton && (
              <IconButton
                className={closeButtonClassName}
                icon={X}
                label={closeLabel}
                onClick={onClose}
                type="button"
              />
            )}
            {(title || subtitle) && (
              <header className={headerClassName}>
                {title && <h2 id={titleId}>{title}</h2>}
                {subtitle && <p>{subtitle}</p>}
              </header>
            )}
            <div className={bodyClassName}>{children}</div>
            {footer && <footer className={footerClassName}>{footer}</footer>}
          </>
        ) : (
          <>
            {mobileBottomSheet && <span className="orf-primitive-sheet-grabber" aria-hidden="true" />}
            {(title || subtitle || showCloseButton) && (
              <header className={clsx("orf-primitive-dialog-header", headerClassName)}>
                <div className="orf-primitive-dialog-heading">
                  {title && <h2 id={titleId} className="orf-primitive-dialog-title">{title}</h2>}
                  {subtitle && <p className="orf-primitive-dialog-subtitle">{subtitle}</p>}
                </div>
                {showCloseButton && (
                  <IconButton
                    className={clsx("orf-primitive-dialog-close", closeButtonClassName)}
                    icon={X}
                    label={closeLabel}
                    size="sm"
                    onClick={onClose}
                    type="button"
                  />
                )}
              </header>
            )}
            <div className={clsx("orf-primitive-dialog-body", bodyClassName)}>{children}</div>
            {footer && <footer className={clsx("orf-primitive-dialog-footer", footerClassName)}>{footer}</footer>}
          </>
        )}
      </section>
    </div>,
    document.body,
  );
}
