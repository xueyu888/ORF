import type { KeyboardEvent as ReactKeyboardEvent } from "react";

let activeBodyScrollLocks = 0;
let previousBodyOverflow = "";

type EscapeEntry = {
  isEnabled: () => boolean;
  onEscape: () => void;
};

const overlayEscapeStack: EscapeEntry[] = [];
let overlayEscapeListenerAttached = false;

export function isImeComposingEvent(event: KeyboardEvent | ReactKeyboardEvent): boolean {
  const nativeEvent = "nativeEvent" in event ? event.nativeEvent : event;
  return Boolean(nativeEvent.isComposing || nativeEvent.keyCode === 229);
}

function handleWindowOverlayEscape(event: KeyboardEvent) {
  if (event.key !== "Escape" || event.defaultPrevented || isImeComposingEvent(event)) {
    return;
  }
  const topEntry = overlayEscapeStack[overlayEscapeStack.length - 1];
  if (!topEntry || !topEntry.isEnabled()) {
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  topEntry.onEscape();
}

export function registerOverlayEscape(
  onEscape: () => void,
  options?: { isEnabled?: () => boolean },
): () => void {
  if (typeof window === "undefined") {
    return () => undefined;
  }
  const entry: EscapeEntry = {
    isEnabled: options?.isEnabled ?? (() => true),
    onEscape,
  };
  overlayEscapeStack.push(entry);
  if (!overlayEscapeListenerAttached) {
    window.addEventListener("keydown", handleWindowOverlayEscape);
    overlayEscapeListenerAttached = true;
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const index = overlayEscapeStack.lastIndexOf(entry);
    if (index !== -1) {
      overlayEscapeStack.splice(index, 1);
    }
    if (overlayEscapeStack.length === 0 && overlayEscapeListenerAttached) {
      window.removeEventListener("keydown", handleWindowOverlayEscape);
      overlayEscapeListenerAttached = false;
    }
  };
}

export function lockBodyScroll() {
  if (typeof document === "undefined") {
    return () => undefined;
  }
  if (activeBodyScrollLocks === 0) {
    previousBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
  }
  activeBodyScrollLocks += 1;

  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeBodyScrollLocks = Math.max(0, activeBodyScrollLocks - 1);
    if (activeBodyScrollLocks === 0) {
      document.body.style.overflow = previousBodyOverflow;
    }
  };
}

export function captureActiveElement(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  return document.activeElement instanceof HTMLElement ? document.activeElement : null;
}

const tabbableSelector = [
  'button:not([disabled]):not([tabindex^="-"])',
  'a[href]:not([tabindex^="-"])',
  'area[href]:not([tabindex^="-"])',
  'input:not([disabled]):not([type="hidden"]):not([tabindex^="-"])',
  'select:not([disabled]):not([tabindex^="-"])',
  'textarea:not([disabled]):not([tabindex^="-"])',
  '[contenteditable]:not([contenteditable="false"]):not([tabindex^="-"])',
  '[tabindex]:not([tabindex^="-"])',
].join(", ");

export function focusFirstInteractiveElement(container: HTMLElement | null) {
  if (!container) return;
  const preferred = container.querySelector<HTMLElement>("[autofocus], [data-autofocus='true']");
  if (preferred && isElementFocusable(preferred)) {
    preferred.focus({ preventScroll: true });
    return;
  }
  const focusable = listFocusableElements(container);
  if (focusable.length > 0) {
    focusable[0].focus({ preventScroll: true });
    return;
  }
  container.focus({ preventScroll: true });
}

export function trapFocusInContainer(event: ReactKeyboardEvent<HTMLElement>, container: HTMLElement | null) {
  if (event.key !== "Tab" || !container) return;
  const focusable = listFocusableElements(container);
  if (focusable.length === 0) {
    event.preventDefault();
    container.focus();
    return;
  }
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const active = document.activeElement;
  const activeIndex = active instanceof HTMLElement ? focusable.indexOf(active) : -1;

  if (activeIndex === -1) {
    event.preventDefault();
    if (!(active instanceof HTMLElement) || active === container || !container.contains(active)) {
      (event.shiftKey ? last : first).focus();
      return;
    }
    if (event.shiftKey) {
      let target = last;
      for (let index = focusable.length - 1; index >= 0; index -= 1) {
        if ((active.compareDocumentPosition(focusable[index]) & 2) !== 0) {
          target = focusable[index];
          break;
        }
      }
      target.focus();
    } else {
      let target = first;
      for (let index = 0; index < focusable.length; index += 1) {
        if ((active.compareDocumentPosition(focusable[index]) & 4) !== 0) {
          target = focusable[index];
          break;
        }
      }
      target.focus();
    }
    return;
  }

  if (event.shiftKey) {
    if (active === first) {
      event.preventDefault();
      last.focus();
    }
  } else if (active === last) {
    event.preventDefault();
    first.focus();
  }
}

export function listFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(tabbableSelector)).filter(isElementTabbable);
}

function hasNegativeTabIndex(element: HTMLElement): boolean {
  const attr = element.getAttribute("tabindex");
  if (attr !== null) {
    const parsed = Number.parseInt(attr, 10);
    if (!Number.isNaN(parsed) && parsed < 0) {
      return true;
    }
  }
  return element.tabIndex < 0;
}

function isElementFocusable(element: HTMLElement): boolean {
  if (element.getClientRects().length === 0 || element.hasAttribute("disabled")) {
    return false;
  }
  if (typeof element.closest === "function" && element.closest("[inert]")) {
    return false;
  }
  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    const style = window.getComputedStyle(element);
    if (style.visibility === "hidden" || style.display === "none") {
      return false;
    }
  }
  return true;
}

function isElementTabbable(element: HTMLElement): boolean {
  return isElementFocusable(element) && !hasNegativeTabIndex(element);
}
