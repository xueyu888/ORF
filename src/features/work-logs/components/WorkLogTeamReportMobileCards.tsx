import {
  CalendarDays,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  FileText,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { Sheet } from "../../../components/primitives";
import { Button, actionButtonClassName } from "../../../components/ui";
import { UserAvatar } from "../../../components/UserAvatar";
import type { WorkLogReport, WorkLogReportDayCell } from "../../../types/orf";
import {
  formatWorkLogDurationMinutes,
  formatWorkLogProgressEstimate,
  workLogProgressEstimatePercentFromRemaining,
} from "../workLogEditorModel";
import { WorkLogMarkdown } from "./WorkLogEntryPrimitives";
import type {
  WorkLogTeamReportMatrixModel,
  WorkLogTeamReportUserRow,
} from "./WorkLogTeamReportMatrix";
import {
  formatActivityTime,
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
};

export function WorkLogTeamReportMobileCards({
  model,
  report,
}: WorkLogTeamReportMobileCardsProps) {
  const [expandedUserIds, setExpandedUserIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [sheetSelection, setSheetSelection] =
    useState<MobileReportSheetSelection | null>(null);

  useEffect(() => {
    setSheetSelection(null);
  }, [report.from, report.to]);

  const today = todayValue();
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
    const latestCell = row.activeCells[row.activeCells.length - 1];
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
    const activeIndex = row.activeCells.findIndex(
      (cell) => cell.date === sheetSelection.date,
    );
    const resolvedIndex =
      activeIndex >= 0 ? activeIndex : row.activeCells.length - 1;
    const cell = row.activeCells[resolvedIndex];
    if (!cell) return null;
    return {
      activeIndex: resolvedIndex,
      cell,
      row,
    };
  }, [model.rows, sheetSelection]);

  if (model.rows.length === 0) {
    return (
      <div className="work-logs-team-mobile-empty">
        当前统计周期内暂无团队成员数据
      </div>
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
          <button
            type="button"
            className="work-logs-team-mobile-toggle-all"
            onClick={toggleAllUsers}
          >
            {allExpanded ? "全部收起" : "全部展开"}
          </button>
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
        activeIndex={resolvedSheet?.activeIndex ?? 0}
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
    <article
      className="work-logs-team-mobile-card"
      data-expanded={expanded ? "true" : "false"}
      data-has-entries={hasEntries ? "true" : "false"}
    >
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
              {durationLabel ? ` · ${durationLabel}` : ""}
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
          <button
            type="button"
            className="work-logs-team-mobile-detail-btn"
            aria-label={`查看 ${row.user.name} 的工作日志明细`}
            onClick={onOpenLatest}
          >
            <FileText size={16} aria-hidden="true" />
            <span>明细</span>
          </button>
        )}
      </div>

      {hasEntries ? (
        <div
          className="work-logs-team-mobile-chip-strip"
          role="group"
          aria-label={`${row.user.name} 有日志的日期`}
        >
          {row.activeCells.map((cell) => {
            const cellDuration = formatWorkLogDurationMinutes(
              cell.totalDurationMinutes,
            );
            const cellProgress = formatWorkLogProgressEstimate(
              cell.latestRemainingEstimatePercent,
              { compact: true },
            );
            const extraTag = cellDuration || cellProgress;
            return (
              <button
                key={cell.date}
                type="button"
                className="work-logs-team-mobile-day-chip"
                data-density={workLogReportDensity(cell.entryCount)}
                data-today={cell.date === today ? "true" : "false"}
                aria-label={`${row.user.name} ${cell.date} 的 ${cell.entryCount} 条工作日志`}
                onClick={() => onOpenDay(cell.date)}
              >
                <span className="work-logs-team-mobile-day-chip-date">
                  <strong>{Number(cell.date.slice(8, 10))}日</strong>
                  <small>周{shortWeekdayLabel(cell.date)}</small>
                </span>
                <span className="work-logs-team-mobile-day-chip-count">
                  {cell.entryCount}条{extraTag ? ` · ${extraTag}` : ""}
                </span>
              </button>
            );
          })}
        </div>
      ) : (
        <div className="work-logs-team-mobile-no-logs">
          本月暂无工作日志记录
        </div>
      )}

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
              const dayNumber = Number(date.slice(8, 10));
              if (!cell || count <= 0) {
                return (
                  <div
                    key={date}
                    className="work-logs-team-mobile-month-cell"
                    data-density="empty"
                    data-today={isToday ? "true" : "false"}
                  >
                    <span>{dayNumber}</span>
                    <small>-</small>
                  </div>
                );
              }
              return (
                <button
                  key={date}
                  type="button"
                  className="work-logs-team-mobile-month-cell work-logs-team-mobile-month-cell-active"
                  data-density={workLogReportDensity(count)}
                  data-today={isToday ? "true" : "false"}
                  aria-label={`${row.user.name} ${date} 的 ${count} 条工作日志`}
                  onClick={() => onOpenDay(date)}
                >
                  <span>{dayNumber}</span>
                  <strong>{count}条</strong>
                </button>
              );
            })}
          </div>

          {hasEntries && (
            <button
              type="button"
              className="work-logs-team-mobile-open-sheet-btn"
              onClick={onOpenLatest}
            >
              <CalendarDays size={16} aria-hidden="true" />
              <span>
                查看 {row.user.name} 的全部 {row.user.totalEntries} 条日志明细
              </span>
            </button>
          )}
        </div>
      )}
    </article>
  );
}

