import { useLocation } from "react-router-dom";
import { SkeletonBlock } from "./ui";
import { breadcrumb } from "./appShellBreadcrumb";
import { useShellMaterialEnvironment } from "../features/appearance/material/ShellMaterialContext";
import { usePageReady } from "../hooks/usePageReady";

export function PageScaffold({
  title,
  subtitle,
  action,
  children,
  hideHeader = false,
}: {
  title: string;
  subtitle?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
  hideHeader?: boolean;
}) {
  const ready = usePageReady();
  const location = useLocation();
  const { mobileWeb } = useShellMaterialEnvironment();
  const shellTitle = breadcrumb(location.pathname);
  const shellTitleParts = shellTitle
    .split(" / ")
    .map((item) => item.trim())
    .filter(Boolean);
  const titledByShell = shellTitleParts.includes(title.trim());
  const showContextTitle = !hideHeader && !(mobileWeb && titledByShell);
  const hasContextHeader = !hideHeader && Boolean(showContextTitle || subtitle || action);

  if (!ready) {
    return (
      <section className="orf-page" aria-label={title}>
        {hasContextHeader && (
          <header className="orf-page-context">
            {(showContextTitle || subtitle) && (
              <div className="orf-page-context-copy">
                {showContextTitle && <SkeletonBlock className="orf-page-skeleton-title" />}
                {subtitle && <SkeletonBlock className="orf-page-skeleton-subtitle" />}
              </div>
            )}
            {action && <SkeletonBlock className="orf-page-skeleton-action" />}
          </header>
        )}
        <div className="orf-page-content">
          <div className="orf-page-skeleton-grid">
            <SkeletonBlock className="orf-page-skeleton-card" />
            <SkeletonBlock className="orf-page-skeleton-card" />
            <SkeletonBlock className="orf-page-skeleton-card" />
            <SkeletonBlock className="orf-page-skeleton-card" />
          </div>
          <SkeletonBlock className="orf-page-skeleton-panel" />
        </div>
      </section>
    );
  }

  return (
    <section className="orf-page" aria-label={title}>
      {hasContextHeader && (
        <header className="orf-page-context">
          {(showContextTitle || subtitle) && (
            <div className="orf-page-context-copy">
              {showContextTitle && <h1 className="orf-page-context-title">{titledByShell && !action ? shellTitle : title}</h1>}
              {subtitle && <p className="orf-page-subtitle">{subtitle}</p>}
            </div>
          )}
          {action && <div className="orf-page-actions">{action}</div>}
        </header>
      )}
      <div className="orf-page-content">{children}</div>
    </section>
  );
}
