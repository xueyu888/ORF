import { Eye, Info, LogOut, PanelLeftClose, PanelLeftOpen, Settings } from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { NavLink } from "react-router-dom";
import brandLogo from "../assets/brand/orf-mark.png";
import { canShowFrontend, canShowFrontendPath } from "../config/frontendVisibility";
import { navItems } from "../config/navigation";
import type { VisualBackgroundCrop } from "../domain/settings/visualBackgrounds";
import { VisualMaterialLayer } from "../features/appearance/material/VisualMaterialLayer";
import type { AdaptiveMaterial } from "../features/appearance/material/materialTokens";
import { AttentionWorkbar } from "../features/attention/AttentionWorkbar";
import { preloadRouteExperience } from "../routing/routePreload";
import { useAttentionRealtime, useAuthSession } from "../state/contexts";
import { ImagePreviewDialog } from "./ImagePreviewDialog";
import { registerOverlayEscape } from "./primitives/overlayUtils";
import { VisualBackgroundSlot } from "./VisualBackgroundSlot";
import { Avatar } from "./ui";

const navItemByLabel = new Map(navItems.map((item) => [item.label, item]));
const sidebarGroups = [
  { title: "工作区", labels: ["悬赏大厅", "我的挑战", "工作日志", "聊天", "资源"] },
  { title: "协作与统计", labels: ["反馈", "统计"] },
  { title: "系统", labels: ["系统管理"] },
].map((group) => ({
  ...group,
  items: group.labels.map((label) => navItemByLabel.get(label)).filter((item) => item !== undefined),
}));

