import { clsx } from "clsx";
import { CalendarDays, ChevronLeft, ChevronRight } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useId, useLayoutEffect, useRef, useState } from "react";
import { localDateString } from "../utils/date";
import { Popover } from "./primitives/Popover";

export type DateCell = {
  date: Date;
  day: number;
  disabled: boolean;
  inMonth: boolean;
  isSelected: boolean;
  isToday: boolean;
  value: string;
};

export function buildDateGrid(displayMonth: Date, selectedValue: string, minValue?: string): DateCell[] {
  const monthStart = new Date(displayMonth.getFullYear(), displayMonth.getMonth(), 1);
  const mondayOffset = (monthStart.getDay() + 6) % 7;
  const gridStart = new Date(monthStart);
  gridStart.setDate(monthStart.getDate() - mondayOffset);
  const todayValue = localDateString(new Date());

  return Array.from({ length: 42 }, (_, index) => {
    const date = new Date(gridStart);
    date.setDate(gridStart.getDate() + index);
    const value = localDateString(date);

    return {
      date,
      day: date.getDate(),
      disabled: Boolean(minValue && value < minValue),
      inMonth: date.getMonth() === monthStart.getMonth(),
      isSelected: value === selectedValue,
      isToday: value === todayValue,
      value,
    };
  });
}

export function monthLabel(date: Date) {
  return `${date.getFullYear()}年${String(date.getMonth() + 1).padStart(2, "0")}月`;
}

export function DatePicker({
  ariaLabel,
  children,
  className,
  disabled = false,
  min,
  onChange,
  stopPropagation = false,
  title,
  triggerClassName,
  value,
}: {
  ariaLabel: string;
  children: ReactNode;
  className?: string;
  disabled?: boolean;
  min?: string;
  onChange: (value: string) => void;
  stopPropagation?: boolean;
  title?: string;
  triggerClassName?: string;
  value: string;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const dialogId = useId();

  function selectDate(nextValue: string) {
    if (disabled) return;
    triggerRef.current?.focus({ preventScroll: true });
    setOpen(false);
    if (nextValue !== value) onChange(nextValue);
  }

  return (
    <div
      className={clsx("orf-date-picker", open && "orf-date-picker-open", className)}
      data-no-row-edit={stopPropagation ? "true" : undefined}
      onClick={stopPropagation ? (event) => event.stopPropagation() : undefined}
      onDoubleClick={stopPropagation ? (event) => event.stopPropagation() : undefined}
    >
      <button
        ref={triggerRef}
        aria-controls={open ? dialogId : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={ariaLabel}
        className={clsx("orf-date-trigger", triggerClassName)}
        disabled={disabled}
        onClick={() => setOpen((current) => !current)}
        title={title}
        type="button"
      >
        {children}
      </button>
      <Popover
        anchorRef={triggerRef}
        ariaLabel={ariaLabel}
        className="orf-date-popover"
        id={dialogId}
        maxHeight={440}
        minWidth={0}
        viewportPadding={5}
        onClose={() => setOpen(false)}
        open={open}
      >
        <Calendar min={min} value={value} onSelect={selectDate} />
      </Popover>
    </div>
  );
}

function Calendar({ min, onSelect, value }: {
  min?: string;
  onSelect: (value: string) => void;
  value: string;
}) {
  const [cursor, setCursor] = useState(() => parseDateOnly(value));
  const activeDayRef = useRef<HTMLButtonElement>(null);
  const focusDay = useRef(false);
  const cells = buildDateGrid(cursor, value, min);
  const todayValue = localDateString(new Date());
  const cursorValue = localDateString(cursor);
  const active = cells.find((cell) => !cell.disabled && cell.value === cursorValue)
    ?? cells.find((cell) => !cell.disabled && cell.inMonth);

  useLayoutEffect(() => {
    if (focusDay.current) activeDayRef.current?.focus();
    focusDay.current = false;
  }, [cursor]);

  function moveDay(event: KeyboardEvent<HTMLDivElement>) {
    if (!active) return;
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[event.key];
    if (!step) return;
    event.preventDefault();
    event.stopPropagation();
    const next = new Date(active.date);
    next.setDate(next.getDate() + step);
    if (min && localDateString(next) < min) return;
    focusDay.current = true;
    setCursor(next);
  }

  return (
    <>
      <div className="orf-date-header">
        <button
          data-autofocus={!active || undefined}
          aria-label="上个月"
          className="orf-date-nav"
          onClick={() => setCursor(addMonths(cursor, -1))}
          type="button"
        >
          <ChevronLeft aria-hidden="true" />
        </button>
        <div className="orf-date-title">
          <CalendarDays aria-hidden="true" />
          <span>{monthLabel(cursor)}</span>
        </div>
        <button
          aria-label="下个月"
          className="orf-date-nav"
          onClick={() => setCursor(addMonths(cursor, 1))}
          type="button"
        >
          <ChevronRight aria-hidden="true" />
        </button>
      </div>
      <div className="orf-date-weekdays" aria-hidden="true">
        {["一", "二", "三", "四", "五", "六", "日"].map((day) => <span key={day}>{day}</span>)}
      </div>
      <div className="orf-date-grid" role="grid" aria-label={monthLabel(cursor)} onKeyDown={moveDay}>
        {cells.map((cell) => (
          <button
            key={cell.value}
            ref={cell === active ? activeDayRef : undefined}
            data-autofocus={cell === active || undefined}
            tabIndex={cell === active ? 0 : -1}
            aria-current={cell.isToday ? "date" : undefined}
            aria-label={`${cell.value}${cell.disabled ? "，不可选择" : ""}`}
            aria-selected={cell.isSelected}
            className={clsx(
              "orf-date-day",
              !cell.inMonth && "orf-date-day-outside",
              cell.isToday && "orf-date-day-today",
              cell.isSelected && "orf-date-day-selected",
            )}
            disabled={cell.disabled}
            onClick={() => onSelect(cell.value)}
            role="gridcell"
            type="button"
          >
            {cell.day}
          </button>
        ))}
      </div>
      <div className="orf-date-footer">
        <button
          className="orf-date-today"
          disabled={Boolean(min && todayValue < min)}
          onClick={() => onSelect(todayValue)}
          type="button"
        >
          今天
        </button>
      </div>
    </>
  );
}

function addMonths(value: Date, amount: number) {
  return new Date(value.getFullYear(), value.getMonth() + amount, 1);
}

function parseDateOnly(value: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return new Date();

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day);
  return Number.isNaN(date.getTime()) ? new Date() : date;
}
