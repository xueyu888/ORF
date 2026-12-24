import { clsx } from "clsx";
import {
  ChevronDown,
  Clock3,
  FileClock,
  Folder,
  FolderPlus,
  Loader2,
  MoreHorizontal,
  RefreshCw,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useEffect, useRef, useState, type RefObject } from "react";
import { Button, IconButton } from "../../../components/ui";
import type {
  Drive,
  DriveNode,
  DrivePreviewKind,
  DriveSearchContextFilter,
  DriveSearchSource,
  DriveSearchStatus,
  DriveSearchType,
  DriveSearchUpdatedRange,
} from "../../../types/orf";
import type {
  DriveMode,
  DriveSearchFilters,
  DriveUploaderOption,
  UploadTaskState,
} from "./driveBrowserTypes";

export function DriveWorkbenchHeader({
  activeModeSummary,
  activeScopeLabel,
  recentItemCount,
  rootItemCount,
  trashCount,
}: {
  activeModeSummary: string;
  activeScopeLabel: string;
  recentItemCount: number;
  rootItemCount: number;
  trashCount: number;
}) {
  return (
    <div className="orf-drive-workbench-header">
      <div className="orf-drive-workbench-title">
        <span>资源工作台</span>
        <strong>{activeScopeLabel}</strong>
        <small>{activeModeSummary}</small>
      </div>
      <div className="orf-drive-workbench-meta" aria-label="云盘状态摘要">
        <span><Folder className="h-3.5 w-3.5" />{rootItemCount}</span>
        <span><Clock3 className="h-3.5 w-3.5" />{recentItemCount}</span>
        <span><Trash2 className="h-3.5 w-3.5" />{trashCount}</span>
      </div>
    </div>
  );
}

