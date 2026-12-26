import { ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { EmptyState, Sheet } from "../../../components/primitives";
import { Button } from "../../../components/ui";
import { UserAvatar } from "../../../components/UserAvatar";
import type { WorkLogReport, WorkLogReportDayCell } from "../../../types/orf";
import {
  formatWorkLogDurationMinutes,
  formatWorkLogProgressEstimate,
  workLogProgressEstimatePercentFromRemaining,
} from "../workLogEditorModel";
import {
  resolveWorkLogActiveDayNeighbors,
  selectDefaultWorkLogActiveCell,
  type WorkLogTeamReportMatrixModel,
  type WorkLogTeamReportUserRow,
} from "../workLogReportModel";
import { WorkLogReportEntries } from "./WorkLogEntryPrimitives";
import {
  formatOptionalPercent,
  shortWeekdayLabel,
  todayValue,
  workLogReportDensity,
} from "./shared";

export const workLogTeamMobileViewportQuery = "(max-width: 640px)";

function isWorkLogTeamMobileViewport() {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia(workLogTeamMobileViewportQuery).matches
  );
}

export function useWorkLogTeamMobileViewport() {
  const [mobile, setMobile] = useState(isWorkLogTeamMobileViewport);

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return undefined;
    }
    const query = window.matchMedia(workLogTeamMobileViewportQuery);
    const sync = () => setMobile(query.matches);
    sync();

    if (typeof query.addEventListener === "function") {
      query.addEventListener("change", sync);
      return () => query.removeEventListener("change", sync);
    }

    query.addListener(sync);
    return () => query.removeListener(sync);
  }, []);

  return mobile;
}

export type WorkLogMemberCompletionSummary = {
  activeDays: number;
  badgeLabel: string;
  completionPercent: number;
  tone: "active" | "empty";
  totalDays: number;
};

export function workLogMemberCompletionSummary(
  row: WorkLogTeamReportUserRow,
  totalDays: number,
): WorkLogMemberCompletionSummary {
  const safeTotalDays = Math.max(0, totalDays);
  const activeDays = Math.max(0, row.user.activeDays);
  const completionPercent =
    safeTotalDays > 0
      ? Math.min(100, Math.round((activeDays / safeTotalDays) * 100))
      : 0;

  if (activeDays <= 0) {
    return {
      activeDays: 0,
      badgeLabel: "未记录",
      completionPercent: 0,
      tone: "empty",
      totalDays: safeTotalDays,
    };
  }

  return {
    activeDays,
    badgeLabel:
      safeTotalDays > 0
        ? `${activeDays}/${safeTotalDays} 天 · ${completionPercent}%`
        : `${activeDays} 天`,
    completionPercent,
    tone: "active",
    totalDays: safeTotalDays,
  };
}

type MobileReportSheetSelection = {
  date: string;
  userId: string;
};

export type WorkLogTeamReportMobileCardsProps = {
  model: WorkLogTeamReportMatrixModel;
  report: WorkLogReport;
  today?: string;
};

