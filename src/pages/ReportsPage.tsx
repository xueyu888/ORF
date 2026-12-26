import "../styles/pages/reports.css";
import { isAchievementPeriod } from "../domain/achievementPeriod";
import { AlertTriangle, Award, CalendarDays, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Medal, Minus, RefreshCw, Target, TrendingDown, TrendingUp, Trophy } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { DatePicker, buildDateGrid, monthLabel } from "../components/DatePicker";
import { PageScaffold } from "../components/PageScaffold";
import { EmptyState } from "../components/primitives";
import { SelectMenu } from "../components/SelectMenu";
import { UserAvatar } from "../components/UserAvatar";
import { Button, Card, IconButton, actionButtonClassName } from "../components/ui";
import {
  buildLeaderboardRangeBounds,
  buildLeaderboardRows,
  leaderboardExcludedEntries,
  buildSettlementDaySummaries,
  shiftLeaderboardEndDate,
  type LeaderboardDateRange,
  type LeaderboardRangeBounds,
  type LeaderboardRangeSelection,
  type LeaderboardRankChange,
  type LeaderboardRow,
  type ReportsPageData,
  type SettlementDaySummary,
  type TimeRange,
} from "../domain/reportsLeaderboard";
import { challengePathForTarget } from "../features/challenge/model/challengeLinks";
import { LeaderboardSourceBar, type SourceSelection } from "../features/reports/LeaderboardSourceBar";
import { readModelInvalidationKey } from "../features/realtime/readModelInvalidations";
import { useAuthSession, useRealtimeInvalidations } from "../state/contexts";
import { reportsPageQuery } from "../state/readModelQueries";
import { useReadModelQuery } from "../state/useReadModelQuery";
import { isDateOnlyString, localDateString } from "../utils/date";

const timeRangeOptions: { label: string; value: TimeRange }[] = [
  { label: "周度", value: "week" },
  { label: "月度", value: "month" },
  { label: "季度", value: "quarter" },
  { label: "年度", value: "year" },
  { label: "自定义", value: "custom" },
  { label: "全部", value: "all" },
];

const emptyReportsData: ReportsPageData = {
  objectives: [],
  objectiveAcceptanceReviews: [],
  pointLedger: [],
  userProfiles: [],
};

