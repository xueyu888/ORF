import { CheckCircle2, Flag, Gauge, Target, type LucideIcon } from "lucide-react";
import type { CSSProperties } from "react";
import { summarizeDashboard } from "../model/challengeTreeModel";
import type { ObjectiveNode } from "../model/types";

export function TeamDashboard({ groups }: { groups: ObjectiveNode[] }) {
  const summary = summarizeDashboard(groups);

  return (
    <section className="orf-team-dashboard">
      <DashboardMetric icon={CheckCircle2} value={`${summary.settled}`} label="已结算" color="var(--orf-success-text)" progress={summary.settledProgress} />
      <DashboardMetric icon={Target} value={`${summary.objectiveProgress}%`} label="目标总体进度" color="var(--orf-warning-text)" progress={summary.objectiveProgress} />
      <DashboardMetric icon={Flag} value={`${summary.unassigned}`} label="待征召" color="var(--orf-accent-text)" progress={summary.unassignedProgress} />
      <DashboardMetric icon={Gauge} value={`${summary.review}`} label="待验收" color="var(--orf-info-text)" progress={summary.reviewProgress} />
    </section>
  );
}

function DashboardMetric({
  color,
  icon: Icon,
  label,
  progress,
  value,
}: {
  color: string;
  icon: LucideIcon;
  label: string;
  progress: number;
  value: string;
}) {
  return (
    <div className="orf-dashboard-metric" style={{ "--orf-dashboard-color": color } as CSSProperties}>
      <div className="orf-dashboard-emblem">
        <Icon className="h-6 w-6" />
      </div>
      <div className="orf-dashboard-metric-copy">
        <div className="orf-text-primary orf-dashboard-metric-value">{value}</div>
        <div className="orf-text-muted orf-dashboard-metric-label">{label}</div>
      </div>
      <div className="orf-dashboard-progress" aria-hidden="true">
        <span style={{ width: `${Math.max(0, Math.min(100, Math.round(progress)))}%` }} />
      </div>
    </div>
  );
}