export function WorkLogTeamReportMobileCards({
  model,
  report,
  today = todayValue(),
}: WorkLogTeamReportMobileCardsProps) {
  const [expandedUserIds, setExpandedUserIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [sheetSelection, setSheetSelection] =
    useState<MobileReportSheetSelection | null>(null);

  useEffect(() => {
    setSheetSelection(null);
  }, [report.from, report.to]);

  const totalDays = model.days.length;
  const allExpanded =
    model.rows.length > 0 &&
    model.rows.every((row) => expandedUserIds.has(row.user.id));

  const toggleUserExpanded = (userId: string) => {
    setExpandedUserIds((current) => {
      const next = new Set(current);
      if (next.has(userId)) {
        next.delete(userId);
      } else {
        next.add(userId);
      }
      return next;
    });
  };

  const toggleAllUsers = () => {
    setExpandedUserIds(
      allExpanded ? new Set() : new Set(model.rows.map((row) => row.user.id)),
    );
  };

  const openMemberDaySheet = (userId: string, date: string) => {
    setSheetSelection({ date, userId });
  };

  const openMemberLatestSheet = (row: WorkLogTeamReportUserRow) => {
    const latestCell = selectDefaultWorkLogActiveCell(row.activeCells);
    if (!latestCell) return;
    setSheetSelection({ date: latestCell.date, userId: row.user.id });
  };

  const closeSheet = () => {
    setSheetSelection(null);
  };

  const resolvedSheet = useMemo(() => {
    if (!sheetSelection) return null;
    const row = model.rows.find((item) => item.user.id === sheetSelection.userId);
    if (!row || row.activeCells.length === 0) return null;
    const cell =
      row.activeCells.find((item) => item.date === sheetSelection.date) ??
      selectDefaultWorkLogActiveCell(row.activeCells);
    if (!cell) return null;
    return {
      cell,
      row,
    };
  }, [model.rows, sheetSelection]);

  if (model.rows.length === 0) {
    return (
      <EmptyState compact title="当前统计周期内暂无团队成员数据" />
    );
  }

  return (
    <div
      className="work-logs-team-mobile"
      aria-label="团队工作日志成员汇总卡片"
    >
      <div className="work-logs-team-mobile-bar">
        <div className="work-logs-team-mobile-bar-copy">
          <strong>
            {report.totals.usersWithEntries}/{report.users.length} 人有记录
          </strong>
          <span>
            共 {report.totals.totalEntries} 条 · 覆盖 {report.totals.activeDays}{" "}
            天
          </span>
        </div>
        {model.rows.length > 1 && (
          <Button size="sm" variant="secondary" onClick={toggleAllUsers}>
            {allExpanded ? "全部收起" : "全部展开"}
          </Button>
        )}
      </div>

      <div className="work-logs-team-mobile-list">
        {model.rows.map((row) => (
          <WorkLogTeamMobileMemberCard
            key={row.user.id}
            expanded={expandedUserIds.has(row.user.id)}
            onOpenDay={(date) => openMemberDaySheet(row.user.id, date)}
            onOpenLatest={() => openMemberLatestSheet(row)}
            onToggle={() => toggleUserExpanded(row.user.id)}
            row={row}
            today={today}
            totalDays={totalDays}
          />
        ))}
      </div>

      <WorkLogTeamReportDaySheet
        cell={resolvedSheet?.cell ?? null}
        onClose={closeSheet}
        onSelectDate={(date) => {
          if (!resolvedSheet) return;
          setSheetSelection({ date, userId: resolvedSheet.row.user.id });
        }}
        row={resolvedSheet?.row ?? null}
      />
    </div>
  );
}

function WorkLogTeamMobileMemberCard({
  expanded,
  onOpenDay,
  onOpenLatest,
  onToggle,
  row,
  today,
  totalDays,
}: {
  expanded: boolean;
  onOpenDay: (date: string) => void;
  onOpenLatest: () => void;
  onToggle: () => void;
  row: WorkLogTeamReportUserRow;
  today: string;
  totalDays: number;
}) {
  const completion = workLogMemberCompletionSummary(row, totalDays);
  const durationLabel = formatWorkLogDurationMinutes(
    row.user.totalDurationMinutes,
  );
  const avgProgressLabel = formatOptionalPercent(
    workLogProgressEstimatePercentFromRemaining(
      row.user.averageRemainingEstimatePercent,
    ),
  );
  const hasEntries = row.activeCells.length > 0;

  return (
    <article className="work-logs-team-mobile-card">
      <div className="work-logs-team-mobile-card-head">
        <button
          type="button"
          className="work-logs-team-mobile-card-trigger"
          aria-expanded={expanded}
          onClick={onToggle}
        >
          <UserAvatar
            avatarUrl={row.user.avatarUrl}
            frame={false}
            name={row.user.name}
            size="sm"
          />
          <span className="work-logs-team-mobile-user-copy">
            <span className="work-logs-team-mobile-user-topline">
              <strong>{row.user.name}</strong>
              <span
                className="work-logs-team-mobile-completion-badge"
                data-tone={completion.tone}
              >
                {completion.badgeLabel}
              </span>
            </span>
            <span className="work-logs-team-mobile-user-meta">
              {row.user.totalEntries} 条日志
              {row.user.coveredClassificationCount > 0
                ? ` · ${row.user.coveredClassificationCount} 个归类`
                : ""}
            </span>
          </span>
          <ChevronDown
            size={18}
            className="work-logs-team-mobile-chevron"
            aria-hidden="true"
          />
        </button>

        {hasEntries && (
          <Button
            size="sm"
            variant="secondary"
            aria-label={`查看 ${row.user.name} 的工作日志明细`}
            onClick={onOpenLatest}
          >
            全部明细
          </Button>
        )}
      </div>

      {expanded && (
        <div className="work-logs-team-mobile-card-body">
          <div className="work-logs-team-mobile-stats">
            <div className="work-logs-team-mobile-stat">
              <span>记录天数</span>
              <strong>
                {row.user.activeDays}/{totalDays} 天
              </strong>
            </div>
            <div className="work-logs-team-mobile-stat">
              <span>记录时间</span>
              <strong>{durationLabel || "--"}</strong>
            </div>
            <div className="work-logs-team-mobile-stat">
              <span>平均进度</span>
              <strong>{avgProgressLabel}</strong>
            </div>
          </div>

          <div
            className="work-logs-team-mobile-month-grid"
            aria-label={`${row.user.name} 全月日志分布`}
          >
            {row.days.map(({ cell, date }) => {
              const count = cell?.entryCount ?? 0;
              const isToday = date === today;
              const isFuture = date > today;
              const dayNumber = Number(date.slice(8, 10));
              if (!cell || count <= 0) {
                return (
                  <div
                    key={date}
                    className="work-logs-team-mobile-month-cell"
                    data-density="empty"
                    data-future={isFuture ? "true" : "false"}
                    data-today={isToday ? "true" : "false"}
                  >
                    <span>{dayNumber}</span>
                    <small>周{shortWeekdayLabel(date)}</small>
                  </div>
                );
              }
              return (
                <button
                  key={date}
                  type="button"
                  className="work-logs-team-mobile-month-cell"
                  data-density={workLogReportDensity(count)}
                  data-future={isFuture ? "true" : "false"}
                  data-today={isToday ? "true" : "false"}
                  aria-label={`${row.user.name} ${date} 的 ${count} 条工作日志`}
                  onClick={() => onOpenDay(date)}
                >
                  <span>{dayNumber}</span>
                  <small>周{shortWeekdayLabel(date)}</small>
                  <strong>{count}条</strong>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </article>
  );
}

function WorkLogTeamReportDaySheet({
  cell,
  onClose,
  onSelectDate,
  row,
}: {
  cell: WorkLogReportDayCell | null;
  onClose: () => void;
  onSelectDate: (date: string) => void;
  row: WorkLogTeamReportUserRow | null;
}) {
  const open = Boolean(row && cell);
  const activeCells = row?.activeCells ?? [];
  const { nextCell, previousCell: prevCell } = cell
    ? resolveWorkLogActiveDayNeighbors(activeCells, cell.date)
    : { nextCell: null, previousCell: null };

  const subtitleParts: string[] = [];
  if (cell) {
    subtitleParts.push(`周${shortWeekdayLabel(cell.date)}`);
    subtitleParts.push(`${cell.entryCount} 条日志`);
    subtitleParts.push(`${cell.classificationCount} 个归类`);
    if (cell.totalDurationMinutes > 0) {
      subtitleParts.push(
        formatWorkLogDurationMinutes(cell.totalDurationMinutes),
      );
    }
    const progress = formatWorkLogProgressEstimate(
      cell.latestRemainingEstimatePercent,
    );
    if (progress) {
      subtitleParts.push(progress);
    }
  }

  return (
    <Sheet
      open={open}
      onClose={onClose}
      side="bottom"
      responsiveBottomOnMobile
      closeLabel="关闭日志明细"
      title={row && cell ? `${row.user.name} · ${cell.date}` : undefined}
      subtitle={subtitleParts.length > 0 ? subtitleParts.join(" · ") : undefined}
      className="work-logs-mobile-report-sheet"
      footer={
        cell ? (
          <>
            {activeCells.length > 1 && (
              <>
                <Button
                  variant="secondary"
                  disabled={!prevCell}
                  aria-label="上一有记录日期"
                  onClick={() => prevCell && onSelectDate(prevCell.date)}
                >
                  <ChevronLeft size={16} aria-hidden="true" />
                  上一天
                </Button>
                <Button
                  variant="secondary"
                  disabled={!nextCell}
                  aria-label="下一有记录日期"
                  onClick={() => nextCell && onSelectDate(nextCell.date)}
                >
                  下一天
                  <ChevronRight size={16} aria-hidden="true" />
                </Button>
              </>
            )}
            <Button variant="secondary" onClick={onClose}>关闭</Button>
          </>
        ) : null
      }
    >
      {row && cell && (
        <div className="work-logs-mobile-sheet-content">
          {activeCells.length > 1 && (
            <div
              className="work-logs-mobile-sheet-day-tabs"
              role="group"
              aria-label={`切换 ${row.user.name} 的日志日期`}
            >
              {activeCells.map((dayCell) => {
                const selected = dayCell.date === cell.date;
                return (
                  <button
                    key={dayCell.date}
                    type="button"
                    className="work-logs-mobile-sheet-day-tab"
                    aria-pressed={selected}
                    onClick={() => onSelectDate(dayCell.date)}
                  >
                    <span>
                      {dayCell.date.slice(5)} 周{shortWeekdayLabel(dayCell.date)}
                    </span>
                    <strong>{dayCell.entryCount}条</strong>
                  </button>
                );
              })}
            </div>
          )}

          {cell.classifications.length > 0 && (
            <div className="work-logs-mobile-sheet-classifications">
              {cell.classifications.map((classification) => (
                <span
                  key={`${classification.kind}:${classification.objectiveId ?? classification.categoryId ?? classification.title}`}
                >
                  {classification.title} · {classification.entryCount}条
                </span>
              ))}
            </div>
          )}

          <WorkLogReportEntries cell={cell} onClose={onClose} />
        </div>
      )}
    </Sheet>
  );
}
