import { BellRing, Plus, Search } from "lucide-react";
import { Outlet, useLocation } from "react-router-dom";
import { type CSSProperties, type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ShortcutHelp } from "./ShortcutHelp";
import { navigationChord, quickActions } from "../config/navigation";
import { canShowFrontendPath } from "../config/frontendVisibility";
import { Sidebar } from "./Sidebar";
import { VisualBackgroundSlot } from "./VisualBackgroundSlot";
import { Button } from "./ui";
import { CommandMenu, commandSearchPlaceholder } from "./CommandMenu";
import { MobileBottomNav } from "./MobileBottomNav";
import { isImeComposingEvent } from "./primitives/overlayUtils";
import { Toasts } from "./Toasts";
import { breadcrumb } from "./appShellBreadcrumb";
import { feedbackWebContribution } from "../feedback/feedbackWebContribution";
import { useIssueCounts } from "../feedback/useIssueCounts";
import { effectiveBackgroundScene, pageVisualBackgroundSceneForPath } from "../config/visualSkinSlots";
import { webModuleCanCreate, webModuleMatchesPath } from "../config/webModuleRegistry";
import { AttentionDrawer } from "../features/attention/AttentionDrawer";
import { ClientUpdateCenterDialog } from "../features/client-updates/ClientUpdateCenterDialog";
import { ClientUpdateNotice } from "../features/client-updates/ClientUpdateNotice";
import { clientUpdateCenterOpenEvent, type ClientUpdateCenterOpenRequest } from "../features/client-updates/clientUpdateCenterEvents";
import { ClientReleaseNotesDialog } from "../features/client-updates/ClientReleaseNotesDialog";
import { DesktopWindowControls } from "../features/desktop/DesktopWindowControls";
import { ChatFloatingImagePreviewProvider } from "../features/chat/ChatFloatingImagePreview";
import { isDesktopShellAvailable, setDesktopWorkbenchZoomLevel, syncDesktopAppearanceMode } from "../features/desktop/desktopShellRuntime";
import { applyDisplayPreferencesToDocument, nextWorkbenchZoomLevel } from "../features/display/displayPreferences";
import {
  cacheConfirmedAppearanceMode,
  defaultAppearanceMode,
  getAppearanceMutationGeneration,
  hasPendingAppearanceMutation,
  readCachedAppearanceMode,
  readCachedUserAppearanceMode,
  syncConfirmedAppearanceMode,
  toggleAppearanceMode,
  useAppearanceMode,
} from "../features/appearance/appearanceMode";
import { readCachedDisplayPreferences } from "../features/display/displayCache";
import { useConfirmedPreferences } from "../features/display/useConfirmedPreferences";
import { deriveColorTheme } from "../features/appearance/colorTheme";
import { ShellBackdrop } from "../features/appearance/material/ShellBackdrop";
import { ShellMaterialContext } from "../features/appearance/material/ShellMaterialContext";
import { deriveWorkspaceContentOpacity } from "../features/appearance/material/materialPolicy";
import { VisualMaterialLayer } from "../features/appearance/material/VisualMaterialLayer";
import type { MaterialViewportSize } from "../features/appearance/material/backgroundViewport";
import { useAdaptiveMaterial } from "../features/appearance/material/useAdaptiveMaterial";
import { useWorkbenchNavigation, WorkbenchNavigationControls, WorkbenchNavigationProvider } from "../features/workbench-navigation";
import { useHorizontalPanelResize } from "../hooks/useHorizontalPanelResize";
import { useVisualBackground } from "../hooks/useVisualBackground";
import {
  defaultUserDisplayPreferences,
  normalizeSidebarWidth,
  sidebarLayoutLimits,
} from "../domain/settings/personalPreferences";
import {
  defaultVisualBackgroundCrop,
  defaultVisualMaterialPreferences,
} from "../domain/settings/visualBackgrounds";
import { getUserPreferences, saveUserPreferences } from "../state/apiClient";
import {
  getActiveAuthSessionSnapshot,
  isAuthSessionSnapshotCurrent,
} from "../state/authSessionGuard";
import { useAttentionRealtime, useAuthSession, useUiFeedbackActions } from "../state/contexts";
import {
  dispatchPersonalPreferencesChanged,
  subscribePersonalPreferencesChanged,
} from "../utils/personalPreferences";

