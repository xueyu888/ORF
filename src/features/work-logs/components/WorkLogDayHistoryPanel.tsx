import { clsx } from "clsx";
import {
  File,
  FileText,
  Folder,
  Image,
  Loader2,
  PencilLine,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Button, Card } from "../../../components/ui";
import { searchDriveRequest } from "../../../state/apiClient";
import type {
  CommentThread,
  DriveNode,
  WorkLogEntry,
} from "../../../types/orf";
import { RelatedResourcesPanel } from "../../drive/RelatedResourcesPanel";
import { driveNodeMetaLabel, formatDriveDateTime } from "../../drive/drivePresentation";
import { workLogCommentCountForEntry } from "../workLogCommentModel";
import {
  formatWorkLogDurationMinutes,
  formatWorkLogProgressEstimate,
  workLogEntryTargetLabel,
} from "../workLogEditorModel";
import { WorkLogCommentButton, WorkLogIssueLink, WorkLogMarkdown } from "./WorkLogEntryPrimitives";
import {
  formatActivityTime,
  type WorkLogDayResourceItem,
} from "./shared";

export type WorkLogDayHistoryPanelProps = {
  canEditResources: boolean;
  commentThreads: readonly CommentThread[];
  currentEditingEntryId: string | null;
  deletingEntryId: string | null;
  entries: WorkLogEntry[];
  linkedEntryId: string | null;
  loading: boolean;
  notify: (message: string) => void;
  onComment: (entry: WorkLogEntry) => void;
  onDelete: (entry: WorkLogEntry) => void;
  onEdit: (entry: WorkLogEntry) => void;
  onResourceChanged: () => void;
  resourceRevision: number;
  saving: boolean;
};

export function WorkLogDayHistoryPanel({
  canEditResources,
  commentThreads,
  currentEditingEntryId,
  deletingEntryId,
  entries,
  linkedEntryId,
  loading,
  notify,
  onComment,
  onDelete,
  onEdit,
  onResourceChanged,
  resourceRevision,
  saving,
}: WorkLogDayHistoryPanelProps) {
  return (
    <Card className="work-logs-panel work-logs-history-panel">
      {loading ? (
        <div className="work-logs-loading">
          <Loader2 className="h-5 w-5 animate-spin" />
          加载中
        </div>
      ) : (
        <>
          <WorkLogDayResourcesSummary
            entries={entries}
            notify={notify}
            revision={resourceRevision}
          />
          <WorkLogHistoryList
            canEditResources={canEditResources}
            commentThreads={commentThreads}
            currentEditingEntryId={currentEditingEntryId}
            deletingEntryId={deletingEntryId}
            entries={entries}
            linkedEntryId={linkedEntryId}
            notify={notify}
            onComment={onComment}
            onDelete={onDelete}
            onEdit={onEdit}
            onResourceChanged={onResourceChanged}
            saving={saving}
          />
        </>
      )}
    </Card>
  );
}

