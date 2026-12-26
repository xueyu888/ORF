import type { WorkLogReport, WorkLogReportDayCell } from "../../types/orf";
import {
  dateRangeValues,
  todayValue,
  workLogReportCellKey,
} from "./components/shared";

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

export function orderWorkLogReportDays(
  from: string,
  to: string,
  today = todayValue(),
): string[] {
  const dates = dateRangeValues(from, to);
  const elapsedAndToday: string[] = [];
  const future: string[] = [];

  for (const date of dates) {
    if (date <= today) {
      elapsedAndToday.push(date);
    } else {
      future.push(date);
    }
  }

  elapsedAndToday.reverse();
  return [...elapsedAndToday, ...future];
}

export function buildWorkLogTeamReportMatrixModel(
  report: WorkLogReport,
  cellsByKey: Map<string, WorkLogReportDayCell>,
  today = todayValue(),
): WorkLogTeamReportMatrixModel {
  const days = orderWorkLogReportDays(report.from, report.to, today);
  const totalsByDate = new Map<string, number>();
  for (const cell of report.cells) {
    totalsByDate.set(cell.date, (totalsByDate.get(cell.date) ?? 0) + cell.entryCount);
  }
  const dayTotals = days.map((date) => totalsByDate.get(date) ?? 0);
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

export function selectDefaultWorkLogActiveCell(
  activeCells: readonly WorkLogReportDayCell[],
): WorkLogReportDayCell | null {
  return activeCells.reduce<WorkLogReportDayCell | null>(
    (latest, cell) => (!latest || cell.date > latest.date ? cell : latest),
    null,
  );
}

export function resolveWorkLogActiveDayNeighbors(
  activeCells: readonly WorkLogReportDayCell[],
  selectedDate: string,
): {
  nextCell: WorkLogReportDayCell | null;
  previousCell: WorkLogReportDayCell | null;
} {
  const chronological = [...activeCells].sort((left, right) =>
    left.date.localeCompare(right.date),
  );
  const selectedIndex = chronological.findIndex(
    (cell) => cell.date === selectedDate,
  );
  if (selectedIndex < 0) {
    return { nextCell: null, previousCell: null };
  }
  return {
    nextCell: chronological[selectedIndex + 1] ?? null,
    previousCell: chronological[selectedIndex - 1] ?? null,
  };
}
