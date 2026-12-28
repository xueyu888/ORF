import { ChevronRight, Search, SquarePen, Plus, SunMoon, Eye, Info, LogOut, PanelLeftClose, PanelLeftOpen, Settings } from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { Link, NavLink, useLocation, useMatch, useSearchParams } from "react-router-dom";
import brandLogo from "../assets/brand/orf-mark.png";
import { canShowFrontend, canShowFrontendPath } from "../config/frontendVisibility";
import { navItems } from "../config/navigation";
import { feedbackWebContribution } from "../feedback/feedbackWebContribution";
import { ProjectMark } from "../features/projects/ProjectGlyphs";
import { preloadRouteExperience } from "../routing/routePreload";
import { useAttentionRealtime, useAuthSession, useDirectory } from "../state/contexts";
import { ImagePreviewDialog } from "./ImagePreviewDialog";
import { commandShortcut } from "./commandMenuModel";
import { registerOverlayEscape } from "./primitives/overlayUtils";
import { Avatar } from "./ui";

const navByPath = new Map(navItems.map((item) => [item.path, item]));
const projectsFoldKey = "orf.sidebar.projectsCollapsed.v1";
const sidebarGroups = [
  { title: "个人焦点", paths: ["/inbox", "/my-issues"] },
  { title: "团队问题", paths: ["/triage", "/issues", "/issues?saved=1"] },
  { title: "项目", paths: ["/projects"] },
  { title: "团队协作", paths: ["/chat", "/work-logs", "/points", "/resources"] },
];
export function Sidebar({
  counts,
  onSearch,
  searchOpen,
  onCreateIssue,
  onToggleAppearance,
  collapsed,
  onCollapsedChange,
  onOpenClientUpdateCenter,
}: {
  onToggleAppearance: () => void;
  onSearch: () => void;
  searchOpen: boolean;
  onCreateIssue?: () => void;
  counts: { inbox: number; triage: number; verification: number };
  collapsed: boolean;
  onCollapsedChange: (collapsed: boolean) => void;
  onOpenClientUpdateCenter: () => void;
}) {
  const { currentUser, logout } = useAuthSession();
  const { chatUnreadSummary } = useAttentionRealtime();
  const { projects } = useDirectory();
  const location = useLocation();
  const [params] = useSearchParams();
  const [expanded, setExpanded] = useState(false);
  const [projectsCollapsed, setProjectsCollapsed] = useState(() => {
    try { return window.localStorage.getItem(projectsFoldKey) === "1"; }
    catch { return false; }
  });
  const currentProject = useMatch("/projects/:projectId")?.params.projectId;
  const visibleProjects = collapsed ? [] : projects.filter(project =>
    project.id === currentProject || (!projectsCollapsed && project.status === "active"));
  function toggleProjects() {
    setProjectsCollapsed(!projectsCollapsed);
    try { window.localStorage.setItem(projectsFoldKey, projectsCollapsed ? "0" : "1"); }
    catch { /* Storage may be disabled. The current window still remembers the choice. */ }
  }
  const showPersonalViews = expanded && !collapsed;
  const personalView = location.pathname === "/my-issues" ? feedbackWebContribution.personalView(params) : null;
  const savedActive = location.pathname === "/issues" && params.has("saved");
  const badges = new Map([["/inbox", counts.inbox], ["/triage", counts.triage], ["/chat", chatUnreadSummary.totalUnreadCount]]);
  const system = navByPath.get("/system");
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

  return (
    <aside
      className={[
        "orf-sidebar",
        collapsed ? "orf-sidebar-collapsed" : "orf-sidebar-expanded",
      ].join(" ")}
      aria-label="主导航"
    >
      <div className="orf-sidebar-brand">
        <div className="orf-sidebar-brand-main">
          <div className="orf-sidebar-logo">
            <img className="orf-sidebar-logo-image" src={brandLogo} alt="" aria-hidden="true" />
          </div>
          <div className="orf-sidebar-label orf-sidebar-brand-title">ORF</div>
        </div>
        <button
          className="orf-sidebar-toggle orf-sidebar-icon"
          type="button"
          aria-label={collapsed ? "展开侧边栏" : "折叠侧边栏"}
          title={collapsed ? "展开侧边栏" : "折叠侧边栏"}
          onClick={() => onCollapsedChange(!collapsed)}
        >
          {collapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
        </button>
        <button type="button" className="orf-sidebar-toggle orf-sidebar-icon" onClick={onSearch}
          aria-label="搜索问题、项目、频道、资源或命令" aria-haspopup="dialog" aria-expanded={searchOpen}
          aria-keyshortcuts="Control+k Meta+k" title={`搜索 (${commandShortcut("K")})`}>
          <Search size={16} />
        </button>
        {onCreateIssue && (
          <button type="button" className="orf-sidebar-toggle orf-sidebar-icon" onClick={onCreateIssue}
            aria-label="新建问题" aria-keyshortcuts="c" title="新建问题 (C)">
            <SquarePen size={16} />
          </button>
        )}
      </div>

      <nav className="orf-sidebar-nav">
        {sidebarGroups.map(({ title, paths }) => (
          <section key={title} className="orf-sidebar-section">
            <div className="orf-sidebar-group-title">
              {title === "项目" ? (
                <button type="button" className="orf-projects-toggle" aria-expanded={!projectsCollapsed}
                  title={projectsCollapsed ? "展开项目" : "折叠项目"} onClick={toggleProjects}>
                  <ChevronRight size={13} />{title}
                </button>
              ) : title}
              {title === "项目" && currentUser?.role === "admin" && (
                <Link to="/projects?new=1" aria-label="新建项目" title="新建项目"><Plus size={15} /></Link>
              )}
            </div>
            <div className="orf-sidebar-group-list">
              {title === "项目" && visibleProjects.map((project) => (
                <NavLink key={project.id} to={`/projects/${encodeURIComponent(project.id)}`} title={project.name}
                  className={({ isActive }) => `orf-sidebar-link orf-sidebar-link-${isActive ? "active" : "inactive"}`}>
                  <ProjectMark id={project.id} size={14} />
                  <span className="truncate">{project.name}</span>
                </NavLink>
              ))}
              {paths.map((path) => {
                const item = navByPath.get(path);
                if (!item || !canShowFrontendPath(currentUser, path.split("?")[0])) return null;
                const mine = path === "/my-issues";
                const saved = path.includes("?");
                const showVerification = mine && !showPersonalViews && counts.verification > 0;
                return (
                  <div className="orf-nav-entry" key={path}>
                    <SidebarLink
                      item={item}
                      count={badges.get(path)}
                      active={saved ? savedActive : path === "/issues" && savedActive ? false : undefined}
                      end={path === "/projects" && visibleProjects.some(project => project.id === currentProject)}
                      onIntent={() => void preloadRouteExperience(path, { userId: currentUser?.id })}
                    />
                    {showVerification && (
                      <Link className="orf-verification-link" to="/my-issues?view=verification"
                        aria-label={`待我验证 ${counts.verification} 条`} title="待我验证"
                        aria-current={personalView === "verification" ? "page" : undefined}>
                        <SidebarBadge count={counts.verification} />
                      </Link>
                    )}
                    {mine && !collapsed && <>
                      <button type="button" className="orf-nav-expand" aria-label="我的工作子视图"
                        aria-expanded={expanded} onClick={() => setExpanded(!expanded)}><ChevronRight size={14} /></button>
                      {showPersonalViews && <div className="orf-nav-slices">
                        {feedbackWebContribution.personalViews.map(({ key, label }) => (
                          <Link key={key} to={`/my-issues?view=${key}`}
                            aria-current={personalView === key ? "page" : undefined}
                            aria-label={key === "verification" && counts.verification > 0 ? `${label}，${counts.verification} 条` : undefined}>
                            {label}
                            {key === "verification" && counts.verification > 0 &&
                              <SidebarBadge count={counts.verification} />}
                          </Link>
                        ))}
                      </div>}
                    </>}
                  </div>
                );
              })}
            </div>
          </section>
        ))}
      </nav>
      <div className="orf-sidebar-footer">
        {system && canShowFrontendPath(currentUser, system.path) && <SidebarLink item={system} />}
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
              <button className="orf-sidebar-user-menu-item" role="menuitem" type="button"
                onClick={() => { closeUserMenu(); onToggleAppearance(); }}>
                <SunMoon size={16} />切换外观
              </button>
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

function SidebarBadge({ count }: { count: number }) {
  return <span className="orf-sidebar-chat-badge" aria-hidden="true">{count > 99 ? "99+" : count}</span>;
}

function SidebarLink({
  item,
  end,
  active,
  onIntent,
  count = 0,
}: {
  item: (typeof navItems)[number];
  end?: boolean;
  active?: boolean;
  onIntent?: () => void;
  count?: number;
}) {
  const { label } = item;
  const ariaLabel = count > 0 ? `${label}，${count} 条` : label;
  return (
    <NavLink
      end={end}
      to={item.path}
      aria-current={active === false ? false : "page"}
      title={ariaLabel}
      aria-label={ariaLabel}
      onMouseEnter={onIntent}
      onFocus={onIntent}
      className={({ isActive }) =>
        [
          "orf-sidebar-link",
          (active ?? isActive) ? "orf-sidebar-link-active" : "orf-sidebar-link-inactive",
        ].join(" ")
      }
    >
      <item.icon className="orf-sidebar-icon orf-sidebar-link-icon h-4 w-4" />
      <span className="orf-sidebar-label orf-sidebar-link-label truncate">{label}</span>
      {count > 0 && <SidebarBadge count={count} />}
    </NavLink>
  );
}
