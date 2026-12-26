import { File, FileText, Image, type LucideIcon } from "lucide-react";
import type {
  DriveContextType,
  DriveNode,
  DrivePreviewKind,
  DriveSearchContextFilter,
  DriveSearchSource,
  DriveSearchStatus,
  DriveSearchType,
  DriveSearchUpdatedRange,
} from "../../../types/orf";
import { compareDriveNodes } from "../drivePresentation";

export type DriveContextOption = {
  id: string;
  title: string;
  type: Exclude<DriveContextType, "chatChannel" | "chatMessage" | "chatThread">;
};

export type DriveUploaderOption = {
  id: string;
  name: string;
};

export type DriveSearchFilters = {
  contextType: DriveSearchContextFilter;
  previewKind: DrivePreviewKind | "all";
  source: DriveSearchSource;
  status: DriveSearchStatus;
  type: DriveSearchType;
  updated: DriveSearchUpdatedRange;
  uploaderId: string;
};

export type DriveMobilePane = "browse" | "details";

export type UploadTaskState = {
  fileName: string;
  percent: number | null;
};

export type DriveSort = "default" | "name" | "updated";

export type DriveMode = "browse" | "recent" | "search" | "trash";

export type DriveCollectionKey =
  | "all"
  | "folders"
  | "recent"
  | "mine"
  | "chat"
  | "objective"
  | "result"
  | "task"
  | "feedback"
  | "workLog"
  | "trash"
  | "search";

export type DriveCollectionItem = {
  count?: number;
  description: string;
  disabled?: boolean;
  icon: LucideIcon;
  key: DriveCollectionKey;
  label: string;
  onSelect: () => void;
};

export const defaultDriveSearchFilters: DriveSearchFilters = {
  contextType: "all",
  previewKind: "all",
  source: "all",
  status: "active",
  type: "all",
  updated: "all",
  uploaderId: "all",
};

export function iconForFile(node: DriveNode) {
  if (node.file?.previewKind === "image") return Image;
  if (
    node.file?.previewKind === "docx" ||
    node.file?.previewKind === "pdf" ||
    node.file?.previewKind === "markdown" ||
    node.file?.previewKind === "text"
  ) {
    return FileText;
  }
  return File;
}

export function appendChildNode(items: Map<string, DriveNode[]>, parentId: string, node: DriveNode) {
  const next = new Map(items);
  const children = next.get(parentId) ?? [];
  const filtered = children.filter((child) => child.id !== node.id);
  next.set(parentId, [...filtered, node].sort(compareDriveNodes));
  return next;
}

export function removeTextPreview(items: Map<string, string>, fileId: string) {
  if (!items.has(fileId)) return items;
  const next = new Map(items);
  next.delete(fileId);
  return next;
}

export function findNode(root: DriveNode | null, childrenByFolderId: Map<string, DriveNode[]>, nodeId: string): DriveNode | null {
  if (!root) return null;
  if (root.id === nodeId) return root;
  for (const child of childrenByFolderId.get(root.id) ?? []) {
    if (child.id === nodeId) return child;
    if (child.type === "folder") {
      const found = findNode(child, childrenByFolderId, nodeId);
      if (found) return found;
    }
  }
  return null;
}

export function hasNode(root: DriveNode, childrenByFolderId: Map<string, DriveNode[]>, nodeId: string) {
  return Boolean(findNode(root, childrenByFolderId, nodeId));
}

export function contextTypeLabel(type: DriveContextType) {
  if (type === "project") return "项目";
  if (type === "objective") return "目标";
  if (type === "result") return "指标";
  if (type === "task") return "任务";
  if (type === "feedback") return "反馈";
  if (type === "workLog") return "工作日志";
  if (type === "chatMessage") return "聊天消息";
  if (type === "chatThread") return "聊天话题";
  return "群聊";
}

export function collectionTitle(key: DriveCollectionKey, mode: DriveMode) {
  if (key === "all") return "全部资源";
  if (key === "folders") return "文件夹树";
  if (key === "recent") return "最近更新";
  if (key === "mine") return "我上传的";
  if (key === "chat") return "聊天资源";
  if (key === "objective") return "目标资源";
  if (key === "result") return "指标资源";
  if (key === "task") return "任务资源";
  if (key === "feedback") return "反馈资源";
  if (key === "workLog") return "日志资源";
  if (key === "trash") return "已删除资源";
  return mode === "search" ? "搜索结果" : "资源";
}

export function collectionDescription(key: DriveCollectionKey, mode: DriveMode, scopeLabel: string) {
  if (key === "all") return `${scopeLabel} 内的文件、文件夹和工作资料。`;
  if (key === "folders") return "按文件夹浏览，上传至所选位置。";
  if (key === "recent") return "按更新时间查看最近触达的团队资料。";
  if (key === "mine") return "只显示当前账号上传或创建的资源。";
  if (key === "chat") return "来自群聊绑定、频道上传和聊天资源流。";
  if (key === "objective") return "关联到目标的说明、证据和过程资料。";
  if (key === "result") return "关联到指标的证明、截图和交付资料。";
  if (key === "task") return "关联到任务和行动项的执行资料。";
  if (key === "feedback") return "关联到反馈的问题截图、日志和复现材料。";
  if (key === "workLog") return "关联到工作日志的当天过程资料。";
  if (key === "trash") return "已删除但仍可恢复的资源。";
  return mode === "search" ? "当前搜索和筛选条件命中的资源。" : "团队资源。";
}

export function eventActionLabel(action: string) {
  const labels: Record<string, string> = {
    chat_linked: "绑定到群聊",
    chat_unlinked: "移出群聊",
    context_linked: "关联上下文",
    context_unlinked: "移除上下文",
    file_uploaded: "上传文件",
    file_version_restored: "恢复版本",
    file_version_uploaded: "上传新版本",
    folder_created: "创建文件夹",
    node_deleted: "删除资源",
    node_restored: "恢复资源",
  };
  return labels[action] ?? action;
}
