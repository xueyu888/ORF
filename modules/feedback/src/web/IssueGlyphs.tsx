import type { FeedbackPriority, FeedbackResolution, FeedbackStage } from "../contracts";
import { feedbackStageLabel } from "../contracts/labels";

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
    <svg role="img" aria-label={feedbackStageLabel[stage]} width={size} height={size} viewBox="0 0 16 16"
      style={{ flexShrink: 0, color: done ? "var(--orf-success-text)" : stageInk[stage] }}
      stroke="currentColor" fill="none" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="8" cy="8" r="6.25" fill={done ? "currentColor" : "none"} strokeDasharray={dashed ? "1.8 2.13" : undefined} />
      {stage === "triage" && <circle cx="8" cy="8" r="1.45" fill="currentColor" />}
      {stage === "in_progress" && <path d="M8 3.6a4.4 4.4 0 0 1 0 8.8Z" fill="currentColor" stroke="none" />}
      {stage === "pending_verification" && <path d="m5.3 8.1 1.8 1.8 3.6-4" />}
      {stage === "closed" && (done
        ? <path d="m4.9 8.2 2 2.1 4.2-4.5" stroke="var(--orf-surface-panel-solid)" />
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
