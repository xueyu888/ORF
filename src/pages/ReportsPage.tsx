import "../styles/pages/reports.css";
import { isAchievementPeriod } from "../domain/achievementPeriod";
import { AlertTriangle, Award, CalendarDays, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Medal, Minus, RefreshCw, Target, TrendingDown, TrendingUp, Trophy } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { DatePicker, buildDateGrid, monthLabel } from "../components/DatePicker";
import { PageScaffold } from "../components/PageScaffold";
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
import { LeaderboardSourceBar } from "../features/reports/LeaderboardSourceBar";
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
  const [calendarDisplayMonth, setCalendarDisplayMonth] = useState(() => monthForDate(linkedSettlementDate));
  const [heatmapExpanded, setHeatmapExpanded] = useState(false);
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
  const settlementDaySummaries = useMemo(() => buildSettlementDaySummaries(reportsProjection.pointLedger), [reportsProjection.pointLedger]);
  const settlementDaySummaryByDate = useMemo(
    () => new Map(settlementDaySummaries.map((item) => [item.date, item])),
    [settlementDaySummaries],
  );
  const linkedSettlement = useMemo(
    () => linkedObjectiveId ? reportsLinkedSettlement(reportsProjection, linkedObjectiveId) : null,
    [linkedObjectiveId, linkedSettlementDate, reportsProjection],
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
    const linkedPeriod = {start:searchParams.get("start") ?? "", end:searchParams.get("end") ?? ""};
    const linkKey = `${linkedObjectiveId ?? ""}:${linkedSettlementDate}:${linkedPeriod.start}:${linkedPeriod.end}`;
    if (appliedReportsLinkRef.current === linkKey) return;
    appliedReportsLinkRef.current = linkKey;
    if (isAchievementPeriod(linkedPeriod)) { setCustomRange(linkedPeriod); setTimeRange("custom"); return; }
    if (linkedObjectiveId && !searchParams.has("date")) { setTimeRange("all"); return; }
    setTimeRange("quarter");
    setEndDate(linkedSettlementDate);
    setCalendarDisplayMonth(monthForDate(linkedSettlementDate));
  }, [linkedObjectiveId, linkedSettlementDate, searchParams]);

  const hasReportsData = reportsData !== undefined;
  const hasInitialLoadError = !hasReportsData && Boolean(reportsError);
  const hasRefreshError = hasReportsData && Boolean(reportsError);

  return (
    <PageScaffold title="统计">
      <ReportsPeriodCard
        customRange={customRange}
        endDate={endDate}
        onCustomDateSelect={(boundary, date) => changeCustomDate(date, boundary)}
        onSelectDate={timeRange === "custom" ? changeCustomDate : changeEndDate}
        onShiftEndDate={(amount) => changeEndDate(shiftLeaderboardEndDate(endDate, timeRange, amount))}
        onTimeRangeChange={changeTimeRange}
        rangeBounds={rangeBounds}
        timeRange={timeRange}
        today={today}
      />

      {hasRefreshError && (
        <Card
          className="reports-linked-settlement-card"
          role="alert"
          style={{ borderColor: "var(--orf-danger-border)" }}
        >
          <div
            className="reports-linked-settlement-icon"
            aria-hidden="true"
            style={{
              background: "var(--orf-danger-bg)",
              borderColor: "var(--orf-danger-border)",
              color: "var(--orf-danger-text)",
            }}
          >
            <AlertTriangle className="h-4 w-4" />
          </div>
          <div
            style={{
              alignItems: "center",
              display: "flex",
              flexWrap: "wrap",
              gap: "10px 14px",
              justifyContent: "space-between",
              minWidth: 0,
            }}
          >
            <div style={{ flex: "1 1 220px", minWidth: 0 }}>
              <h2>统计数据刷新失败</h2>
              <p style={{ overflowWrap: "anywhere" }}>
                {reportsError}，当前展示最近一次成功加载的数据。
              </p>
            </div>
            <Button
              loading={reportsRefreshing}
              onClick={() => void refreshReports()}
              size="sm"
              type="button"
              variant="secondary"
            >
              <RefreshCw className="h-4 w-4" />
              重试
            </Button>
          </div>
        </Card>
      )}

      {hasInitialLoadError ? (
        <Card
          className="reports-leaderboard-card"
          role="alert"
          style={{ borderColor: "var(--orf-danger-border)" }}
        >
          <div
            className="reports-empty-state"
            style={{
              alignContent: "center",
              borderColor: "var(--orf-danger-border)",
              gap: "12px",
              justifyItems: "center",
              padding: "24px 16px",
              textAlign: "center",
            }}
          >
            <div
              className="reports-linked-settlement-icon"
              aria-hidden="true"
              style={{
                background: "var(--orf-danger-bg)",
                borderColor: "var(--orf-danger-border)",
                color: "var(--orf-danger-text)",
              }}
            >
              <AlertTriangle className="h-4 w-4" />
            </div>
            <div style={{ display: "grid", gap: "4px", maxWidth: "420px" }}>
              <strong style={{ color: "var(--orf-text-primary)", fontSize: "14px" }}>统计数据加载失败</strong>
              <p
                style={{
                  color: "var(--orf-text-secondary)",
                  fontSize: "12.5px",
                  fontWeight: 400,
                  lineHeight: 1.5,
                  margin: 0,
                  overflowWrap: "anywhere",
                }}
              >
                {reportsError}
              </p>
            </div>
            <Button
              loading={reportsLoading || reportsRefreshing}
              onClick={() => void refreshReports()}
              size="sm"
              type="button"
              variant="secondary"
            >
              <RefreshCw className="h-4 w-4" />
              重试
            </Button>
          </div>
        </Card>
      ) : (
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
              <div>
                <h2>成员积分排行榜</h2>
                <p>{leaderboardDescription(timeRange, rangeBounds)} 移入积分色段可以查看来源。</p>
              </div>
              <div className="reports-leaderboard-count">
                <Trophy className="h-4 w-4" />
                {hasReportsData ? `${rows.length} 名成员` : "加载中"}
              </div>
            </div>

            {!hasReportsData && reportsLoading ? (
              <div className="reports-empty-state" role="status" aria-live="polite">正在加载统计数据...</div>
            ) : rows.length > 0 ? (
              <Leaderboard rows={rows} maxPoints={maxPoints} />
            ) : (
              <div className="reports-empty-state">暂无积分记录</div>
            )}
          </Card>

          {hasReportsData && (
            <>
              <ReportsExcludedEntries title="跨界成果（未计入当前周期）" entries={excluded.crossing} objectives={reportsProjection.objectives} />
              <ReportsExcludedEntries title={timeRange === "all" ? "归属待确认（已保留在全部积分）" : "归属待确认（未计入当前周期）"} entries={excluded.unassigned} objectives={reportsProjection.objectives} />
              <ReportsSettlementHeatmap
                dailySummaryByDate={settlementDaySummaryByDate}
                displayMonth={calendarDisplayMonth}
                expanded={heatmapExpanded}
                onExpandedChange={setHeatmapExpanded}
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
  onShiftEndDate,
  onTimeRangeChange,
  rangeBounds,
  timeRange,
  today,
}: {
  customRange: LeaderboardDateRange;
  endDate: string;
  onCustomDateSelect: (boundary: CustomDateBoundary, date: string) => void;
  onSelectDate: (date: string) => void;
  onShiftEndDate: (amount: number) => void;
  onTimeRangeChange: (value: TimeRange) => void;
  rangeBounds: LeaderboardRangeBounds | null;
  timeRange: TimeRange;
  today: string;
}) {
  const selectedCalendarDate = timeRange === "custom" ? customRange.end : endDate;
  const selectDate = (date: string) => {
    onSelectDate(date);
  };
  const changeTimeRange = (value: TimeRange) => {
    onTimeRangeChange(value);
  };
  return (
    <Card className="reports-period-card">
      <div className="reports-period-main-control">
        <TimeRangeControl timeRange={timeRange} onChange={changeTimeRange} />
        <div className="reports-period-summary" aria-live="polite">
          <span>成果归属区间</span>
          <strong>{periodRangeSummary(timeRange, rangeBounds)}</strong>
          {timeRange !== "all" && <small>含结束日</small>}
        </div>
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
          ) : timeRange !== "all" && (
            <div className="reports-period-stepper" aria-label="成果统计周期">
              <IconButton
                icon={ChevronLeft}
                label={`上一${periodWindowName(timeRange)}`}
                onClick={() => onShiftEndDate(-1)}
                size="sm"
              />
              <ReportsCalendarPeriodInput value={endDate} timeRange={timeRange} onChange={onSelectDate} />
              <IconButton
                icon={ChevronRight}
                label={`下一${periodWindowName(timeRange)}`}
                onClick={() => onShiftEndDate(1)}
                size="sm"
              />
            </div>
          )}
          {timeRange !== "all" && (
            <Button disabled={selectedCalendarDate === today} onClick={() => selectDate(today)} size="sm" type="button" variant="secondary">
              本期
            </Button>
          )}
        </div>
      </div>
    </Card>
  );
}

function Leaderboard({ maxPoints, rows }: { maxPoints: number; rows: LeaderboardRow[] }) {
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
          <LeaderboardRowItem key={row.userId} maxPoints={maxPoints} row={row} />
        ))}
      </ol>
    </div>
  );
}

