import { Activity, Users } from "lucide-react";
import { useEffect, useState } from "react";
import type { FeedbackStage, FeedbackWebUser, IssueInsights } from "../contracts";
import { issueLocalDate } from "../contracts/issueList";
import { apiJson } from "./api";
import { IssueStageGlyph } from "./IssueGlyphs";
import { stageName } from "./model/workbench";

const series = [
  { key: "created", title: "新增", color: "var(--orf-info-text)" },
  { key: "resolved", title: "解决", color: "var(--orf-success-text)" },
  { key: "reopened", title: "重开", color: "var(--orf-warning-text)" },
] as const;

function ActivityTrend({ insights }: { insights: IssueInsights }) {
  const max = Math.max(1, ...insights.trend.flatMap((point) => series.map(({ key }) => point[key])));
  return (
    <article className="iw-trend">
      <header><Activity size={15} />近 {insights.days} 天
        {insights.activityStartAt && <small>记录始于 {issueLocalDate(new Date(insights.activityStartAt))}</small>}
      </header>
      <svg viewBox="0 0 280 56" width="100%" height="56" preserveAspectRatio="none" role="img" aria-label="每日问题流转">
        {[8, 31, 54].map((y) => <path key={y} d={`M0 ${y}H280`} stroke="var(--orf-border)" strokeDasharray={y === 54 ? undefined : "3 3"} />)}
        {insights.trend.map((point, index) => (
          <g key={point.date} transform={`translate(${index * 20} 0)`}>
            <title>{point.date} {series.map(({ key, title }) => title + point[key]).join(" · ")}</title>
            <rect width="20" height="56" fill="transparent" />
            {series.map(({ key, color }, offset) => {
              const height = 48 * point[key] / max;
              return <rect key={key} x={3 + offset * 5} y={54 - height} height={height} width="4" rx="1.5" fill={color} />;
            })}
          </g>
        ))}
      </svg>
      <footer>
        {series.map(({ key, title, color }) => <span key={key}>
          <i style={{ background: color }} />{title} {insights.trend.reduce((sum, point) => sum + point[key], 0)}
        </span>)}
      </footer>
    </article>
  );
}

function StageMetric({ stage, name, count, note }: {
  stage: FeedbackStage;
  name?: string;
  count: number;
  note: string;
}) {
  return (
    <article>
      <header><IssueStageGlyph stage={stage} />{name ?? stageName(stage)}</header>
      <strong>{count}</strong>
      <span>{note}</span>
    </article>
  );
}

function duration(hours: number | null) {
  if (hours === null) return "—";
  return hours >= 24 ? `${(hours / 24).toFixed(1)} 天` : `${hours.toFixed(1)} 小时`;
}

export function IssueInsightsPanel({ query, revision, users }: {
  query: string;
  revision: string;
  users: FeedbackWebUser[];
}) {
  const [data, setData] = useState<IssueInsights | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    setError("");
    apiJson<IssueInsights>(`/api/issues/insights?${query}&days=14`, { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setData(result); })
      .catch(() => { if (!controller.signal.aborted) setError("洞察读取失败，请重新打开重试"); });
    return () => controller.abort();
  }, [query, revision]);

  if (error || !data) return <p className="iw-error" role="status">{error || "正在计算洞察…"}</p>;
  const { triage, inProgress, pendingVerification, workload } = data;
  const names = new Map(users.map((user) => [user.id, user.name]));
  const max = Math.max(1, ...workload.map((load) => load.todo + load.inProgress + load.pendingVerification));
  return (
    <section className="iw-insights" aria-label="洞察">
      <div className="iw-metrics">
        <StageMetric stage="triage" name="待分诊积压" count={triage.count} note={`平均停留 ${duration(triage.averageHours)}`} />
        <StageMetric stage="in_progress" count={inProgress.count} note={`${inProgress.stalledOver7Days} 个超过 7 天无动态`} />
        <StageMetric stage="pending_verification" count={pendingVerification.count}
          note={`平均等待 ${duration(pendingVerification.averageHours)}${pendingVerification.measuredCount < pendingVerification.count ? `（${pendingVerification.measuredCount} 条有效）` : ""}`} />
        <ActivityTrend insights={data} />
      </div>
      <div className="iw-workload">
        <span><Users size={14} />当前在办</span>
        {workload.map(({ userId, todo, inProgress, pendingVerification }) => {
          const sum = todo + inProgress + pendingVerification;
          return (
            <span key={userId} title={`待办 ${todo} · ${stageName("in_progress")} ${inProgress} · 待验证 ${pendingVerification}`}>
              <span>{names.get(userId) || "未知成员"}</span><b>{sum}</b>
              <i><i style={{ width: `${100 * sum / max}%` }} /></i>
            </span>
          );
        })}
        {!workload.length && <span>暂无在办问题</span>}
      </div>
    </section>
  );
}

