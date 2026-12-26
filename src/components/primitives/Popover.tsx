import { clsx } from "clsx";
import {
  type CSSProperties,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { listFocusableElements, registerOverlayEscape } from "./overlayUtils";

export type PopoverProps = {
  align?: "start" | "end";
  anchorRef: RefObject<HTMLElement | null>;
  ariaLabel?: string;
  children: ReactNode;
  className?: string;
  id?: string;
  maxHeight?: number;
  minWidth?: number;
  offset?: number;
  onClose: () => void;
  open: boolean;
  point?: { x: number; y: number };
  preferredPlacement?: "bottom" | "top";
  role?: string;
  viewportPadding?: number;
};

type PopoverCoordinates = {
  left: number;
  inModal: boolean;
  maxHeight: number;
  minWidth: number;
  placement: "bottom" | "top";
  top: number;
};

export function Popover({
  align = "start",
  anchorRef,
  ariaLabel,
  children,
  className,
  id,
  maxHeight = 380,
  minWidth,
  offset = 8,
  onClose,
  open,
  point,
  preferredPlacement = "bottom",
  role = "dialog",
  viewportPadding = 12,
}: PopoverProps) {
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<PopoverCoordinates | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const updatePosition = useCallback(() => {
    const anchor = anchorRef.current;
    if (!anchor || typeof window === "undefined") return;

    const anchorRect = point ? new DOMRect(point.x, point.y) : anchor.getBoundingClientRect();
    const effectiveMinWidth = Math.min(minWidth ?? Math.max(anchorRect.width, 180), window.innerWidth - 2 * viewportPadding);
    const popoverWidth = Math.max(popoverRef.current?.offsetWidth ?? 0, effectiveMinWidth);
    const popoverHeight = Math.min(maxHeight, popoverRef.current?.offsetHeight ?? 240);

    const belowSpace = window.innerHeight - (anchorRect.bottom + offset) - viewportPadding;
    const aboveSpace = anchorRect.top - offset - viewportPadding;

    let placement: "bottom" | "top" = preferredPlacement;
    if (preferredPlacement === "bottom" && belowSpace < popoverHeight && aboveSpace > belowSpace) {
      placement = "top";
    } else if (preferredPlacement === "top" && aboveSpace < popoverHeight && belowSpace > aboveSpace) {
      placement = "bottom";
    }

    const availableHeight = placement === "top" ? aboveSpace : belowSpace;
    const clampedMaxHeight = Math.max(120, Math.min(maxHeight, availableHeight));
    const renderedHeight = Math.min(popoverHeight, clampedMaxHeight);
    const top = placement === "top"
      ? Math.max(viewportPadding, anchorRect.top - offset - renderedHeight)
      : Math.min(anchorRect.bottom + offset, window.innerHeight - viewportPadding - renderedHeight);

    const rawLeft = align === "end" ? anchorRect.right - popoverWidth : anchorRect.left;
    const left = Math.min(
      Math.max(viewportPadding, rawLeft),
      Math.max(viewportPadding, window.innerWidth - viewportPadding - popoverWidth),
    );

    const next: PopoverCoordinates = {
      left,
      inModal: Boolean(anchor.closest('[aria-modal="true"]')),
      maxHeight: clampedMaxHeight,
      minWidth: effectiveMinWidth,
      placement,
      top,
    };
    setCoords((current) => (
      current?.left === next.left
      && current.top === next.top
      && current.minWidth === next.minWidth
      && current.maxHeight === next.maxHeight
      && current.placement === next.placement
      && current.inModal === next.inModal
        ? current
        : next
    ));
  }, [align, anchorRef, point, maxHeight, minWidth, offset, preferredPlacement, viewportPadding]);

  useLayoutEffect(() => {
    if (!open) {
      setCoords(null);
      return;
    }
    updatePosition();
  }, [children, open, updatePosition]);

  const positioned = open && coords !== null;
  useLayoutEffect(() => {
    if (positioned) popoverRef.current?.querySelector<HTMLElement>('[data-autofocus="true"]')?.focus();
  }, [positioned]);

  const closeToAnchor = useCallback(() => {
    anchorRef.current?.focus({ preventScroll: true });
    onCloseRef.current();
  }, [anchorRef]);

  useEffect(() => {
    if (!open) return undefined;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!anchorRef.current?.contains(target) && !popoverRef.current?.contains(target)) {
        onCloseRef.current();
      }
    };
    const unregisterEscape = registerOverlayEscape(closeToAnchor);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(updatePosition);
    if (popoverRef.current) observer?.observe(popoverRef.current);
    if (anchorRef.current) observer?.observe(anchorRef.current);

    document.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      observer?.disconnect();
      document.removeEventListener("pointerdown", handlePointerDown, true);
      unregisterEscape();
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [anchorRef, closeToAnchor, open, updatePosition]);

  if (!open || typeof document === "undefined") {
    return null;
  }

  const style: CSSProperties = {
    left: coords?.left ?? -9999,
    maxHeight: coords?.maxHeight ?? maxHeight,
    minWidth: coords?.minWidth,
    top: coords?.top ?? -9999,
    // A portal opened inside a modal shares its layer, in DOM opening order.
    zIndex: coords?.inModal ? "var(--orf-layer-modal)" : undefined,
  };

  return createPortal(
    <div
      ref={popoverRef}
      id={id}
      role={role}
      aria-label={ariaLabel}
      data-placement={coords?.placement ?? preferredPlacement}
      className={clsx("orf-primitive-popover", className)}
      onKeyDown={(event) => {
        if (event.key !== "Tab" || event.defaultPrevented) return;
        const items = listFocusableElements(event.currentTarget);
        const boundary = event.shiftKey ? items[0] : items[items.length - 1];
        if (!boundary || boundary === document.activeElement) {
          // Let native Tab and the parent dialog continue from the trigger.
          closeToAnchor();
        } else {
          event.stopPropagation();
        }
      }}
      style={style}
    >
      {children}
    </div>,
    document.body,
  );
}
