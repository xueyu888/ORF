import "../styles/pages/work-logs.css";
import { clsx } from "clsx";
import {
  BarChart3,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  NotebookPen,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { DatePicker } from "../components/DatePicker";
import { PageScaffold } from "../components/PageScaffold";
import { Button, IconButton } from "../components/ui";
import { hasPermission } from "../config/permissions";
import { CommentPanel, type CommentReplyInput } from "../features/challenge/comments/CommentPanel";
import { readModelInvalidationKey } from "../features/realtime/readModelInvalidations";
import { WorkLogActivityFeed } from "../features/work-logs/components/WorkLogActivityFeed";
import { WorkLogDailyEditor } from "../features/work-logs/components/WorkLogDailyEditor";
import { WorkLogReportPanel } from "../features/work-logs/components/WorkLogReportPanel";
import {
  commentIdFromSearch,
  dateFromSearch,
  mergeWorkLogActivityEntries,
  monthFromDate,
  monthRange,
  todayValue,
  viewFromSearch,
  workLogEntryIdFromSearch,
  type WorkLogViewMode,
} from "../features/work-logs/components/shared";
import { useWorkLogReads } from "../features/work-logs/useWorkLogReads";
import {
  workLogCommentTargetForEntry,
  workLogCommentThreadsForEntry,
  type WorkLogCommentTarget,
} from "../features/work-logs/workLogCommentModel";
import {
  workLogActivityCollapsedLimit,
  workLogActivityExpandedLimit,
} from "../features/work-logs/workLogReadModelConfig";
import { getWorkLogActivity } from "../state/apiClient";
import { useOrf } from "../state/OrfProvider";
import type {
  WorkLogActivityItem,
  WorkLogCategoryOption,
  WorkLogEntry,
  WorkLogReportScope,
} from "../types/orf";
import { addCalendarDays, isDateOnlyString } from "../utils/date";

const emptyActivity: WorkLogActivityItem[] = [];
const emptyEntries: WorkLogEntry[] = [];
const emptyCategories: WorkLogCategoryOption[] = [];

const workLogViewOptions = [
  {
    icon: NotebookPen,
    label: "日志",
    value: "today" as const,
  },
  {
    icon: BarChart3,
    label: "统计",
    value: "report" as const,
  },
];

export function WorkLogsPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const viewDate = dateFromSearch(location.search);
  const viewMode = viewFromSearch(location.search);
  const linkedWorkLogEntryId = workLogEntryIdFromSearch(location.search);
  const linkedCommentId = commentIdFromSearch(location.search);
  const {
    addComment,
    currentUser,
    deleteCommentMessage,
    dismissSystemBroadcast,
    loadCommentMentionableUsers,
    notify,
    readModelInvalidations,
    refreshWorkLogReminderState,
    state,
    systemBroadcasts,
    updateCommentMessage,
    uploadCommentAttachment,
  } = useOrf();
  const [linkedActivityEntry, setLinkedActivityEntry] =
    useState<WorkLogActivityItem | null>(null);
  const [activityExpanded, setActivityExpanded] = useState(false);
  const [reportMonth, setReportMonth] = useState(() =>
    monthFromDate(dateFromSearch(location.search)),
  );
  const [reportScope, setReportScope] = useState<WorkLogReportScope>("mine");
  const [commentTarget, setCommentTarget] =
    useState<WorkLogCommentTarget | null>(null);
  const flushDraftRef = useRef<(() => void) | null>(null);

  const reportRange = monthRange(reportMonth);
  const { objectives, day, activity, report, refreshSummaries } = useWorkLogReads({
    userId: currentUser?.id ?? null,
    date: viewDate,
    activityLimit: activityExpanded
      ? workLogActivityExpandedLimit
      : workLogActivityCollapsedLimit + 1,
    ...reportRange,
    scope: reportScope,
    invalidationKey: readModelInvalidationKey(readModelInvalidations, "workLogs"),
  });

  const categories = objectives.data?.categories ?? emptyCategories;
  const classificationSuggestionEnabled =
    objectives.data?.classificationSuggestionEnabled ?? false;
  const myEntries = day.data?.entries ?? emptyEntries;
  const activityEntries = activity.data?.entries ?? emptyActivity;
  const currentMember = currentUser?.name ?? "User";
  const workLogCommentThreads = useMemo(
    () => state.comments.filter((thread) => thread.targetType === "workLog"),
    [state.comments],
  );

  useEffect(() => {
    if (!linkedWorkLogEntryId) {
      setLinkedActivityEntry(null);
      return undefined;
    }
    if (activityEntries.some((entry) => entry.id === linkedWorkLogEntryId)) {
      setLinkedActivityEntry(null);
      return undefined;
    }

    let cancelled = false;
    void getWorkLogActivity({ entryId: linkedWorkLogEntryId, limit: 1 })
      .then((response) => {
        if (!cancelled) setLinkedActivityEntry(response.entries[0] ?? null);
      })
      .catch(() => {
        if (!cancelled) setLinkedActivityEntry(null);
      });

    return () => {
      cancelled = true;
    };
  }, [activityEntries, linkedWorkLogEntryId]);

  const changeDate = useCallback(
    (date: string) => {
      if (!isDateOnlyString(date)) return;
      flushDraftRef.current?.();
      const query = new URLSearchParams(location.search);
      query.set("date", date);
      query.delete("entry");
      navigate(
        {
          pathname: "/work-logs",
          search: query.toString() ? `?${query.toString()}` : "",
        },
        { replace: true },
      );
    },
    [location.search, navigate],
  );

  const changeView = useCallback(
    (view: WorkLogViewMode) => {
      const query = new URLSearchParams(location.search);
      query.set("view", view);
      navigate(
        {
          pathname: "/work-logs",
          search: query.toString() ? `?${query.toString()}` : "",
        },
        { replace: true },
      );
    },
    [location.search, navigate],
  );

  const displayedActivityEntries = useMemo(() => {
    if (linkedActivityEntry) {
      return mergeWorkLogActivityEntries([linkedActivityEntry], activityEntries);
    }
    if (linkedWorkLogEntryId && !activityExpanded) {
      const existingLinkedIndex = activityEntries.findIndex(
        (entry) => entry.id === linkedWorkLogEntryId,
      );
      if (existingLinkedIndex >= workLogActivityCollapsedLimit) {
        return mergeWorkLogActivityEntries(
          [activityEntries[existingLinkedIndex]!],
          activityEntries,
        );
      }
    }
    return activityEntries;
  }, [activityEntries, activityExpanded, linkedActivityEntry, linkedWorkLogEntryId]);
  const visibleActivityEntries = useMemo(
    () =>
      activityExpanded
        ? displayedActivityEntries
        : displayedActivityEntries.slice(0, workLogActivityCollapsedLimit),
    [activityExpanded, displayedActivityEntries],
  );
  const activityHasMore =
    !activityExpanded &&
    displayedActivityEntries.length > workLogActivityCollapsedLimit;
  const linkedActivityEntryVisible = useMemo(
    () =>
      Boolean(
        linkedWorkLogEntryId &&
          visibleActivityEntries.some((entry) => entry.id === linkedWorkLogEntryId),
      ),
    [linkedWorkLogEntryId, visibleActivityEntries],
  );
  const openWorkLogComments = useCallback(
    (entry: WorkLogEntry | WorkLogActivityItem) => {
      setCommentTarget(workLogCommentTargetForEntry(entry));
    },
    [],
  );
  const linkedCommentEntry = useMemo(() => {
    if (!linkedWorkLogEntryId) return null;
    return (
      myEntries.find((entry) => entry.id === linkedWorkLogEntryId) ??
      displayedActivityEntries.find((entry) => entry.id === linkedWorkLogEntryId) ??
      null
    );
  }, [displayedActivityEntries, linkedWorkLogEntryId, myEntries]);

  useEffect(() => {
    if (!linkedCommentId || !linkedCommentEntry) return;
    setCommentTarget(workLogCommentTargetForEntry(linkedCommentEntry));
  }, [linkedCommentEntry, linkedCommentId]);

  return (
    <PageScaffold title="工作日志" hideHeader>
      <div className="work-logs-toolbar">
        <WorkLogViewTabs onChange={changeView} value={viewMode} />
        <WorkLogDateControl date={viewDate} onChange={changeDate} />
      </div>

      {viewMode === "today" && (
        <div className="work-logs-today-view">
          <WorkLogActivityFeed
            commentThreads={workLogCommentThreads}
            currentUserId={currentUser?.id ?? null}
            entries={visibleActivityEntries}
            error={activity.error}
            expanded={activityExpanded}
            hasMore={activityHasMore}
            linkedEntryId={linkedWorkLogEntryId}
            loading={activity.loading}
            onComment={openWorkLogComments}
            onExpand={() => setActivityExpanded(true)}
            onRefresh={activity.refresh}
          />
          <WorkLogDailyEditor
            categories={categories}
            classificationSuggestionEnabled={classificationSuggestionEnabled}
            commentThreads={workLogCommentThreads}
            currentUser={currentUser}
            dayError={day.error}
            dayLoading={day.loading}
            dismissSystemBroadcast={dismissSystemBroadcast}
            entries={myEntries}
            flushDraftRef={flushDraftRef}
            linkedEntryId={linkedActivityEntryVisible ? null : linkedWorkLogEntryId}
            notify={notify}
            objectivesError={objectives.error}
            objectivesLoading={objectives.loading}
            onChangeDate={changeDate}
            onChangeView={changeView}
            onComment={openWorkLogComments}
            onRefreshObjectives={objectives.refresh}
            onRefreshSummaries={refreshSummaries}
            refreshWorkLogReminderState={refreshWorkLogReminderState}
            systemBroadcasts={systemBroadcasts}
            viewDate={viewDate}
          />
        </div>
      )}

      {viewMode === "report" && (
        <WorkLogReportPanel
          currentUserId={currentUser?.id ?? null}
          loading={report.loading}
          onRefresh={report.refresh}
          onScopeChange={setReportScope}
          onSelectMonth={setReportMonth}
          rangeLabel={`${reportRange.from} - ${reportRange.to}`}
          report={report.data?.report ?? null}
          reportError={report.error}
          reportMonth={reportMonth}
          scope={reportScope}
        />
      )}

      {commentTarget && (
        <CommentPanel
          key={`${commentTarget.type}:${commentTarget.id}`}
          canManageAllComments={hasPermission(currentUser, state.permissionRules, "comment.manage")}
          currentMember={currentMember}
          currentUserAvatarUrl={currentUser?.avatarUrl}
          currentUserId={currentUser?.id ?? ""}
          focusedCommentId={linkedCommentId}
          onAddComment={(body, replyInput?: CommentReplyInput) =>
            addComment({
              targetType: commentTarget.type,
              targetId: commentTarget.id,
              targetTitle: commentTarget.title,
              body,
              author: currentMember,
              parentMessageId: replyInput?.parentMessageId,
              replyToMessageId: replyInput?.replyToMessageId,
              replyToAuthor: replyInput?.replyToAuthor,
            })
          }
          onClose={() => setCommentTarget(null)}
          onDeleteComment={deleteCommentMessage}
          onLoadMentionableUsers={loadCommentMentionableUsers}
          onUpdateComment={updateCommentMessage}
          onUploadAttachment={async (file) => {
            const upload = await uploadCommentAttachment({
              file,
              targetId: commentTarget.id,
              targetType: commentTarget.type,
            });
            return upload
              ? { markdown: upload.markdown, previewUrl: upload.attachment.contentUrl }
              : null;
          }}
          targetId={commentTarget.id}
          targetTitle={commentTarget.title}
          targetType={commentTarget.type}
          threads={workLogCommentThreadsForEntry(workLogCommentThreads, commentTarget.id)}
        />
      )}
    </PageScaffold>
  );
}