export function ReportsPage() {
  const { authReady, isApproved, isAuthenticated } = useAuthSession();
  const { readModelInvalidations } = useRealtimeInvalidations();
  const taskManagementInvalidationKey = useMemo(
    () => readModelInvalidationKey(readModelInvalidations, "taskManagement"),
    [readModelInvalidations],
  );
  const {
    data: reportsData,
    error: reportsError,
    loading: reportsLoading,
    refreshing: reportsRefreshing,
    refresh: refreshReports,
  } = useReadModelQuery(reportsPageQuery, {
    enabled: authReady && isAuthenticated && isApproved,
    failureMessage: "统计数据加载失败",
    invalidationKey: taskManagementInvalidationKey,
  });
  const [searchParams] = useSearchParams();
  const today = useMemo(() => localDateString(new Date()), []);
  const linkedSettlementDate = useMemo(() => reportsDateFromSearch(searchParams, today), [searchParams, today]);
  const linkedObjectiveId = useMemo(() => searchParams.get("objective")?.trim() || null, [searchParams]);
  const [timeRange, setTimeRange] = useState<TimeRange>("quarter");
  const [endDate, setEndDate] = useState(() => linkedSettlementDate);
  const [customRange, setCustomRange] = useState<LeaderboardDateRange>(() => defaultCustomRange(linkedSettlementDate));
  const [heatmapExpanded, setHeatmapExpanded] = useState(false);
  const [calendarDisplayMonth, setCalendarDisplayMonth] = useState(() => monthForDate(linkedSettlementDate));
  const appliedReportsLinkRef = useRef("");

  const reportsProjection = reportsData ?? emptyReportsData;
  const leaderboardRangeSelection = useMemo<LeaderboardRangeSelection | string>(
    () => timeRange === "custom" ? { customRange, endDate: customRange.end } : endDate,
    [customRange, endDate, timeRange],
  );
  const rangeBounds = useMemo(() => buildLeaderboardRangeBounds(timeRange, leaderboardRangeSelection), [leaderboardRangeSelection, timeRange]);
  const rows = useMemo<LeaderboardRow[]>(
    () => buildLeaderboardRows(reportsProjection, timeRange, leaderboardRangeSelection),
    [leaderboardRangeSelection, reportsProjection, timeRange],
  );
  const linkedSettlement = useMemo(
    () => linkedObjectiveId ? reportsLinkedSettlement(reportsProjection, linkedObjectiveId) : null,
    [linkedObjectiveId, reportsProjection],
  );
  const excluded = useMemo(() => leaderboardExcludedEntries(reportsProjection.pointLedger, timeRange, leaderboardRangeSelection), [reportsProjection.pointLedger, timeRange, leaderboardRangeSelection]);
  const maxPoints = Math.max(1, ...rows.map((row) => row.points));
  const changeEndDate = (nextDate: string) => {
    setEndDate(nextDate);
    setCalendarDisplayMonth(monthForDate(nextDate));
  };
  const changeTimeRange = (nextRange: TimeRange) => {
    if (nextRange === "custom" && timeRange !== "custom") {
      const nextCustomRange = rangeBounds ? { end: rangeBounds.end, start: rangeBounds.start } : defaultCustomRange(endDate);
      setCustomRange(nextCustomRange);
      setCalendarDisplayMonth(monthForDate(nextCustomRange.end));
    }
    setTimeRange(nextRange);
  };
  const changeCustomDate = (nextDate: string, boundary: CustomDateBoundary = "end") => {
    setCustomRange((current) => customRangeWithBoundary(current, boundary, nextDate));
    setCalendarDisplayMonth(monthForDate(nextDate));
  };

  useEffect(() => {
    if (!linkedObjectiveId && searchParams.get("date") === null && searchParams.get("start") === null) return;
    const linkedPeriod = { start: searchParams.get("start") ?? "", end: searchParams.get("end") ?? "" };
    const linkKey = `${linkedObjectiveId ?? ""}:${linkedSettlementDate}:${linkedPeriod.start}:${linkedPeriod.end}`;
    if (appliedReportsLinkRef.current === linkKey) return;
    appliedReportsLinkRef.current = linkKey;
    if (isAchievementPeriod(linkedPeriod)) {
      setCustomRange(linkedPeriod);
      setTimeRange("custom");
      return;
    }
    if (linkedObjectiveId && !searchParams.has("date")) {
      setTimeRange("all");
      return;
    }
    setTimeRange("quarter");
    setEndDate(linkedSettlementDate);
    setCalendarDisplayMonth(monthForDate(linkedSettlementDate));
  }, [linkedObjectiveId, linkedSettlementDate, searchParams]);

  const hasReportsData = reportsData !== undefined;
  const hasInitialLoadError = !hasReportsData && Boolean(reportsError);

  return (
    <PageScaffold title="统计">
      <ReportsPeriodCard
        customRange={customRange}
        endDate={endDate}
        onCustomDateSelect={(boundary, date) => changeCustomDate(date, boundary)}
        onSelectDate={changeEndDate}
        onTimeRangeChange={changeTimeRange}
        rangeBounds={rangeBounds}
        timeRange={timeRange}
        today={today}
      />

      {reportsError && (
        <Card className="reports-error-banner" role="alert">
          <AlertTriangle aria-hidden="true" size={20} />
          <div>
            <h2>{hasInitialLoadError ? "统计数据加载失败" : "统计数据刷新失败"}</h2>
            <p>{reportsError}{hasReportsData && "，当前展示最近一次成功加载的数据。"}</p>
          </div>
          <Button loading={reportsLoading || reportsRefreshing} onClick={() => void refreshReports()} size="sm" variant="secondary">
            <RefreshCw className="h-4 w-4" />
            重试
          </Button>
        </Card>
      )}

      {!hasInitialLoadError && (
        <>
          {hasReportsData && linkedSettlement && (
            <Card className="reports-linked-settlement-card">
              <div className="reports-linked-settlement-icon">
                <Target className="h-4 w-4" />
              </div>
              <div>
                <h2>目标结算定位</h2>
                <p>
                  {linkedSettlement.objectiveTitle}
                  {linkedSettlement.ledgerCount > 0 ? ` · ${formatSignedPoints(linkedSettlement.points)} 分 · ${linkedSettlement.ledgerCount} 条流水` : " · 暂无匹配流水"}
                </p>
              </div>
            </Card>
          )}

          <Card className="reports-leaderboard-card">
            <div className="reports-leaderboard-heading">
              <h2>成员积分排行榜</h2>
              <div className="reports-leaderboard-count">
                <Trophy className="h-4 w-4" />
                {hasReportsData ? `${rows.length} 名成员` : "加载中"}
              </div>
              <p>{leaderboardDescription(timeRange, rangeBounds)} 点击或悬停色段查看积分来源。</p>
            </div>

            {!hasReportsData && reportsLoading ? (
              <div role="status"><EmptyState compact title="正在加载统计数据…" /></div>
            ) : rows.length > 0 ? (
              <Leaderboard key={`${timeRange}:${rangeBounds?.start}:${rangeBounds?.end}`} rows={rows} maxPoints={maxPoints} />
            ) : (
              <EmptyState title="暂无积分记录" description="可以切换成果归属区间查看其他周期。" />
            )}
          </Card>

          {hasReportsData && (
            <>
              <ReportsExcludedEntries title="跨界成果（未计入当前周期）" entries={excluded.crossing} objectives={reportsProjection.objectives} />
              <ReportsExcludedEntries title={timeRange === "all" ? "归属待确认（已保留在全部积分）" : "归属待确认（未计入当前周期）"} entries={excluded.unassigned} objectives={reportsProjection.objectives} />
              <ReportsSettlementHeatmap
                key={monthKey(calendarDisplayMonth)}
                expanded={heatmapExpanded}
                onExpandedChange={setHeatmapExpanded}
                data={reportsProjection}
                displayMonth={calendarDisplayMonth}
                onDisplayMonthChange={setCalendarDisplayMonth}
              />
            </>
          )}
        </>
      )}
    </PageScaffold>
  );
}