const shellMainMinimumWidthPx = 640;
const { IssueComposer, issueShortcut, openIssueComposer } = feedbackWebContribution;

function clampShellSidebarWidth(width: number, viewportWidth: number) {
  const { min, max } = sidebarLayoutLimits.expandedWidthPx;
  const availableMax = Math.max(min, Math.min(max, viewportWidth - shellMainMinimumWidthPx));
  return Math.round(Math.min(Math.max(width, min), availableMax));
}

function measureMaterialViewport(element: Element): MaterialViewportSize {
  const { width, height } = element.getBoundingClientRect();
  return { width: Math.round(width), height: Math.round(height) };
}

function sameViewportSize(a: MaterialViewportSize, b: MaterialViewportSize) {
  return a.width === b.width && a.height === b.height;
}

// The same frames that display the wallpaper determine which pixels to sample.
// Their size includes density, safe areas, the current sidebar and the bottom bar.
function useShellViewports(shellRef: RefObject<HTMLDivElement | null>, desktopChrome: boolean) {
  const [viewports, setViewports] = useState(() => {
    const initial = { width: window.innerWidth, height: window.innerHeight };
    return { window: initial, frame: initial, sidebar: initial, topbar: initial, workspace: initial };
  });

  const mobileWeb = !desktopChrome && viewports.window.width <= 960;
  useEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;
    const sidebar = shell.querySelector(".orf-sidebar");
    const topbar = shell.querySelector(".orf-topbar");
    const workspace = shell.querySelector(".orf-main-content");
    const bottom = shell.querySelector(".orf-mobile-bottom-nav");
    if (!sidebar || !workspace) return;

    let pendingFrame: number | null = null;
    const measure = () => {
      pendingFrame = null;
      const frame = { width: document.documentElement.clientWidth, height: window.innerHeight };
      const top = topbar ? measureMaterialViewport(topbar) : { width: 0, height: 0 };
      const sheet = measureMaterialViewport(workspace);
      const next = {
        frame,
        window: { width: window.innerWidth, height: window.innerHeight },
        sidebar: measureMaterialViewport(sidebar),
        topbar: top,
        workspace: mobileWeb ? {
          width: sheet.width,
          height: Math.max(1, Math.round(frame.height - top.height - (bottom?.getBoundingClientRect().height ?? 0))),
        } : sheet,
      };
      setViewports((current) => (
        sameViewportSize(current.window, next.window)
        && sameViewportSize(current.frame, next.frame)
        && sameViewportSize(current.sidebar, next.sidebar)
        && sameViewportSize(current.topbar, next.topbar)
        && sameViewportSize(current.workspace, next.workspace)
          ? current
          : next
      ));
    };
    const scheduleMeasure = () => {
      if (pendingFrame === null) pendingFrame = window.requestAnimationFrame(measure);
    };
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(scheduleMeasure);
    observer?.observe(shell);
    observer?.observe(sidebar);
    if (bottom) observer?.observe(bottom);
    if (topbar) observer?.observe(topbar);
    observer?.observe(workspace);
    measure();
    window.addEventListener("resize", scheduleMeasure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", scheduleMeasure);
      if (pendingFrame !== null) window.cancelAnimationFrame(pendingFrame);
    };
  }, [shellRef, desktopChrome, mobileWeb]);

  return { viewports, mobileWeb };
}

export function AppShell() {
  const { currentUser } = useAuthSession();
  return (
    <WorkbenchNavigationProvider currentUserId={currentUser?.id ?? null}>
      <AppShellFrame key={currentUser?.id} />
    </WorkbenchNavigationProvider>
  );
}

