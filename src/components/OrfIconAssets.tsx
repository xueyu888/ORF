import { Check } from "lucide-react";
import { clsx } from "clsx";

export type MetricIconTone = "todo" | "active" | "review" | "done";

export function ObjectiveFlagIcon({ complete = false }: { complete?: boolean }) {
  return (
    <span
      className={clsx(
        "orf-objective-icon",
        complete ? "orf-objective-icon-complete" : "orf-objective-icon-open",
      )}
    >
      <svg viewBox="0 0 28 28" aria-hidden="true" className="orf-objective-icon-svg">
        <path d="M9 20.5V7.5" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
        <path d="M10 8.5H20L16.6 12.3L20 16H10V8.5Z" fill="currentColor" />
      </svg>
    </span>
  );
}

export function MetricSquareIcon({
  checked = false,
  interactive = false,
  tone,
}: {
  checked?: boolean;
  interactive?: boolean;
  tone: MetricIconTone;
}) {
  return (
    <span
      className={clsx(
        "orf-metric-icon",
        `orf-metric-icon-${tone}`,
        interactive && "orf-metric-icon-interactive",
        checked ? "orf-metric-icon-checked" : "orf-metric-icon-unchecked",
      )}
      aria-hidden="true"
    >
      <Check className="orf-metric-icon-check h-4 w-4" />
    </span>
  );
}

export function CompletionCircleIcon({ checked }: { checked: boolean }) {
  return (
    <span
      className={clsx(
        "orf-completion-icon",
        checked ? "orf-completion-icon-checked" : "orf-completion-icon-open",
      )}
      aria-hidden="true"
    >
      {checked && <Check className="h-3.5 w-3.5" />}
    </span>
  );
}
