import {
  BellRing,
  ChevronRight,
  Eye,
  Info,
  LogOut,
  Menu,
  Moon,
  Settings,
  Sun,
} from "lucide-react";
import { useState } from "react";
import { NavLink, useLocation } from "react-router-dom";
import { canShowFrontend, canShowFrontendPath } from "../config/frontendVisibility";
import { navItems } from "../config/navigation";
import { useAppearanceMode, type AppearanceMode } from "../features/appearance/appearanceMode";
import { useWorkbenchNavigation } from "../features/workbench-navigation";
import { preloadRouteExperience } from "../routing/routePreload";
import { useAttentionRealtime, useAuthSession } from "../state/contexts";
import { ImagePreviewDialog } from "./ImagePreviewDialog";
import { Sheet } from "./primitives";
import { Avatar } from "./ui";

const coreBottomNavConfig = [
  { shortLabel: "收件箱", path: "/inbox" },
  { shortLabel: "问题", path: "/my-issues" },
  { shortLabel: "聊天", path: "/chat" },
  { shortLabel: "日志", path: "/work-logs" },
] as const;

const coreBottomNavPaths = new Set<string>(coreBottomNavConfig.map((item) => item.path));

const coreBottomNavItems = coreBottomNavConfig
  .map((entry) => {
    const matched = navItems.find((item) => item.path === entry.path);
    return matched ? { ...matched, shortLabel: entry.shortLabel } : undefined;
  })
  .filter((item): item is NonNullable<typeof item> => item !== undefined);

const secondaryWorkspaceNavItems = navItems.filter((item) => !coreBottomNavPaths.has(item.path));

