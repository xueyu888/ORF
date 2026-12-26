import { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  Clock3,
  FileText,
  Folder,
  Inbox,
  ListChecks,
  Loader2,
  MessageSquare,
  NotebookPen,
  Target,
  Trash2,
  UserRound,
} from "lucide-react";
import type { ApiUploadProgress } from "../../state/apiClient";
import type {
  ChatMessage,
  DriveBootstrap,
  DriveContextType,
  DriveFileVersion,
  DriveNode,
  DriveNodeDetails,
  DrivePreviewKind,
  DriveSearchContextFilter,
  DriveSearchSource,
  DriveSearchStatus,
  DriveSearchType,
  DriveSearchUpdatedRange,
} from "../../types/orf";
import { DriveCollectionNav } from "./components/DriveCollectionNav";
import { DriveEntryList } from "./components/DriveEntryList";
import { DrivePreviewController } from "./components/DrivePreviewController";
import {
  DriveSidebarActions,
  DriveToolbar,
  DriveWorkbenchHeader,
} from "./components/DriveToolbar";
import {
  appendChildNode,
  collectionDescription,
  collectionTitle,
  defaultDriveSearchFilters,
  findNode,
  hasNode,
  removeTextPreview,
  type DriveCollectionItem,
  type DriveCollectionKey,
  type DriveContextOption,
  type DriveMobilePane,
  type DriveMode,
  type DriveSearchFilters,
  type DriveSort,
  type DriveUploaderOption,
  type UploadTaskState,
} from "./components/driveBrowserTypes";
import {
  beginDriveFolderCreation,
  driveFolderCreationCanSubmit,
  failDriveFolderCreation,
  finishDriveFolderCreation,
  idleDriveFolderCreationSession,
  prepareDriveFolderCreationSubmission,
  updateDriveFolderCreationName,
  type DriveFolderCreationSession,
} from "./driveFolderCreationSession";
import { drivePreviewUrl } from "./drivePresentation";
import { useDriveMobileViewport } from "./useDriveMobileViewport";

export type { DriveUploaderOption };

type DriveUploadResult = {
  announcementMessage?: ChatMessage | null;
  node: DriveNode;
};

type DriveBrowserProps = {
  bootstrap: DriveBootstrap | null;
  canWrite: boolean;
  contextLabel?: string;
  currentUserId?: string | null;
  initialSelectedNodeId?: string | null;
  loading: boolean;
  notify: (message: string) => void;
  onAddContextLink?: (input: { contextId: string; contextType: DriveContextType; nodeId: string }) => Promise<DriveNodeDetails>;
  onCreateFolder: (input: { name: string; parentNodeId: string }) => Promise<DriveNode>;
  onDeleteNode: (nodeId: string) => Promise<void>;
  onListTrash?: () => Promise<DriveNode[]>;
  onLoadChildren: (parentNodeId: string) => Promise<DriveNode[]>;
  onLoadDetails?: (nodeId: string) => Promise<DriveNodeDetails>;
  onRefresh: () => Promise<void> | void;
  onRemoveContextLink?: (input: { linkId: string; nodeId: string }) => Promise<DriveNodeDetails>;
  onRestoreNode?: (nodeId: string) => Promise<DriveNode>;
  onRestoreVersion?: (input: { fileId: string; versionId: string }) => Promise<{ node: DriveNode; versions: DriveFileVersion[] }>;
  onSearch?: (input: {
    contextType?: DriveSearchContextFilter;
    previewKind?: DrivePreviewKind | "all";
    query?: string;
    signal?: AbortSignal;
    source?: DriveSearchSource;
    status?: DriveSearchStatus;
    type?: DriveSearchType;
    updated?: DriveSearchUpdatedRange;
    uploaderId?: string;
  }) => Promise<DriveNode[]>;
  onSelectedNodeIdChange?: (nodeId: string | null) => void;
  onUploadedAnnouncement?: (message: ChatMessage) => void;
  onUploadFile: (input: { file: File; onProgress?: (progress: ApiUploadProgress) => void; parentNodeId: string }) => Promise<DriveUploadResult>;
  onUploadVersion?: (input: { file: File; fileId: string; onProgress?: (progress: ApiUploadProgress) => void }) => Promise<{ node: DriveNode; versions: DriveFileVersion[] }>;
  resourceHref?: (nodeId: string) => string;
  uploaderOptions?: DriveUploaderOption[];
};

