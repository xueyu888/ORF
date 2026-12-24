import { UserAvatar } from "../../../components/UserAvatar";
import type { WorkLogReport, WorkLogReportDayCell } from "../../../types/orf";
import {
  formatWorkLogDurationMinutes,
  formatWorkLogProgressEstimate,
} from "../workLogEditorModel";
import {
  monthCalendarSlots,
  todayValue,
  weekdayLabels,
  workLogReportCellKey,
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
  return (
    <div className="work-logs-personal-report">
      <div className="work-logs-personal-report-heading">
        <div>
          <h3>{user?.name ?? "个人"}的月度记录</h3>
          <p>按日期查看记录、归类、可选时间和目标进度估计</p>
        </div>
        {user && (
          <div className="work-logs-personal-report-user">
            <UserAvatar
              avatarUrl={user.avatarUrl}
              frame={false}
              name={user.name}
              size="sm"
            />
            <span>{user.activeDays} 天有记录</span>
          </div>
        )}
      </div>
      <div
        className="work-logs-calendar-grid"
        role="grid"
        aria-label="个人工作日志月历"
      >
        {weekdayLabels.map((label) => (
          <div className="work-logs-calendar-weekday" key={label}>
            {label}
          </div>
        ))}
        {slots.map((slot, index) => {
          const cell =
            slot.date && user
              ? cellsByKey.get(workLogReportCellKey(user.id, slot.date))
              : null;
          return (
            <div
              className="work-logs-calendar-day"
              data-empty={!slot.date || !cell || cell.entryCount === 0}
              data-today={slot.date === todayValue()}
              key={slot.date ?? `blank-${index}`}
            >
              {slot.date ? (
                <>
                  <div className="work-logs-calendar-day-head">
                    <span>{Number(slot.date.slice(8, 10))}</span>
                    {cell && cell.entryCount > 0 && (
                      <strong>{cell.entryCount}条</strong>
                    )}
                  </div>
                  {cell && cell.entryCount > 0 ? (
                    <div className="work-logs-calendar-day-body">
                      <div className="work-logs-calendar-day-meta">
                        <span>{cell.classificationCount} 个归类</span>
                        {cell.totalDurationMinutes > 0 && (
                          <span>
                            {formatWorkLogDurationMinutes(cell.totalDurationMinutes)}
                          </span>
                        )}
                        {formatWorkLogProgressEstimate(cell.latestRemainingEstimatePercent) && (
                          <span>
                            {formatWorkLogProgressEstimate(cell.latestRemainingEstimatePercent)}
                          </span>
                        )}
                      </div>
                      <div className="work-logs-calendar-objectives">
                        {cell.classifications.slice(0, 3).map((classification) => (
                          <span
                            key={`${classification.kind}:${classification.objectiveId ?? classification.categoryId ?? classification.title}`}
                          >
                            {classification.title}
                          </span>
                        ))}
                      </div>
                    </div>
                  ) : (
                    <div className="work-logs-calendar-empty-label">未写</div>
                  )}
                </>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
