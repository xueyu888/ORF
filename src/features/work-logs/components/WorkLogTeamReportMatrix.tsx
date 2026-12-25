import {
  type CSSProperties,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { registerOverlayEscape } from "../../../components/primitives/overlayUtils";
import { UserAvatar } from "../../../components/UserAvatar";
import type { WorkLogReport, WorkLogReportDayCell } from "../../../types/orf";
import {
  formatWorkLogDurationMinutes,
  formatWorkLogProgressEstimate,
} from "../workLogEditorModel";
import { WorkLogMarkdown } from "./WorkLogEntryPrimitives";
import {
  WorkLogTeamReportMobileCards,
  useWorkLogTeamMobileViewport,
} from "./WorkLogTeamReportMobileCards";
import {
  dateRangeValues,
  formatActivityTime,
  shortWeekdayLabel,
  todayValue,
  workLogReportCellKey,
  workLogReportCellTitle,
  workLogReportDensity,
  type WorkLogReportCellPopoverState,
} from "./shared";

export type WorkLogTeamReportDaySlot = {
  cell?: WorkLogReportDayCell;
  date: string;
};

export type WorkLogTeamReportUserRow = {
  activeCells: WorkLogReportDayCell[];
  days: WorkLogTeamReportDaySlot[];
  user: WorkLogReport["users"][number];
};

export type WorkLogTeamReportMatrixModel = {
  days: string[];
  dayTotals: number[];
  rows: WorkLogTeamReportUserRow[];
};

export function buildWorkLogTeamReportMatrixModel(
  report: WorkLogReport,
  cellsByKey: Map<string, WorkLogReportDayCell>,
): WorkLogTeamReportMatrixModel {
  const days = dateRangeValues(report.from, report.to);
  const dayTotals = days.map((date) =>
    report.cells
      .filter((cell) => cell.date === date)
      .reduce((sum, cell) => sum + cell.entryCount, 0),
  );
  const rows: WorkLogTeamReportUserRow[] = report.users.map((user) => {
    const userDays = days.map((date) => ({
      cell: cellsByKey.get(workLogReportCellKey(user.id, date)),
      date,
    }));
    return {
      activeCells: userDays
        .map((slot) => slot.cell)
        .filter((cell): cell is WorkLogReportDayCell => Boolean(cell && cell.entryCount > 0)),
      days: userDays,
      user,
    };
  });
  return {
    days,
    dayTotals,
    rows,
  };
}

function useWorkLogReportCellPopover() {
  const [openCell, setOpenCell] =
    useState<WorkLogReportCellPopoverState | null>(null);

  const openReportCell = useCallback(
    (cell: WorkLogReportDayCell, userName: string, anchor: HTMLElement) => {
      if (cell.entryCount <= 0) return;
      const rect = anchor.getBoundingClientRect();
      setOpenCell({
        key: workLogReportCellKey(cell.userId, cell.date),
        cell,
        userName,
        rect: {
          height: rect.height,
          left: rect.left,
          top: rect.top,
          width: rect.width,
        },
      });
    },
    [],
  );

  const closeReportCell = useCallback(() => {
    setOpenCell(null);
  }, []);

  const isPopoverOpen = openCell !== null;

  useEffect(() => {
    if (!isPopoverOpen) return undefined;
    return registerOverlayEscape(() => setOpenCell(null));
  }, [isPopoverOpen]);

  useEffect(() => {
    if (!openCell) return undefined;

    const closeOnPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target?.closest("[data-work-log-report-popover-root='true']") ||
        target?.closest(`[data-work-log-cell-key='${openCell.key}']`)
      ) {
        return;
      }
      setOpenCell(null);
    };
    const closeOnViewportChange = (event: Event) => {
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest("[data-work-log-report-popover-root='true']")
      ) {
        return;
      }
      setOpenCell(null);
    };

    document.addEventListener("pointerdown", closeOnPointerDown);
    window.addEventListener("resize", closeOnViewportChange);
    window.addEventListener("scroll", closeOnViewportChange, true);
    return () => {
      document.removeEventListener("pointerdown", closeOnPointerDown);
      window.removeEventListener("resize", closeOnViewportChange);
      window.removeEventListener("scroll", closeOnViewportChange, true);
    };
  }, [openCell]);

  return {
    closeReportCell,
    openCell,
    openReportCell,
  };
}

export type WorkLogTeamReportMatrixProps = {
  cellsByKey: Map<string, WorkLogReportDayCell>;
  report: WorkLogReport;
};

export function WorkLogTeamReportMatrix({
  cellsByKey,
  report,
}: WorkLogTeamReportMatrixProps) {
  const isMobileViewport = useWorkLogTeamMobileViewport();
  const { closeReportCell, openCell, openReportCell } =
    useWorkLogReportCellPopover();
  const model = useMemo(
    () => buildWorkLogTeamReportMatrixModel(report, cellsByKey),
    [cellsByKey, report],
  );

  useEffect(() => {
    if (isMobileViewport && openCell) {
      closeReportCell();
    }
  }, [closeReportCell, isMobileViewport, openCell]);

  return (
    <div className="work-logs-team-report">
      {isMobileViewport ? (
        <WorkLogTeamReportMobileCards model={model} report={report} />
      ) : (
        <>
          <WorkLogTeamMatrixDesktopGrid
            model={model}
            onOpenCell={openReportCell}
            report={report}
          />
          {openCell && (
            <WorkLogReportCellPopover
              onClose={closeReportCell}
              state={openCell}
            />
          )}
        </>
      )}
    </div>
  );
}

