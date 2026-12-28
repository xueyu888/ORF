import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import type { EditorView } from "prosemirror-view";
import { keyboardInset } from "../../../hooks/visualViewport";

const touchQuery = "(pointer: coarse), (max-width: 768px)";
export function useTouchControls() {
  const [touch, setTouch] = useState(() => window.matchMedia(touchQuery).matches);
  useLayoutEffect(() => {
    const media = window.matchMedia(touchQuery);
    const update = () => setTouch(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  return touch;
}

export function FloatingTools({ view, touch, anchor, children }: {
  view: EditorView; touch: boolean; anchor: "table" | "selection" | "caret"; children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const { selection } = view.state;
  useLayoutEffect(() => {
    const panel = ref.current!;
    const viewport = window.visualViewport;
    const position = () => {
      if (view.isDestroyed) return;
      const inset = keyboardInset();
      if (touch) {
        panel.style.left = panel.style.top = "";
        panel.style.bottom = inset + "px";
        panel.style.maxHeight = Math.max(0, (viewport?.height ?? window.innerHeight) - 12) + "px";
        return;
      }
      panel.style.bottom = panel.style.maxHeight = "";
      const above = anchor !== "caret";
      const point = view.domAtPos(selection.from).node;
      const table = anchor === "table"
        ? (point instanceof Element ? point : point.parentElement)?.closest("table")?.getBoundingClientRect() : undefined;
      const start = table ?? view.coordsAtPos(selection.from);
      const end = table ?? view.coordsAtPos(selection.to);
      const { width, height } = panel.getBoundingClientRect();
      const right = window.innerWidth - width - 8;
      const bottom = window.innerHeight - inset - height - 8;
      const x = anchor === "selection" ? (start.left + end.right - width) / 2 : start.left;
      const top = start.top - height - 8;
      const y = (above && top > 0) || end.bottom > bottom ? top : end.bottom + 8;
      panel.style.left = Math.max(8, Math.min(right, x)) + "px";
      panel.style.top = Math.max(8, Math.min(bottom, y)) + "px";
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(panel);
    observer.observe(view.dom);
    const controller = new AbortController();
    for (const target of [window, viewport]) {
      for (const event of ["scroll", "resize"]) {
        target?.addEventListener(event, position, { capture: true, signal: controller.signal });
      }
    }
    return () => {
      observer.disconnect();
      controller.abort();
    };
  }, [view, selection, touch, anchor]);

  return (
    <div ref={ref} className={touch ? "orf-editor-tools is-touch" : "orf-editor-tools"}
      onMouseDown={(event) => { if (!(event.target instanceof HTMLInputElement)) event.preventDefault(); }}>
      {children}
    </div>
  );
}
