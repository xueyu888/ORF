import { clsx } from "clsx";
import { ChevronDown, ChevronRight, Folder, Loader2 } from "lucide-react";
import type { DriveNode } from "../../../types/orf";
import {
  compareDriveNodes,
  driveNodeMetaLabel,
  drivePreviewKindLabel,
  formatDriveDateTime as formatDateTime,
  formatDriveFileSize as formatFileSize,
} from "../drivePresentation";
import { contextTypeLabel, iconForFile, type DriveMode, type DriveSort } from "./driveBrowserTypes";

function sortedNodes(nodes: DriveNode[], sort: DriveSort) {
  if (sort === "default") return nodes;
  return [...nodes].sort(sort === "name"
    ? compareDriveNodes
    : (left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
}

export function DriveEntryList({
  childrenByFolderId,
  expandedFolderIds,
  loadingFolderIds,
  mode,
  onSelectNode,
  onToggleFolder,
  resourceList,
  resourceLoading,
  rootNode,
  selectedNodeId,
  sort,
}: {
  sort: DriveSort;
  childrenByFolderId: Map<string, DriveNode[]>;
  expandedFolderIds: Set<string>;
  loadingFolderIds: Set<string>;
  mode: DriveMode;
  onSelectNode: (nodeId: string) => void;
  onToggleFolder: (node: DriveNode) => void;
  resourceList: DriveNode[];
  resourceLoading: boolean;
  rootNode: DriveNode;
  selectedNodeId: string | null;
}) {
  return (
    <div className="orf-drive-tree" role={mode === "browse" ? "tree" : "list"}>
      {resourceLoading ? (
        <div className="orf-drive-empty"><Loader2 className="h-5 w-5 animate-spin" /> 加载资源</div>
      ) : mode === "browse" ? (
        <DriveTreeRow
          sort={sort}
          childrenByFolderId={childrenByFolderId}
          expandedFolderIds={expandedFolderIds}
          level={0}
          loadingFolderIds={loadingFolderIds}
          node={rootNode}
          onSelectFile={(node) => onSelectNode(node.id)}
          selectedNodeId={selectedNodeId}
          toggleFolder={onToggleFolder}
        />
      ) : (
        <DriveResourceList
          nodes={sortedNodes(resourceList, sort)}
          selectedNodeId={selectedNodeId}
          onSelect={(node) => onSelectNode(node.id)}
        />
      )}
    </div>
  );
}

function DriveResourceList({
  emptyLabel = "没有资源",
  nodes,
  onSelect,
  selectedNodeId,
}: {
  emptyLabel?: string;
  nodes: DriveNode[];
  onSelect: (node: DriveNode) => void;
  selectedNodeId: string | null;
}) {
  if (nodes.length === 0) {
    return <div className="orf-drive-empty">{emptyLabel}</div>;
  }
  return (
    <div className="orf-drive-resource-list">
      {nodes.map((node) => {
        const Icon = node.type === "folder" ? Folder : iconForFile(node);
        const meta = node.searchMeta;
        const contextBadges = meta?.contexts.slice(0, 3) ?? [];
        return (
          <button
            key={node.id}
            type="button"
            className={clsx(
              "orf-drive-resource-card",
              selectedNodeId === node.id && "orf-drive-resource-card-active",
              node.deletedAt && "is-deleted",
            )}
            title={node.name}
            onClick={() => onSelect(node)}
          >
            <Icon className="h-4 w-4" />
            <span className="orf-drive-resource-card-main">
              <strong>{node.name}</strong>
              <small>
                {meta?.sourceLabels.length ? `${meta.sourceLabels.join(" / ")} · ` : ""}
                {node.file ? drivePreviewKindLabel(node.file.previewKind) : "文件夹"}
                {node.file ? ` · ${formatFileSize(node.file.fileSize)}` : ""}
              </small>
              {meta?.snippet && <em>{meta.snippet}</em>}
              {contextBadges.length > 0 && (
                <span className="orf-drive-resource-contexts">
                  {contextBadges.map((context) => (
                    <span key={`${context.contextType}:${context.contextId}`}>
                      {contextTypeLabel(context.contextType)} · {context.contextTitle}
                    </span>
                  ))}
                </span>
              )}
            </span>
            <span className="orf-drive-resource-card-side">
              <strong>{node.deletedAt ? "已删除" : "正常"}</strong>
              <small>{meta?.uploadedByName ?? node.createdByName ?? "未知成员"}</small>
              <small>{formatDateTime(meta?.updatedAt ?? node.updatedAt)}</small>
            </span>
          </button>
        );
      })}
    </div>
  );
}

function DriveTreeRow({
  childrenByFolderId,
  expandedFolderIds,
  level,
  loadingFolderIds,
  node,
  onSelectFile,
  selectedNodeId,
  sort,
  toggleFolder,
}: {
  sort: DriveSort;
  childrenByFolderId: Map<string, DriveNode[]>;
  expandedFolderIds: Set<string>;
  level: number;
  loadingFolderIds: Set<string>;
  node: DriveNode;
  onSelectFile: (node: DriveNode) => void;
  selectedNodeId: string | null;
  toggleFolder: (node: DriveNode) => void;
}) {
  const folder = node.type === "folder";
  const expanded = expandedFolderIds.has(node.id);
  const children = childrenByFolderId.get(node.id) ?? [];
  const loading = loadingFolderIds.has(node.id);
  const Icon = folder ? Folder : iconForFile(node);

  return (
    <>
      <button
        type="button"
        className={clsx("orf-drive-row", selectedNodeId === node.id && "orf-drive-row-active")}
        role="treeitem"
        aria-level={level + 1}
        aria-selected={selectedNodeId === node.id}
        aria-expanded={folder ? expanded : undefined}
        style={{ paddingLeft: `min(${8 + level * 14}px, 30%)` }}
        title={node.name}
        onClick={() => folder ? toggleFolder(node) : onSelectFile(node)}
      >
        {folder ? (
          loading ? <Loader2 className="h-4 w-4 animate-spin" /> : expanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />
        ) : (
          <span className="orf-drive-row-spacer" />
        )}
        <Icon className="h-4 w-4" />
        <span>{node.name}</span>
        <small>{driveNodeMetaLabel(node)}</small>
      </button>
      {folder && expanded && sortedNodes(children, sort).map((child) => (
        <DriveTreeRow
          key={child.id}
          sort={sort}
          childrenByFolderId={childrenByFolderId}
          expandedFolderIds={expandedFolderIds}
          level={level + 1}
          loadingFolderIds={loadingFolderIds}
          node={child}
          onSelectFile={onSelectFile}
          selectedNodeId={selectedNodeId}
          toggleFolder={toggleFolder}
        />
      ))}
    </>
  );
}