function ReportsPeriodCard({
  customRange,
  endDate,
  onCustomDateSelect,
  onSelectDate,
  onTimeRangeChange,
  rangeBounds,
  timeRange,
  today,
}: {
  customRange: LeaderboardDateRange;
  endDate: string;
  onCustomDateSelect: (boundary: CustomDateBoundary, date: string) => void;
  onSelectDate: (date: string) => void;
  onTimeRangeChange: (value: TimeRange) => void;
  rangeBounds: LeaderboardRangeBounds | null;
  timeRange: TimeRange;
  today: string;
}) {
  const selectedCalendarDate = timeRange === "custom" ? customRange.end : endDate;
  const previous = shiftLeaderboardEndDate(endDate, timeRange, -1);
  const next = shiftLeaderboardEndDate(endDate, timeRange, 1);
  return (
    <Card className="reports-period-card">
      <TimeRangeControl timeRange={timeRange} onChange={onTimeRangeChange} />
      <div className="reports-period-summary" aria-live="polite">
        <span>成果归属区间</span>
        <strong>{periodRangeSummary(timeRange, rangeBounds)}</strong>
        {timeRange !== "all" && <small>含结束日</small>}
      </div>
      {timeRange !== "all" && (
        <div className="reports-period-actions">
          {timeRange === "custom" ? (
            <div className="reports-custom-range-controls" aria-label="自定义统计日期">
              <DatePicker
                ariaLabel="选择统计开始日期"
                onChange={(date) => onCustomDateSelect("start", date)}
                triggerClassName={actionButtonClassName({ className: "reports-custom-boundary-button", size: "sm", variant: "secondary" })}
                value={customRange.start}
              >
                <CalendarDays className="h-4 w-4" />
                <span>开始</span>
                <strong>{customRange.start}</strong>
              </DatePicker>
              <DatePicker
                ariaLabel="选择统计结束日期"
                onChange={(date) => onCustomDateSelect("end", date)}
                triggerClassName={actionButtonClassName({ className: "reports-custom-boundary-button", size: "sm", variant: "secondary" })}
                value={customRange.end}
              >
                <CalendarDays className="h-4 w-4" />
                <span>结束</span>
                <strong>{customRange.end}</strong>
              </DatePicker>
            </div>
          ) : (
            <div className="reports-period-stepper" aria-label="成果统计周期">
              <IconButton
                icon={ChevronLeft}
                label={`上一${periodWindowName(timeRange)}`}
                disabled={!isDateOnlyString(previous)}
                onClick={() => onSelectDate(previous)}
                size="sm"
              />
              <ReportsCalendarPeriodInput value={endDate} timeRange={timeRange} onChange={onSelectDate} />
              <IconButton
                icon={ChevronRight}
                label={`下一${periodWindowName(timeRange)}`}
                disabled={!isDateOnlyString(next)}
                onClick={() => onSelectDate(next)}
                size="sm"
              />
            </div>
          )}
          <Button
            disabled={selectedCalendarDate === today}
            onClick={() => timeRange === "custom" ? onCustomDateSelect("end", today) : onSelectDate(today)}
            size="sm"
            variant="secondary"
          >
            本期
          </Button>
        </div>
      )}
    </Card>
  );
}

