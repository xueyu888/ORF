import "../styles/pages/system-management.css";
import { NavLink, Outlet } from "react-router-dom";
import { PageScaffold } from "../components/PageScaffold";
import { canShowFrontendPath } from "../config/frontendVisibility";
import { systemManagementPages } from "../config/navigation";
import { preloadRouteExperience } from "../routing/routePreload";
import { useAuthSession } from "../state/OrfProvider";

export function SystemManagementPage() {
  const { currentUser } = useAuthSession();
  const visiblePages = systemManagementPages.filter((item) => canShowFrontendPath(currentUser, item.path));

  return (
    <PageScaffold title="系统管理" action={
      <nav className="orf-system-management-tabs orf-primitive-tabs orf-primitive-tabs-pill" aria-label="系统管理导航">
        {visiblePages.map((item) => (
          <NavLink
            key={item.path}
            to={item.path}
            onMouseEnter={() => void preloadRouteExperience(item.path, { userId: currentUser?.id })}
            onFocus={() => void preloadRouteExperience(item.path, { userId: currentUser?.id })}
            onTouchStart={() => void preloadRouteExperience(item.path, { userId: currentUser?.id })}
            className={({ isActive }) => (isActive ? "orf-primitive-tab is-selected" : "orf-primitive-tab")}
          >
            <item.icon className="h-4 w-4" />
            <span>{item.label}</span>
          </NavLink>
        ))}
      </nav>
    }>
      <Outlet />
    </PageScaffold>
  );
}
