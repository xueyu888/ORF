import { clsx } from "clsx";
import type { DriveCollectionItem, DriveCollectionKey } from "./driveBrowserTypes";

export function DriveCollectionNav({
  activeKey,
  items,
}: {
  activeKey: DriveCollectionKey;
  items: DriveCollectionItem[];
}) {
  const primaryItems = items.filter((item) => item.key === "all" || item.key === "folders" || item.key === "recent" || item.key === "mine");
  const contextItems = items.filter((item) => item.key === "chat" || item.key === "objective" || item.key === "result" || item.key === "task" || item.key === "feedback" || item.key === "workLog");
  const recoveryItems = items.filter((item) => item.key === "trash");
  return (
    <nav className="orf-drive-collection-nav" aria-label="资源集合">
      <div className="orf-drive-collection-section">
        <span>资源</span>
        {primaryItems.map((item) => <DriveCollectionButton key={item.key} active={activeKey === item.key} item={item} />)}
      </div>
      <div className="orf-drive-collection-section">
        <span>工作上下文</span>
        {contextItems.map((item) => <DriveCollectionButton key={item.key} active={activeKey === item.key} item={item} />)}
      </div>
      <div className="orf-drive-collection-section">
        <span>恢复</span>
        {recoveryItems.map((item) => <DriveCollectionButton key={item.key} active={activeKey === item.key} item={item} />)}
      </div>
    </nav>
  );
}

function DriveCollectionButton({ active, item }: { active: boolean; item: DriveCollectionItem }) {
  const Icon = item.icon;
  return (
    <button
      type="button"
      className={clsx("orf-drive-collection-item", active && "is-active")}
      disabled={item.disabled}
      aria-current={active ? "page" : undefined}
      onClick={item.onSelect}
    >
      <Icon className="h-4 w-4" />
      <span>
        <strong>{item.label}</strong>
        <small>{item.description}</small>
      </span>
      {typeof item.count === "number" ? <em>{item.count}</em> : null}
    </button>
  );
}