function Leaderboard({ maxPoints, rows }: { maxPoints: number; rows: LeaderboardRow[] }) {
  const [selection, setSelection] = useState<SourceSelection | null>(null);
  const query = useMemo(() => typeof window !== "undefined" ? window.matchMedia("(max-width: 960px)") : null, []);
  const [mobile, setMobile] = useState(query?.matches ?? false);
  useEffect(() => {
    if (!query) return;
    const update = () => {
      setMobile(query.matches);
      setSelection(null);
    };
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, [query]);

  return (
    <div className="reports-leaderboard-body">
      <div aria-hidden="true" className="reports-ranking-columns">
        <span>排名</span>
        <span>成员</span>
        <span>积分</span>
        <span>积分来源</span>
        <span>完成率</span>
        <span>变化</span>
      </div>
      <ol className="reports-ranking-list" aria-label="成员积分完整排名">
        {rows.map((row) => (
          <li key={row.userId}>
            <RankBadge rank={row.rank} />
            <div className="reports-member">
              <UserAvatar avatarUrl={row.avatarUrl} size="sm" frame={false} name={row.memberName} />
              <strong title={row.memberName}>{row.memberName}</strong>
            </div>
            <div className="reports-row-points">
              <strong>{row.points.toFixed(1)}</strong><span className="reports-ranking-cell-label">积分</span>
            </div>
            <LeaderboardSourceBar
              row={row}
              maxPoints={maxPoints}
              mobile={mobile}
              selection={selection}
              onSelect={setSelection}
            />
            <div className="reports-row-completion">
              <strong>{row.completionRate}%</strong><span className="reports-ranking-cell-label">完成率</span>
            </div>
            <RankChange change={row.rankChange} />
          </li>
        ))}
      </ol>
    </div>
  );
}

function ReportsSettlementHeatmap({ data, displayMonth, expanded, onExpandedChange, onDisplayMonthChange }: {
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  data: ReportsPageData;
  displayMonth: Date;
  onDisplayMonthChange: (date: Date) => void;
}) {
  const detailRef = useRef<HTMLElement>(null);
  const [selectedDate, setSelectedDate] = useState("");
  const dailySummaryByDate = useMemo(() => new Map(
    buildSettlementDaySummaries(data.pointLedger).map((summary) => [summary.date, summary]),
  ), [data.pointLedger]);
  const month = monthKey(displayMonth);
  const monthEntries = Array.from(dailySummaryByDate.values()).filter(summary => summary.date.startsWith(month));
  const monthTotal = monthEntries.reduce((total, summary) => total + summary.points, 0);
  const selected = dailySummaryByDate.get(selectedDate);
  useEffect(() => {
    if (selectedDate) detailRef.current?.scrollIntoView({ block: "nearest" });
  }, [selectedDate]);
  const maxAbsolutePoints = Math.max(1, ...monthEntries.map(summary => Math.abs(summary.points)));
  return (
    <Card className="reports-heatmap-card">
      <div className="reports-heatmap-heading">
        <div>
          <div className="reports-heatmap-title-row">
            <span className="reports-summary-icon"><CalendarDays className="h-4 w-4" /></span>
            <h2>结算节奏</h2>
          </div>
          <p>点击有积分的日期查看入账明细，不影响成果周期筛选。</p>
        </div>
        <Button aria-expanded={expanded} onClick={() => onExpandedChange(!expanded)} size="sm" type="button" variant="secondary">
          {expanded ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
          {expanded ? "收起" : "展开"}
        </Button>
      </div>
      {expanded && (
        <div className="reports-heatmap-body">
          <div className="reports-heatmap-toolbar">
            <div className="reports-heatmap-controls">
              <IconButton icon={ChevronLeft} label="上个月" onClick={() => onDisplayMonthChange(addDisplayMonths(displayMonth, -1))} size="sm" />
              <div className="reports-calendar-title"><span>{monthLabel(displayMonth)}</span></div>
              <IconButton icon={ChevronRight} label="下个月" onClick={() => onDisplayMonthChange(addDisplayMonths(displayMonth, 1))} size="sm" />
              <div className="reports-calendar-month-total">
                <span>本月结算</span>
                <strong>{formatSignedPoints(monthTotal)} 分</strong>
              </div>
            </div>
            <div className="reports-heatmap-legend" aria-label="结算强度图例">
              <span>结算强度</span>
              <span>低</span>
              {[1, 2, 3, 4].map((intensity) => <i data-intensity={intensity} key={intensity} />)}
              <span>高</span>
              <i data-negative="true" />
              <span>扣减</span>
            </div>
          </div>
          <SettlementCalendar
            dailySummaryByDate={dailySummaryByDate}
            displayMonth={displayMonth}
            maxAbsolutePoints={maxAbsolutePoints}
            onSelectDate={date => setSelectedDate(date === selectedDate ? "" : date)}
            selectedDate={selectedDate}
          />
          {selected && (
            <section ref={detailRef} className="reports-day-detail" aria-live="polite">
              <h3>{selected.date} · {selected.count} 条流水 · {formatSignedPoints(selected.points)} 分</h3>
              <SettlementEntries
                entries={data.pointLedger.filter(entry => entry.createdAt.startsWith(selected.date))}
                objectives={data.objectives}
              />
            </section>
          )}
        </div>
      )}
    </Card>
  );
}

function SettlementCalendar({
  dailySummaryByDate,
  displayMonth,
  maxAbsolutePoints,
  onSelectDate,
  selectedDate,
}: {
  dailySummaryByDate: Map<string, SettlementDaySummary>;
  displayMonth: Date;
  maxAbsolutePoints: number;
  onSelectDate: (date: string) => void;
  selectedDate: string;
}) {
  const grid = buildDateGrid(displayMonth, selectedDate);
  const cells = grid[35]?.inMonth ? grid : grid.slice(0, 35);
  return (
    <div className="reports-calendar-grid" role="grid" aria-label={`${monthLabel(displayMonth)}每日结算分`}>
      {["一", "二", "三", "四", "五", "六", "日"].map((label) => (
        <div className="reports-calendar-weekday" key={label} role="columnheader">
          {label}
        </div>
      ))}
      {cells.map((cell) => {
        const summary = dailySummaryByDate.get(cell.value);
        const hasLedger = Boolean(summary?.count);
        return (
          <button
            aria-current={cell.isToday ? "date" : undefined}
            aria-label={`${cell.value}${hasLedger ? `，结算 ${formatPlainPoints(summary?.points ?? 0)} 分` : "，无结算积分"}`}
            aria-selected={cell.value === selectedDate}
            className="reports-calendar-day"
            data-intensity={hasLedger ? settlementIntensity(summary?.points ?? 0, maxAbsolutePoints) : undefined}
            data-outside-month={!cell.inMonth}
            data-points-tone={pointsTone(summary?.points ?? 0)}
            key={cell.value}
            disabled={!hasLedger}
            onClick={() => onSelectDate(cell.value)}
            role="gridcell"
            type="button"
          >
            <span className="reports-calendar-day-number">{cell.day}</span>
            <span className="reports-calendar-day-points">
              {hasLedger ? formatCalendarPoints(summary?.points ?? 0) : ""}
            </span>
          </button>
        );
      })}
    </div>
  );
}

function TimeRangeControl({ onChange, timeRange }: { onChange: (value: TimeRange) => void; timeRange: TimeRange }) {
  return (
    <div className="orf-segmented-control" role="group" aria-label="时间范围">
      {timeRangeOptions.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={timeRange === option.value}
          className={timeRange === option.value ? "orf-segmented-option is-active" : "orf-segmented-option"}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function RankBadge({ rank }: { rank: number }) {
  const Icon = rank === 1 ? Trophy : rank === 2 ? Medal : rank === 3 ? Award : null;
  return (
    <span aria-label={`第 ${rank} 名`} className="reports-rank" data-rank={rank <= 3 ? rank : undefined}>
      {Icon ? <Icon className="h-4 w-4" /> : rank}
    </span>
  );
}

function RankChange({ change }: { change: LeaderboardRankChange }) {
  if (change.kind === "unavailable") {
    return <span className="reports-rank-change reports-rank-change-flat" aria-label="全部时间没有可比较的上一周期">-</span>;
  }

  if (change.kind === "new") {
    return (
      <span className="reports-rank-change reports-rank-change-new" aria-label="上一周期未上榜">
        新
      </span>
    );
  }

  if (change.kind === "flat") {
    return (
      <span className="reports-rank-change reports-rank-change-flat" aria-label={`较上一周期排名不变，上一周期第 ${change.previousRank} 名`}>
        <Minus className="h-4 w-4" />
        0
      </span>
    );
  }

  const isUp = change.direction === "up";
  const Icon = isUp ? TrendingUp : TrendingDown;
  return (
    <span
      className={isUp ? "reports-rank-change reports-rank-change-up" : "reports-rank-change reports-rank-change-down"}
      aria-label={`较上一周期${isUp ? "上升" : "下降"} ${change.delta} 名，上一周期第 ${change.previousRank} 名`}
    >
      <Icon className="h-4 w-4" />
      {isUp ? "+" : "-"}
      {change.delta}
    </span>
  );
}

function previousRangeLabel(timeRange: TimeRange) {
  if (timeRange === "week") return "上一周";
  if (timeRange === "month") return "上个月";
  if (timeRange === "quarter") return "上一季度";
  if (timeRange === "year") return "上一年";
  if (timeRange === "custom") return "自定义上一周期";
  return "上一周期";
}

function leaderboardDescription(timeRange: TimeRange, rangeBounds: LeaderboardRangeBounds | null) {
  if (timeRange === "all") {
    return "汇总全部公开积分流水，全部时间不计算排名变化。";
  }
  if (timeRange === "custom") {
    return `${rangeBounds?.start ?? "--"} 至 ${rangeBounds?.end ?? "--"}（含首尾日期）完整包含的成果积分和完成率；自定义范围不计算排名变化。`;
  }

  return `${rangeBounds?.start ?? "--"} 至 ${rangeBounds?.end ?? "--"}（含首尾日期）完整包含的成果积分和完成率，并对比${previousRangeLabel(timeRange)}排名。`;
}

function periodRangeSummary(timeRange: TimeRange, rangeBounds: LeaderboardRangeBounds | null) {
  if (timeRange === "all") {
    return "全部时间";
  }
  return `${rangeBounds?.start ?? "--"} 至 ${rangeBounds?.end ?? "--"}`;
}

function periodWindowName(timeRange: TimeRange) {
  if (timeRange === "week") return "周";
  if (timeRange === "month") return "月";
  if (timeRange === "quarter") return "季度";
  if (timeRange === "year") return "年";
  return "窗口";
}

type CustomDateBoundary = "end" | "start";

function defaultCustomRange(endDate: string): LeaderboardDateRange {
  const bounds = buildLeaderboardRangeBounds("month", endDate);
  return {
    end: bounds?.end ?? endDate,
    start: bounds?.start ?? endDate,
  };
}

function reportsDateFromSearch(searchParams: URLSearchParams, fallback: string) {
  const value = searchParams.get("date") ?? "";
  return isDateOnlyString(value) ? value : fallback;
}

function reportsLinkedSettlement(data: ReportsPageData, objectiveId: string) {
  const objective = data.objectives.find((item) => item.id === objectiveId);
  const ledger = data.pointLedger.filter((entry) => entry.objectiveId === objectiveId);
  return {
    ledgerCount: ledger.length,
    objectiveTitle: objective?.title?.trim() || objectiveId,
    points: ledger.reduce((total, entry) => total + entry.points, 0),
  };
}

function customRangeWithBoundary(current: LeaderboardDateRange, boundary: CustomDateBoundary, value: string): LeaderboardDateRange {
  if (boundary === "start") {
    return value <= current.end
      ? { ...current, start: value }
      : { end: value, start: current.end };
  }

  return value >= current.start
    ? { ...current, end: value }
    : { end: current.start, start: value };
}

function monthForDate(value: string) {
  const parsed = new Date(`${value}T00:00:00`);
  return Number.isNaN(parsed.getTime()) ? new Date() : new Date(parsed.getFullYear(), parsed.getMonth(), 1);
}

function addDisplayMonths(value: Date, amount: number) {
  return new Date(value.getFullYear(), value.getMonth() + amount, 1);
}

function monthKey(value: Date) {
  return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}`;
}

function settlementIntensity(points: number, maxAbsolutePoints: number) {
  if (points === 0) return 1;
  return Math.max(1, Math.min(4, Math.ceil((Math.abs(points) / maxAbsolutePoints) * 4)));
}

function pointsTone(points: number) {
  if (points > 0) return "positive";
  if (points < 0) return "negative";
  return "zero";
}

function formatPlainPoints(points: number) {
  return points.toFixed(1);
}

function formatSignedPoints(points: number) {
  const prefix = points > 0 ? "+" : "";
  return `${prefix}${formatPlainPoints(points)}`;
}

function formatCalendarPoints(points: number) {
  const prefix = points > 0 ? "+" : points < 0 ? "-" : "";
  const absolute = Math.abs(points);
  if (absolute >= 1000) {
    return `${prefix}${(absolute / 1000).toFixed(absolute >= 10000 ? 0 : 1)}k`;
  }
  return `${prefix}${absolute.toFixed(absolute >= 100 ? 0 : 1)}`;
}

const monthOptions = Array.from({ length: 12 }, (_, index) => ({
  value: String(index + 1).padStart(2, "0"),
  label: `${index + 1}月`,
}));
const quarterOptions = [1, 2, 3, 4].map(quarter => ({
  value: monthOptions[(quarter - 1) * 3].value,
  label: `第${quarter}季度`,
}));

function ReportsCalendarPeriodInput({ value, timeRange, onChange }: {
  value: string;
  timeRange: TimeRange;
  onChange: (date: string) => void;
}) {
  const [query, setQuery] = useState("");
  if (timeRange === "week") {
    return (
      <DatePicker
        ariaLabel="选择成果所在周"
        onChange={onChange}
        value={value}
        triggerClassName={actionButtonClassName({ size: "sm", variant: "secondary" })}
      >
        <CalendarDays className="h-4 w-4" />{value}
      </DatePicker>
    );
  }

  const year = value.slice(0, 4);
  const month = value.slice(5, 7);
  const startMonth = timeRange === "quarter" ? quarterOptions[Math.floor((Number(month) - 1) / 3)].value
    : timeRange === "year" ? "01" : month;
  // Keep the menu short while still accepting a four-digit year outside the visible window.
  const center = /^\d{4}$/.test(query) ? Number(query) : Number(year);
  const years = Array.from({ length: 21 }, (_, i) => center + i - 10)
    .filter(y => y >= (timeRange === "month" ? 1000 : 1900) && y <= 9999)
    .map(y => ({ value: String(y), label: `${y}年` }));

  return (
    <>
      <SelectMenu
        ariaLabel="选择成果年份"
        options={years}
        value={year}
        placeholder={`${year}年`}
        searchable
        searchPlaceholder="输入四位年份"
        onSearchQueryChange={text => setQuery(text.trim())}
        onChange={next => onChange(`${next}-${startMonth}-01`)}
      />
      {timeRange !== "year" && (
        <SelectMenu
          ariaLabel={timeRange === "quarter" ? "选择成果季度" : "选择成果月份"}
          options={timeRange === "quarter" ? quarterOptions : monthOptions}
          value={startMonth}
          onChange={next => onChange(`${year}-${next}-01`)}
        />
      )}
    </>
  );
}

interface SettlementGroup {
  key: string;
  objectiveId: string;
  title: string;
  period: ReportsPageData["pointLedger"][number]["achievementPeriod"];
  points: number;
}

type SettlementListProps = {
  objectives: ReportsPageData["objectives"];
  entries: ReportsPageData["pointLedger"];
};

function ReportsExcludedEntries({ title, entries, objectives }: SettlementListProps & { title: string }) {
  if (!entries.length) return null;
  return (
    <Card className="reports-excluded-card">
      <h2>{title}</h2>
      <p>以下积分不按天数分摊。归属待确认的记录保留原积分，确认区间后再纳入周期统计。</p>
      <SettlementEntries entries={entries} objectives={objectives} collapsible />
    </Card>
  );
}

function SettlementEntries({ entries, objectives, collapsible }: SettlementListProps & { collapsible?: boolean }) {
  const names = new Map(objectives.map(objective => [objective.id, objective.title]));
  const groups = new Map<string, SettlementGroup>();
  for (const entry of entries) {
    const key = entry.settlementEventId ?? `legacy:${entry.objectiveId}`;
    const group = groups.get(key) ?? {
      key,
      objectiveId: entry.objectiveId,
      title: names.get(entry.objectiveId) ?? entry.objectiveId,
      period: entry.achievementPeriod,
      points: 0,
    };
    group.points += entry.points;
    groups.set(key, group);
  }
  const list = (
    <ul className="reports-settlement-list">
      {[...groups.values()].map(group => (
        <li key={group.key}>
          <Link to={challengePathForTarget({ type: "objective", id: group.objectiveId })}>
            {group.title} · {group.points.toFixed(2)} 分
          </Link>
          <span>{group.period ? `${group.period.start} 至 ${group.period.end}` : "成果区间待确认"}</span>
        </li>
      ))}
    </ul>
  );
  if (!collapsible) return list;
  return (
    <details>
      <summary>共 {groups.size} 项，{entries.reduce((sum, entry) => sum + entry.points, 0).toFixed(2)} 分 · 查看明细</summary>
      {list}
    </details>
  );
}