function AppShellFrame() {
  const location = useLocation();
  const { currentUser } = useAuthSession();
  const { attentionState } = useAttentionRealtime();
  const { notify } = useUiFeedbackActions();
  const currentUserId = currentUser?.id ?? null;
  const counts = useIssueCounts(currentUserId);
  const canCreateFeedback = webModuleCanCreate("feedback", currentUser);
  const projectId = location.pathname.match(/^\/projects\/([^/]+)/)?.[1];
  const createIssue = useCallback(() => openIssueComposer({ projectId }), [projectId]);
  const { open: navigate, registerPageViewport } = useWorkbenchNavigation();
  const pageScrollRef = useRef<HTMLDivElement>(null);
  const pageFlowRef = useRef<HTMLDivElement>(null);
  const [help, setHelp] = useState(false);
  const [commandOpen, setCommandOpen] = useState(false);
  const [mobileAttentionOpen, setMobileAttentionOpen] = useState(false);
  const [desktopChromeEnabled, setDesktopChromeEnabled] = useState(() => isDesktopShellAvailable());
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState<number>(sidebarLayoutLimits.expandedWidthPx.default);
  const shellRef = useRef<HTMLDivElement>(null);
  const { viewports, mobileWeb } = useShellViewports(shellRef, desktopChromeEnabled);
  const [windowFocused, setWindowFocused] = useState(() => document.hasFocus());
  const appearanceMode = useAppearanceMode();
  const confirmed = useConfirmedPreferences(currentUserId);
  const [cachedDisplay] = useState(() => readCachedDisplayPreferences(currentUserId));
  const display = confirmed?.display ?? cachedDisplay;
  const [pendingZoom, setPendingZoom] = useState<number | null>(null);
  const displayPreferences = useMemo(() => {
    const base = display ?? defaultUserDisplayPreferences;
    return pendingZoom === null ? base : { ...base, workbenchZoomLevel: pendingZoom };
  }, [display, pendingZoom]);
  const wallpaperEnabled = display?.wallpaperEnabled ?? false;
  const colors = useMemo(() => deriveColorTheme(displayPreferences.theme, appearanceMode), [displayPreferences.theme, appearanceMode]);
  const [clientUpdateCenter, setClientUpdateCenter] = useState<{ notice?: string; open: boolean }>({ open: false });
  const shellDisplayPath = location.pathname;
  const isChatPage = location.pathname.startsWith("/chat");
  const pageBackgroundScene = pageVisualBackgroundSceneForPath(location.pathname);
  const scene = (target: Parameters<typeof effectiveBackgroundScene>[0]) =>
    effectiveBackgroundScene(target, wallpaperEnabled, mobileWeb);
  const shellBackground = useVisualBackground(scene("sidebar_background"), currentUserId);
  const topbarBackground = useVisualBackground(scene("topbar_background"), currentUserId);
  const pageBackground = useVisualBackground(scene(pageBackgroundScene), currentUserId);

  useEffect(() => {
    setDesktopChromeEnabled(isDesktopShellAvailable());
  }, []);

  useLayoutEffect(() => {
    let cancelled = false;
    let refreshGeneration = 0;
    if (!currentUserId) {
      setSidebarCollapsed(false);
      setSidebarWidth(sidebarLayoutLimits.expandedWidthPx.default);
      syncConfirmedAppearanceMode(readCachedAppearanceMode());
      return undefined;
    }

    const cachedUserAppearanceMode = readCachedUserAppearanceMode(currentUserId);
    if (cachedUserAppearanceMode) syncConfirmedAppearanceMode(cachedUserAppearanceMode);

    const refreshPreferences = () => {
      const generation = ++refreshGeneration;
      const sessionAtStart = getActiveAuthSessionSnapshot();
      const appearanceGenerationAtStart = getAppearanceMutationGeneration();
      void getUserPreferences({ userId: currentUserId })
        .then((preferences) => {
          if (
            !cancelled &&
            generation === refreshGeneration &&
            isAuthSessionSnapshotCurrent(sessionAtStart)
          ) {
            setSidebarCollapsed(preferences.sidebarCollapsed ?? false);
            setSidebarWidth(normalizeSidebarWidth(preferences.sidebarWidth));
            if (
              !hasPendingAppearanceMutation(sessionAtStart) &&
              getAppearanceMutationGeneration() === appearanceGenerationAtStart
            ) {
              cacheConfirmedAppearanceMode(
                currentUserId,
                preferences.appearanceMode ?? defaultAppearanceMode,
                { authSession: sessionAtStart },
              );
            }
          }
        })
        .catch(() => {
          if (
            !cancelled &&
            generation === refreshGeneration &&
            isAuthSessionSnapshotCurrent(sessionAtStart)
          ) {
            notify("个人外观同步失败，已继续使用本机上次确认的设置。");
          }
        });
    };

    refreshPreferences();
    const unsubscribe = subscribePersonalPreferencesChanged(refreshPreferences);

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [currentUserId, notify]);

  useEffect(() => {
    if (desktopChromeEnabled) void syncDesktopAppearanceMode(appearanceMode);
  }, [appearanceMode, desktopChromeEnabled]);

  useLayoutEffect(() => {
    const style = document.documentElement.style;
    for (const [name, value] of Object.entries(colors.variables)) style.setProperty(name, value);
    return () => {
      for (const name of Object.keys(colors.variables)) style.removeProperty(name);
    };
  }, [colors]);

  useLayoutEffect(() => applyDisplayPreferencesToDocument(displayPreferences, {
    includeWorkbenchZoom: !desktopChromeEnabled,
  }), [desktopChromeEnabled, displayPreferences]);

  useLayoutEffect(() => {
    if (desktopChromeEnabled) {
      void setDesktopWorkbenchZoomLevel(displayPreferences.workbenchZoomLevel).catch(() => undefined);
    }
  }, [desktopChromeEnabled, displayPreferences.workbenchZoomLevel]);

  useEffect(() => {
    const handleFocus = () => setWindowFocused(true);
    const handleBlur = () => setWindowFocused(false);
    window.addEventListener("focus", handleFocus);
    window.addEventListener("blur", handleBlur);
    return () => {
      window.removeEventListener("focus", handleFocus);
      window.removeEventListener("blur", handleBlur);
    };
  }, []);

  const handleSidebarCollapsedChange = useCallback((collapsed: boolean) => {
    setSidebarCollapsed(collapsed);
    void saveUserPreferences({ sidebarCollapsed: collapsed }).catch(() => undefined);
  }, []);

  const handleToggleAppearanceMode = useCallback(() => {
    const authSession = getActiveAuthSessionSnapshot();
    void toggleAppearanceMode({
      authSession,
      persist: (nextMode) => saveUserPreferences({ appearanceMode: nextMode }),
      serialize: true,
      userId: currentUserId,
    }).then((result) => {
      if (!isAuthSessionSnapshotCurrent(authSession)) {
        return;
      }
      if (result.ok) {
        if (!result.applied) return;
        dispatchPersonalPreferencesChanged();
        notify(result.appearanceMode === "dark" ? "已切换为暗色外观" : "已切换为亮色外观");
        return;
      }
      if (result.rolledBack) {
        notify("外观切换同步失败，已恢复原外观。");
      }
    });
  }, [currentUserId, notify]);

  const visibleSidebarWidth = clampShellSidebarWidth(sidebarWidth, viewports.window.width);
  const createSidebarWidthResolver = useCallback(() => {
    const startWidth = visibleSidebarWidth;
    return (deltaX: number) => clampShellSidebarWidth(startWidth + deltaX, viewports.window.width);
  }, [viewports.window.width, visibleSidebarWidth]);

  const commitSidebarWidth = useCallback((width: number) => {
    if (!currentUser) return;
    void saveUserPreferences({ sidebarWidth: width }).catch(() => {
      notify("侧边栏宽度保存失败，请稍后重试。");
    });
  }, [currentUser, notify]);

  const shellSidebarResize = useHorizontalPanelResize<HTMLButtonElement>({
    createValueResolver: createSidebarWidthResolver,
    disabled: sidebarCollapsed,
    onChange: setSidebarWidth,
    onCommit: commitSidebarWidth,
  });

  const zoomRequest = useRef(0);
  const updateWorkbenchZoomPreference = useCallback((direction: "in" | "out" | "reset") => {
    if (!currentUser) return;
    const workbenchZoomLevel = nextWorkbenchZoomLevel(displayPreferences.workbenchZoomLevel, direction);
    if (workbenchZoomLevel === displayPreferences.workbenchZoomLevel) return;
    const request = ++zoomRequest.current;
    const session = getActiveAuthSessionSnapshot();
    setPendingZoom(workbenchZoomLevel);
    void saveUserPreferences({ display: { workbenchZoomLevel } })
      .catch(() => {
        if (request === zoomRequest.current && isAuthSessionSnapshotCurrent(session)) notify("缩放保存失败，已恢复上次设置。");
      })
      .finally(() => {
        if (request === zoomRequest.current) setPendingZoom(null);
      });
  }, [currentUser, displayPreferences.workbenchZoomLevel, notify]);

  useEffect(() => {
    let started: number | null = null;
    const reset = () => { started = null; };
    const chord = (event: KeyboardEvent) => {
      const key = issueShortcut(event);
      const now = performance.now();
      const page = navigationChord(key, started, now);
      started = key === "g" ? now : null;
      if (!page || !canShowFrontendPath(currentUser, page.path)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      navigate(page.path, { source: "command" });
    };
    window.addEventListener("keydown", chord, true);
    window.addEventListener("blur", reset);
    window.addEventListener("compositionstart", reset, true);
    window.addEventListener("focusin", reset);
    window.addEventListener("pointerdown", reset, true);
    return () => {
      window.removeEventListener("keydown", chord, true);
      window.removeEventListener("blur", reset);
      window.removeEventListener("compositionstart", reset, true);
      window.removeEventListener("focusin", reset);
      window.removeEventListener("pointerdown", reset, true);
    };
  }, [location.key, currentUser, navigate, commandOpen, help]);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeComposingEvent(event)) {
        return;
      }
      const shortcut = issueShortcut(event);
      const action = quickActions.find(item => item.shortcut === shortcut)?.action;
      if (action === "showShortcuts") {
        event.preventDefault();
        setHelp(true);
        return;
      }
      if (action === "createIssue" && canCreateFeedback) {
        event.preventDefault();
        createIssue();
        return;
      }
      if (shortcut === "mod+k") {
        event.preventDefault();
        setCommandOpen(true);
        return;
      }
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        updateWorkbenchZoomPreference("in");
        return;
      }
      if (event.key === "-") {
        event.preventDefault();
        updateWorkbenchZoomPreference("out");
        return;
      }
      if (event.key === "0") {
        event.preventDefault();
        updateWorkbenchZoomPreference("reset");
      }
    };

    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [canCreateFeedback, createIssue, updateWorkbenchZoomPreference]);

  useEffect(() => {
    const handleOpenClientUpdateCenter = (event: Event) => {
      const request = event instanceof CustomEvent ? event.detail as ClientUpdateCenterOpenRequest | undefined : undefined;
      setClientUpdateCenter({ notice: request?.notice, open: true });
    };

    window.addEventListener(clientUpdateCenterOpenEvent, handleOpenClientUpdateCenter);
    return () => window.removeEventListener(clientUpdateCenterOpenEvent, handleOpenClientUpdateCenter);
  }, []);

  const shellSelection = shellBackground.status === "ready" ? shellBackground.selection : null;
  const topbarSelection = topbarBackground.status === "ready" ? topbarBackground.selection : null;
  const pageSelection = pageBackgroundScene && pageBackground.status === "ready" ? pageBackground.selection : null;
  const highContrast = displayPreferences.contrast === "high";
  const topbarMaterial = useAdaptiveMaterial({
    appearance: appearanceMode,
    crop: topbarSelection?.crop ?? defaultVisualBackgroundCrop,
    highContrast,
    imageUrl: viewports.topbar.width ? topbarSelection?.url ?? null : null,
    preferences: topbarSelection?.material ?? defaultVisualMaterialPreferences,
    role: "topbar",
    unfocused: !windowFocused,
    viewport: viewports.topbar,
  });
  const workspaceMaterial = useAdaptiveMaterial({
    appearance: appearanceMode,
    crop: pageSelection?.crop ?? defaultVisualBackgroundCrop,
    highContrast,
    imageUrl: pageSelection?.url ?? null,
    preferences: pageSelection?.material ?? defaultVisualMaterialPreferences,
    role: "workspace",
    unfocused: !windowFocused,
    viewport: viewports.workspace,
  });
  const isFeedbackPage = webModuleMatchesPath("feedback", shellDisplayPath);
  const isWorkspace = !/^\/(issues|feedback)\/labels\/?$/.test(shellDisplayPath)
    && (/^\/(inbox|my-issues|triage|projects|issues)(\/|$)/.test(shellDisplayPath) || /^\/feedback\/.+/.test(shellDisplayPath));
  const scrollMode = isWorkspace || isChatPage ? "workspace" : mobileWeb ? "document" : "canvas";
  useLayoutEffect(() => {
    const scroll = pageScrollRef.current;
    const content = pageFlowRef.current;
    registerPageViewport(scroll && content && {
      target: scrollMode === "document" ? window : scroll,
      content,
    });
  }, [registerPageViewport, scrollMode]);

  const savedIndex = shellDisplayPath === "/issues" && new URLSearchParams(location.search).get("saved") === "1";
  const titleParts = (savedIndex ? "已保存视图" : breadcrumb(shellDisplayPath)).split(" / ");
  const contentOpacity = pageSelection && pageBackgroundScene === "page_feedback_background"
    ? deriveWorkspaceContentOpacity(pageSelection.material, highContrast)
    : 1;
  const shellStyle = {
    "--orf-content-opacity": `${contentOpacity * 100}%`,
    "--orf-sidebar-width": `${visibleSidebarWidth}px`,
  } as CSSProperties;

  return (
    <ChatFloatingImagePreviewProvider>
        <div
          ref={shellRef}
          className="orf-app-shell"
          data-shell-skin={Boolean(shellSelection)}
          data-chat-page={isChatPage ? "true" : "false"}
          data-feedback-page={isFeedbackPage ? "true" : "false"}
          data-page-scene={pageBackgroundScene ?? "none"}
          data-scroll-mode={scrollMode}
          data-issue-workspace={isWorkspace}
          data-orf-appearance={appearanceMode}
          data-desktop-chrome={desktopChromeEnabled ? "true" : "false"}
          data-orf-display-contrast={displayPreferences.contrast}
          data-orf-display-density={displayPreferences.density}
          data-sidebar-collapsed={sidebarCollapsed ? "true" : "false"}
          data-resizing-shell-sidebar={shellSidebarResize.resizing ? "true" : "false"}
          style={shellStyle}
        >
          {shellSelection && (
            <ShellBackdrop imageUrl={shellSelection.url} crop={shellSelection.crop}
              preferences={shellSelection.material} colors={colors} highContrast={highContrast} />
          )}
          {(mobileWeb || desktopChromeEnabled) && (
            <header
              className={desktopChromeEnabled ? "orf-topbar orf-desktop-titlebar" : "orf-topbar orf-shell-x-padding"}
              data-topbar-skin={topbarSelection ? "true" : "false"}
            >
              {topbarSelection && <>
                <VisualBackgroundSlot frameClassName="orf-topbar-skin-frame"
                  imageUrl={topbarSelection.url} crop={topbarSelection.crop} />
                <VisualMaterialLayer className="orf-topbar-material" material={topbarMaterial} role="topbar" />
              </>}
              <WorkbenchNavigationControls />
              {desktopChromeEnabled ? <DesktopWindowControls enabled /> : (
                <>
                  <div className="orf-topbar-title" role="heading" aria-level={1}>
                    {titleParts.slice(0, -1).map((part, index) => (
                      <span className="orf-topbar-breadcrumb-parent" key={index}>
                        {part}<span className="orf-topbar-breadcrumb-separator"> / </span>
                      </span>
                    ))}
                    <span className="orf-topbar-breadcrumb-current">{titleParts.at(-1)}</span>
                  </div>
                  <div className="orf-topbar-actions">
                    <div className="orf-topbar-search">
                      <button
                        type="button"
                        onClick={() => setCommandOpen(true)}
                        className="orf-search-trigger"
                        aria-label="搜索问题、项目、频道、资源或命令"
                        aria-keyshortcuts="Control+k Meta+k"
                        aria-haspopup="dialog"
                        aria-expanded={commandOpen}
                      >
                        <Search className="orf-topbar-search-icon" aria-hidden="true" />
                        <span className="orf-search-trigger-label">{commandSearchPlaceholder}</span>
                        <kbd className="orf-search-trigger-kbd">{/Mac/.test(navigator.platform) ? "⌘K" : "Ctrl K"}</kbd>
                      </button>
                    </div>
                    {attentionState.count > 0 && (
                      <button
                        type="button"
                        className="orf-mobile-topbar-attention"
                        data-level={attentionState.level}
                        aria-label={`待我处理，${attentionState.count} 条提醒`}
                        aria-expanded={mobileAttentionOpen}
                        aria-haspopup="dialog"
                        onClick={() => setMobileAttentionOpen(true)}
                      >
                        <BellRing className="h-5 w-5" aria-hidden="true" />
                        <span className="orf-mobile-topbar-attention-badge">
                          {attentionState.count > 99 ? "99+" : String(attentionState.count)}
                        </span>
                      </button>
                    )}
                    {canCreateFeedback && (
                      <Button aria-label="新建问题" aria-keyshortcuts="c" title="新建问题 (C)"
                        className="orf-topbar-action-button" size="sm" variant="primary" onClick={createIssue}>
                        <Plus size={16} />
                        <span className="orf-topbar-action-label">新建问题</span>
                        <kbd className="orf-topbar-action-label">C</kbd>
                      </Button>
                    )}
                  </div>
                </>
              )}
            </header>
          )}
          <div className="orf-shell-workspace-row">
            <Sidebar
              counts={counts}
              onSearch={() => setCommandOpen(true)}
              searchOpen={commandOpen}
              onCreateIssue={canCreateFeedback ? createIssue : undefined}
              onToggleAppearance={handleToggleAppearanceMode}
              collapsed={sidebarCollapsed}
              onCollapsedChange={handleSidebarCollapsedChange}
              onOpenClientUpdateCenter={() => setClientUpdateCenter({ open: true })}
            />
            <button
              type="button"
              className="orf-panel-resize-handle orf-shell-sidebar-resize-handle"
              aria-label="拖动调整全局侧边栏宽度"
              aria-orientation="vertical"
              disabled={sidebarCollapsed}
              title="拖动调整全局侧边栏宽度"
              {...shellSidebarResize.handleProps}
            />
            <div className="orf-shell-body">
              <ClientUpdateNotice />
              <main
                className="orf-main-content"
                data-page-scene={pageBackgroundScene ?? "none"}
                data-page-skin={pageSelection ? "true" : "false"}
              >
                {pageSelection && <>
                  <VisualBackgroundSlot frameClassName="orf-main-content-skin-frame"
                    imageUrl={pageSelection.url} crop={pageSelection.crop} />
                  <VisualMaterialLayer className="orf-workspace-material" material={workspaceMaterial} role="workspace" />
                </>}
                <ShellMaterialContext.Provider value={{ viewports, mobileWeb, highContrast, colors, wallpaperEnabled, unfocused: !windowFocused }}>
                  {scrollMode === "workspace" ? <Outlet /> : (
                    <div className="orf-main-scroll" ref={pageScrollRef}>
                      <div className="orf-main-flow" ref={pageFlowRef}><Outlet /></div>
                    </div>
                  )}
                </ShellMaterialContext.Provider>
              </main>
            </div>
          </div>
          <IssueComposer key={currentUserId} />
          {help && <ShortcutHelp close={() => setHelp(false)} />}
          <CommandMenu
            onCreateIssue={openTemplates => openIssueComposer({ projectId, openTemplates })}
            onShowShortcuts={() => setHelp(true)}
            open={commandOpen}
            onClose={() => setCommandOpen(false)}
            onToggleAppearanceMode={handleToggleAppearanceMode}
          />
          <MobileBottomNav
            inboxCount={counts.inbox}
            appearanceMode={appearanceMode}
            onOpenAttentionDrawer={() => setMobileAttentionOpen(true)}
            onOpenClientUpdateCenter={() => setClientUpdateCenter({ open: true })}
            onToggleAppearanceMode={handleToggleAppearanceMode}
          />
          <AttentionDrawer
            open={mobileAttentionOpen}
            onClose={() => setMobileAttentionOpen(false)}
            side="bottom"
          />
          <ClientReleaseNotesDialog />
          <ClientUpdateCenterDialog
            notice={clientUpdateCenter.notice}
            open={clientUpdateCenter.open}
            onClose={() => setClientUpdateCenter({ open: false })}
          />
          <Toasts />
        </div>
      </ChatFloatingImagePreviewProvider>
  );
}
