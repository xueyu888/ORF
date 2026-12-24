import { clsx } from "clsx";
import { type KeyboardEvent, type ReactNode, useRef } from "react";

export type TabItem<Value extends string> = {
  badge?: ReactNode;
  disabled?: boolean;
  icon?: ReactNode;
  label: ReactNode;
  value: Value;
};

export type TabsProps<Value extends string> = {
  ariaLabel: string;
  className?: string;
  items: ReadonlyArray<TabItem<Value>>;
  onChange: (value: Value) => void;
  size?: "sm" | "md";
  value: Value;
  variant?: "pill" | "underline";
};

export function Tabs<Value extends string>({
  ariaLabel,
  className,
  items,
  onChange,
  size = "md",
  value,
  variant = "pill",
}: TabsProps<Value>) {
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const selectEnabledIndex = (startIndex: number, step: 1 | -1) => {
    const total = items.length;
    for (let offset = 0; offset < total; offset += 1) {
      const nextIndex = (startIndex + offset * step + total) % total;
      const candidate = items[nextIndex];
      if (candidate && !candidate.disabled) {
        onChange(candidate.value);
        buttonRefs.current[nextIndex]?.focus();
        return;
      }
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key === "ArrowRight") {
      event.preventDefault();
      selectEnabledIndex(index + 1, 1);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      selectEnabledIndex(index - 1, -1);
    } else if (event.key === "Home") {
      event.preventDefault();
      selectEnabledIndex(0, 1);
    } else if (event.key === "End") {
      event.preventDefault();
      selectEnabledIndex(items.length - 1, -1);
    }
  };

  return (
    <div
      className={clsx(
        "orf-primitive-tabs",
        `orf-primitive-tabs-${variant}`,
        `orf-primitive-tabs-${size}`,
        className,
      )}
      role="tablist"
      aria-label={ariaLabel}
    >
      {items.map((item, index) => {
        const selected = item.value === value;
        return (
          <button
            key={item.value}
            ref={(element) => {
              buttonRefs.current[index] = element;
            }}
            type="button"
            role="tab"
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            disabled={item.disabled}
            className={clsx(
              "orf-primitive-tab",
              selected && "is-selected",
            )}
            onClick={() => {
              if (!item.disabled && item.value !== value) {
                onChange(item.value);
              }
            }}
            onKeyDown={(event) => handleKeyDown(event, index)}
          >
            {item.icon && <span className="orf-primitive-tab-icon" aria-hidden="true">{item.icon}</span>}
            <span className="orf-primitive-tab-label">{item.label}</span>
            {item.badge !== undefined && item.badge !== null && (
              <span className="orf-primitive-tab-badge">{item.badge}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}