function WorkLogDateControl({
  date,
  onChange,
}: {
  date: string;
  onChange: (date: string) => void;
}) {
  return (
    <div className="work-logs-date-control">
      <IconButton
        icon={ChevronLeft}
        label="前一天"
        onClick={() => onChange(addCalendarDays(date, -1, date))}
      />
      <DatePicker
        ariaLabel="选择日志日期"
        value={date}
        onChange={onChange}
      >
        <CalendarDays className="h-4 w-4" />
        <span>{date}</span>
      </DatePicker>
      <IconButton
        icon={ChevronRight}
        label="后一天"
        onClick={() => onChange(addCalendarDays(date, 1, date))}
      />
      <Button variant="secondary" onClick={() => onChange(todayValue())}>
        今天
      </Button>
    </div>
  );
}

function WorkLogViewTabs({
  onChange,
  value,
}: {
  onChange: (value: WorkLogViewMode) => void;
  value: WorkLogViewMode;
}) {
  return (
    <div
      className="work-logs-view-tabs"
      role="tablist"
      aria-label="工作日志视图"
    >
      {workLogViewOptions.map((option) => {
        const Icon = option.icon;
        const selected = value === option.value;
        return (
          <button
            key={option.value}
            type="button"
            role="tab"
            aria-selected={selected}
            className={clsx(
              "work-logs-view-tab",
              selected && "work-logs-view-tab-active",
            )}
            onClick={() => onChange(option.value)}
          >
            <span className="work-logs-view-tab-icon">
              <Icon className="h-4 w-4" />
            </span>
            <span>{option.label}</span>
          </button>
        );
      })}
    </div>
  );
}