export function DriveSidebarActions({
  canMutateDrive,
  canRestoreNode,
  canUploadVersion,
  effectiveNode,
  errorMessage,
  fileInputRef,
  folderCreationActive,
  folderCreationName,
  folderCreationSubmitEnabled,
  folderCreationSubmitting,
  loading,
  mode,
  onBeginFolderCreation,
  onCancelFolderCreation,
  onCreateFolder,
  onDeleteSelectedNode,
  onFolderCreationNameChange,
  onRefresh,
  onRestoreSelectedNode,
  onUploadFiles,
  onUploadVersion,
  rootNodeId,
  selectedFile,
  uploadTarget,
  uploadTargetLabel,
  uploadTask,
  versionInputRef,
}: {
  canMutateDrive: boolean;
  canRestoreNode: boolean;
  canUploadVersion: boolean;
  effectiveNode: DriveNode | null;
  errorMessage: string | null;
  fileInputRef: RefObject<HTMLInputElement | null>;
  folderCreationActive: boolean;
  folderCreationName: string;
  folderCreationSubmitEnabled: boolean;
  folderCreationSubmitting: boolean;
  loading: boolean;
  mode: DriveMode;
  onBeginFolderCreation: () => void;
  onCancelFolderCreation: () => void;
  onCreateFolder: () => void;
  onDeleteSelectedNode: () => void;
  onFolderCreationNameChange: (name: string) => void;
  onRefresh: () => void;
  onRestoreSelectedNode: () => void;
  onUploadFiles: (files: FileList | null) => void;
  onUploadVersion: (files: FileList | null) => void;
  rootNodeId: string;
  selectedFile: Drive | null;
  uploadTarget: DriveNode | null;
  uploadTargetLabel: string;
  uploadTask: UploadTaskState | null;
  versionInputRef: RefObject<HTMLInputElement | null>;
}) {
  const [actionsMenuOpen, setActionsMenuOpen] = useState(false);
  const actionsMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!actionsMenuOpen) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && actionsMenuRef.current?.contains(target)) return;
      setActionsMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [actionsMenuOpen]);

  return (
    <div className="orf-drive-sidebar-actions">
      <span>操作</span>
      <div className="orf-drive-actions">
        <IconButton
          disabled={!canMutateDrive || !uploadTarget || mode === "trash"}
          icon={Upload}
          label={uploadTarget ? `上传到 ${uploadTarget.name}` : "上传文件"}
          onClick={() => fileInputRef.current?.click()}
        />
        <IconButton
          disabled={!canMutateDrive || !uploadTarget || mode === "trash" || folderCreationSubmitting}
          icon={FolderPlus}
          label="新建文件夹"
          onClick={onBeginFolderCreation}
        />
        <div className="orf-drive-actions-menu" ref={actionsMenuRef}>
          <IconButton
            icon={MoreHorizontal}
            label="更多云盘操作"
            aria-expanded={actionsMenuOpen}
            aria-haspopup="menu"
            onClick={() => setActionsMenuOpen((value) => !value)}
          />
          {actionsMenuOpen && (
            <div className="orf-drive-actions-popover" role="menu">
              <button
                type="button"
                disabled={!effectiveNode || effectiveNode.id === rootNodeId || !canMutateDrive || Boolean(effectiveNode.deletedAt)}
                role="menuitem"
                onClick={() => {
                  setActionsMenuOpen(false);
                  onDeleteSelectedNode();
                }}
              >
                <Trash2 className="h-4 w-4" />
                删除
              </button>
              <button
                type="button"
                disabled={!effectiveNode?.deletedAt || !canRestoreNode || !canMutateDrive}
                role="menuitem"
                onClick={() => {
                  setActionsMenuOpen(false);
                  onRestoreSelectedNode();
                }}
              >
                <RotateCcw className="h-4 w-4" />
                恢复
              </button>
              <button
                type="button"
                disabled={!selectedFile || !canUploadVersion || !canMutateDrive || Boolean(effectiveNode?.deletedAt)}
                role="menuitem"
                onClick={() => {
                  setActionsMenuOpen(false);
                  versionInputRef.current?.click();
                }}
              >
                <FileClock className="h-4 w-4" />
                上传新版本
              </button>
              <button
                type="button"
                disabled={loading}
                role="menuitem"
                onClick={() => {
                  setActionsMenuOpen(false);
                  onRefresh();
                }}
              >
                <RefreshCw className={clsx("h-4 w-4", loading && "animate-spin")} />
                刷新
              </button>
            </div>
          )}
        </div>
        <span className="orf-drive-upload-target" title={uploadTargetLabel}>{uploadTargetLabel}</span>
      </div>
      <input ref={fileInputRef} hidden multiple type="file" onChange={(event) => onUploadFiles(event.currentTarget.files)} />
      <input ref={versionInputRef} hidden type="file" onChange={(event) => onUploadVersion(event.currentTarget.files)} />
      {folderCreationActive && (
        <form className="orf-drive-create" onSubmit={(event) => {
          event.preventDefault();
          onCreateFolder();
        }}>
          <input
            aria-label="文件夹名称"
            autoFocus
            disabled={folderCreationSubmitting}
            value={folderCreationName}
            onChange={(event) => onFolderCreationNameChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && !folderCreationSubmitting) {
                event.preventDefault();
                onCancelFolderCreation();
              }
            }}
          />
          <Button disabled={!folderCreationSubmitEnabled} size="sm" type="submit" variant="secondary">
            {folderCreationSubmitting ? "创建中" : "创建"}
          </Button>
          <IconButton
            disabled={folderCreationSubmitting}
            icon={X}
            label="取消创建文件夹"
            size="sm"
            type="button"
            variant="ghost"
            onClick={onCancelFolderCreation}
          />
        </form>
      )}
      {uploadTask && (
        <div className="orf-drive-uploading">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>{uploadTask.fileName}</span>
          <strong>{uploadTask.percent === null ? "上传中" : `${Math.round(uploadTask.percent)}%`}</strong>
        </div>
      )}
      {errorMessage && <div className="orf-drive-error">{errorMessage}</div>}
    </div>
  );
}

const drivePreviewKindFilters: Array<{ label: string; value: DrivePreviewKind | "all" }> = [
  { label: "全部类型", value: "all" },
  { label: "Markdown", value: "markdown" },
  { label: "图片", value: "image" },
  { label: "PDF", value: "pdf" },
  { label: "DOCX", value: "docx" },
  { label: "文本", value: "text" },
  { label: "其他", value: "download" },
];