function WorkLogTeamReportDaySheet({
  activeIndex,
  cell,
  onClose,
  onSelectDate,
  row,
}: {
  activeIndex: number;
  cell: WorkLogReportDayCell | null;
  onClose: () => void;
  onSelectDate: (date: string) => void;
  row: WorkLogTeamReportUserRow | null;
}) {
  const open = Boolean(row && cell);
  const activeCells = row?.activeCells ?? [];
  const prevCell = activeIndex > 0 ? activeCells[activeIndex - 1] : null;
  const nextCell =
    activeIndex >= 0 && activeIndex < activeCells.length - 1
      ? activeCells[activeIndex + 1]
      : null;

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
      bodyClassName="work-logs-mobile-report-sheet-body"
      footer={
        cell ? (
          <div className="work-logs-mobile-sheet-footer">
            {activeCells.length > 1 && (
              <div className="work-logs-mobile-sheet-nav">
                <button
                  type="button"
                  className="work-logs-mobile-sheet-nav-btn"
                  disabled={!prevCell}
                  aria-label="上一有记录日期"
                  onClick={() => prevCell && onSelectDate(prevCell.date)}
                >
                  <ChevronLeft size={16} aria-hidden="true" />
                  <span>上一天</span>
                </button>
                <button
                  type="button"
                  className="work-logs-mobile-sheet-nav-btn"
                  disabled={!nextCell}
                  aria-label="下一有记录日期"
                  onClick={() => nextCell && onSelectDate(nextCell.date)}
                >
                  <span>下一天</span>
                  <ChevronRight size={16} aria-hidden="true" />
                </button>
              </div>
            )}
            <div className="work-logs-mobile-sheet-primary-actions">
              <Link
                className={actionButtonClassName({
                  className: "work-logs-mobile-sheet-action-btn",
                  variant: "primary",
                })}
                to={`/work-logs?view=today&date=${cell.date}`}
                onClick={onClose}
              >
                <CalendarDays size={16} aria-hidden="true" />
                <span>打开当天日志</span>
              </Link>
              <Button
                type="button"
                variant="secondary"
                className="work-logs-mobile-sheet-action-btn"
                onClick={onClose}
              >
                关闭
              </Button>
            </div>
          </div>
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
                  className="work-logs-mobile-sheet-classification-tag"
                >
                  {classification.title} · {classification.entryCount}条
                </span>
              ))}
            </div>
          )}

          <div className="work-logs-mobile-sheet-entries">
            {cell.entries.map((entry) => {
              const duration =
                entry.durationMinutes !== null &&
                entry.durationMinutes !== undefined
                  ? formatWorkLogDurationMinutes(entry.durationMinutes)
                  : "";
              const progress = formatWorkLogProgressEstimate(
                entry.remainingEstimatePercent,
              );
              return (
                <article
                  key={entry.id}
                  className="work-logs-mobile-sheet-entry"
                >
                  <div className="work-logs-mobile-sheet-entry-meta">
                    {entry.objectiveId ? (
                      <Link
                        className="work-logs-mobile-sheet-entry-title-link"
                        to={`/tasks#objective:${encodeURIComponent(entry.objectiveId)}`}
                        onClick={onClose}
                      >
                        {entry.classificationTitle}
                      </Link>
                    ) : (
                      <span className="work-logs-mobile-sheet-entry-title">
                        {entry.classificationTitle}
                      </span>
                    )}
                    <time>{formatActivityTime(entry.updatedAt)}</time>
                    {duration && (
                      <em className="work-logs-duration-pill">{duration}</em>
                    )}
                    {progress && (
                      <em className="work-logs-mobile-sheet-progress-pill">
                        {progress}
                      </em>
                    )}
                  </div>

                  <WorkLogMarkdown body={entry.bodyMarkdown} />

                  <div className="work-logs-mobile-sheet-entry-actions">
                    <Link
                      className="work-logs-mobile-sheet-entry-link"
                      to={`/work-logs?view=today&date=${cell.date}&entry=${encodeURIComponent(entry.id)}`}
                      onClick={onClose}
                    >
                      <ExternalLink size={14} aria-hidden="true" />
                      <span>定位该条日志</span>
                    </Link>
                  </div>
                </article>
              );
            })}
          </div>
        </div>
      )}
    </Sheet>
  );
}
