import { ArrowRight } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { EmptyState } from "../../../components/primitives";
import { UserAvatar } from "../../../components/UserAvatar";
import type { WorkLogReport, WorkLogReportDayCell } from "../../../types/orf";
import { selectDefaultWorkLogActiveCell } from "../workLogReportModel";
import { WorkLogReportEntries } from "./WorkLogEntryPrimitives";
import {
  monthCalendarSlots,
  shortWeekdayLabel,
  todayValue,
  weekdayLabels,
  workLogReportCellKey,
  workLogReportCellTitle,
} from "./shared";

export type WorkLogPersonalCalendarProps = {
  cellsByKey: Map<string, WorkLogReportDayCell>;
  month: string;
  user: WorkLogReport["users"][number] | null;
};

export function WorkLogPersonalCalendar({
  cellsByKey,
  month,
  user,
}: WorkLogPersonalCalendarProps) {
  const slots = monthCalendarSlots(month);
  const today = todayValue();
  const cellForDate = (date: string) => user ? cellsByKey.get(workLogReportCellKey(user.id, date)) : undefined;
  const [selectedDate, setSelectedDate] = useState(() => {
    if (today.startsWith(month)) return today;
    const activeCells = Array.from(cellsByKey.values()).filter(
      (cell) => cell.userId === user?.id && cell.entryCount > 0,
    );
    return selectDefaultWorkLogActiveCell(activeCells)?.date ?? `${month}-01`;
  });
  const selectedCell = cellForDate(selectedDate);

  return (
    <section className="work-logs-personal-report">
      <div className="work-logs-personal-report-heading">
        <h3>{user?.name ?? "个人"}的月度记录</h3>
        {user && (
          <div className="work-logs-personal-report-user">
            <UserAvatar avatarUrl={user.avatarUrl} frame={false} name={user.name} size="sm" />
            <span>{user.activeDays} 天有记录</span>
          </div>
        )}
      </div>
      <div className="work-logs-calendar-grid" role="group" aria-label="个人工作日志月历">
        {weekdayLabels.map((label) => (
          <span className="work-logs-calendar-weekday" key={label}>{label}</span>
        ))}
        {slots.map(({ date }, index) => {
          if (!date) return <span key={index} aria-hidden="true" />;
          const cell = cellForDate(date);
          const summary = workLogReportCellTitle(cell);
          return (
            <button
              key={date}
              type="button"
              className="work-logs-calendar-day"
              aria-pressed={selectedDate === date}
              aria-current={date === today ? "date" : undefined}
              aria-label={`${date} 周${shortWeekdayLabel(date)}，${summary}`}
              title={summary}
              onClick={() => setSelectedDate(date)}
            >
              {Number(date.slice(8))}
              {cell && cell.entryCount > 0 && (
                <span className="work-logs-calendar-count">{cell.entryCount} 条</span>
              )}
            </button>
          );
        })}
      </div>
      <section className="work-logs-calendar-detail" aria-label="选中日明细">
        <header>
          <h3 aria-live="polite">{selectedDate} · 周{shortWeekdayLabel(selectedDate)}</h3>
          <Link to={`/work-logs?view=today&date=${selectedDate}`}>
            查看当日日志
            <ArrowRight size={14} />
          </Link>
        </header>
        {selectedCell?.entryCount ? (
          <WorkLogReportEntries cell={selectedCell} />
        ) : (
          <EmptyState compact title="当天还没有提交记录" />
        )}
      </section>
    </section>
  );
}
