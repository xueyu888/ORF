import { clsx } from "clsx";
import {
  BarChart3,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Loader2,
  RefreshCw,
  UserRound,
  UsersRound,
} from "lucide-react";
import { useMemo } from "react";
import { EmptyState } from "../../../components/primitives";
import { Card, IconButton } from "../../../components/ui";
import type { WorkLogReport, WorkLogReportScope } from "../../../types/orf";
import {
  formatWorkLogDurationMinutes,
  workLogProgressEstimatePercentFromRemaining,
} from "../workLogEditorModel";
import { WorkLogPersonalCalendar } from "./WorkLogPersonalCalendar";
import { WorkLogTeamReportMatrix } from "./WorkLogTeamReportMatrix";
import {
  addReportMonths,
  formatOptionalPercent,
  formatReportMonth,
  monthFromDate,
  todayValue,
  workLogReportCellKey,
} from "./shared";

export type WorkLogReportPanelProps = {
  className?: string;
  currentUserId: string | null;
  loading: boolean;
  onRefresh: () => void;
  onScopeChange: (scope: WorkLogReportScope) => void;
  onSelectMonth: (month: string) => void;
  rangeLabel: string;
  report: WorkLogReport | null;
  reportError: string;
  reportMonth: string;
  scope: WorkLogReportScope;
};

export function WorkLogReportPanel({
  className,
  currentUserId,
  loading,
  onRefresh,
  onScopeChange,
  onSelectMonth,
  rangeLabel,
  report,
  reportError,
  reportMonth,
  scope,
}: WorkLogReportPanelProps) {
  const cellsByKey = useMemo(
    () =>
      new Map(
        (report?.cells ?? []).map((cell) => [
          workLogReportCellKey(cell.userId, cell.date),
          cell,
        ]),
      ),
    [report],
  );
  const currentUserReport =
    report?.users.find((user) => user.id === currentUserId) ??
    report?.users[0] ??
    null;

  return (
    <Card className={clsx("work-logs-panel work-logs-report-panel", className)}>
      <div className="work-logs-report-toolbar">
        <div>
          <h2>工作日志报表</h2>
          <p>{rangeLabel}</p>
        </div>
        <div className="work-logs-report-controls">
          <div className="work-logs-report-month-control">
            <IconButton
              icon={ChevronLeft}
              label="上个月"
              onClick={() => onSelectMonth(addReportMonths(reportMonth, -1))}
            />
            <button
              type="button"
              className="work-logs-report-month-label"
              onClick={() => onSelectMonth(monthFromDate(todayValue()))}
            >
              <CalendarDays className="h-4 w-4" />
              {formatReportMonth(reportMonth)}
            </button>
            <IconButton
              icon={ChevronRight}
              label="下个月"
              onClick={() => onSelectMonth(addReportMonths(reportMonth, 1))}
            />
          </div>
          <div
            className="orf-segmented-control"
            role="group"
            aria-label="报表范围"
          >
            <button
              type="button"
              className="orf-segmented-option"
              aria-pressed={scope === "mine"}
              onClick={() => onScopeChange("mine")}
            >
              <UserRound className="h-4 w-4" />
              个人
            </button>
            <button
              type="button"
              className="orf-segmented-option"
              aria-pressed={scope === "team"}
              onClick={() => onScopeChange("team")}
            >
              <UsersRound className="h-4 w-4" />
              全部
            </button>
          </div>
          <IconButton icon={RefreshCw} label="刷新报表" onClick={onRefresh} />
        </div>
      </div>

      {reportError && <div className="work-logs-error">{reportError}</div>}
      {loading ? (
        <div className="work-logs-loading">
          <Loader2 className="h-5 w-5 animate-spin" />
          加载报表
        </div>
      ) : report ? (
        <>
          <WorkLogReportSummary report={report} />
          {scope === "mine" ? (
            <WorkLogPersonalCalendar
              key={reportMonth}
              cellsByKey={cellsByKey}
              month={reportMonth}
              user={currentUserReport}
            />
          ) : (
            <WorkLogTeamReportMatrix cellsByKey={cellsByKey} report={report} />
          )}
        </>
      ) : (
        <EmptyState compact icon={<BarChart3 className="h-6 w-6" />} title="暂无报表数据" />
      )}
    </Card>
  );
}

function WorkLogReportSummary({ report }: { report: WorkLogReport }) {
  const cards = [
    { label: "日志记录", value: `${report.totals.totalEntries} 条` },
    { label: "有记录日期", value: `${report.totals.activeDays} 天` },
    { label: "覆盖归类", value: `${report.totals.coveredClassificationCount} 个` },
    {
      label: "记录时间",
      value: formatWorkLogDurationMinutes(report.totals.totalDurationMinutes) || "--",
    },
    {
      label: "平均进度估计",
      value: formatOptionalPercent(
        workLogProgressEstimatePercentFromRemaining(report.totals.averageRemainingEstimatePercent),
      ),
    },
  ];
  return (
    <div className="work-logs-report-summary">
      {cards.map((card) => (
        <div className="work-logs-report-summary-card" key={card.label}>
          <span>{card.label}</span>
          <strong>{card.value}</strong>
        </div>
      ))}
    </div>
  );
}
