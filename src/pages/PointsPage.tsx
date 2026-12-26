import { ChevronLeft, ChevronRight, Download, Plus, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  buildPointsLeaderboard, buildPointsLeaderboardCsv, currentYearMonth, POINT_MONTH_PATTERN,
  shiftPointsAnchorMonth, type PointsLeaderboardResult, type PointTimeRange,
} from "@orf/contracts/domain/pointsLeaderboard";
import { PageScaffold } from "../components/PageScaffold";
import { Tabs } from "../components/primitives";
import { Button, Card, IconButton } from "../components/ui";
import { canShowFrontend } from "../config/frontendVisibility";
import { IssueScoring } from "../features/points/IssueScoring";
import { PointEditor, type EditorTarget } from "../features/points/PointEditor";
import { PointsBoard, SpecialRecords, formatPoints } from "../features/points/PointsBoard";
import { readModelInvalidationKey } from "../features/realtime/readModelInvalidations";
import { useAuthSession, useRealtimeInvalidations } from "../state/OrfProvider";
import { pointsReportQuery as report } from "../state/readModelQueries";
import "../styles/pages/points.css";

const periods = [
  { value: "month", label: "月度" }, { value: "quarter", label: "季度" },
  { value: "year", label: "年度" }, { value: "all", label: "全部" },
] as const;
const views = [
  { value: "board", label: "积分排行榜" }, { value: "issues", label: "Issue 核分台" },
  { value: "special", label: "特殊分记录" },
] as const;

function downloadReport(result: PointsLeaderboardResult) {
  const url = URL.createObjectURL(new Blob([buildPointsLeaderboardCsv(result)], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "积分明细-" + result.periodLabel + ".csv";
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Overview({ summary }: Pick<PointsLeaderboardResult, "summary">) {
  return (
    <dl className="points-overview">
      <div><dt>总积分</dt><dd>{formatPoints(summary.totalPoints)}</dd></div>
      <div><dt>Issue 分</dt><dd>{formatPoints(summary.issuePoints)}</dd></div>
      <div><dt>特殊分</dt><dd>{formatPoints(summary.specialPoints)}</dd></div>
      <div className={summary.legacyPoints ? "points-legacy" : ""}><dt>旧目标分</dt><dd>{formatPoints(summary.legacyPoints)}</dd></div>
      <div><dt>上榜人数</dt><dd>{summary.memberCount}<small>人 · {summary.entryCount} 笔</small></dd></div>
    </dl>
  );
}

export function PointsPage() {
  const { currentUser } = useAuthSession();
  const { readModelInvalidations, realtimeConnectionEpoch } = useRealtimeInvalidations();
  const issueKey = readModelInvalidationKey(readModelInvalidations, "feedback", { includeReasons: ["feedback.changed"] });
  const reportKey = readModelInvalidationKey(readModelInvalidations, "points")
    + readModelInvalidationKey(readModelInvalidations, "users", { excludeReasons: ["user.presence.changed"] });
  const [range, setRange] = useState<PointTimeRange>("month");
  const [month, setMonth] = useState(() => currentYearMonth());
  const [tab, setTab] = useState<typeof views[number]["value"]>("board");
  const [editor, setEditor] = useState<EditorTarget>();
  const [refresh, setRefresh] = useState(0);
  const data = useSyncExternalStore(report.subscribe, report.snapshot);
  const error = useSyncExternalStore(report.subscribe, report.error);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    if (reportKey || issueKey || realtimeConnectionEpoch > 1 || refresh) report.invalidate();
    setLoading(true);
    const finish = () => { if (active) setLoading(false); };
    void report.load().then(finish, finish);
    return () => { active = false; };
  }, [reportKey, issueKey, realtimeConnectionEpoch, refresh]);

  const result = useMemo(() => data && buildPointsLeaderboard(data, range, month), [data, range, month]);
  const manage = data?.canManage && canShowFrontend(currentUser, "points.manage");
  const view = manage ? tab : "board";
  const shift = (delta: number) => setMonth(shiftPointsAnchorMonth(range, month, delta));
  const reload = () => setRefresh(value => value + 1);

  return (
    <PageScaffold title="积分统计" hideHeader>
      <div className="points-page">
        <Card className="points-header">
          <div className="points-toolbar">
            <Tabs ariaLabel="统计周期" items={periods} value={range} onChange={setRange} />
            <div className="points-controls">
              {range !== "all" && <>
                <IconButton icon={ChevronLeft} label="上一期" onClick={() => shift(-1)} />
                {range === "month"
                  ? <input aria-label="统计月份" type="month" value={month} className="orf-input"
                      onChange={e => { if (POINT_MONTH_PATTERN.test(e.target.value)) setMonth(e.target.value); }} />
                  : <strong>{result?.periodLabel}</strong>}
                <IconButton icon={ChevronRight} label="下一期" onClick={() => shift(1)} />
              </>}
              <Button variant="ghost" size="sm" onClick={() => { setRange("month"); setMonth(currentYearMonth()); }}>回到本月</Button>
            </div>
            <div className="points-actions">
              <IconButton label="刷新" icon={RefreshCw} loading={loading} onClick={reload} />
              {manage && result && <>
                <Button variant="secondary" disabled={!result.rows.length || !!error || loading} onClick={() => downloadReport(result)}>
                  <Download size={15} />导出 CSV
                </Button>
                <Button onClick={() => setEditor({ kind: "special" })}>
                  <Plus size={16} />{view === "special" ? "新增特殊分" : "记特殊分"}
                </Button>
              </>}
            </div>
          </div>
          {result && <Overview summary={result.summary} />}
          {manage
            ? <Tabs className="points-views" ariaLabel="积分视图" variant="underline" items={views} value={view} onChange={setTab} />
            : <h2 className="points-heading">积分排行榜</h2>}
        </Card>
        {!!error && <p className="points-error" role="alert">积分读取失败，请刷新后重试。{error instanceof Error && error.message}</p>}
        {!result && loading && <p role="status">正在读取积分…</p>}
        {data && result && <>
          {view === "board" && <PointsBoard key={result.periodLabel} result={result} onEdit={manage ? setEditor : undefined} />}
          {view === "special" && <SpecialRecords result={result} onEdit={setEditor} />}
          {view === "issues" && <IssueScoring data={data} month={month} onEdit={setEditor}
            revision={[issueKey, realtimeConnectionEpoch, refresh].join(":")} />}
          {manage && editor && <PointEditor target={editor} data={data} month={month}
            onClose={() => setEditor(undefined)} onSaved={() => {
              setEditor(undefined);
              report.invalidate();
              void report.load().catch(() => { /* The report subscriber displays the error. */ });
            }} />}
        </>}
      </div>
    </PageScaffold>
  );
}
