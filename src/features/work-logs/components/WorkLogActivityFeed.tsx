import { workLogEntryClassification } from "../../../domain/orfWorkLogs";
import { clsx } from "clsx";
import {
  Activity,
  Loader2,
  NotebookPen,
  Plus,
  RefreshCw,
  Tags,
  Target,
} from "lucide-react";
import { useEffect, useMemo, useRef } from "react";
import { Link } from "react-router-dom";
import { EmptyState } from "../../../components/primitives";
import { Button, Card, IconButton } from "../../../components/ui";
import { UserAvatar } from "../../../components/UserAvatar";
import type { CommentThread, WorkLogActivityItem } from "../../../types/orf";
import { workLogCommentCountForEntry } from "../workLogCommentModel";
import {
  formatWorkLogDurationMinutes,
  formatWorkLogProgressEstimate,
} from "../workLogEditorModel";
import { workLogActivityCollapsedLimit } from "../workLogReadModelConfig";
import { WorkLogCommentButton, WorkLogIssueLink, WorkLogMarkdown } from "./WorkLogEntryPrimitives";
import {
  activityDateLabel,
  formatActivityTime,
  groupActivityByDate,
} from "./shared";

export type WorkLogActivityFeedProps = {
  commentThreads: readonly CommentThread[];
  currentUserId: string | null;
  entries: WorkLogActivityItem[];
  error: string;
  expanded: boolean;
  hasMore: boolean;
  linkedEntryId: string | null;
  loading: boolean;
  onComment: (entry: WorkLogActivityItem) => void;
  onExpand: () => void;
  onRefresh: () => void;
};

export function WorkLogActivityFeed({
  commentThreads,
  currentUserId,
  entries,
  error,
  expanded,
  hasMore,
  linkedEntryId,
  loading,
  onComment,
  onExpand,
  onRefresh,
}: WorkLogActivityFeedProps) {
  const entryElementsRef = useRef(new Map<string, HTMLElement>());
  const activityGroups = useMemo(() => groupActivityByDate(entries), [entries]);
  const linkedEntryVisible = useMemo(
    () => Boolean(linkedEntryId && entries.some((entry) => entry.id === linkedEntryId)),
    [entries, linkedEntryId],
  );

  useEffect(() => {
    if (!linkedEntryId || !linkedEntryVisible) return;

    const frameId = window.requestAnimationFrame(() => {
      const element = entryElementsRef.current.get(linkedEntryId);
      element?.scrollIntoView({ behavior: "smooth", block: "center" });
    });

    return () => window.cancelAnimationFrame(frameId);
  }, [linkedEntryId, linkedEntryVisible]);

  return (
    <Card className="work-logs-panel work-logs-activity-panel">
      <div className="work-logs-panel-heading">
        <div>
          <h2>团队动态</h2>
          <p>
            {expanded
              ? `已展开最新 ${entries.length} 条`
              : `历史最新 ${workLogActivityCollapsedLimit} 条`}
          </p>
        </div>
        <IconButton
          icon={RefreshCw}
          label="刷新动态"
          onClick={onRefresh}
        />
      </div>
      {error && <div className="work-logs-error">{error}</div>}
      {loading ? (
        <div className="work-logs-loading">
          <Loader2 className="h-5 w-5 animate-spin" />
          加载中
        </div>
      ) : activityGroups.length > 0 ? (
        <>
          <div className="work-logs-activity-list">
            {activityGroups.map((group) => (
              <section
                className="work-logs-activity-group"
                key={group.date}
              >
                <h3>{activityDateLabel(group.date)}</h3>
                {group.entries.map((entry) => (
                  <WorkLogActivityCard
                    commentCount={workLogCommentCountForEntry(commentThreads, entry.id)}
                    currentUserId={currentUserId}
                    entry={entry}
                    key={entry.id}
                    linked={entry.id === linkedEntryId}
                    onComment={onComment}
                    onRegisterElement={(entryId, element) => {
                      if (element) entryElementsRef.current.set(entryId, element);
                      else entryElementsRef.current.delete(entryId);
                    }}
                  />
                ))}
              </section>
            ))}
          </div>
          {hasMore && (
            <div className="work-logs-activity-footer">
              <Button
                type="button"
                variant="secondary"
                onClick={onExpand}
              >
                <Plus className="h-4 w-4" />
                展开更多
              </Button>
            </div>
          )}
        </>
      ) : (
        <EmptyState compact icon={<Activity className="h-6 w-6" />} title="暂无团队日志" />
      )}
    </Card>
  );
}

function WorkLogActivityCard({
  commentCount,
  currentUserId,
  entry,
  linked,
  onComment,
  onRegisterElement,
}: {
  commentCount: number;
  currentUserId: string | null;
  entry: WorkLogActivityItem;
  linked: boolean;
  onComment: (entry: WorkLogActivityItem) => void;
  onRegisterElement: (entryId: string, element: HTMLElement | null) => void;
}) {
  const authorName = entry.authorCurrentName ?? entry.authorNameSnapshot;
  const classification = workLogEntryClassification(entry);
  return (
    <article
      className={clsx("work-logs-activity-entry", linked && "work-logs-activity-entry-linked")}
      data-work-log-entry-id={entry.id}
      ref={(element) => onRegisterElement(entry.id, element)}
    >
      <UserAvatar
        avatarUrl={entry.authorAvatarUrl}
        className="work-logs-activity-avatar"
        frame={false}
        name={authorName}
      />
      <div className="work-logs-activity-body">
        <div className="work-logs-activity-meta">
          <strong>{authorName}</strong>
          {entry.authorUserId === currentUserId && <span>我</span>}
          <time>{formatActivityTime(entry.updatedAt)}</time>
          <WorkLogCommentButton
            count={commentCount}
            label={`评论日志：${authorName}`}
            onClick={() => onComment(entry)}
          />
        </div>
        <div className="work-logs-activity-target">
          {classification.kind === "objective" ? (
            <Target className="h-3.5 w-3.5" />
          ) : classification.kind === "category" ? (
            <Tags className="h-3.5 w-3.5" />
          ) : (
            <NotebookPen className="h-3.5 w-3.5" />
          )}
          {classification.objectiveId ? (
            <Link
              to={`/tasks#objective:${encodeURIComponent(classification.objectiveId)}`}
            >
              {classification.title}
            </Link>
          ) : (
            <span>{classification.title}</span>
          )}
          <WorkLogIssueLink entry={entry} />
          {entry.durationMinutes !== null &&
            entry.durationMinutes !== undefined && (
              <em className="work-logs-duration-pill">
                {formatWorkLogDurationMinutes(entry.durationMinutes)}
              </em>
            )}
          {formatWorkLogProgressEstimate(entry.remainingEstimatePercent) && (
            <em>{formatWorkLogProgressEstimate(entry.remainingEstimatePercent)}</em>
          )}
        </div>
        <WorkLogMarkdown body={entry.bodyMarkdown} />
      </div>
    </article>
  );
}
