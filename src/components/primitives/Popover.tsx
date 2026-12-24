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
  preferredPlacement?: "bottom" | "top";
  role?: string;
  viewportPadding?: number;
};

type PopoverCoordinates = {
  left: number;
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

    const anchorRect = anchor.getBoundingClientRect();
    const effectiveMinWidth = minWidth ?? Math.max(anchorRect.width, 180);
    const popoverWidth = popoverRef.current?.offsetWidth ?? effectiveMinWidth;
    const popoverHeight = popoverRef.current?.offsetHeight ?? Math.min(maxHeight, 240);

    const belowSpace = window.innerHeight - (anchorRect.bottom + offset) - viewportPadding;
    const aboveSpace = anchorRect.top - offset - viewportPadding;

    let placement: "bottom" | "top" = preferredPlacement;
    if (preferredPlacement === "bottom" && belowSpace < Math.min(popoverHeight, 180) && aboveSpace > belowSpace) {
      placement = "top";
    } else if (preferredPlacement === "top" && aboveSpace < Math.min(popoverHeight, 180) && belowSpace > aboveSpace) {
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

    setCoords({
      left,
      maxHeight: clampedMaxHeight,
      minWidth: effectiveMinWidth,
      placement,
      top,
    });
  }, [align, anchorRef, maxHeight, minWidth, offset, preferredPlacement, viewportPadding]);

  useLayoutEffect(() => {
    if (!open) {
      setCoords(null);
      return;
    }
    updatePosition();
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return undefined;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!anchorRef.current?.contains(target) && !popoverRef.current?.contains(target)) {
        onCloseRef.current();
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        onCloseRef.current();
      }
    };
    const syncPosition = () => updatePosition();

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    window.addEventListener("resize", syncPosition);
    window.addEventListener("scroll", syncPosition, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("resize", syncPosition);
      window.removeEventListener("scroll", syncPosition, true);
    };
  }, [anchorRef, open, updatePosition]);

  if (!open || typeof document === "undefined") {
    return null;
  }

  const style: CSSProperties = {
    left: coords?.left ?? -9999,
    maxHeight: coords?.maxHeight,
    minWidth: coords?.minWidth,
    top: coords?.top ?? -9999,
  };

  return createPortal(
    <div
      ref={popoverRef}
      id={id}
      role={role}
      aria-label={ariaLabel}
      data-placement={coords?.placement ?? preferredPlacement}
      className={clsx("orf-primitive-popover", className)}
      style={style}
    >
      {children}
    </div>,
    document.body,
  );
}
