import type { ProjectDetails, ProjectUpdate } from "../../types/orf";

export const projectStatusLabel = { planned: "计划中", active: "进行中", paused: "已暂停", completed: "已完成", canceled: "已取消" };
export const projectHealthLabel = { on_track: "正常", at_risk: "有风险", off_track: "偏离" };

export function ProjectMark({ id, size = 18 }: { id: string; size?: number }) {
  const colors = ["accent", "info-text", "success-text", "warning-text"];
  const index = Array.from(id).reduce((n, c) => n * 31 + c.charCodeAt(0) | 0, 0);
  return <svg width={size} height={size} style={{ flexShrink: 0 }} viewBox="0 0 16 16" aria-hidden="true"
    fill={`var(--orf-${colors[Math.abs(index) % colors.length]})`}>
    <path d="M8 1 15 5 8 9 1 5Z" />
    <path d="M1 6.5 7.3 10v5L1 11.5Z" opacity=".55" />
    <path d="M15 6.5 8.7 10v5l6.3-3.5Z" opacity=".8" />
  </svg>;
}

export function ProjectStatusGlyph({ status }: { status: ProjectDetails["status"] }) {
  const ink = { planned: "text-muted", active: "accent", completed: "success-text", paused: "warning-text", canceled: "text-faint" };
  const paths = { planned: "", active: "m6 5 5 3-5 3Z", completed: "m5 8 2 2 4-4", paused: "M6.5 6v4m3-4v4", canceled: "m4 12 8-8" };
  return <svg width="16" height="16" viewBox="0 0 16 16" stroke={`var(--orf-${ink[status]})`}
    strokeWidth="1.5" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="8" cy="8" r="6.4" strokeDasharray={status === "planned" ? "2 2" : undefined} />
    <path d={paths[status]} fill={status === "active" ? "var(--orf-accent)" : "none"} />
  </svg>;
}

export function ProjectHealthDot({ health }: { health: ProjectUpdate["health"] }) {
  const ink = { on_track: "success", at_risk: "warning", off_track: "danger" };
  return <svg width="12" height="12" aria-hidden="true" viewBox="0 0 12 12" fill={`var(--orf-${ink[health]}-text)`}>
    <circle cx="6" cy="6" r="6" opacity=".16" /><circle cx="6" cy="6" r="3.5" />
  </svg>;
}