export function DriveToolbar({
  activeFilterCount,
  activeFilters,
  currentUserId,
  mobileFiltersOpen,
  onChangeFilter,
  onQueryChange,
  onSubmitSearch,
  onToggleMobileFilters,
  searchInputRef,
  searchQuery,
  uploaderOptions,
}: {
  activeFilterCount: number;
  activeFilters: DriveSearchFilters;
  currentUserId: string | null;
  mobileFiltersOpen: boolean;
  onChangeFilter: <Key extends keyof DriveSearchFilters>(key: Key, value: DriveSearchFilters[Key]) => void;
  onQueryChange: (value: string) => void;
  onSubmitSearch: () => void;
  onToggleMobileFilters: () => void;
  searchInputRef: RefObject<HTMLInputElement | null>;
  searchQuery: string;
  uploaderOptions: DriveUploaderOption[];
}) {
  return (
    <>
      <form
        className="orf-drive-searchbar"
        onSubmit={(event) => {
          event.preventDefault();
          onSubmitSearch();
        }}
      >
        <Search className="h-4 w-4" />
        <input
          ref={searchInputRef}
          aria-label="搜索资源"
          value={searchQuery}
          placeholder="搜索文件、来源、关联对象"
          onChange={(event) => onQueryChange(event.target.value)}
        />
        <select
          aria-label="资源节点类型"
          value={activeFilters.type}
          onChange={(event) => {
            onChangeFilter("type", event.target.value as DriveSearchType);
          }}
        >
          <option value="all">全部</option>
          <option value="file">文件</option>
          <option value="folder">文件夹</option>
        </select>
        <Button size="sm" variant="secondary">搜索</Button>
      </form>
      <button
        type="button"
        className="orf-drive-mobile-filter-trigger"
        aria-expanded={mobileFiltersOpen}
        aria-controls="orf-drive-mobile-filters"
        onClick={onToggleMobileFilters}
      >
        <SlidersHorizontal className="h-4 w-4" />
        <span>筛选资源</span>
        {activeFilterCount > 0 ? <strong>{activeFilterCount}</strong> : null}
        <ChevronDown className="h-4 w-4" aria-hidden="true" />
      </button>
      <div
        id="orf-drive-mobile-filters"
        className={clsx("orf-drive-filter-region", mobileFiltersOpen && "is-mobile-open")}
      >
        <DriveSearchFacets
          activeFilters={activeFilters}
          currentUserId={currentUserId}
          onChangeFilter={onChangeFilter}
          onChangePreviewKind={(nextPreviewKind) => onChangeFilter("previewKind", nextPreviewKind)}
          uploaderOptions={uploaderOptions}
        />
      </div>
    </>
  );
}

function DriveSearchFacets({
  activeFilters,
  currentUserId,
  onChangeFilter,
  onChangePreviewKind,
  uploaderOptions,
}: {
  activeFilters: DriveSearchFilters;
  currentUserId: string | null;
  onChangeFilter: <Key extends keyof DriveSearchFilters>(key: Key, value: DriveSearchFilters[Key]) => void;
  onChangePreviewKind: (previewKind: DrivePreviewKind | "all") => void;
  uploaderOptions: DriveUploaderOption[];
}) {
  return (
    <div className="orf-drive-filter-panel" aria-label="资源搜索筛选">
      <div className="orf-drive-filter-chips" aria-label="资源类型筛选">
        {drivePreviewKindFilters.map((filter) => (
          <button
            key={filter.value}
            type="button"
            className={clsx(activeFilters.previewKind === filter.value && "is-active")}
            aria-pressed={activeFilters.previewKind === filter.value}
            onClick={() => onChangePreviewKind(filter.value)}
          >
            {filter.label}
          </button>
        ))}
      </div>
      <div className="orf-drive-filter-selects">
        <label>
          <span>来源</span>
          <select
            value={activeFilters.source}
            onChange={(event) => onChangeFilter("source", event.target.value as DriveSearchSource)}
          >
            <option value="all">全部来源</option>
            <option value="chat">聊天</option>
            <option value="project">项目</option>
            <option value="objective">目标</option>
            <option value="result">指标</option>
            <option value="task">任务</option>
            <option value="feedback">反馈</option>
            <option value="workLog">工作日志</option>
            <option value="manual">手动上传</option>
          </select>
        </label>
        <label>
          <span>上传人</span>
          <select
            value={activeFilters.uploaderId}
            onChange={(event) => onChangeFilter("uploaderId", event.target.value)}
          >
            <option value="all">全部上传人</option>
            {currentUserId && <option value={currentUserId}>我上传的</option>}
            {uploaderOptions
              .filter((user) => user.id !== currentUserId)
              .map((user) => <option key={user.id} value={user.id}>{user.name}</option>)}
          </select>
        </label>
        <label>
          <span>时间</span>
          <select
            value={activeFilters.updated}
            onChange={(event) => onChangeFilter("updated", event.target.value as DriveSearchUpdatedRange)}
          >
            <option value="all">全部时间</option>
            <option value="7d">最近 7 天</option>
            <option value="30d">最近 30 天</option>
          </select>
        </label>
        <label>
          <span>状态</span>
          <select
            value={activeFilters.status}
            onChange={(event) => onChangeFilter("status", event.target.value as DriveSearchStatus)}
          >
            <option value="active">正常</option>
            <option value="trash">已删除</option>
            <option value="all">全部状态</option>
          </select>
        </label>
        <label>
          <span>关联</span>
          <select
            value={activeFilters.contextType}
            onChange={(event) => onChangeFilter("contextType", event.target.value as DriveSearchContextFilter)}
          >
            <option value="all">全部关联</option>
            <option value="project">项目</option>
            <option value="objective">目标</option>
            <option value="result">指标</option>
            <option value="task">任务</option>
            <option value="feedback">反馈</option>
            <option value="workLog">工作日志</option>
            <option value="chatChannel">群聊</option>
            <option value="chatMessage">聊天消息</option>
            <option value="chatThread">聊天话题</option>
          </select>
        </label>
      </div>
    </div>
  );
}