function WorkLogTeamMatrixDesktopGrid({
  model,
  onOpenCell,
  report,
}: {
  model: WorkLogTeamReportMatrixModel;
  onOpenCell: (
    cell: WorkLogReportDayCell,
    userName: string,
    anchor: HTMLElement,
  ) => void;
  report: WorkLogReport;
}) {
  const gridStyle = {
    gridTemplateColumns: `minmax(168px, 210px) repeat(${model.days.length}, minmax(54px, 1fr))`,
  };

  return (
    <div className="work-logs-team-matrix" style={gridStyle}>
      <div className="work-logs-team-matrix-corner">成员</div>
      {model.days.map((date) => (
        <div
          className="work-logs-team-matrix-day"
          data-today={date === todayValue()}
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
              key={`${user.id}:${date}`}
              onOpen={onOpenCell}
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
  onOpen,
  userName,
}: {
  cell?: WorkLogReportDayCell;
  onOpen: (
    cell: WorkLogReportDayCell,
    userName: string,
    anchor: HTMLElement,
  ) => void;
  userName: string;
}) {
  const count = cell?.entryCount ?? 0;
  if (!cell || count <= 0) {
    return (
      <div
        className="work-logs-team-cell"
        data-density={workLogReportDensity(count)}
        title={workLogReportCellTitle(cell)}
      >
        <span>-</span>
      </div>
    );
  }

  const cellKey = workLogReportCellKey(cell.userId, cell.date);
  return (
    <button
      type="button"
      aria-label={`${userName} ${cell.date} 的 ${count} 条工作日志`}
      className="work-logs-team-cell"
      data-work-log-cell-key={cellKey}
      data-density={workLogReportDensity(count)}
      title={workLogReportCellTitle(cell)}
      onClick={(event) => onOpen(cell, userName, event.currentTarget)}
      onFocus={(event) => onOpen(cell, userName, event.currentTarget)}
      onMouseEnter={(event) => onOpen(cell, userName, event.currentTarget)}
    >
      <strong>{count}</strong>
      {cell.totalDurationMinutes > 0 ? (
        <small>{formatWorkLogDurationMinutes(cell.totalDurationMinutes)}</small>
      ) : (
        formatWorkLogProgressEstimate(cell.latestRemainingEstimatePercent) && (
          <small>{formatWorkLogProgressEstimate(cell.latestRemainingEstimatePercent, { compact: true })}</small>
        )
      )}
    </button>
  );
}

export function WorkLogReportCellPopover({
  onClose,
  state,
}: {
  onClose: () => void;
  state: WorkLogReportCellPopoverState;
}) {
  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      className="work-logs-report-popover"
      data-work-log-report-popover-root="true"
      role="dialog"
      aria-label={`${state.userName} ${state.cell.date} 工作日志明细`}
      style={workLogReportPopoverStyle(state.rect)}
    >
      <header className="work-logs-report-popover-header">
        <div>
          <strong>{state.userName}</strong>
          <span>
            {state.cell.date} · {state.cell.entryCount} 条日志
          </span>
        </div>
        <button type="button" onClick={onClose} aria-label="关闭日志明细">
          ×
        </button>
      </header>
      <div className="work-logs-report-popover-list">
        {state.cell.entries.map((entry) => (
          <article className="work-logs-report-popover-entry" key={entry.id}>
            <div className="work-logs-report-popover-entry-meta">
              <span>{entry.classificationTitle}</span>
              <time>{formatActivityTime(entry.updatedAt)}</time>
              {entry.durationMinutes !== null &&
                entry.durationMinutes !== undefined && (
                  <em className="work-logs-duration-pill">
                    {formatWorkLogDurationMinutes(entry.durationMinutes)}
                  </em>
                )}
              {formatWorkLogProgressEstimate(entry.remainingEstimatePercent) && (
                <em>{formatWorkLogProgressEstimate(entry.remainingEstimatePercent)}</em>
              )}
            </div>
            <WorkLogMarkdown body={entry.bodyMarkdown} />
          </article>
        ))}
      </div>
    </div>,
    document.body,
  );
}

function workLogReportPopoverStyle(
  rect: WorkLogReportCellPopoverState["rect"],
): CSSProperties {
  const viewportWidth =
    typeof window === "undefined" ? 1024 : window.innerWidth;
  const viewportHeight =
    typeof window === "undefined" ? 768 : window.innerHeight;
  const padding = 12;
  const gap = 8;
  const width = Math.min(380, viewportWidth - padding * 2);
  const left = Math.min(
    Math.max(padding, rect.left + rect.width / 2 - width / 2),
    Math.max(padding, viewportWidth - width - padding),
  );
  const preferredTop = rect.top + rect.height + gap;
  const maxHeight = Math.min(420, viewportHeight - padding * 2);
  const top =
    preferredTop + 240 <= viewportHeight - padding
      ? preferredTop
      : Math.max(padding, rect.top - maxHeight - gap);

  return {
    left,
    maxHeight,
    top,
    width,
  };
}
