import { clsx } from "clsx";
import { X } from "lucide-react";
import { type ReactNode, useId } from "react";
import { createPortal } from "react-dom";
import { IconButton } from "../ui";
import { trapFocusInContainer, useModalOverlay } from "./overlayUtils";

export type DialogProps = {
  ariaDescribedBy?: string;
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
  ariaDescribedBy,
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
  const panelRef = useModalOverlay(open, onClose, closeOnEscape);
  const titleId = useId();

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
        aria-describedby={ariaDescribedBy}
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
