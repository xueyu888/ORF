import { clsx } from "clsx";
import type { ReactNode } from "react";

export type EmptyStateProps = {
  action?: ReactNode;
  className?: string;
  compact?: boolean;
  description?: ReactNode;
  icon?: ReactNode;
  title: ReactNode;
};

export function EmptyState({
  action,
  className,
  compact = false,
  description,
  icon,
  title,
}: EmptyStateProps) {
  return (
    <div className={clsx("orf-primitive-empty-state", compact && "is-compact", className)}>
      {icon && <div className="orf-primitive-empty-state-icon" aria-hidden="true">{icon}</div>}
      <div className="orf-primitive-empty-state-title">{title}</div>
      {description && <div className="orf-primitive-empty-state-description">{description}</div>}
      {action && <div className="orf-primitive-empty-state-action">{action}</div>}
    </div>
  );
}
