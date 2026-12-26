import { type RefObject, useEffect, useState } from "react";

export const chatMobileViewportQuery = "(max-width: 960px)";

function isChatMobileViewport() {
  return typeof window !== "undefined" && window.matchMedia(chatMobileViewportQuery).matches;
}

export function useChatMobileViewport() {
  const [mobile, setMobile] = useState(isChatMobileViewport);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const query = window.matchMedia(chatMobileViewportQuery);
    const sync = () => setMobile(query.matches);
    sync();

    if (typeof query.addEventListener === "function") {
      query.addEventListener("change", sync);
      return () => query.removeEventListener("change", sync);
    }

    query.addListener(sync);
    return () => query.removeListener(sync);
  }, []);

  return mobile;
}

export function useChatKeyboardInset(pageRef: RefObject<HTMLElement | null>, enabled: boolean) {
  // Keyboard overlays shrink the visual viewport on iOS. Browsers which
  // already resize the layout viewport need no additional inset.
  useEffect(() => {
    const page = pageRef.current;
    const viewport = window.visualViewport;
    if (!enabled || !page || !viewport) return;
    const sync = () => {
      const inset = viewport.scale === 1
        ? Math.max(0, Math.round(window.innerHeight - viewport.height - viewport.offsetTop))
        : 0;
      page.style.setProperty("--orf-chat-keyboard-inset", `${inset}px`);
    };
    sync();
    viewport.addEventListener("resize", sync);
    viewport.addEventListener("scroll", sync);
    return () => {
      viewport.removeEventListener("resize", sync);
      viewport.removeEventListener("scroll", sync);
      page.style.removeProperty("--orf-chat-keyboard-inset");
    };
  }, [enabled, pageRef]);
}
