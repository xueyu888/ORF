import { type CSSProperties, useCallback, useState } from "react";
import { useHorizontalPanelResize } from "../../../hooks/useHorizontalPanelResize";

const chatSidebarDefaultWidthPx = 286;
const chatSidebarMinWidthPx = 220;
const chatSidebarMaxWidthPx = 560;
const chatSidebarResizeHandleWidthPx = 1;
const chatRightPanelMinWidthPx = 320;
const chatRightPanelMaxWidthPx = 760;
const chatRightPanelMainMinWidthPx = 320;
const chatRightPanelResizeHandleWidthPx = 1;

function defaultChatRightPanelWidth(panel: string | null) {
  if (panel === "files") return 440;
  if (panel === "search" || panel === "thread" || panel === "pins" || panel === "saved") return 400;
  return 380;
}

function clampChatSidebarWidth(width: number, pageWidth: number, rightPanelWidth: number) {
  const maxWidth = Math.max(
    chatSidebarMinWidthPx,
    Math.min(
      chatSidebarMaxWidthPx,
      pageWidth - chatSidebarResizeHandleWidthPx - rightPanelWidth - chatRightPanelMainMinWidthPx,
    ),
  );
  return Math.round(Math.min(Math.max(width, chatSidebarMinWidthPx), maxWidth));
}

function clampChatRightPanelWidth(width: number, pageWidth: number, sidebarWidth: number) {
  const maxWidth = Math.max(
    chatRightPanelMinWidthPx,
    Math.min(
      chatRightPanelMaxWidthPx,
      pageWidth - sidebarWidth - chatSidebarResizeHandleWidthPx - chatRightPanelResizeHandleWidthPx - chatRightPanelMainMinWidthPx,
    ),
  );
  return Math.round(Math.min(Math.max(width, chatRightPanelMinWidthPx), maxWidth));
}

export function useChatLayoutResize({
  activePanel,
  mobileViewport,
}: {
  activePanel: string | null;
  mobileViewport: boolean;
}) {
  const [sidebarWidthOverride, setSidebarWidthOverride] = useState<number | null>(null);
  const [rightPanelWidthOverrides, setRightPanelWidthOverrides] = useState<Record<string, number>>({});

  const activeRightPanelWidth = activePanel
    ? rightPanelWidthOverrides[activePanel] ?? defaultChatRightPanelWidth(activePanel)
    : defaultChatRightPanelWidth(null);
  const activeRightPanelWidthOverride = activePanel
    ? rightPanelWidthOverrides[activePanel] ?? null
    : null;
  const chatPageStyle = {
    ...(sidebarWidthOverride !== null ? { "--orf-chat-left-sidebar-width": `${sidebarWidthOverride}px` } : {}),
    ...(activeRightPanelWidthOverride !== null
      ? { "--orf-chat-right-panel-width": `${activeRightPanelWidthOverride}px` }
      : {}),
  } as CSSProperties;

  const createSidebarWidthResolver = useCallback((element: HTMLButtonElement) => {
    if (mobileViewport) return null;
    const pageElement = element.closest<HTMLElement>(".orf-chat-page");
    const pageWidth = pageElement?.getBoundingClientRect().width ?? window.innerWidth;
    const rightPanelWidth = activePanel
      ? (pageElement?.querySelector<HTMLElement>(".orf-chat-right-panel")?.getBoundingClientRect().width ?? activeRightPanelWidth) + chatRightPanelResizeHandleWidthPx
      : 0;
    const startWidth = clampChatSidebarWidth(
      pageElement?.querySelector<HTMLElement>(".orf-chat-sidebar")?.getBoundingClientRect().width ?? sidebarWidthOverride ?? chatSidebarDefaultWidthPx,
      pageWidth,
      rightPanelWidth,
    );
    return (deltaX: number) => clampChatSidebarWidth(startWidth + deltaX, pageWidth, rightPanelWidth);
  }, [activePanel, activeRightPanelWidth, mobileViewport, sidebarWidthOverride]);

  const createRightPanelWidthResolver = useCallback((element: HTMLButtonElement) => {
    if (!activePanel || mobileViewport) return null;
    const pageElement = element.closest<HTMLElement>(".orf-chat-page");
    const pageWidth = pageElement?.getBoundingClientRect().width ?? window.innerWidth;
    const sidebarWidth = pageElement?.querySelector<HTMLElement>(".orf-chat-sidebar")?.getBoundingClientRect().width ?? chatSidebarDefaultWidthPx;
    const startWidth = clampChatRightPanelWidth(activeRightPanelWidth, pageWidth, sidebarWidth);
    return (deltaX: number) => clampChatRightPanelWidth(startWidth - deltaX, pageWidth, sidebarWidth);
  }, [activePanel, activeRightPanelWidth, mobileViewport]);

  const applyRightPanelWidth = useCallback((width: number) => {
    if (!activePanel) return;
    setRightPanelWidthOverrides((widths) => ({ ...widths, [activePanel]: width }));
  }, [activePanel]);

  const sidebarResize = useHorizontalPanelResize<HTMLButtonElement>({
    createValueResolver: createSidebarWidthResolver,
    disabled: mobileViewport,
    onChange: setSidebarWidthOverride,
  });
  const rightPanelResize = useHorizontalPanelResize<HTMLButtonElement>({
    createValueResolver: createRightPanelWidthResolver,
    disabled: mobileViewport || !activePanel,
    onChange: applyRightPanelWidth,
  });

  return {
    chatPageStyle,
    rightPanelResize,
    sidebarResize,
  };
}
