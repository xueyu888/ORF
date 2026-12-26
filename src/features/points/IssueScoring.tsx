import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { feedbackIssueHref, type FeedbackIssueListItem } from "@orf/feedback-module/contracts";
import { currentYearMonth, type PointRecordEntry, type PointsReportData } from "@orf/contracts/domain/pointsLeaderboard";
import { Button, Card, EmptyState } from "../../components/ui";
import { getPointsIssues } from "../../state/api";
import type { EditorTarget } from "./PointEditor";
import { formatPoints } from "./PointsBoard";

type Props = {
  data: PointsReportData;
  month: string;
  revision: string;
  onEdit: (target: EditorTarget) => void;
};

function useIssueList(resolved: boolean, revision: string) {
  const [list, setList] = useState<FeedbackIssueListItem[]>([]);
  const [status, setStatus] = useState("正在读取问题…");
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    // Scoring status and close month are local filters, so include every cursor page.
    async function read() {
      const items = new Map<string, FeedbackIssueListItem>();
      let cursor: string | null = null;
      do {
        const page = await getPointsIssues(resolved, cursor, signal);
        if (signal.aborted) return;
        for (const item of page.items) items.set(item.feedback.id, item);
        if (page.pageInfo.hasMore && (!page.pageInfo.nextCursor || cursor === page.pageInfo.nextCursor)) {
          throw new Error("无法读取问题下一页，请刷新重试");
        }
        cursor = page.pageInfo.hasMore ? page.pageInfo.nextCursor : null;
      } while (cursor);
      setList([...items.values()]);
      setStatus("");
    }
    setStatus("正在读取问题…");
    void read().catch(error => {
      if (!signal.aborted) setStatus(error instanceof Error ? error.message : "问题加载失败，请刷新重试");
    });
    return () => controller.abort();
  }, [resolved, revision]);
  return { list, status };
}

export function IssueScoring({ data, month, revision, onEdit }: Props) {
  const [mode, setMode] = useState("month");
  const [filter, setFilter] = useState("all");
  const [query, setQuery] = useState("");
  const { list, status } = useIssueList(mode !== "all", revision);
  const names = useMemo(() => new Map(data.userProfiles.map(p => [p.id, p.name])), [data]);
  const records = useMemo(() => {
    const byIssue = new Map<string, Extract<PointRecordEntry, { sourceKind: "issue" }>[]>();
    for (const entry of data.records) {
      if (entry.sourceKind !== "issue" || !entry.issueId) continue;
      const group = byIssue.get(entry.issueId);
      if (group) group.push(entry);
      else byIssue.set(entry.issueId, [entry]);
    }
    return byIssue;
  }, [data]);
  const search = query.trim().toLowerCase();
  const visible = list.filter(({ feedback: issue }) => {
    if (mode === "month" && (!issue.closedAt || currentYearMonth(new Date(issue.closedAt)) !== month)) return false;
    if (filter !== "all" && records.has(issue.id) !== (filter === "scored")) return false;
    return !search || issue.issueKey.toLowerCase().includes(search) || issue.title.toLowerCase().includes(search);
  });
  return (
    <Card className="points-issues">
      <div className="points-filters">
        <select aria-label="问题范围" className="orf-input" value={mode} onChange={event => setMode(event.target.value)}>
          <option value="month">当月关闭 · {month}</option>
          <option value="resolved">全部已解决</option>
          <option value="all">全部问题</option>
        </select>
        <select aria-label="核分状态" className="orf-input" value={filter} onChange={event => setFilter(event.target.value)}>
          <option value="all">全部</option>
          <option value="pending">未记分</option>
          <option value="scored">已记分</option>
        </select>
        <input className="orf-input" type="search" aria-label="搜索问题" placeholder="搜索 ORF-123 或标题" value={query}
          onChange={event => setQuery(event.target.value)} />
      </div>
      {status ? <p className="points-status" role="status">{status}</p> : visible.length ? visible.map(({ feedback: issue, assigneeName }) => {
        const group = records.get(issue.id);
        return (
          <div key={issue.id} className="points-issue">
            <div className="points-copy">
              <div className="points-line"><Link to={feedbackIssueHref(issue.issueKey)}>{issue.issueKey}</Link><strong>{issue.title}</strong></div>
              <div className="points-meta">{assigneeName || "未指派"} · {issue.closedAt
                ? new Date(issue.closedAt).toLocaleDateString("zh-CN") + " 关闭" : "未关闭"}</div>
            </div>
            <div className="points-line points-tags">
              {group ? group.map(record =>
                <button key={record.id} className="points-badge" onClick={() => onEdit({ kind: "edit", record })}>
                  {names.get(record.userId)} {record.grade} {formatPoints(record.points)} 分 · {record.billingMonth}
                </button>) : <span className="points-meta">未记分</span>}
            </div>
            <Button variant="secondary" size="sm" onClick={() => onEdit({ kind: "issue", issue })}>
              {group ? "追加记分" : "记分"}
            </Button>
          </div>
        );
      }) : <EmptyState title="没有符合条件的问题" description="试试其他范围、核分状态或关键词。" />}
    </Card>
  );
}