export function MobileBottomNav({
  inboxCount,
  appearanceMode: appearanceModeProp,
  onOpenAttentionDrawer,
  onOpenClientUpdateCenter,
  onToggleAppearanceMode,
}: {
  inboxCount: number;
  appearanceMode?: AppearanceMode;
  onOpenAttentionDrawer: () => void;
  onOpenClientUpdateCenter: () => void;
  onToggleAppearanceMode: () => void;
}) {
  const storeAppearanceMode = useAppearanceMode();
  const appearanceMode = appearanceModeProp ?? storeAppearanceMode;
  const location = useLocation();
  const workbenchNavigation = useWorkbenchNavigation();
  const { currentUser, logout } = useAuthSession();
  const { attentionState, chatUnreadSummary } = useAttentionRealtime();
  const [moreOpen, setMoreOpen] = useState(false);
  const [avatarPreviewOpen, setAvatarPreviewOpen] = useState(false);

  const visibleCoreItems = coreBottomNavItems.filter((item) => canShowFrontendPath(currentUser, item.path));
  const visibleSecondaryItems = secondaryWorkspaceNavItems.filter((item) => canShowFrontendPath(currentUser, item.path));
  const canOpenPersonalSettings = canShowFrontend(currentUser, "nav.personalSettings");

  if (visibleCoreItems.length === 0 && visibleSecondaryItems.length === 0 && !currentUser) {
    return null;
  }

  const issuePage = /^\/(?:my-issues|issues|triage|feedback)(?:\/|$)/.test(location.pathname);
  const isSecondaryRouteActive = !issuePage && (visibleSecondaryItems.some((item) => location.pathname.startsWith(item.path))
    || location.pathname.startsWith("/settings"));
  const attentionBadgeText = attentionState.count > 99 ? "99+" : String(attentionState.count);
  const avatarPreview = currentUser?.avatarUrl
    ? { alt: `${currentUser.name} 头像`, label: `${currentUser.name} 头像`, src: currentUser.avatarUrl }
    : null;
  const userSubtitle = currentUser?.email || (currentUser?.role === "admin" ? "管理员" : "团队成员");

  const preloadRoute = (path: string) => {
    void preloadRouteExperience(path, { userId: currentUser?.id });
  };

  const openRouteFromSheet = (path: string) => {
    setMoreOpen(false);
    workbenchNavigation.open(path, { source: "user" });
  };

  return (
    <>
      <nav className="orf-mobile-bottom-nav" aria-label="移动端导航">
        {visibleCoreItems.map((item) => {
          const badgeCount = item.path === "/chat"
            ? chatUnreadSummary.totalUnreadCount
            : item.path === "/inbox" ? inboxCount : 0;
          const badgeText = badgeCount > 99 ? "99+" : String(badgeCount);
          const ariaLabel = badgeCount > 0
            ? (item.path === "/chat" ? `${item.label}，${badgeCount} 条未读` : `${item.label}，${badgeCount} 条待处理`)
            : item.label;
          return (
            <NavLink
              key={item.path}
              to={item.path}
              aria-label={ariaLabel}
              onTouchStart={() => preloadRoute(item.path)}
              onMouseEnter={() => preloadRoute(item.path)}
              onFocus={() => preloadRoute(item.path)}
              className={({ isActive }) => [
                "orf-mobile-bottom-nav-item",
                isActive || (item.path === "/my-issues" && issuePage) ? "is-active" : "",
              ].join(" ")}
            >
              <span className="orf-mobile-bottom-nav-icon" aria-hidden="true">
                <item.icon className="h-5 w-5" />
                {badgeCount > 0 && <span className="orf-mobile-bottom-nav-badge">{badgeText}</span>}
              </span>
              <span className="orf-mobile-bottom-nav-label">{item.shortLabel}</span>
            </NavLink>
          );
        })}
        <button
          type="button"
          className={[
            "orf-mobile-bottom-nav-item orf-mobile-bottom-nav-more",
            moreOpen || isSecondaryRouteActive ? "is-active" : "",
          ].join(" ")}
          aria-label="更多与我的"
          aria-expanded={moreOpen}
          aria-haspopup="dialog"
          onClick={() => setMoreOpen(true)}
        >
          <span className="orf-mobile-bottom-nav-icon" aria-hidden="true">
            <Menu className="h-5 w-5" />
          </span>
          <span className="orf-mobile-bottom-nav-label">更多</span>
        </button>
      </nav>

      <Sheet
        open={moreOpen}
        onClose={() => setMoreOpen(false)}
        side="bottom"
        title="更多与我的"
        ariaLabel="更多与我的"
        className="orf-mobile-more-sheet"
        bodyClassName="orf-mobile-more-sheet-body"
      >
        <section className="orf-mobile-more-profile" aria-label="当前账号">
          <div className="orf-mobile-more-profile-main">
            {avatarPreview ? (
              <button
                type="button"
                className="orf-avatar-preview-trigger"
                aria-label="查看头像"
                onClick={() => {
                  setMoreOpen(false);
                  setAvatarPreviewOpen(true);
                }}
              >
                <Avatar avatarUrl={currentUser?.avatarUrl} name={currentUser?.name ?? "User"} size="lg" />
              </button>
            ) : (
              <Avatar avatarUrl={currentUser?.avatarUrl} name={currentUser?.name ?? "User"} size="lg" />
            )}
            <div className="orf-mobile-more-profile-copy">
              <div className="orf-mobile-more-profile-name">{currentUser?.name ?? "User"}</div>
              <div className="orf-mobile-more-profile-meta">{userSubtitle}</div>
            </div>
          </div>
          <button
            type="button"
            className="orf-mobile-more-appearance-toggle"
            aria-label={appearanceMode === "dark" ? "切换到亮色外观" : "切换到暗色外观"}
            onClick={onToggleAppearanceMode}
          >
            {appearanceMode === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            <span>{appearanceMode === "dark" ? "亮色" : "暗色"}</span>
          </button>
        </section>

        {attentionState.count > 0 && (
          <button
            type="button"
            className="orf-mobile-more-attention-banner"
            data-level={attentionState.level}
            onClick={() => {
              setMoreOpen(false);
              onOpenAttentionDrawer();
            }}
          >
            <span className="orf-mobile-more-attention-icon" aria-hidden="true">
              <BellRing className="h-4 w-4" />
            </span>
            <span className="orf-mobile-more-attention-copy">
              <span className="orf-mobile-more-attention-title">待我处理</span>
              <span className="orf-mobile-more-attention-detail">{attentionState.body || attentionState.title}</span>
            </span>
            <span className="orf-mobile-more-attention-count">{attentionBadgeText}</span>
            <ChevronRight className="h-4 w-4" aria-hidden="true" />
          </button>
        )}

        {visibleSecondaryItems.length > 0 && (
          <section className="orf-mobile-more-section" aria-label="更多工作区">
            <h3 className="orf-mobile-more-section-title">工作区</h3>
            <div className="orf-mobile-more-workspace-grid">
              {visibleSecondaryItems.map((item) => {
                const active = location.pathname.startsWith(item.path);
                return (
                  <button
                    key={item.path}
                    type="button"
                    className={[
                      "orf-mobile-more-workspace-card",
                      active ? "is-active" : "",
                    ].join(" ")}
                    onTouchStart={() => preloadRoute(item.path)}
                    onMouseEnter={() => preloadRoute(item.path)}
                    onFocus={() => preloadRoute(item.path)}
                    onClick={() => openRouteFromSheet(item.path)}
                  >
                    <span className="orf-mobile-more-workspace-icon" aria-hidden="true">
                      <item.icon className="h-5 w-5" />
                    </span>
                    <span className="orf-mobile-more-workspace-label">{item.label}</span>
                  </button>
                );
              })}
            </div>
          </section>
        )}

        <section className="orf-mobile-more-section" aria-label="账号与系统操作">
          <h3 className="orf-mobile-more-section-title">账号与偏好</h3>
          <div className="orf-mobile-more-action-list">
            {avatarPreview && (
              <button
                type="button"
                className="orf-mobile-more-action-item"
                onClick={() => {
                  setMoreOpen(false);
                  setAvatarPreviewOpen(true);
                }}
              >
                <Eye className="h-4 w-4" aria-hidden="true" />
                <span>查看头像</span>
                <ChevronRight className="orf-mobile-more-action-chevron h-4 w-4" aria-hidden="true" />
              </button>
            )}
            {canOpenPersonalSettings && (
              <button
                type="button"
                className={[
                  "orf-mobile-more-action-item",
                  location.pathname.startsWith("/settings") ? "is-active" : "",
                ].join(" ")}
                onTouchStart={() => preloadRoute("/settings")}
                onMouseEnter={() => preloadRoute("/settings")}
                onFocus={() => preloadRoute("/settings")}
                onClick={() => openRouteFromSheet("/settings")}
              >
                <Settings className="h-4 w-4" aria-hidden="true" />
                <span>个人设置</span>
                <ChevronRight className="orf-mobile-more-action-chevron h-4 w-4" aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              className="orf-mobile-more-action-item"
              onClick={() => {
                setMoreOpen(false);
                onOpenClientUpdateCenter();
              }}
            >
              <Info className="h-4 w-4" aria-hidden="true" />
              <span>关于与更新</span>
              <ChevronRight className="orf-mobile-more-action-chevron h-4 w-4" aria-hidden="true" />
            </button>
            <button
              type="button"
              className="orf-mobile-more-action-item orf-mobile-more-action-danger"
              onClick={() => {
                setMoreOpen(false);
                logout();
              }}
            >
              <LogOut className="h-4 w-4" aria-hidden="true" />
              <span>退出登录</span>
            </button>
          </div>
        </section>
      </Sheet>

      {avatarPreviewOpen && avatarPreview && (
        <ImagePreviewDialog preview={avatarPreview} onClose={() => setAvatarPreviewOpen(false)} />
      )}
    </>
  );
}