export function WorkLogDayResourcesSummary({
  entries,
  notify,
  revision,
}: {
  entries: WorkLogEntry[];
  notify: (message: string) => void;
  revision: number;
}) {
  const [items, setItems] = useState<WorkLogDayResourceItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const entrySignature = useMemo(() => entries.map((entry) => entry.id).join("|"), [entries]);

  useEffect(() => {
    let disposed = false;
    if (entries.length === 0) {
      setItems([]);
      setErrorMessage("");
      setLoading(false);
      return undefined;
    }
    setLoading(true);
    setErrorMessage("");
    Promise.allSettled(
      entries.map(async (entry) => {
        const response = await searchDriveRequest({
          contextId: entry.id,
          contextType: "workLog",
          limit: 8,
          status: "active",
          type: "all",
        });
        return response.nodes.map((node): WorkLogDayResourceItem => ({ entry, node }));
      }),
    )
      .then((results) => {
        if (disposed) return;
        const nextItems: WorkLogDayResourceItem[] = [];
        let failed = false;
        for (const result of results) {
          if (result.status === "fulfilled") nextItems.push(...result.value);
          else failed = true;
        }
        setItems(dedupeWorkLogDayResources(nextItems));
        if (failed) {
          const message = "部分日志资源加载失败";
          setErrorMessage(message);
          notify(message);
        }
      })
      .catch((error) => {
        if (disposed) return;
        const message = error instanceof Error ? error.message : "当天资源加载失败";
        setErrorMessage(message);
        notify(message);
        setItems([]);
      })
      .finally(() => {
        if (!disposed) setLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, [entrySignature, entries, notify, revision]);

  return (
    <section className="work-logs-day-resources" aria-label="当天相关资源">
      <div className="work-logs-day-resources-heading">
        <span>
          <strong>当天资源</strong>
          <small>{loading ? "同步中" : `${items.length} 项`}</small>
        </span>
      </div>
      {errorMessage ? (
        <div className="work-logs-day-resources-empty is-error">{errorMessage}</div>
      ) : loading && items.length === 0 ? (
        <div className="work-logs-day-resources-empty">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>正在同步资源</span>
        </div>
      ) : items.length > 0 ? (
        <div className="work-logs-day-resources-list">
          {items.map((item) => (
            <WorkLogDayResourceRow item={item} key={`${item.entry.id}:${item.node.id}`} />
          ))}
        </div>
      ) : (
        <div className="work-logs-day-resources-empty">当天日志还没有关联资源</div>
      )}
    </section>
  );
}

function WorkLogDayResourceRow({ item }: { item: WorkLogDayResourceItem }) {
  const Icon = iconForDriveNode(item.node);
  const meta = [workLogEntryTargetLabel(item.entry), driveNodeMetaLabel(item.node), formatDriveDateTime(item.node.updatedAt)]
    .filter(Boolean)
    .join(" · ");
  return (
    <Link className="work-logs-day-resource-row" to={`/resources/${encodeURIComponent(item.node.id)}/preview`} title={item.node.name}>
      <Icon className="h-4 w-4" aria-hidden="true" />
      <span>
        <strong>{item.node.name}</strong>
        <small>{meta}</small>
      </span>
    </Link>
  );
}

function dedupeWorkLogDayResources(items: WorkLogDayResourceItem[]) {
  const byNodeId = new Map<string, WorkLogDayResourceItem>();
  for (const item of items) {
    if (!byNodeId.has(item.node.id)) byNodeId.set(item.node.id, item);
  }
  return [...byNodeId.values()].sort((left, right) => {
    const leftTime = new Date(left.node.updatedAt).getTime();
    const rightTime = new Date(right.node.updatedAt).getTime();
    if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) return rightTime - leftTime;
    return left.node.name.localeCompare(right.node.name, "zh-CN");
  });
}

function iconForDriveNode(node: DriveNode) {
  if (node.type === "folder") return Folder;
  if (node.file?.previewKind === "image") return Image;
  if (node.file?.previewKind === "docx" || node.file?.previewKind === "pdf" || node.file?.previewKind === "markdown" || node.file?.previewKind === "text") return FileText;
  return File;
}

export function WorkLogHistoryList({
  canEditResources,
  commentThreads,
  currentEditingEntryId,
  deletingEntryId,
  entries,
  linkedEntryId,
  notify,
  onComment,
  onDelete,
  onEdit,
  onResourceChanged,
  saving,
}: {
  canEditResources: boolean;
  commentThreads: readonly CommentThread[];
  currentEditingEntryId: string | null;
  deletingEntryId: string | null;
  entries: WorkLogEntry[];
  linkedEntryId: string | null;
  notify: (message: string) => void;
  onComment: (entry: WorkLogEntry) => void;
  onDelete: (entry: WorkLogEntry) => void;
  onEdit: (entry: WorkLogEntry) => void;
  onResourceChanged: () => void;
  saving: boolean;
}) {
  const entryElementsRef = useRef(new Map<string, HTMLElement>());
  const entryIds = useMemo(() => entries.map((entry) => entry.id).join("|"), [entries]);

  useEffect(() => {
    if (!linkedEntryId) return;
    if (!entries.some((entry) => entry.id === linkedEntryId)) return;

    const frameId = window.requestAnimationFrame(() => {
      const element = entryElementsRef.current.get(linkedEntryId);
      element?.scrollIntoView({ behavior: "smooth", block: "center" });
    });

    return () => window.cancelAnimationFrame(frameId);
  }, [entryIds, entries, linkedEntryId]);

  return (
    <section className="work-logs-history">
      <div className="work-logs-history-heading">
        <h3>当天记录</h3>
        <span>{entries.length} 条</span>
      </div>
      {entries.length > 0 ? (
        <div className="work-logs-history-list">
          {entries.map((entry) => (
            <article
              className={clsx(
                "work-logs-history-entry",
                entry.id === currentEditingEntryId &&
                  "work-logs-history-entry-active",
                entry.id === linkedEntryId &&
                  "work-logs-history-entry-linked",
              )}
              data-work-log-entry-id={entry.id}
              key={entry.id}
              ref={(element) => {
                if (element) entryElementsRef.current.set(entry.id, element);
                else entryElementsRef.current.delete(entry.id);
              }}
            >
              <div className="work-logs-history-entry-header">
                <div className="work-logs-history-entry-meta">
                  <span>{workLogEntryTargetLabel(entry)}</span>
                  <WorkLogIssueLink entry={entry} />
                  <time>{formatActivityTime(entry.updatedAt)}</time>
                </div>
                <div className="work-logs-history-actions">
                  {entry.durationMinutes !== null &&
                    entry.durationMinutes !== undefined && (
                      <span className="work-logs-duration-pill">
                        {formatWorkLogDurationMinutes(entry.durationMinutes)}
                      </span>
                    )}
                  {formatWorkLogProgressEstimate(entry.remainingEstimatePercent) && (
                    <span className="work-logs-progress-pill">
                      {formatWorkLogProgressEstimate(entry.remainingEstimatePercent)}
                    </span>
                  )}
                  <WorkLogCommentButton
                    count={workLogCommentCountForEntry(commentThreads, entry.id)}
                    label={`评论日志：${workLogEntryTargetLabel(entry)}`}
                    onClick={() => onComment(entry)}
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    aria-label={`编辑日志：${workLogEntryTargetLabel(entry)}`}
                    disabled={saving}
                    onClick={() => onEdit(entry)}
                  >
                    <PencilLine className="h-4 w-4" />
                    编辑
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="danger"
                    aria-label={`删除日志：${workLogEntryTargetLabel(entry)}`}
                    disabled={saving || deletingEntryId === entry.id}
                    onClick={() => onDelete(entry)}
                  >
                    {deletingEntryId === entry.id ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Trash2 className="h-4 w-4" />
                    )}
                    删除
                  </Button>
                </div>
              </div>
              <WorkLogMarkdown body={entry.bodyMarkdown} />
              {entry.id === currentEditingEntryId && (
                <RelatedResourcesPanel
                  canEdit={canEditResources}
                  className="work-logs-entry-related-resources"
                  compact
                  contextId={entry.id}
                  contextType="workLog"
                  emptyLabel="这条日志还没有资源"
                  limit={4}
                  notify={notify}
                  onChanged={onResourceChanged}
                  title="日志资源"
                />
              )}
            </article>
          ))}
        </div>
      ) : (
        <div className="work-logs-history-empty">当天还没有提交记录</div>
      )}
    </section>
  );
}
