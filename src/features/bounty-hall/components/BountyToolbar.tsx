import { ArrowDownWideNarrow, ListFilter, Search } from "lucide-react";
import { SelectMenu } from "../../../components/SelectMenu";
import type { SortKey } from "../model/bountyHallTypes";
import type { BountyStatusSubFilter, BountyStatusSubFilterOption } from "../model/bountyHallViews";

export function BountyToolbar({
  query,
  sortKey,
  statusFilter,
  statusOptions,
  onQueryChange,
  onSortChange,
  onStatusFilterChange,
}: {
  query: string;
  sortKey: SortKey;
  statusFilter: BountyStatusSubFilter | null;
  statusOptions: BountyStatusSubFilterOption[];
  onQueryChange: (value: string) => void;
  onSortChange: (value: SortKey) => void;
  onStatusFilterChange: (value: BountyStatusSubFilter | null) => void;
}) {
  return (
    <div className="bounty-toolbar">
      <label className="bounty-search-box">
        <Search aria-hidden="true" />
        <input
          aria-label="搜索悬赏目标"
          className="orf-input"
          onChange={(event) => onQueryChange(event.target.value)}
          placeholder="搜索悬赏目标或指标"
          value={query}
        />
      </label>
      <SelectMenu<SortKey>
        ariaLabel="排序"
        leadingIcon={<ArrowDownWideNarrow aria-hidden="true" />}
        onChange={onSortChange}
        options={[
          { value: "deadline", label: "截止时间" },
          { value: "points", label: "目标分数" },
          { value: "published", label: "发布时间" },
        ]}
        value={sortKey}
      />
      {(statusOptions.length >= 2 || statusFilter) && (
        <SelectMenu<BountyStatusSubFilter | "">
          ariaLabel="生命周期状态筛选"
          leadingIcon={<ListFilter aria-hidden="true" />}
          onChange={(value) => onStatusFilterChange(value || null)}
          options={[
            { value: "", label: "全部状态" },
            ...statusOptions.map(({ key, label, count }) => ({ value: key, label: `${label} · ${count}` })),
          ]}
          value={statusFilter ?? ""}
        />
      )}
    </div>
  );
}
