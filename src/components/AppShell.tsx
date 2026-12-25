import { BellRing, Flag, MessageSquarePlus, Search, Shield } from "lucide-react";
import { Outlet, useLocation } from "react-router-dom";
import { type CSSProperties, useCallback, useEffect, useState } from "react";
import { Sidebar } from "./Sidebar";
import { VisualBackgroundSlot } from "./VisualBackgroundSlot";
import { Button } from "./ui";
import { CommandMenu } from "./CommandMenu";
import { GlobalModals } from "./GlobalModals";
import { MobileBottomNav } from "./MobileBottomNav";
import { isImeComposingEvent } from "./primitives/overlayUtils";
import { Toasts } from "./Toasts";
import { breadcrumb } from "./appShellBreadcrumb";
import { orfAssetLibrary } from "../config/assetLibrary";
import { hasPermission } from "../config/permissions";
import { pageVisualBackgroundSceneForPath } from "../config/visualSkinSlots";
import { requiredWebModuleAction, webModuleCanCreate, webModuleMatchesPath } from "../config/webModuleRegistry";
import { AttentionDrawer } from "../features/attention/AttentionDrawer";
import { SystemBroadcastBanner } from "../features/notifications/components/SystemBroadcastBanner";
import { ClientUpdateCenterDialog } from "../features/client-updates/ClientUpdateCenterDialog";
import { ClientUpdateNotice } from "../features/client-updates/ClientUpdateNotice";
import { clientUpdateCenterOpenEvent, type ClientUpdateCenterOpenRequest } from "../features/client-updates/clientUpdateCenterEvents";
import { ClientReleaseNotesDialog } from "../features/client-updates/ClientReleaseNotesDialog";
import { DesktopWindowControls } from "../features/desktop/DesktopWindowControls";
import { ChatFloatingImagePreviewProvider } from "../features/chat/ChatFloatingImagePreview";
import { isDesktopShellAvailable, setDesktopWorkbenchZoomLevel, syncDesktopAppearanceMode } from "../features/desktop/desktopShellRuntime";
import { applyDisplayPreferencesToDocument, nextWorkbenchZoomLevel } from "../features/display/displayPreferences";
import {
  applyAppearanceModeToDocument,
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
import { VisualMaterialLayer } from "../features/appearance/material/VisualMaterialLayer";
import { useAdaptiveMaterial } from "../features/appearance/material/useAdaptiveMaterial";
import { WorkbenchNavigationControls, WorkbenchNavigationProvider, useWorkbenchNavigation } from "../features/workbench-navigation";
import { useHorizontalPanelResize } from "../hooks/useHorizontalPanelResize";
import { useVisualBackground } from "../hooks/useVisualBackground";
import {
  defaultUserDisplayPreferences,
  normalizeSidebarWidth,
  sidebarLayoutLimits,
  type UserDisplayPreferences,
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
const shellCollapsedSidebarWidthPx = 76;
const desktopCompactSidebarBreakpointPx = 1180;
const feedbackCreatePath = requiredWebModuleAction("feedback", "createPath");

function clampShellSidebarWidth(width: number, viewportWidth: number) {
  const { min, max } = sidebarLayoutLimits.expandedWidthPx;
  const availableMax = Math.max(min, Math.min(max, viewportWidth - shellMainMinimumWidthPx));
  return Math.round(Math.min(Math.max(width, min), availableMax));
}

export function AppShell() {
  const { currentUser } = useAuthSession();
  return (
    <WorkbenchNavigationProvider currentUserId={currentUser?.id ?? null}>
      <AppShellFrame />
    </WorkbenchNavigationProvider>
  );
}

function AppShellFrame() {
  const location = useLocation();
  const workbenchNavigation = useWorkbenchNavigation();
  const { currentUser, permissionRules } = useAuthSession();
  const { attentionState, dismissSystemBroadcast, systemBroadcasts } = useAttentionRealtime();
  const { notify } = useUiFeedbackActions();
  const currentUserId = currentUser?.id ?? null;
  const [commandOpen, setCommandOpen] = useState(false);
  const [mobileAttentionOpen, setMobileAttentionOpen] = useState(false);
  const [desktopChromeEnabled, setDesktopChromeEnabled] = useState(() => isDesktopShellAvailable());
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState<number>(sidebarLayoutLimits.expandedWidthPx.default);
  const [viewportSize, setViewportSize] = useState(() => ({ width: window.innerWidth, height: window.innerHeight }));
  const [windowFocused, setWindowFocused] = useState(() => document.hasFocus());
  const appearanceMode = useAppearanceMode();
  const [displayPreferences, setDisplayPreferences] = useState<UserDisplayPreferences>(defaultUserDisplayPreferences);
  const [clientUpdateCenter, setClientUpdateCenter] = useState<{ notice?: string; open: boolean }>({ open: false });
  const shellDisplayPath = location.pathname;
  const isChatPage = location.pathname.startsWith("/chat");
  const pageBackgroundScene = pageVisualBackgroundSceneForPath(location.pathname);
  const sidebarBackground = useVisualBackground("sidebar_background", currentUserId);
  const topbarBackground = useVisualBackground("topbar_background", currentUserId);
  const pageBackground = useVisualBackground(pageBackgroundScene, currentUserId);

  useEffect(() => {
    setDesktopChromeEnabled(isDesktopShellAvailable());
  }, []);

  useEffect(() => {
    let cancelled = false;
    let refreshGeneration = 0;
    if (!currentUserId) {
      setSidebarCollapsed(false);
      setSidebarWidth(sidebarLayoutLimits.expandedWidthPx.default);
      syncConfirmedAppearanceMode(readCachedAppearanceMode());
      setDisplayPreferences(defaultUserDisplayPreferences);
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
            setDisplayPreferences(preferences.display ?? defaultUserDisplayPreferences);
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
    applyAppearanceModeToDocument(appearanceMode);
    if (desktopChromeEnabled) void syncDesktopAppearanceMode(appearanceMode);
  }, [appearanceMode, desktopChromeEnabled]);

  useEffect(() => {
    const cleanup = applyDisplayPreferencesToDocument(displayPreferences, { includeWorkbenchZoom: !desktopChromeEnabled });
    if (desktopChromeEnabled) {
      void setDesktopWorkbenchZoomLevel(displayPreferences.workbenchZoomLevel).catch(() => undefined);
    }
    return cleanup;
  }, [desktopChromeEnabled, displayPreferences]);

  useEffect(() => {
    let debounceTimer: number | null = null;
    let rafId: number | null = null;

    const commitViewportSize = () => {
      rafId = null;
      const nextWidth = window.innerWidth;
      const nextHeight = window.innerHeight;
      setViewportSize((current) => (
        current.width === nextWidth && current.height === nextHeight
          ? current
          : { width: nextWidth, height: nextHeight }
      ));
    };

    const scheduleViewportSizeUpdate = () => {
      if (debounceTimer !== null) {
        window.clearTimeout(debounceTimer);
      }
      debounceTimer = window.setTimeout(() => {
        debounceTimer = null;
        if (rafId !== null) {
          window.cancelAnimationFrame(rafId);
        }
        rafId = window.requestAnimationFrame(commitViewportSize);
      }, 120);
    };

    window.addEventListener("resize", scheduleViewportSizeUpdate, { passive: true });
    return () => {
      window.removeEventListener("resize", scheduleViewportSizeUpdate);
      if (debounceTimer !== null) {
        window.clearTimeout(debounceTimer);
      }
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, []);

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

  const visibleSidebarWidth = clampShellSidebarWidth(sidebarWidth, viewportSize.width);
  const compactDesktopChrome = desktopChromeEnabled && viewportSize.width < desktopCompactSidebarBreakpointPx;
  const effectiveSidebarCollapsed = sidebarCollapsed || compactDesktopChrome;
  const createSidebarWidthResolver = useCallback(() => {
    const startWidth = visibleSidebarWidth;
    return (deltaX: number) => clampShellSidebarWidth(startWidth + deltaX, viewportSize.width);
  }, [viewportSize.width, visibleSidebarWidth]);

  const commitSidebarWidth = useCallback((width: number) => {
    if (!currentUser) return;
    void saveUserPreferences({ sidebarWidth: width }).catch(() => {
      notify("侧边栏宽度保存失败，请稍后重试。");
    });
  }, [currentUser, notify]);

  const shellSidebarResize = useHorizontalPanelResize<HTMLButtonElement>({
    createValueResolver: createSidebarWidthResolver,
    disabled: effectiveSidebarCollapsed,
    onChange: setSidebarWidth,
    onCommit: commitSidebarWidth,
  });

  const saveDisplayPreferences = useCallback((nextPreferences: UserDisplayPreferences) => {
    setDisplayPreferences(nextPreferences);
    void saveUserPreferences({ display: nextPreferences })
      .then(() => dispatchPersonalPreferencesChanged())
      .catch(() => undefined);
  }, []);

  const updateWorkbenchZoomPreference = useCallback((direction: "in" | "out" | "reset") => {
    if (!currentUser) return;
    const nextLevel = nextWorkbenchZoomLevel(displayPreferences.workbenchZoomLevel, direction);
    if (nextLevel === displayPreferences.workbenchZoomLevel) return;
    saveDisplayPreferences({ ...displayPreferences, workbenchZoomLevel: nextLevel });
  }, [currentUser, displayPreferences, saveDisplayPreferences]);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeComposingEvent(event)) {
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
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
  }, [updateWorkbenchZoomPreference]);

  useEffect(() => {
    const handleOpenClientUpdateCenter = (event: Event) => {
      const request = event instanceof CustomEvent ? event.detail as ClientUpdateCenterOpenRequest | undefined : undefined;
      setClientUpdateCenter({ notice: request?.notice, open: true });
    };

    window.addEventListener(clientUpdateCenterOpenEvent, handleOpenClientUpdateCenter);
    return () => window.removeEventListener(clientUpdateCenterOpenEvent, handleOpenClientUpdateCenter);
  }, []);

  const sidebarBackgroundUrl = sidebarBackground.status === "ready" ? sidebarBackground.url : orfAssetLibrary.sidebar.characterGuideBackground.src;
  const sidebarBackgroundCrop = sidebarBackground.status === "ready"
    ? sidebarBackground.selection.crop
    : { ...defaultVisualBackgroundCrop, zoom: 1.03 };
  const sidebarMaterialPreferences = sidebarBackground.status === "ready"
    ? sidebarBackground.selection.material
    : defaultVisualMaterialPreferences;
  const topbarSelection = topbarBackground.status === "ready" ? topbarBackground.selection : null;
  const pageSelection = pageBackgroundScene && pageBackground.status === "ready" ? pageBackground.selection : null;
  const actualSidebarWidth = effectiveSidebarCollapsed ? shellCollapsedSidebarWidthPx : visibleSidebarWidth;
  const shellBodyWidth = Math.max(1, viewportSize.width - actualSidebarWidth);
  const highContrast = displayPreferences.contrast === "high";
  const sidebarMaterial = useAdaptiveMaterial({
    appearance: appearanceMode,
    crop: sidebarBackgroundCrop,
    highContrast,
    imageUrl: sidebarBackgroundUrl,
    preferences: sidebarMaterialPreferences,
    role: "sidebar",
    unfocused: !windowFocused,
    viewport: { width: actualSidebarWidth, height: viewportSize.height },
  });
  const topbarMaterial = useAdaptiveMaterial({
    appearance: appearanceMode,
    crop: topbarSelection?.crop ?? defaultVisualBackgroundCrop,
    highContrast,
    imageUrl: topbarSelection?.url ?? null,
    preferences: topbarSelection?.material ?? defaultVisualMaterialPreferences,
    role: "topbar",
    unfocused: !windowFocused,
    viewport: { width: shellBodyWidth, height: 60 },
  });
  const workspaceMaterial = useAdaptiveMaterial({
    appearance: appearanceMode,
    crop: pageSelection?.crop ?? defaultVisualBackgroundCrop,
    highContrast,
    imageUrl: pageSelection?.url ?? null,
    preferences: pageSelection?.material ?? defaultVisualMaterialPreferences,
    role: "workspace",
    unfocused: !windowFocused,
    viewport: { width: shellBodyWidth, height: Math.max(1, viewportSize.height - 60) },
  });
  const canCreateObjective = hasPermission(currentUser, permissionRules, "objective.create");
  const canCreateFeedback = webModuleCanCreate("feedback", currentUser);
  const isBountyHall = !isChatPage && shellDisplayPath.startsWith("/bounties");
  const isFeedbackPage = webModuleMatchesPath("feedback", shellDisplayPath);
  const mobilePrimaryAction = isFeedbackPage
    ? "feedback"
    : isBountyHall || shellDisplayPath.startsWith("/tasks")
      ? "objective"
      : "none";
  const shellStyle = {
    "--orf-sidebar-width": `${visibleSidebarWidth}px`,
  } as CSSProperties;

  return (
    <ChatFloatingImagePreviewProvider>
        <div
          className="orf-app-shell"
          data-bounty-hall={isBountyHall ? "true" : "false"}
          data-chat-page={isChatPage ? "true" : "false"}
          data-feedback-page={isFeedbackPage ? "true" : "false"}
          data-page-scene={pageBackgroundScene ?? "none"}
          data-mobile-primary-action={mobilePrimaryAction}
          data-orf-appearance={appearanceMode}
          data-desktop-chrome={desktopChromeEnabled ? "true" : "false"}
          data-desktop-compact={compactDesktopChrome ? "true" : "false"}
          data-orf-display-contrast={displayPreferences.contrast}
          data-orf-display-density={displayPreferences.density}
          data-sidebar-collapsed={effectiveSidebarCollapsed ? "true" : "false"}
          data-resizing-shell-sidebar={shellSidebarResize.resizing ? "true" : "false"}
          style={shellStyle}
        >
          <Sidebar
            backgroundUrl={sidebarBackgroundUrl}
            backgroundCrop={sidebarBackgroundCrop}
            material={sidebarMaterial}
            collapsed={effectiveSidebarCollapsed}
            onCollapsedChange={handleSidebarCollapsedChange}
            onOpenClientUpdateCenter={() => setClientUpdateCenter({ open: true })}
          />
          <button
            type="button"
            className="orf-panel-resize-handle orf-shell-sidebar-resize-handle"
            aria-label="拖动调整全局侧边栏宽度"
            aria-orientation="vertical"
            disabled={effectiveSidebarCollapsed}
            title="拖动调整全局侧边栏宽度"
            {...shellSidebarResize.handleProps}
          />
          <div className="orf-shell-body">
            <header
              className="orf-topbar orf-shell-x-padding"
              data-topbar-skin={topbarSelection ? "true" : "false"}
            >
              <VisualBackgroundSlot
                frameClassName="orf-topbar-skin-frame"
                imageClassName="orf-topbar-skin-layer"
                imageUrl={topbarSelection?.url ?? null}
                crop={topbarSelection?.crop ?? defaultVisualBackgroundCrop}
                clearWhenEmpty={topbarBackground.status === "empty"}
              />
              <VisualMaterialLayer className="orf-topbar-material" material={topbarMaterial} role="topbar" />
              <WorkbenchNavigationControls />
              <div className="orf-topbar-title orf-text-primary" role="heading" aria-level={1}>
                {isBountyHall && (
                  <span className="orf-topbar-title-icon" aria-hidden="true">
                    <Shield className="h-4 w-4" />
                  </span>
                )}
                <span>{breadcrumb(shellDisplayPath)}</span>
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
                  <BellRing className="h-4 w-4" aria-hidden="true" />
                  <span className="orf-mobile-topbar-attention-badge">
                    {attentionState.count > 99 ? "99+" : String(attentionState.count)}
                  </span>
                </button>
              )}
              <div className="orf-topbar-search">
                <Search className="orf-topbar-search-icon orf-text-muted h-3.5 w-3.5" aria-hidden="true" />
                <button
                  onClick={() => setCommandOpen(true)}
                  className="orf-search-trigger"
                  aria-label="搜索页面、资源、目标、指标、任务、反馈"
                >
                  <span className="orf-search-trigger-label">搜索页面、资源、目标、指标、任务、反馈</span>
                </button>
              </div>
              {!isBountyHall && canCreateFeedback && (
                <Button
                  className="orf-topbar-action-button orf-topbar-feedback-action"
                  size="sm"
                  variant={isFeedbackPage ? "primary" : "secondary"}
                  onClick={() => workbenchNavigation.open(feedbackCreatePath, { source: "user" })}
                >
                  <MessageSquarePlus className="h-4 w-4" />
                  新建反馈
                </Button>
              )}
              <div className="orf-topbar-actions">
                {canCreateObjective && (
                  <Button
                    className="orf-topbar-action-button orf-topbar-objective-action"
                    size="sm"
                    variant={isFeedbackPage ? "secondary" : "primary"}
                    onClick={() => workbenchNavigation.open("/tasks?create=objective", { source: "user" })}
                  >
                    <Flag className="h-4 w-4" />
                    新建目标
                  </Button>
                )}
                <DesktopWindowControls enabled={desktopChromeEnabled} />
              </div>
            </header>
            <SystemBroadcastBanner broadcasts={systemBroadcasts} onDismiss={dismissSystemBroadcast} />
            <ClientUpdateNotice />
            <main
              className="orf-main-content"
              data-page-scene={pageBackgroundScene ?? "none"}
              data-page-skin={pageSelection ? "true" : "false"}
            >
              <VisualBackgroundSlot
                frameClassName="orf-main-content-skin-frame"
                imageClassName="orf-main-content-skin-layer"
                imageUrl={pageSelection?.url ?? null}
                crop={pageSelection?.crop ?? defaultVisualBackgroundCrop}
                clearWhenEmpty={pageBackground.status === "empty"}
              />
              <VisualMaterialLayer className="orf-workspace-material" material={workspaceMaterial} role="workspace" />
              <Outlet />
            </main>
          </div>
          <CommandMenu
            open={commandOpen}
            onClose={() => setCommandOpen(false)}
            onToggleAppearanceMode={handleToggleAppearanceMode}
          />
          <MobileBottomNav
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
          <GlobalModals />
          <Toasts />
        </div>
      </ChatFloatingImagePreviewProvider>
  );
}
