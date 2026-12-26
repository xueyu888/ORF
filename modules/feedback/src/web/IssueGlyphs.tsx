import type { FeedbackWebHost } from "./runtime";
import type { FeedbackReferenceSummary, FeedbackPriority, FeedbackResolution, FeedbackStage } from "../contracts";
import { feedbackCauseGroupForCategory } from "../contracts/categories";
import { feedbackResolutionLabel, feedbackStageLabel } from "../contracts/labels";

const stageInk = {
  triage: "var(--orf-accent)",
  open: "var(--orf-text-muted)",
  in_progress: "var(--orf-warning-text)",
  pending_verification: "var(--orf-issue-verification)",
  closed: "var(--orf-text-faint)",
};

export function IssueStageGlyph({ stage, resolution, size = 16 }: {
  stage: FeedbackStage; resolution?: FeedbackResolution | null; size?: number;
}) {
  const done = stage === "closed" && resolution === "resolved";
  const dashed = stage === "triage" || stage === "pending_verification";
  return (
    <svg role="img" aria-label={stage === "closed" && resolution ? feedbackResolutionLabel[resolution] : feedbackStageLabel[stage]} width={size} height={size} viewBox="0 0 16 16"
      style={{ flexShrink: 0, color: done ? "var(--orf-success-text)" : stageInk[stage] }}
      stroke="currentColor" fill="none" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="8" cy="8" r="6.25" fill={done ? "currentColor" : "none"} strokeDasharray={dashed ? "1.8 2.13" : undefined} />
      {stage === "triage" && <circle cx="8" cy="8" r="1.45" fill="currentColor" />}
      {stage === "in_progress" && <path d="M8 3.6a4.4 4.4 0 0 1 0 8.8Z" fill="currentColor" stroke="none" />}
      {stage === "pending_verification" && <path d="m5.3 8.1 1.8 1.8 3.6-4" />}
      {stage === "closed" && (done
        ? <path d="m4.9 8.2 2 2.1 4.2-4.5" stroke="var(--orf-surface-panel-solid)" />
        : resolution === "duplicate" ? <path d="M5 9V5h4m-2 2h4v4H7Z" />
        : resolution === "cannot_resolve" ? <path d="m6 6 4 4m0-4-4 4" />
        : resolution === "not_needed" ? <path d="M5 8h6" />
        : <path d="m4 12 8-8" />)}
    </svg>
  );
}

export function IssuePriorityGlyph({ priority, size = 16 }: { priority: FeedbackPriority | null; size?: number }) {
  const bars = priority === "p1" ? 3 : priority === "p2" ? 2 : 1;
  return (
    <svg role="img" aria-label={priority?.toUpperCase() ?? "无优先级"} width={size} height={size} viewBox="0 0 16 16"
      style={{ color: priority === "p0" ? "var(--orf-issue-urgent)" : "var(--orf-text-secondary)", flexShrink: 0 }}
      fill="currentColor">
      {priority === "p0" ? <>
        <rect x="1" y="1" width="14" height="14" rx="3" />
        <path d="M8 4.2v4.6M8 11.65v.1" stroke="var(--orf-surface-panel-solid)" strokeWidth="1.7" strokeLinecap="round" />
      </> : [0, 1, 2].map((i) => (
        <rect key={i} x={2 + i * 4.5} y={priority ? 9 - i * 3 : 7.3} width="3" height={priority ? 4 + i * 3 : 1.5}
          rx=".75" opacity={priority ? i < bars ? 1 : 0.21 : 0.47} />
      ))}
    </svg>
  );
}

const labelColors = {
  技术问题: "var(--orf-accent)", 管理问题: "var(--orf-text-muted)", 流程问题: "var(--orf-warning-text)",
  权限问题: "var(--orf-danger-text)", 体验问题: "var(--orf-issue-verification)",
};
const palette = [...Object.values(labelColors), "var(--orf-success-text)"];

export function LabelDot({ name }: { name: string }) {
  const group = feedbackCauseGroupForCategory(name);
  let hash = 0;
  for (const char of name) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
  return <i aria-hidden="true" className="issue-label-dot" style={{ background: group ? labelColors[group] : palette[hash % palette.length] }} />;
}

export function IssueSkeleton() {
  return <div className="issue-skeleton" role="status" aria-label="正在加载问题">
    {Array.from({ length: 6 }, (_, i) => <i key={i} />)}
  </div>;
}

export function IssueCommandResult({ item, host }: { item: FeedbackReferenceSummary; host: FeedbackWebHost }) {
  const { UserAvatar, ProjectMark } = host.components;
  const owner = host.useMembers().find(person => person.id === item.assigneeUserId);
  return <span className="issue-match">
    {item.stage && <IssueStageGlyph stage={item.stage} resolution={item.resolution} />}
    <b>{item.issueKey}</b><span>{item.title}</span>
    {item.projectId && <ProjectMark id={item.projectId} size={12} />}
    <IssuePriorityGlyph priority={item.priority ?? null} />
    {owner && <UserAvatar name={owner.name} avatarUrl={owner.avatarUrl} frame={false} className="issue-avatar" />}
  </span>;
}