function ReportsSettlementHeatmap({ dailySummaryByDate, displayMonth, expanded, onExpandedChange, onDisplayMonthChange }: {
  dailySummaryByDate: Map<string, SettlementDaySummary>;
  displayMonth: Date;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  onDisplayMonthChange: (date: Date) => void;
}) {
  const monthTotal = settlementMonthTotal(dailySummaryByDate, displayMonth);
  const monthEntries = Array.from(dailySummaryByDate.values()).filter(summary => summary.date.startsWith(monthKey(displayMonth)));
  const maxAbsolutePoints = Math.max(1, ...monthEntries.map(summary => Math.abs(summary.points)));
  return (
    <Card className="reports-heatmap-card" data-expanded={expanded}>
      <div className="reports-heatmap-heading">
        <div>
          <div className="reports-heatmap-title-row">
            <span className="reports-summary-icon reports-summary-icon-cyan"><CalendarDays className="h-4 w-4" /></span>
            <h2>结算节奏</h2>
          </div>
          <p>{"按真实入账日期查看操作记录，不影响成果周期筛选"}</p>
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
            rangeBounds={null}
            selectedDate=""
          />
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
  rangeBounds,
  selectedDate,
}: {
  dailySummaryByDate: Map<string, SettlementDaySummary>;
  displayMonth: Date;
  maxAbsolutePoints: number;
  onSelectDate?: (date: string) => void;
  rangeBounds: LeaderboardRangeBounds | null;
  selectedDate: string;
}) {
  const cells = buildDateGrid(displayMonth, selectedDate);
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
        const inActiveRange = Boolean(rangeBounds && cell.value >= rangeBounds.start && cell.value <= rangeBounds.end);
        return (
          <button
            aria-current={cell.isToday ? "date" : undefined}
            aria-label={`${cell.value}${hasLedger ? `，结算 ${formatPlainPoints(summary?.points ?? 0)} 分` : "，无结算积分"}`}
            aria-selected={cell.value === selectedDate}
            className="reports-calendar-day"
            data-has-points={hasLedger}
            data-intensity={hasLedger ? settlementIntensity(summary?.points ?? 0, maxAbsolutePoints) : undefined}
            data-in-range={inActiveRange}
            data-outside-month={!cell.inMonth}
            data-points-tone={pointsTone(summary?.points ?? 0)}
            data-range-end={rangeBounds?.end === cell.value}
            data-range-start={rangeBounds?.start === cell.value}
            data-selected={cell.value === selectedDate}
            data-today={cell.isToday}
            key={cell.value}
            disabled={!onSelectDate}
            onClick={() => onSelectDate?.(cell.value)}
            role="gridcell"
            type="button"
          >
            <span className="reports-calendar-day-number">{cell.day}</span>
            <span className={hasLedger ? "reports-calendar-day-points" : "reports-calendar-day-points reports-calendar-day-points-empty"}>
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
    <div className="orf-segmented-control" aria-label="时间范围">
      <CalendarDays className="h-4 w-4" />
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

function LeaderboardRowItem({ maxPoints, row }: { maxPoints: number; row: LeaderboardRow }) {
  return (
    <li data-rank={row.rank <= 3 ? row.rank : undefined}>
      <RankBadge rank={row.rank} />
      <div className="reports-member">
        <UserAvatar avatarUrl={row.avatarUrl} className="reports-member-avatar" frame={false} name={row.memberName} />
        <div>
          <strong>{row.memberName}</strong>
        </div>
      </div>
      <div className="reports-row-points"><strong>{row.points.toFixed(1)}</strong><span>积分</span></div>
      <div className="reports-row-source">
        <LeaderboardSourceBar maxPoints={maxPoints} pointSources={row.pointSources} points={row.points} />
        <span>{row.pointSources.length} 个目标来源</span>
      </div>
      <div className="reports-row-completion"><strong>{row.completionRate}%</strong><span>完成率</span></div>
      <RankChange change={row.rankChange} />
    </li>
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

function settlementMonthTotal(dailySummaryByDate: Map<string, SettlementDaySummary>, displayMonth: Date) {
  const selectedMonthKey = monthKey(displayMonth);
  return Array.from(dailySummaryByDate.values())
    .filter((summary) => summary.date.startsWith(selectedMonthKey))
    .reduce((total, summary) => total + summary.points, 0);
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

function ReportsCalendarPeriodInput({value, timeRange, onChange}: {value:string; timeRange:TimeRange; onChange:(date:string)=>void}) {
  const year = Number(value.slice(0,4));
  const quarter = Math.floor((Number(value.slice(5,7))-1)/3)+1;
  if(timeRange === "month") return <input className="orf-input reports-period-input" aria-label="选择成果月份" type="month" value={value.slice(0,7)} onChange={e=>{if(/^\d{4}-\d{2}$/.test(e.target.value))onChange(`${e.target.value}-01`);}} />;
  if(timeRange === "quarter" || timeRange === "year") return <div className="reports-calendar-period-input">
    <input className="orf-input" aria-label="选择成果年份" type="number" min="1900" max="9999" value={year} onChange={e=>{const y=Number(e.target.value);if(Number.isInteger(y)&&y>=1900&&y<=9999)onChange(`${y}-${timeRange==='year'?'01':String((quarter-1)*3+1).padStart(2,'0')}-01`);}} />
    {timeRange === "quarter" && <select className="orf-input" aria-label="选择成果季度" value={quarter} onChange={e=>onChange(`${year}-${String((Number(e.target.value)-1)*3+1).padStart(2,'0')}-01`)}>{[1,2,3,4].map(q=><option key={q} value={q}>第{q}季度</option>)}</select>}
  </div>;
  return <DatePicker ariaLabel="选择成果所在周" onChange={onChange} value={value} triggerClassName={actionButtonClassName({className:"reports-period-date-button",size:"sm",variant:"secondary"})}><CalendarDays className="h-4 w-4" />{value}</DatePicker>;
}

interface ExcludedAchievement {
  key: string;
  objectiveId: string;
  title: string;
  period: ReportsPageData["pointLedger"][number]["achievementPeriod"];
  points: number;
}

function ReportsExcludedEntries({title,entries,objectives}: {title:string;entries:ReportsPageData["pointLedger"];objectives:ReportsPageData["objectives"]}) {
  if(!entries.length)return null;
  const names=new Map(objectives.map(o=>[o.id,o.title]));
  const groups=new Map<string,ExcludedAchievement>();
  for(const e of entries){
    const key=e.settlementEventId??`legacy:${e.objectiveId}`;
    const group=groups.get(key)??{key,objectiveId:e.objectiveId,title:names.get(e.objectiveId)??e.objectiveId,period:e.achievementPeriod,points:0};
    group.points+=e.points;groups.set(key,group);
  }
  return <Card className="reports-heatmap-card reports-excluded-card"><h2>{title}</h2><p>以下积分不按天数分摊。归属待确认的记录保留原积分，确认区间后再纳入周期统计。</p>
    <details><summary>共 {groups.size} 项，{entries.reduce((n,e)=>n+e.points,0).toFixed(2)} 分 · 查看明细</summary>
    <ul>{[...groups.values()].map(e=><li key={e.key}><a href={`/tasks#objective:${encodeURIComponent(e.objectiveId)}`}>{e.title} · {e.points.toFixed(2)} 分</a><span>{e.period ? `${e.period.start} 至 ${e.period.end}` : "成果区间待确认"}</span></li>)}</ul></details>
  </Card>;
}
