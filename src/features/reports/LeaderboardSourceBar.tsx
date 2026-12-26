import { ChevronDown } from "lucide-react";
import { useId, useRef } from "react";
import { Link } from "react-router-dom";
import { challengePathForTarget } from "../challenge/model/challengeLinks";
import { Popover } from "../../components/primitives";
import type { LeaderboardPointSource, LeaderboardRow } from "../../domain/reportsLeaderboard";

export type SourceSelection =
  | { userId: string; mode: "expanded" }
  | { userId: string; mode: "preview" | "pinned"; objectiveId: string };

type SourceSegment = {
  sources: LeaderboardPointSource[];
  points: number;
  tone: string;
};

export function LeaderboardSourceBar({ row, maxPoints, mobile, selection, onSelect }: {
  row: LeaderboardRow;
  maxPoints: number;
  mobile: boolean;
  selection: SourceSelection | null;
  onSelect: (next: SourceSelection | null) => void;
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  const id = useId();
  const { userId, pointSources, points } = row;
  if (!pointSources.length) return <div className="reports-row-source">暂无积分来源</div>;
  const segments = sourceSegments(pointSources);
  const selected = selection?.userId === userId ? selection : null;
  const active = selected && selected.mode !== "expanded"
    ? segments.find(segment => segment.sources[0].objectiveId === selected.objectiveId)
    : null;
  const pinned = selected?.mode === "pinned";
  const width = Math.max(points > 0 ? 7 : 12, points / maxPoints * 100);
  const total = pointSources.reduce((sum, source) => sum + Math.abs(source.points), 0);
  const count = `${pointSources.length} 个目标来源`;
  const bar = (
    <span className="reports-source-bar">
      <span className="reports-source-fill" style={{ width: `${width}%`, minWidth: segments.length * 8 }}>
        {segments.map(segment => {
          const { sources, tone, points } = segment;
          const key = sources[0].objectiveId;
          const style = { flexGrow: Math.max(0.6, Math.abs(points)) };
          if (mobile) return <span key={key} className="reports-source-segment" data-tone={tone} style={style} />;

          const current = active === segment;
          const preview = () => {
            if (selection?.mode !== "pinned") onSelect({ userId, objectiveId: key, mode: "preview" });
          };
          const hidePreview = () => {
            if (current && !pinned) onSelect(null);
          };
          return (
            <button
              key={key}
              ref={current ? anchor : undefined}
              type="button"
              className="reports-source-segment"
              aria-label={`${sources.length === 1 ? sources[0].objectiveTitle : `其他 ${sources.length} 个目标`}，${points.toFixed(1)} 积分`}
              aria-expanded={current && pinned}
              aria-haspopup="dialog"
              aria-controls={current ? id : undefined}
              data-active={current}
              data-tone={tone}
              style={style}
              onMouseEnter={preview}
              onMouseLeave={hidePreview}
              onFocus={event => { if (event.currentTarget.matches(":focus-visible")) preview(); }}
              onBlur={hidePreview}
              onClick={() => onSelect(current && pinned ? null : { userId, objectiveId: key, mode: "pinned" })}
            />
          );
        })}
      </span>
    </span>
  );

  if (mobile) {
    const expanded = selected?.mode === "expanded";
    return (
      <div className="reports-row-source">
        <button
          type="button"
          className="reports-source-toggle"
          aria-label={`${row.memberName}的积分来源，${count}`}
          aria-expanded={expanded}
          aria-controls={expanded ? id : undefined}
          onClick={() => onSelect(expanded ? null : { userId, mode: "expanded" })}
        >
          {bar}
          <span>{count}</span>
          <ChevronDown size={14} />
        </button>
        {expanded && (
          <div id={id} className="reports-source-details">
            <SourceList sources={pointSources} total={total} />
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="reports-row-source">
      {bar}
      <span>{count}</span>
      {active && selected && (
        <Popover
          key={selected.mode}
          open
          id={id}
          anchorRef={anchor}
          ariaLabel="积分来源"
          className="reports-source-details reports-source-popover"
          role={pinned ? "dialog" : "tooltip"}
          preferredPlacement="bottom"
          viewportPadding={(document.querySelector(".orf-topbar")?.getBoundingClientRect().bottom ?? 0) + 12}
          onClose={() => onSelect(null)}
        >
          <SourceList sources={active.sources} total={total} mode={selected.mode} />
        </Popover>
      )}
    </div>
  );
}

function SourceList({ sources, total, mode }: {
  sources: LeaderboardPointSource[];
  total: number;
  mode?: SourceSelection["mode"];
}) {
  return (
    <ul>
      {sources.map((source, index) => (
        <li key={source.objectiveId} data-tone={sourceTone(source)}>
          <div>
            {mode === "preview" ? <strong>{source.objectiveTitle}</strong> : (
              <Link
                to={challengePathForTarget({ type: "objective", id: source.objectiveId })}
                data-autofocus={(mode === "pinned" && index === 0) || undefined}
              >
                {source.objectiveTitle}
              </Link>
            )}
            <strong>{source.points > 0 ? "+" : ""}{source.points.toFixed(1)} 分</strong>
          </div>
          <p>
            {source.primaryReason}{source.reasonCount > 1 && `等 ${source.reasonCount} 类说明`}
            {" · "}{source.entryCount} 条结算 · {source.latestSettlementAt.slice(0, 10)}
            {total > 0 && ` · 绝对值占比 ${(Math.abs(source.points) * 100 / total).toFixed(1)}%`}
          </p>
        </li>
      ))}
    </ul>
  );
}

// Keep the bar to six segments. The last segment still exposes every grouped objective.
function sourceSegments(ranked: LeaderboardPointSource[]): SourceSegment[] {
  const visible = ranked.length > 6 ? ranked.slice(0, 5) : ranked;
  const segments = visible.map(source => ({ sources: [source], points: source.points, tone: sourceTone(source) }));
  if (ranked.length > 6) {
    const rest = ranked.slice(5);
    const points = rest.reduce((sum, source) => sum + source.points, 0);
    segments.push({ sources: rest, points, tone: points < 0 ? "negative" : "other" });
  }
  return segments;
}

function sourceTone({ objectiveId, points }: LeaderboardPointSource) {
  if (points < 0) return "negative";
  let hash = 0;
  for (let index = 0; index < objectiveId.length; index += 1) hash = (hash * 31 + objectiveId.charCodeAt(index)) >>> 0;
  return String(hash % 5);
}
