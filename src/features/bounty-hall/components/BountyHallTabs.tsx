import { type KeyboardEvent, useRef } from "react";
import { Tabs, type TabItem } from "../../../components/primitives";
import {
  bountyPrimaryViews,
  type BountyPrimaryView,
  type BountyStatusSubFilter,
  type BountyStatusSubFilterOption,
} from "../model/bountyHallViews";
import "./bounty-hall-tabs.css";

export function BountyHallTabs({
  activeStatusFilter,
  activeView,
  counts,
  onStatusFilterChange,
  onViewChange,
  statusSubFilters,
}: {
  activeStatusFilter: BountyStatusSubFilter | null;
  activeView: BountyPrimaryView;
  counts: Record<BountyPrimaryView, number>;
  onStatusFilterChange: (value: BountyStatusSubFilter | null) => void;
  onViewChange: (value: BountyPrimaryView) => void;
  statusSubFilters: BountyStatusSubFilterOption[];
}) {
  const subFilterRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const primaryItems: Array<TabItem<BountyPrimaryView>> = bountyPrimaryViews.map(
    (view) => ({
      badge: counts[view.key],
      label: view.label,
      value: view.key,
    }),
  );

  const showSubFilters = statusSubFilters.length >= 2;
  const subFilterValues: Array<BountyStatusSubFilter | null> = [
    null,
    ...statusSubFilters.map((option) => option.key),
  ];

  const handleSubFilterKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    const total = subFilterValues.length;
    if (total === 0) return;
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % total;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + total) % total;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = total - 1;
    if (nextIndex === null) return;

    event.preventDefault();
    onStatusFilterChange(subFilterValues[nextIndex]);
    subFilterRefs.current[nextIndex]?.focus();
  };

  return (
    <div className="bounty-hall-nav">
      <Tabs
        ariaLabel="悬赏目标分组"
        className="bounty-hall-tabs bounty-hall-primary-tabs"
        items={primaryItems}
        onChange={onViewChange}
        value={activeView}
        variant="pill"
      />

      {showSubFilters ? (
        <div
          className="bounty-status-subfilters"
          role="tablist"
          aria-label="生命周期状态筛选"
        >
          <button
            ref={(element) => {
              subFilterRefs.current[0] = element;
            }}
            type="button"
            role="tab"
            aria-selected={activeStatusFilter === null}
            tabIndex={activeStatusFilter === null ? 0 : -1}
            className="bounty-status-pill"
            data-active={activeStatusFilter === null ? "true" : undefined}
            onClick={() => onStatusFilterChange(null)}
            onKeyDown={(event) => handleSubFilterKeyDown(event, 0)}
          >
            <span>不限</span>
          </button>
          {statusSubFilters.map((option, optionIndex) => {
            const selected = activeStatusFilter === option.key;
            const refIndex = optionIndex + 1;
            return (
              <button
                key={option.key}
                ref={(element) => {
                  subFilterRefs.current[refIndex] = element;
                }}
                type="button"
                role="tab"
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                className="bounty-status-pill"
                data-active={selected ? "true" : undefined}
                data-empty={option.count === 0 ? "true" : undefined}
                onClick={() => onStatusFilterChange(option.key)}
                onKeyDown={(event) => handleSubFilterKeyDown(event, refIndex)}
              >
                <span>{option.label}</span>
                <strong>{option.count}</strong>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