export function DriveBrowser({
  bootstrap,
  canWrite,
  contextLabel,
  currentUserId = null,
  initialSelectedNodeId = null,
  loading,
  notify,
  onAddContextLink,
  onCreateFolder,
  onDeleteNode,
  onListTrash,
  onLoadChildren,
  onLoadDetails,
  onRefresh,
  onRemoveContextLink,
  onRestoreNode,
  onRestoreVersion,
  onSearch,
  onSelectedNodeIdChange,
  onUploadedAnnouncement,
  onUploadFile,
  onUploadVersion,
  resourceHref,
  uploaderOptions = [],
}: DriveBrowserProps) {
  const [childrenByFolderId, setChildrenByFolderId] = useState<Map<string, DriveNode[]>>(new Map());
  const [details, setDetails] = useState<DriveNodeDetails | null>(null);
  const [detailsLoading, setDetailsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [expandedFolderIds, setExpandedFolderIds] = useState<Set<string>>(new Set());
  const [folderCreationSession, setFolderCreationSession] = useState<DriveFolderCreationSession>(idleDriveFolderCreationSession);
  const [loadingFolderIds, setLoadingFolderIds] = useState<Set<string>>(new Set());
  const [sort, setSort] = useState<DriveSort>("default");
  const [mobilePane, setMobilePane] = useState<DriveMobilePane>(initialSelectedNodeId ? "details" : "browse");
  const [mode, setMode] = useState<DriveMode>("browse");
  const [resourceLoading, setResourceLoading] = useState(false);
  const [searchFilters, setSearchFilters] = useState<DriveSearchFilters>(defaultDriveSearchFilters);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<DriveNode[]>([]);
  const searchRequest = useRef<AbortController | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [textPreviewByFileId, setTextPreviewByFileId] = useState<Map<string, string>>(new Map());
  const [textPreviewLoadingIds, setTextPreviewLoadingIds] = useState<Set<string>>(new Set());
  const [trashNodes, setTrashNodes] = useState<DriveNode[]>([]);
  const [uploadTask, setUploadTask] = useState<UploadTaskState | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const initialSelectedNodeIdRef = useRef<string | null>(initialSelectedNodeId);
  const loadDetailsRef = useRef(onLoadDetails);
  const notifyRef = useRef(notify);
  const previewColumnRef = useRef<HTMLElement | null>(null);
  const versionInputRef = useRef<HTMLInputElement | null>(null);
  const mobileViewport = useDriveMobileViewport();

  useEffect(() => {
    if (mode === "search") return () => searchRequest.current?.abort();
  }, [mode]);

  useEffect(() => {
    loadDetailsRef.current = onLoadDetails;
    notifyRef.current = notify;
  }, [notify, onLoadDetails]);

  useEffect(() => {
    initialSelectedNodeIdRef.current = initialSelectedNodeId;
    // An automatic first-result selection also updates the URL. Only opening a
    // resource (or following a link) should replace the mobile browser pane.
    if (!initialSelectedNodeId || initialSelectedNodeId === selectedNodeId) return;
    setSelectedNodeId(initialSelectedNodeId);
    if (mobileViewport) setMobilePane("details");
  }, [initialSelectedNodeId, mobileViewport]);

  useEffect(() => {
    if (!bootstrap) {
      setChildrenByFolderId(new Map());
      setExpandedFolderIds(new Set());
      setSelectedNodeId(null);
      setDetails(null);
      return;
    }
    const nextChildren = new Map([[bootstrap.root.id, bootstrap.children]]);
    setChildrenByFolderId(nextChildren);
    setExpandedFolderIds(new Set([bootstrap.root.id]));
    setSelectedNodeId((current) => {
      const initialNodeId = initialSelectedNodeIdRef.current;
      if (initialNodeId) return initialNodeId;
      if (mode !== "browse") return current;
      return current && hasNode(bootstrap.root, nextChildren, current) ? current : bootstrap.root.id;
    });
  }, [bootstrap]);

  useEffect(() => {
    onSelectedNodeIdChange?.(selectedNodeId);
  }, [onSelectedNodeIdChange, selectedNodeId]);

  const adHocNodeById = useMemo(() => {
    const items = [...searchResults, ...trashNodes, ...(bootstrap?.recentNodes ?? [])];
    return new Map(items.map((node) => [node.id, node]));
  }, [bootstrap?.recentNodes, searchResults, trashNodes]);

  const selectedNode = useMemo(() => {
    if (!selectedNodeId) return null;
    const modeNode =
      mode === "trash"
        ? trashNodes.find((node) => node.id === selectedNodeId)
        : mode === "search"
          ? searchResults.find((node) => node.id === selectedNodeId)
          : mode === "recent"
            ? bootstrap?.recentNodes?.find((node) => node.id === selectedNodeId)
            : null;
    if (mode !== "browse" && modeNode) return modeNode;
    const adHocNode = adHocNodeById.get(selectedNodeId) ?? null;
    return findNode(bootstrap?.root ?? null, childrenByFolderId, selectedNodeId)
      ?? adHocNode
      ?? null;
  }, [adHocNodeById, bootstrap?.recentNodes, bootstrap?.root, childrenByFolderId, mode, searchResults, selectedNodeId, trashNodes]);

  const effectiveNode = details?.node ?? selectedNode;
  const selectedFolder = useMemo(() => {
    if (effectiveNode?.type === "folder" && !effectiveNode.deletedAt) return effectiveNode;
    if (!effectiveNode?.parentId) return null;
    return findNode(bootstrap?.root ?? null, childrenByFolderId, effectiveNode.parentId) ?? null;
  }, [bootstrap?.root, childrenByFolderId, effectiveNode]);
  const uploadTarget = selectedFolder ?? bootstrap?.root ?? null;
  const canMutateDrive = canWrite && Boolean(bootstrap);
  const folderCreationActive = folderCreationSession.status !== "idle";
  const folderCreationName = folderCreationSession.status === "idle" ? "" : folderCreationSession.name;
  const folderCreationSubmitting = folderCreationSession.status === "submitting";
  const folderCreationSubmitEnabled = canMutateDrive && Boolean(uploadTarget) && driveFolderCreationCanSubmit(folderCreationSession);
  const selectedFile = effectiveNode?.file ?? null;
  const textPreview = selectedFile ? textPreviewByFileId.get(selectedFile.id) : undefined;
  const textPreviewLoading = Boolean(selectedFile && textPreviewLoadingIds.has(selectedFile.id));
  const rootItemCount = bootstrap?.children.length ?? 0;
  const recentItemCount = bootstrap?.recentNodes?.length ?? 0;
  const activeScopeLabel = contextLabel ?? "团队空间";
  const activeModeSummary =
    mode === "browse" ? `${rootItemCount} 项根资源`
      : mode === "recent" ? `${recentItemCount} 项最近更新`
        : mode === "search" ? `${searchResults.length} 项搜索结果`
          : `${trashNodes.length} 项可恢复资源`;
  const uploadTargetLabel = uploadTarget?.name ?? "未选择上传位置";

  useEffect(() => {
    const nodeId = selectedNodeId;
    const loadDetails = loadDetailsRef.current;
    if (!nodeId || !loadDetails) {
      setDetails(null);
      return;
    }
    let disposed = false;
    setDetails((current) => current?.node.id === nodeId ? current : null);
    setDetailsLoading(true);
    loadDetails(nodeId)
      .then((loaded) => {
        if (!disposed) setDetails(loaded);
      })
      .catch((error) => {
        if (disposed) return;
        const message = error instanceof Error ? error.message : "文件详情加载失败";
        notifyRef.current(message);
        setDetails(null);
      })
      .finally(() => {
        if (!disposed) setDetailsLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, [selectedNodeId]);

  useEffect(() => {
    const file = selectedFile;
    if (!file?.previewUrl || (file.previewKind !== "markdown" && file.previewKind !== "text")) return undefined;
    if (textPreviewByFileId.has(file.id)) return undefined;
    const controller = new AbortController();
    const previewUrl = drivePreviewUrl(file);
    setTextPreviewLoadingIds((items) => new Set(items).add(file.id));
    fetch(previewUrl, { cache: "no-store", credentials: "include", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`Text preview failed with ${response.status}`);
        const text = await response.text();
        setTextPreviewByFileId((items) => new Map(items).set(file.id, text.slice(0, 200_000)));
      })
      .catch((error) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setTextPreviewByFileId((items) => new Map(items).set(file.id, "预览加载失败"));
      })
      .finally(() => {
        setTextPreviewLoadingIds((items) => {
          const next = new Set(items);
          next.delete(file.id);
          return next;
        });
      });
    return () => controller.abort();
  }, [selectedFile, textPreviewByFileId]);

  const loadChildren = async (folderId: string) => {
    setLoadingFolderIds((items) => new Set(items).add(folderId));
    setErrorMessage(null);
    try {
      const children = await onLoadChildren(folderId);
      setChildrenByFolderId((items) => new Map(items).set(folderId, children));
    } catch (error) {
      const message = error instanceof Error ? error.message : "文件夹加载失败";
      setErrorMessage(message);
      notify(message);
    } finally {
      setLoadingFolderIds((items) => {
        const next = new Set(items);
        next.delete(folderId);
        return next;
      });
    }
  };

  const runSearch = async (nextQuery = searchQuery, nextFilters = searchFilters) => {
    if (!onSearch) return;
    searchRequest.current?.abort();
    searchRequest.current = new AbortController();
    const { signal } = searchRequest.current;
    const input = {
      ...nextFilters,
      query: nextQuery,
      signal,
      uploaderId: nextFilters.uploaderId === "all" ? undefined : nextFilters.uploaderId,
    };
    setMode("search");
    setResourceLoading(true);
    setErrorMessage(null);
    try {
      const nodes = await onSearch(input);
      if (signal.aborted) return;
      setSearchResults(nodes);
      setSelectedNodeId(nodes[0]?.id ?? null);
    } catch (error) {
      if (signal.aborted) return;
      const message = error instanceof Error ? error.message : "搜索失败";
      setErrorMessage(message);
      notify(message);
      return;
    } finally {
      if (!signal.aborted) setResourceLoading(false);
    }
    // Only the full resource browser expands a general search to legacy titles.
    if (!nextQuery.trim() || input.source !== "all" || input.contextType !== "all") return;
    try {
      const extra = await onSearch({ ...input, source: "legacy" });
      if (signal.aborted || !extra.length) return;
      setSearchResults((current) => {
        const byId = new Map(current.map((node) => [node.id, node]));
        for (const node of extra) if (!byId.has(node.id)) byId.set(node.id, node);
        return [...byId.values()];
      });
      setSelectedNodeId((current) => current ?? extra[0].id);
    } catch {
      if (!signal.aborted) notify("未能补充目标、指标和任务的搜索结果");
    }
  };

  const runCollectionSearch = async (nextFilters: Partial<DriveSearchFilters>, nextQuery = "") => {
    const mergedFilters: DriveSearchFilters = { ...defaultDriveSearchFilters, ...nextFilters };
    setSearchQuery(nextQuery);
    setSearchFilters(mergedFilters);
    await runSearch(nextQuery, mergedFilters);
  };

  const updateSearchFilter = <Key extends keyof DriveSearchFilters>(key: Key, value: DriveSearchFilters[Key]) => {
    const nextFilters = { ...searchFilters, [key]: value };
    setSearchFilters(nextFilters);
    if (mode === "search") void runSearch(searchQuery, nextFilters);
  };

  const selectBrowseCollection = () => {
    setMode("browse");
    setResourceLoading(false);
    setErrorMessage(null);
    setSearchFilters(defaultDriveSearchFilters);
    setSearchQuery("");
    setSelectedNodeId((current) => {
      if (!bootstrap) return null;
      if (current && hasNode(bootstrap.root, childrenByFolderId, current)) return current;
      return bootstrap.root.id;
    });
  };

  const selectRecentCollection = () => {
    setMode("recent");
    setResourceLoading(false);
    setErrorMessage(null);
    setSearchFilters(defaultDriveSearchFilters);
    setSearchQuery("");
    setSelectedNodeId(bootstrap?.recentNodes?.[0]?.id ?? null);
  };

  const loadTrash = async () => {
    if (!onListTrash) return;
    setMode("trash");
    setResourceLoading(true);
    setErrorMessage(null);
    try {
      const nodes = await onListTrash();
      setTrashNodes(nodes);
      setSelectedNodeId(nodes[0]?.id ?? null);
    } catch (error) {
      const message = error instanceof Error ? error.message : "回收站加载失败";
      setErrorMessage(message);
      notify(message);
    } finally {
      setResourceLoading(false);
    }
  };

  const toggleFolder = (node: DriveNode) => {
    setMode("browse");
    setSelectedNodeId(node.id);
    setExpandedFolderIds((items) => {
      const next = new Set(items);
      if (next.has(node.id)) {
        next.delete(node.id);
      } else {
        next.add(node.id);
        if (!childrenByFolderId.has(node.id)) void loadChildren(node.id);
      }
      return next;
    });
  };

  const patchNodeEverywhere = (node: DriveNode) => {
    if (node.parentId) {
      setChildrenByFolderId((items) => appendChildNode(items, node.parentId ?? "", node));
    }
    setSearchResults((items) => items.map((item) => item.id === node.id ? node : item));
    setTrashNodes((items) => items.map((item) => item.id === node.id ? node : item));
  };

  const createFolder = async () => {
    const submission = prepareDriveFolderCreationSubmission(folderCreationSession);
    if (!canMutateDrive || !uploadTarget || !submission) return;
    setFolderCreationSession(submission.session);
    setErrorMessage(null);
    try {
      const node = await onCreateFolder({ name: submission.name, parentNodeId: uploadTarget.id });
      setChildrenByFolderId((items) => appendChildNode(items, uploadTarget.id, node));
      setExpandedFolderIds((items) => new Set(items).add(uploadTarget.id));
      setMode("browse");
      setSelectedNodeId(node.id);
      setFolderCreationSession(finishDriveFolderCreation());
    } catch (error) {
      setFolderCreationSession((session) => failDriveFolderCreation(session));
      const message = error instanceof Error ? error.message : "新建文件夹失败";
      setErrorMessage(message);
      notify(message);
    }
  };

  const uploadFiles = async (files: FileList | null) => {
    if (!files || files.length === 0 || !canMutateDrive || !uploadTarget) return;
    for (const file of Array.from(files)) {
      setUploadTask({ fileName: file.name, percent: null });
      setErrorMessage(null);
      try {
        const response = await onUploadFile({
          file,
          parentNodeId: uploadTarget.id,
          onProgress: (progress) => {
            setUploadTask({ fileName: file.name, percent: progress.percent });
          },
        });
        setChildrenByFolderId((items) => appendChildNode(items, uploadTarget.id, response.node));
        setExpandedFolderIds((items) => new Set(items).add(uploadTarget.id));
        setMode("browse");
        setSelectedNodeId(response.node.id);
        if (response.announcementMessage) onUploadedAnnouncement?.(response.announcementMessage);
      } catch (error) {
        const message = error instanceof Error ? error.message : "上传云盘失败";
        setErrorMessage(message);
        notify(message);
        break;
      } finally {
        setUploadTask(null);
      }
    }
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const uploadVersion = async (files: FileList | null) => {
    const fileMeta = selectedFile;
    if (!files?.[0] || !fileMeta || !onUploadVersion || !canMutateDrive) return;
    const file = files[0];
    setUploadTask({ fileName: file.name, percent: null });
    setErrorMessage(null);
    try {
      const response = await onUploadVersion({
        file,
        fileId: fileMeta.id,
        onProgress: (progress) => {
          setUploadTask({ fileName: file.name, percent: progress.percent });
        },
      });
      patchNodeEverywhere(response.node);
      setTextPreviewByFileId((items) => removeTextPreview(items, fileMeta.id));
      setDetails((current) => current ? { ...current, node: response.node, versions: response.versions } : current);
      setSelectedNodeId(response.node.id);
    } catch (error) {
      const message = error instanceof Error ? error.message : "上传新版本失败";
      setErrorMessage(message);
      notify(message);
    } finally {
      setUploadTask(null);
      if (versionInputRef.current) versionInputRef.current.value = "";
    }
  };

  const deleteSelectedNode = async () => {
    if (!canMutateDrive || !effectiveNode || effectiveNode.id === bootstrap?.root.id) return;
    setErrorMessage(null);
    try {
      await onDeleteNode(effectiveNode.id);
      setSelectedNodeId(bootstrap?.root.id ?? null);
      await onRefresh();
    } catch (error) {
      const message = error instanceof Error ? error.message : "删除云盘失败";
      setErrorMessage(message);
      notify(message);
    }
  };

  const restoreSelectedNode = async () => {
    if (!effectiveNode?.deletedAt || !onRestoreNode || !canMutateDrive) return;
    setErrorMessage(null);
    try {
      const node = await onRestoreNode(effectiveNode.id);
      setTrashNodes((items) => items.filter((item) => item.id !== node.id));
      setSelectedNodeId(node.id);
      setMode("browse");
      await onRefresh();
    } catch (error) {
      const message = error instanceof Error ? error.message : "恢复失败，可能存在同名文件";
      setErrorMessage(message);
      notify(message);
    }
  };

  const restoreVersion = async (versionId: string) => {
    const file = selectedFile;
    if (!file || !onRestoreVersion || !canMutateDrive) return;
    setErrorMessage(null);
    try {
      const response = await onRestoreVersion({ fileId: file.id, versionId });
      patchNodeEverywhere(response.node);
      setTextPreviewByFileId((items) => removeTextPreview(items, file.id));
      setDetails((current) => current ? { ...current, node: response.node, versions: response.versions } : current);
    } catch (error) {
      const message = error instanceof Error ? error.message : "版本恢复失败";
      setErrorMessage(message);
      notify(message);
    }
  };

  const addContext = async ({ id, type }: DriveContextOption) => {
    if (!effectiveNode || !onAddContextLink) return;
    setErrorMessage(null);
    try {
      const nextDetails = await onAddContextLink({ contextId: id, contextType: type, nodeId: effectiveNode.id });
      setDetails(nextDetails);
    } catch (error) {
      const message = error instanceof Error ? error.message : "关联工作上下文失败";
      setErrorMessage(message);
      notify(message);
    }
  };

  const removeContext = async (linkId: string) => {
    if (!effectiveNode || !onRemoveContextLink) return;
    setErrorMessage(null);
    try {
      const nextDetails = await onRemoveContextLink({ linkId, nodeId: effectiveNode.id });
      setDetails(nextDetails);
    } catch (error) {
      const message = error instanceof Error ? error.message : "移除工作上下文失败";
      setErrorMessage(message);
      notify(message);
    }
  };

  const resourceList = mode === "recent"
    ? (bootstrap?.recentNodes ?? [])
    : mode === "search"
      ? searchResults
      : mode === "trash"
        ? trashNodes
        : [];

  const activeCollectionKey = useMemo<DriveCollectionKey>(() => {
    if (mode === "browse") return "folders";
    if (mode === "recent") return "recent";
    if (mode === "trash") return "trash";
    if (mode !== "search") return "folders";
    if (searchQuery.trim()) return "search";
    if (searchFilters.source === "chat") return "chat";
    if (searchFilters.source === "objective") return "objective";
    if (searchFilters.source === "result") return "result";
    if (searchFilters.source === "task") return "task";
    if (searchFilters.source === "feedback") return "feedback";
    if (searchFilters.source === "workLog") return "workLog";
    if (currentUserId && searchFilters.uploaderId === currentUserId) return "mine";
    return "all";
  }, [currentUserId, mode, searchFilters.source, searchFilters.uploaderId, searchQuery]);

  const listTitle = collectionTitle(activeCollectionKey, mode);
  const listDescription = collectionDescription(activeCollectionKey, mode, activeScopeLabel);
  const collectionItems: DriveCollectionItem[] = [
    {
      description: "按名称、来源和上下文聚合",
      icon: Inbox,
      key: "all",
      label: "全部资源",
      onSelect: () => void runCollectionSearch({ status: "active" }),
    },
    {
      count: rootItemCount,
      description: "保留文件夹层级和上传落点",
      icon: Folder,
      key: "folders",
      label: "文件夹树",
      onSelect: selectBrowseCollection,
    },
    {
      count: recentItemCount,
      description: "最近修改和上传",
      icon: Clock3,
      key: "recent",
      label: "最近",
      onSelect: selectRecentCollection,
    },
    {
      description: "当前账号上传的资源",
      disabled: !currentUserId,
      icon: UserRound,
      key: "mine",
      label: "我上传的",
      onSelect: () => {
        if (!currentUserId) return;
        void runCollectionSearch({ uploaderId: currentUserId });
      },
    },
    {
      description: "群聊绑定和聊天上传",
      icon: MessageSquare,
      key: "chat",
      label: "聊天资源",
      onSelect: () => void runCollectionSearch({ source: "chat" }),
    },
    {
      description: "目标说明、证据和附件",
      icon: Target,
      key: "objective",
      label: "目标资源",
      onSelect: () => void runCollectionSearch({ source: "objective" }),
    },
    {
      description: "指标证明和过程材料",
      icon: FileText,
      key: "result",
      label: "指标资源",
      onSelect: () => void runCollectionSearch({ source: "result" }),
    },
    {
      description: "任务执行资料",
      icon: ListChecks,
      key: "task",
      label: "任务资源",
      onSelect: () => void runCollectionSearch({ source: "task" }),
    },
    {
      description: "反馈截图、日志和证据",
      icon: NotebookPen,
      key: "feedback",
      label: "反馈资源",
      onSelect: () => void runCollectionSearch({ source: "feedback" }),
    },
    {
      description: "工作日志里的附件",
      icon: Activity,
      key: "workLog",
      label: "日志资源",
      onSelect: () => void runCollectionSearch({ source: "workLog" }),
    },
    {
      count: bootstrap?.trashCount ?? 0,
      description: "删除后的可恢复资源",
      icon: Trash2,
      key: "trash",
      label: "已删除",
      onSelect: () => void loadTrash(),
    },
  ];

  const copyResourceLink = async (node: DriveNode) => {
    const href = resourceHref?.(node.id) ?? `${window.location.origin}/resources/${encodeURIComponent(node.id)}`;
    try {
      await navigator.clipboard.writeText(href);
      notify("资源链接已复制");
    } catch {
      notify("复制链接失败，请检查浏览器剪贴板权限");
    }
  };

  const selectResourceNode = (nodeId: string) => {
    setSelectedNodeId(nodeId);
    if (!mobileViewport) return;
    setMobilePane("details");
    window.setTimeout(() => previewColumnRef.current?.scrollIntoView({ block: "start", behavior: "auto" }), 0);
  };

  return (
    <div className="orf-drive-panel">
      {loading && !bootstrap ? (
        <div className="orf-drive-empty"><Loader2 className="h-5 w-5 animate-spin" /> 加载云盘</div>
      ) : bootstrap ? (
        <div className="orf-drive-workbench-grid" data-mobile-pane={mobilePane}>
          <aside className="orf-drive-sidebar" aria-label="资源集合">
            <DriveWorkbenchHeader
              activeModeSummary={activeModeSummary}
              activeScopeLabel={activeScopeLabel}
              recentItemCount={recentItemCount}
              rootItemCount={rootItemCount}
              trashCount={bootstrap.trashCount ?? 0}
            />

            <DriveCollectionNav activeKey={activeCollectionKey} items={collectionItems} />

            <DriveSidebarActions
              canMutateDrive={canMutateDrive}
              canRestoreNode={Boolean(onRestoreNode)}
              canUploadVersion={Boolean(onUploadVersion)}
              effectiveNode={effectiveNode}
              errorMessage={errorMessage}
              fileInputRef={fileInputRef}
              folderCreationActive={folderCreationActive}
              folderCreationName={folderCreationName}
              folderCreationSubmitEnabled={folderCreationSubmitEnabled}
              folderCreationSubmitting={folderCreationSubmitting}
              loading={loading}
              mode={mode}
              onBeginFolderCreation={() => setFolderCreationSession((session) => session.status === "idle" ? beginDriveFolderCreation() : session)}
              onCancelFolderCreation={() => setFolderCreationSession(finishDriveFolderCreation())}
              onCreateFolder={() => void createFolder()}
              onDeleteSelectedNode={() => void deleteSelectedNode()}
              onFolderCreationNameChange={(value) => setFolderCreationSession((session) => updateDriveFolderCreationName(session, value))}
              onRefresh={() => void onRefresh()}
              onRestoreSelectedNode={() => void restoreSelectedNode()}
              onUploadFiles={(files) => void uploadFiles(files)}
              onUploadVersion={(files) => void uploadVersion(files)}
              rootNodeId={bootstrap.root.id}
              selectedFile={selectedFile}
              uploadTarget={uploadTarget}
              uploadTargetLabel={uploadTargetLabel}
              uploadTask={uploadTask}
              versionInputRef={versionInputRef}
            />
          </aside>

          <main className="orf-drive-main" aria-label="资源列表">
            <div className="orf-drive-main-heading">
              <div>
                <span>当前集合</span>
                <strong>{listTitle}</strong>
                <em>{listDescription}</em>
              </div>
              <small>{mode === "browse" ? `${rootItemCount} 项根资源` : `${resourceList.length} 项`}</small>
            </div>

            <DriveToolbar
              activeFilters={searchFilters}
              currentUserId={currentUserId}
              mode={mode}
              onChangeFilter={updateSearchFilter}
              onQueryChange={setSearchQuery}
              onSubmitSearch={() => void runSearch()}
              sort={sort}
              onSortChange={setSort}
              searchQuery={searchQuery}
              uploaderOptions={uploaderOptions}
            />

            <DriveEntryList
              childrenByFolderId={childrenByFolderId}
              expandedFolderIds={expandedFolderIds}
              loadingFolderIds={loadingFolderIds}
              mode={mode}
              onSelectNode={selectResourceNode}
              onToggleFolder={toggleFolder}
              resourceList={resourceList}
              sort={sort}
              resourceLoading={resourceLoading}
              rootNode={bootstrap.root}
              selectedNodeId={selectedNodeId}
            />
          </main>

          <DrivePreviewController
            canWrite={canMutateDrive}
            details={details}
            detailsLoading={detailsLoading}
            node={effectiveNode}
            onAddContext={onAddContextLink ? addContext : undefined}
            onBackToBrowse={() => setMobilePane("browse")}
            onCopyResourceLink={resourceHref ? copyResourceLink : undefined}
            onRemoveContext={onRemoveContextLink ? removeContext : undefined}
            onRestoreNode={onRestoreNode ? () => void restoreSelectedNode() : undefined}
            onRestoreVersion={onRestoreVersion ? restoreVersion : undefined}
            previewColumnRef={previewColumnRef}
            textPreview={textPreview}
            textPreviewLoading={textPreviewLoading}
            uploadTarget={uploadTarget}
          />
        </div>
      ) : (
        <div className="orf-drive-empty">
          <Folder className="h-8 w-8" />
          <strong>云盘不可用</strong>
        </div>
      )}
    </div>
  );
}
