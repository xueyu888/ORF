import { X } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { Popover } from "../../../components/primitives";
import { IconButton } from "../../../components/ui";
import { UserAvatar } from "../../../components/UserAvatar";
import type { WorkLogReport, WorkLogReportDayCell } from "../../../types/orf";
import {
  formatWorkLogDurationMinutes,
  formatWorkLogProgressEstimate,
} from "../workLogEditorModel";
import {
  buildWorkLogTeamReportMatrixModel,
  type WorkLogTeamReportMatrixModel,
} from "../workLogReportModel";
import { WorkLogReportEntries } from "./WorkLogEntryPrimitives";
import {
  WorkLogTeamReportMobileCards,
  useWorkLogTeamMobileViewport,
} from "./WorkLogTeamReportMobileCards";
import {
  shortWeekdayLabel,
  todayValue,
  workLogReportCellKey,
  workLogReportCellTitle,
  workLogReportDensity,
} from "./shared";

export type WorkLogTeamReportMatrixProps = {
  cellsByKey: Map<string, WorkLogReportDayCell>;
  report: WorkLogReport;
};

export function WorkLogTeamReportMatrix({
  cellsByKey,
  report,
}: WorkLogTeamReportMatrixProps) {
  const isMobileViewport = useWorkLogTeamMobileViewport();
  const today = todayValue();
  const model = useMemo(
    () => buildWorkLogTeamReportMatrixModel(report, cellsByKey, today),
    [cellsByKey, report, today],
  );

  return (
    <div className="work-logs-team-report">
      {isMobileViewport ? (
        <WorkLogTeamReportMobileCards model={model} report={report} today={today} />
      ) : (
        <WorkLogTeamMatrixDesktopGrid model={model} report={report} today={today} />
      )}
    </div>
  );
}

function WorkLogTeamMatrixDesktopGrid({
  model,
  report,
  today,
}: {
  model: WorkLogTeamReportMatrixModel;
  report: WorkLogReport;
  today: string;
}) {
  const [openCellKey, setOpenCellKey] = useState<string | null>(null);
  const gridStyle = {
    gridTemplateColumns: `minmax(168px, 210px) repeat(${model.days.length}, minmax(54px, 1fr))`,
  };
  const futureBoundaryDate =
    model.days[0] && model.days[0] <= today
      ? (model.days.find((date) => date > today) ?? null)
      : null;

  return (
    <div className="work-logs-team-matrix" style={gridStyle}>
      <div className="work-logs-team-matrix-corner">成员</div>
      {model.days.map((date) => (
        <div
          className="work-logs-team-matrix-day"
          data-future={date > today}
          data-future-boundary={date === futureBoundaryDate ? "true" : undefined}
          data-today={date === today}
          key={date}
        >
          <strong>{Number(date.slice(8, 10))}</strong>
          <span>{shortWeekdayLabel(date)}</span>
        </div>
      ))}
      {model.rows.map(({ days, user }) => (
        <div className="work-logs-team-row" key={user.id} style={gridStyle}>
          <div className="work-logs-team-user">
            <UserAvatar
              avatarUrl={user.avatarUrl}
              frame={false}
              name={user.name}
              size="sm"
            />
            <div>
              <strong>{user.name}</strong>
              <span>
                {user.totalEntries} 条 · {user.activeDays} 天
                {user.totalDurationMinutes > 0
                  ? ` · ${formatWorkLogDurationMinutes(user.totalDurationMinutes)}`
                  : ""}
              </span>
            </div>
          </div>
          {days.map(({ cell, date }) => (
            <WorkLogTeamMatrixCell
              cell={cell}
              isFutureBoundary={date === futureBoundaryDate}
              key={`${user.id}:${date}`}
              open={openCellKey === workLogReportCellKey(user.id, date)}
              onOpenChange={setOpenCellKey}
              userName={user.name}
            />
          ))}
        </div>
      ))}
      <div
        className="work-logs-team-row work-logs-team-total-row"
        style={gridStyle}
      >
        <div className="work-logs-team-user">
          <div>
            <strong>总计</strong>
            <span>{report.totals.usersWithEntries} 人有记录</span>
          </div>
        </div>
        {model.days.map((date, index) => (
          <div
            className="work-logs-team-cell"
            data-density={workLogReportDensity(model.dayTotals[index])}
            data-future-boundary={
              date === futureBoundaryDate ? "true" : undefined
            }
            key={`total:${date}`}
          >
            {model.dayTotals[index] > 0 ? (
              <strong>{model.dayTotals[index]}</strong>
            ) : (
              <span>-</span>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function WorkLogTeamMatrixCell({
  cell,
  isFutureBoundary,
  onOpenChange,
  open,
  userName,
}: {
  cell?: WorkLogReportDayCell;
  isFutureBoundary: boolean;
  onOpenChange: (key: string | null) => void;
  open: boolean;
  userName: string;
}) {
  const anchorRef = useRef<HTMLButtonElement>(null);
  const count = cell?.entryCount ?? 0;
  if (!cell || count <= 0) {
    return (
      <div
        className="work-logs-team-cell"
        data-density={workLogReportDensity(count)}
        data-future-boundary={isFutureBoundary ? "true" : undefined}
        title={workLogReportCellTitle(cell)}
      >
        <span>-</span>
      </div>
    );
  }

  const cellKey = workLogReportCellKey(cell.userId, cell.date);
  const close = () => onOpenChange(null);
  const progress = formatWorkLogProgressEstimate(cell.latestRemainingEstimatePercent, { compact: true });
  const detail = formatWorkLogDurationMinutes(cell.totalDurationMinutes) || progress;
  return (
    <>
      <button
        type="button"
        ref={anchorRef}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={`${userName} ${cell.date} 的 ${count} 条工作日志`}
        className="work-logs-team-cell"
        data-work-log-cell-key={cellKey}
        data-density={workLogReportDensity(count)}
        data-future-boundary={isFutureBoundary ? "true" : undefined}
        title={`${count} 条日志 · ${cell.classificationCount} 个归类`}
        onClick={() => onOpenChange(open ? null : cellKey)}
      >
        <strong>{count}</strong>
        {detail && <small>{detail}</small>}
      </button>
      {open && (
        <Popover
          open
          anchorRef={anchorRef}
          ariaLabel={`${userName} ${cell.date} 工作日志明细`}
          className="work-logs-report-popover"
          onClose={close}
          maxHeight={420}
          minWidth={380}
        >
          <header className="work-logs-report-popover-header">
            <div>
              <strong>{userName}</strong>
              <span>{cell.date} · {count} 条日志</span>
            </div>
            <IconButton
              data-autofocus="true"
              icon={X}
              label="关闭日志明细"
              onClick={() => {
                close();
                anchorRef.current?.focus({ preventScroll: true });
              }}
            />
          </header>
          <WorkLogReportEntries cell={cell} onClose={close} />
        </Popover>
      )}
    </>
  );
}
