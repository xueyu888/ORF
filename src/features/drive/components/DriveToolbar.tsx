import { clsx } from "clsx";
import {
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
import { useRef, useState, type RefObject } from "react";
import { Popover } from "../../../components/primitives/Popover";
import { SelectMenu, type SelectOption } from "../../../components/SelectMenu";
import { actionButtonClassName, Button, IconButton } from "../../../components/ui";
import type { Drive, DriveNode } from "../../../types/orf";
import {
  defaultDriveSearchFilters,
  type DriveMode,
  type DriveSearchFilters,
  type DriveSort,
  type DriveUploaderOption,
  type UploadTaskState,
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
  const actionsMenuRef = useRef<HTMLButtonElement>(null);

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
        <button
          type="button"
          ref={actionsMenuRef}
          className={actionButtonClassName({ iconOnly: true, variant: "ghost" })}
          aria-label="更多云盘操作"
          title="更多云盘操作"
          aria-expanded={actionsMenuOpen}
          aria-haspopup="menu"
          onClick={() => setActionsMenuOpen((value) => !value)}
        >
          <MoreHorizontal className="h-4 w-4" />
        </button>
        <Popover
          anchorRef={actionsMenuRef}
          className="orf-drive-actions-popover"
          role="menu"
          ariaLabel="更多云盘操作"
          open={actionsMenuOpen}
          onClose={() => setActionsMenuOpen(false)}
        >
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
            data-autofocus="true"
            onClick={() => {
              setActionsMenuOpen(false);
              onRefresh();
            }}
          >
            <RefreshCw className={clsx("h-4 w-4", loading && "animate-spin")} />
            刷新
          </button>
        </Popover>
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
            className="orf-input"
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

type DriveFilter = {
  [Key in keyof DriveSearchFilters]: {
    key: Key;
    label: string;
    options: SelectOption<DriveSearchFilters[Key]>[];
  };
}[keyof DriveSearchFilters];

const sortOptions: SelectOption<DriveSort>[] = [
  { value: "default", label: "默认排序" },
  { value: "updated", label: "最近更新" },
  { value: "name", label: "按名称" },
];

export function DriveToolbar({
  activeFilters,
  currentUserId,
  mode,
  onChangeFilter,
  onQueryChange,
  onSortChange,
  onSubmitSearch,
  searchQuery,
  sort,
  uploaderOptions,
}: {
  activeFilters: DriveSearchFilters;
  currentUserId: string | null;
  mode: DriveMode;
  onChangeFilter: <Key extends keyof DriveSearchFilters>(key: Key, value: DriveSearchFilters[Key]) => void;
  onQueryChange: (value: string) => void;
  onSortChange: (sort: DriveSort) => void;
  onSubmitSearch: () => void;
  searchQuery: string;
  sort: DriveSort;
  uploaderOptions: DriveUploaderOption[];
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const filters: DriveFilter[] = [
    {
      key: "type", label: "资源节点类型",
      options: [
        { value: "all", label: "全部" },
        { value: "file", label: "文件" },
        { value: "folder", label: "文件夹" },
      ],
    },
    {
      key: "previewKind", label: "资源类型",
      options: [
        { value: "all", label: "全部类型" },
        { value: "markdown", label: "Markdown" },
        { value: "image", label: "图片" },
        { value: "pdf", label: "PDF" },
        { value: "docx", label: "DOCX" },
        { value: "text", label: "文本" },
        { value: "download", label: "其他" },
      ],
    },
    {
      key: "source", label: "来源",
      options: [
        { value: "all", label: "全部来源" },
        { value: "chat", label: "聊天" },
        { value: "project", label: "项目" },
        { value: "objective", label: "目标" },
        { value: "result", label: "指标" },
        { value: "task", label: "任务" },
        { value: "feedback", label: "反馈" },
        { value: "workLog", label: "工作日志" },
        { value: "manual", label: "手动上传" },
      ],
    },
    {
      key: "uploaderId", label: "上传人",
      options: [
        { value: "all", label: "全部上传人" },
        ...(currentUserId ? [{ value: currentUserId, label: "我上传的" }] : []),
        ...uploaderOptions.filter((user) => user.id !== currentUserId).map((user) => ({ value: user.id, label: user.name })),
      ],
    },
    {
      key: "updated", label: "时间",
      options: [
        { value: "all", label: "全部时间" },
        { value: "7d", label: "最近 7 天" },
        { value: "30d", label: "最近 30 天" },
      ],
    },
    {
      key: "status", label: "状态",
      options: [
        { value: "active", label: "正常" },
        { value: "trash", label: "已删除" },
        { value: "all", label: "全部状态" },
      ],
    },
    {
      key: "contextType", label: "关联",
      options: [
        { value: "all", label: "全部关联" },
        { value: "project", label: "项目" },
        { value: "objective", label: "目标" },
        { value: "result", label: "指标" },
        { value: "task", label: "任务" },
        { value: "feedback", label: "反馈" },
        { value: "workLog", label: "工作日志" },
        { value: "chatChannel", label: "群聊" },
        { value: "chatMessage", label: "聊天消息" },
        { value: "chatThread", label: "聊天话题" },
      ],
    },
  ];
  const selected = filters.filter(({ key }) => activeFilters[key] !== defaultDriveSearchFilters[key]);

  return (
    <>
      <div className="orf-drive-toolbar">
        <form className="orf-drive-searchbar" onSubmit={(event) => {
          event.preventDefault();
          onSubmitSearch();
        }}>
          <input
            className="orf-input"
            aria-label="搜索资源"
            value={searchQuery}
            placeholder="搜索资源"
            title="搜索文件、来源、关联对象"
            onChange={(event) => onQueryChange(event.target.value)}
          />
          <IconButton icon={Search} label="搜索" type="submit" size="sm" />
        </form>
        <SelectMenu ariaLabel="资源排序" options={sortOptions} value={sort} onChange={onSortChange} />
        <button
          type="button"
          ref={trigger}
          className={actionButtonClassName({ className: "orf-drive-filter-trigger", iconOnly: true, variant: "secondary" })}
          aria-label="筛选资源"
          title="筛选资源"
          aria-expanded={open}
          aria-haspopup="dialog"
          onClick={() => setOpen(!open)}
        >
          <SlidersHorizontal className="h-4 w-4" />
          {selected.length > 0 && <span>{selected.length}</span>}
        </button>
        <Popover
          align="end"
          anchorRef={trigger}
          ariaLabel="资源搜索筛选"
          className="orf-drive-filter-panel"
          open={open}
          onClose={() => {
            // SelectMenu renders its options in a separate portal above the filter panel.
            if (!panel.current?.querySelector('[aria-expanded="true"]')) setOpen(false);
          }}
        >
          <div className="orf-drive-filter-selects" ref={panel} tabIndex={-1} data-autofocus="true">
            {filters.map(({ key, label, options }) => (
              <div key={key}>
                <span>{label}</span>
                <SelectMenu
                  ariaLabel={label}
                  value={activeFilters[key]}
                  options={options}
                  searchable={key === "uploaderId"}
                  onChange={(value) => onChangeFilter(key, value)}
                />
              </div>
            ))}
            <Button type="button" size="sm" onClick={() => {
              trigger.current?.focus({ preventScroll: true });
              setOpen(false);
              if (mode !== "search") onSubmitSearch();
            }}>{mode === "search" ? "完成" : "应用筛选"}</Button>
          </div>
        </Popover>
      </div>
      {selected.length > 0 && (
        <div className="orf-drive-filter-chips" aria-label="已选筛选条件">
          {selected.map(({ key, label, options }) => {
            const value = options.find((option) => option.value === activeFilters[key])?.label;
            return (
              <button
                key={key}
                type="button"
                aria-label={`清除${label}筛选`}
                onClick={() => onChangeFilter(key, defaultDriveSearchFilters[key])}
              >
                <span>{label} · {value}<X className="h-3 w-3" /></span>
              </button>
            );
          })}
        </div>
      )}
    </>
  );
}