export function Sidebar({
  backgroundCrop,
  backgroundUrl,
  collapsed,
  material,
  onCollapsedChange,
  onOpenClientUpdateCenter,
}: {
  backgroundCrop: VisualBackgroundCrop;
  backgroundUrl: string;
  collapsed: boolean;
  material: AdaptiveMaterial;
  onCollapsedChange: (collapsed: boolean) => void;
  onOpenClientUpdateCenter: () => void;
}) {
  const { currentUser, logout } = useAuthSession();
  const { chatUnreadSummary } = useAttentionRealtime();
  const visibleGroups = sidebarGroups
    .map((group) => ({ ...group, items: group.items.filter((item) => canShowFrontendPath(currentUser, item.path)) }))
    .filter((group) => group.items.length > 0);
  const backgroundImageUrl = backgroundUrl;
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const [avatarPreviewOpen, setAvatarPreviewOpen] = useState(false);
  const userMenuRef = useRef<HTMLDivElement | null>(null);
  const userMenuTriggerRef = useRef<HTMLButtonElement>(null);
  const closeUserMenu = useCallback(() => {
    userMenuTriggerRef.current?.focus({ preventScroll: true });
    setUserMenuOpen(false);
  }, []);
  const avatarPreview = currentUser?.avatarUrl
    ? { alt: `${currentUser.name} 头像`, label: `${currentUser.name} 头像`, src: currentUser.avatarUrl }
    : null;

  useEffect(() => {
    if (!userMenuOpen) return undefined;

    const closeOnPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !userMenuRef.current?.contains(event.target)) {
        setUserMenuOpen(false);
      }
    };
    const unregisterEscape = registerOverlayEscape(closeUserMenu);

    window.addEventListener("pointerdown", closeOnPointerDown);
    return () => {
      window.removeEventListener("pointerdown", closeOnPointerDown);
      unregisterEscape();
    };
  }, [closeUserMenu, userMenuOpen]);

  useEffect(() => {
    if (!currentUser?.avatarUrl) {
      setAvatarPreviewOpen(false);
    }
  }, [currentUser?.avatarUrl]);

  if (!backgroundImageUrl) {
    throw new Error("Sidebar background image URL is missing");
  }

  return (
    <aside
      className={[
        "orf-sidebar",
        collapsed ? "orf-sidebar-collapsed" : "orf-sidebar-expanded",
      ].join(" ")}
      aria-label="主导航"
    >
      <VisualBackgroundSlot
        frameClassName="orf-sidebar-background-frame"
        imageClassName="orf-sidebar-background-image"
        imageUrl={backgroundImageUrl}
        crop={backgroundCrop}
      />
      <VisualMaterialLayer className="orf-sidebar-material" material={material} role="sidebar" />
      <div className="orf-sidebar-brand">
        <div className="orf-sidebar-brand-main">
          <div className="orf-sidebar-logo">
            <img className="orf-sidebar-logo-image" src={brandLogo} alt="" aria-hidden="true" />
          </div>
          <div className="orf-sidebar-label orf-sidebar-brand-title">ORF Flow</div>
        </div>
        <button
          className="orf-sidebar-toggle orf-sidebar-icon"
          type="button"
          aria-label={collapsed ? "展开侧边栏" : "折叠侧边栏"}
          title={collapsed ? "展开侧边栏" : "折叠侧边栏"}
          onClick={() => onCollapsedChange(!collapsed)}
        >
          {collapsed ? <PanelLeftOpen className="h-5 w-5" /> : <PanelLeftClose className="h-5 w-5" />}
        </button>
      </div>

      <nav className="orf-sidebar-nav">
        {visibleGroups.map((group) => (
          <div key={group.title} className="orf-sidebar-section">
            <div className="orf-sidebar-group-title">{group.title}</div>
            <div className="orf-sidebar-group-list">
              {group.items.map((item) => (
                <SidebarLink
                  key={item.path}
                  item={item}
                  onIntent={() => void preloadRouteExperience(item.path, { userId: currentUser?.id })}
                  unreadCount={item.path === "/chat" ? chatUnreadSummary.totalUnreadCount : 0}
                />
              ))}
            </div>
          </div>
        ))}
      </nav>

      <AttentionWorkbar collapsed={collapsed} />

      <div className="orf-sidebar-footer">
        <div ref={userMenuRef} className="orf-sidebar-user-wrap">
          <div className="orf-sidebar-user" title={currentUser?.name ?? "User"}>
            <button
              ref={userMenuTriggerRef}
              type="button"
              className="orf-sidebar-user-profile"
              aria-haspopup="menu"
              aria-expanded={userMenuOpen}
              aria-label="用户菜单"
              onClick={() => setUserMenuOpen((open) => !open)}
            >
              <Avatar avatarUrl={currentUser?.avatarUrl} name={currentUser?.name ?? "User"} />
              <span className="orf-sidebar-label orf-sidebar-user-label">
                <span className="orf-sidebar-user-name truncate">{currentUser?.name ?? "User"}</span>
              </span>
            </button>
          </div>
          {userMenuOpen && (
            <div className="orf-sidebar-user-menu" role="menu" aria-label="用户菜单">
              {avatarPreview && (
                <button
                  type="button"
                  className="orf-sidebar-user-menu-item"
                  role="menuitem"
                  onClick={() => {
                    closeUserMenu();
                    setAvatarPreviewOpen(true);
                  }}
                >
                  <Eye className="h-4 w-4" />
                  查看头像
                </button>
              )}
              {canShowFrontend(currentUser, "nav.personalSettings") && (
                <NavLink
                  to="/settings"
                  className="orf-sidebar-user-menu-item"
                  role="menuitem"
                  onMouseEnter={() => void preloadRouteExperience("/settings", { userId: currentUser?.id })}
                  onFocus={() => void preloadRouteExperience("/settings", { userId: currentUser?.id })}
                  onClick={() => setUserMenuOpen(false)}
                >
                  <Settings className="h-4 w-4" />
                  个人设置
                </NavLink>
              )}
              <button
                type="button"
                className="orf-sidebar-user-menu-item"
                role="menuitem"
                onClick={() => {
                  closeUserMenu();
                  onOpenClientUpdateCenter();
                }}
              >
                <Info className="h-4 w-4" />
                关于与更新
              </button>
              <button
                type="button"
                className="orf-sidebar-user-menu-item orf-sidebar-logout"
                role="menuitem"
                onClick={() => {
                  setUserMenuOpen(false);
                  logout();
                }}
              >
                <LogOut className="h-4 w-4" />
                退出登录
              </button>
            </div>
          )}
        </div>
      </div>
      {avatarPreviewOpen && avatarPreview && <ImagePreviewDialog preview={avatarPreview} onClose={() => setAvatarPreviewOpen(false)} />}
    </aside>
  );
}

function SidebarLink({
  item,
  label = item.label,
  onIntent,
  unreadCount = 0,
}: {
  item: (typeof navItems)[number];
  label?: string;
  onIntent?: () => void;
  unreadCount?: number;
}) {
  const visibleUnreadCount = Math.max(0, unreadCount);
  const unreadBadgeText = visibleUnreadCount > 99 ? "99+" : String(visibleUnreadCount);
  const ariaLabel = visibleUnreadCount > 0 ? `${label}，${visibleUnreadCount} 条未读聊天消息` : label;
  return (
    <NavLink
      to={item.path}
      title={ariaLabel}
      aria-label={ariaLabel}
      onMouseEnter={onIntent}
      onFocus={onIntent}
      className={({ isActive }) =>
        [
          "orf-sidebar-link",
          isActive ? "orf-sidebar-link-active" : "orf-sidebar-link-inactive",
        ].join(" ")
      }
    >
      <item.icon className="orf-sidebar-icon orf-sidebar-link-icon h-4 w-4" />
      <span className="orf-sidebar-label orf-sidebar-link-label truncate">{label}</span>
      {visibleUnreadCount > 0 && (
        <span className="orf-sidebar-chat-badge" aria-hidden="true">
          {unreadBadgeText}
        </span>
      )}
    </NavLink>
  );
}
