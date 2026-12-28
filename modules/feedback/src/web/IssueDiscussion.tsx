import { ChevronRight, GitBranch, Lock, MessageSquareShare, Pencil, RefreshCw, Reply, X } from "lucide-react";
import { Suspense, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { useSearchParams } from "react-router-dom";
import { feedbackClosedAtSchema, feedbackStageLabel, issueLocalDate } from "../contracts";
import type {
  FeedbackGitLabNoteRecord,
  FeedbackIssueReadModelData,
  FeedbackWebActivityItem,
  FeedbackWebAttachment,
  FeedbackWebCommentMessage,
  FeedbackWebCommentThread,
  FeedbackWebIssue,
  FeedbackWebUser,
} from "../contracts";
import {
  feedbackMutationFailureMessage,
  postIssueGitLabNote,
  retryIssueGitLabNote,
  submitFeedbackFollowUp,
} from "./api";
import { FeedbackButton } from "./components/controls";
import {
  beginIssueCommentRequest,
  completeIssueCommentRequest,
  finishIssueCommentRequest,
  isIssueCommentRequestInFlight,
  issueCommentDraftKey,
  readIssueCommentDraft,
  subscribeIssueCommentDraft,
  writeIssueCommentDraft,
  type IssueCommentDraftChannel,
  type IssueCommentDraftScope,
} from "./model/commentDraftStorage";
import { runSerializedIssueWrite } from "./model/issueWriteQueue";
import { feedbackIssueThreads, issueTime } from "./model/issue";
import {
  feedbackIssueTimelineEntries,
  feedbackTimelineRows,
  feedbackTransitionNote,
  filterFeedbackTimelineRows,
  resolveGitLabUploadMarkdown,
  type FeedbackTimelineCommentEntry,
  type FeedbackTimelineFilter,
  type FeedbackTimelineRow,
} from "./model/timeline";
import {
  useFeedbackWebHost,
  type FeedbackImagePreview,
} from "./runtime";

type ReplyTarget =
  | { type: "default" }
  | { rootMessageId: string; targetAuthor: string; targetMessageId: string; type: "reply" };

const timelineFilters: Array<{ value: FeedbackTimelineFilter; label: string }> = [
  { value: "all", label: "全部" },
  { value: "internal", label: "内部评论" },
  { value: "gitlab", label: "GitLab 评论" },
  { value: "activity", label: "变更记录" },
];

const noteDeliveryLabel: Record<FeedbackGitLabNoteRecord["deliveryState"], string> = {
  pending: "发送中…",
  synced: "已同步至 GitLab",
  failed: "发送失败",
  uncertain: "状态待核实",
};

const emptyMentionUsersById = new Map<string, FeedbackWebUser>();

export function IssueDiscussion({ feedback, feedbackData }: {
  feedback: FeedbackWebIssue;
  feedbackData: FeedbackIssueReadModelData;
}) {
  const [searchParams] = useSearchParams();
  const host = useFeedbackWebHost();
  const {
    CommentBodyText,
    CommentEditor,
    ImagePreviewDialog,
    SelectMenu,
    UserAvatar,
  } = host.components;
  const {
    canManageAllComments,
    currentUser,
    loadCommentMentionableUsers,
    notify,
    updateCommentMessage,
    uploadCommentAttachment,
  } = host.useSession();
  const users = feedbackData.users;
  const usersById = useMemo(() => new Map(users.map((user) => [user.id, user])), [users]);
  const isGitLabIssue = Boolean(feedback.gitlabSync);
  const repoBound = Boolean(feedback.gitlabSync && feedback.gitlabSync.repoBound !== false);

  const [timelineFilter, setTimelineFilter] = useState<FeedbackTimelineFilter>("all");
  const [composerChannel, setComposerChannel] = useState<IssueCommentDraftChannel>("internal");
  const effectiveChannel: IssueCommentDraftChannel = repoBound ? composerChannel : "internal";

  const internalDraftScope = useMemo<IssueCommentDraftScope>(() => ({
    teamId: feedbackData.teamId,
    userId: currentUser?.id,
    feedbackId: feedback.id,
    channel: "internal",
  }), [currentUser?.id, feedback.id, feedbackData.teamId]);

  const gitlabDraftScope = useMemo<IssueCommentDraftScope>(() => ({
    teamId: feedbackData.teamId,
    userId: currentUser?.id,
    feedbackId: feedback.id,
    channel: "gitlab",
  }), [currentUser?.id, feedback.id, feedbackData.teamId]);

  const [draftMode, setDraftMode] = useState<ReplyTarget>({ type: "default" });
  const [retryingNoteId, setRetryingNoteId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [imagePreview, setImagePreview] = useState<FeedbackImagePreview | null>(null);
  const [mentionableUsers, setMentionableUsers] = useState<FeedbackWebUser[]>([]);

  const composerRef = useRef<HTMLDivElement>(null);
  const commentElementRefs = useRef(new Map<string, HTMLElement>());
  const loadMentionableUsersRef = useRef(loadCommentMentionableUsers);
  loadMentionableUsersRef.current = loadCommentMentionableUsers;
  const threads = useMemo(() => feedbackIssueThreads(feedbackData.comments, feedback.id), [feedback.id, feedbackData.comments]);
  const entries = useMemo(() => feedbackCommentEntries(threads), [threads]);
  const gitlabNotes = feedback.gitlabNotes;
  const timelineRows = useMemo(
    () => feedbackTimelineRows(feedbackIssueTimelineEntries(feedback.activity, entries, gitlabNotes)),
    [entries, feedback.activity, gitlabNotes],
  );
  const filter = isGitLabIssue || timelineFilter === "internal" ? timelineFilter : "all";
  const visibleRows = useMemo(
    () => filter === "all" ? timelineRows : filterFeedbackTimelineRows(timelineRows, filter),
    [filter, timelineRows],
  );

  const linkedCommentId = useMemo(() => searchParams.get("comment")?.trim() || null, [searchParams]);
  const linkedCommentEntry = useMemo(
    () => (linkedCommentId ? feedbackCommentEntryForFocusId(entries, linkedCommentId) : null),
    [entries, linkedCommentId],
  );
  const linkedInternal = Boolean(linkedCommentEntry);
  const linkedCommentMessageId = linkedCommentEntry?.message.id
    ?? gitlabNotes?.find((note) => note.id === linkedCommentId)?.id;
  const mentionUsersById = useMemo(() => new Map(mentionableUsers.map((user) => [user.id, user])), [mentionableUsers]);
  const feedbackTargetId = feedback.id;
  const refreshFeedbackIssueData = () => window.dispatchEvent(new Event("orf:issues-changed"));

  const uploadFeedbackCommentAttachment = async (file: File) => {
    const upload = await uploadCommentAttachment({ file, targetId: feedback.id, targetType: "feedback" });
    return upload?.attachment ?? null;
  };

  useEffect(() => {
    if (!repoBound) setComposerChannel("internal");
  }, [repoBound]);

  useEffect(() => {
    if (editingId && !entries.some((entry) => entry.message.id === editingId)) setEditingId(null);
  }, [editingId, entries]);

  useEffect(() => {
    if (!linkedCommentMessageId) return;
    const channel = linkedInternal ? "internal" : "gitlab";
    setTimelineFilter((filter) => filter === channel ? filter : "all");

    const frameId = window.requestAnimationFrame(() => {
      const element = commentElementRefs.current.get(linkedCommentMessageId);
      element?.scrollIntoView({ behavior: "smooth", block: "center" });
    });

    return () => window.cancelAnimationFrame(frameId);
  }, [linkedCommentMessageId, linkedInternal]);

  useEffect(() => {
    let cancelled = false;
    loadMentionableUsersRef.current({ targetId: feedbackTargetId, targetType: "feedback" })
      .then((loadedUsers) => {
        if (!cancelled) setMentionableUsers(loadedUsers.filter((user) => user.status === "active"));
      })
      .catch(() => {
        if (!cancelled) setMentionableUsers([]);
      });

    return () => {
      cancelled = true;
    };
  }, [feedbackTargetId]);

  const readOnly = !feedback.capabilities.canView;

  const handleSubmit = async (scope: IssueCommentDraftScope, body: string) => {
    const gitlab = scope.channel === "gitlab";
    if (gitlab && !repoBound) return false;
    const requestId = beginIssueCommentRequest(scope, body);
    if (!requestId) return false;
    try {
      if (gitlab) {
        await postIssueGitLabNote(feedback.id, body, requestId);
      } else {
        await runSerializedIssueWrite({
          userId: currentUser?.id,
          issueId: feedback.id,
          issueKey: feedback.issueKey,
          baseVersion: feedback.version,
          kind: "latest",
          execute: (expectedVersion) => submitFeedbackFollowUp(feedback.id, {
            expectedVersion,
            comment: {
              body,
              ...(draftMode.type === "reply" ? {
                parentMessageId: draftMode.rootMessageId,
                ...(draftMode.targetMessageId !== draftMode.rootMessageId ? { replyToMessageId: draftMode.targetMessageId } : {}),
              } : {}),
            },
          }),
        });
      }
      completeIssueCommentRequest(scope, requestId, body);
      refreshFeedbackIssueData();
      notify(gitlab ? "已提交，正在同步至 GitLab" : "评论已发布");
      return true;
    } catch (error) {
      finishIssueCommentRequest(scope, requestId);
      notify(feedbackMutationFailureMessage(error, gitlab ? "发送到 GitLab 失败" : "评论发布失败"));
      return false;
    }
  };

  async function handleRetryGitLabNote(noteId: string) {
    if (retryingNoteId) return;
    setRetryingNoteId(noteId);
    try {
      await retryIssueGitLabNote(feedback.id, noteId);
      notify("已重新排队发送至 GitLab");
      refreshFeedbackIssueData();
    } catch (error) {
      notify(feedbackMutationFailureMessage(error, "重试评论发送失败"));
    } finally {
      setRetryingNoteId(null);
    }
  }

  const focusComposer = () => {
    composerRef.current?.querySelector<HTMLElement>('.orf-comment-composer:not([hidden]) [contenteditable="true"]')?.focus({ preventScroll: true });
    composerRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  };

  const startReply = (message: FeedbackWebCommentMessage) => {
    setEditingId(null);
    setComposerChannel("internal");
    setDraftMode({
      type: "reply",
      rootMessageId: message.parentMessageId ?? message.id,
      targetAuthor: message.author,
      targetMessageId: message.id,
    });
    window.requestAnimationFrame(focusComposer);
  };

  const composerPlaceholder = draftMode.type === "reply"
    ? "回复 " + draftMode.targetAuthor + "…"
    : isGitLabIssue ? "添加内部评论…" : "添加评论…";
  const composerSubmitLabel = draftMode.type === "reply" ? "发送回复" : isGitLabIssue ? "发布内部评论" : "发布评论";

  return (
    <section className="issue-discussion">
      <header className="issue-discussion-head">
        <h3>{isGitLabIssue ? "动态与讨论" : "动态与评论"}</h3>
        {timelineRows.length > 0 && (
          <SelectMenu<FeedbackTimelineFilter>
            ariaLabel="时间线筛选"
            value={filter}
            options={isGitLabIssue ? timelineFilters : [timelineFilters[0], { value: "internal", label: "仅评论" }]}
            onChange={setTimelineFilter}
          />
        )}
      </header>

      <div className="feedback-issue-timeline">
        {visibleRows.map((item) => {
          if (item.kind === "gitlabNote") {
            const { note } = item;
            const rendered = resolveGitLabUploadMarkdown(note.body, feedback.id);
            return (
              <article
                key={`gitlab:${note.id}`}
                ref={(element) => registerFeedbackCommentElement(commentElementRefs)(note.id, element)}
                className={`feedback-issue-comment-card${note.id === linkedCommentMessageId ? " feedback-issue-comment-card-linked" : ""}`}
                data-comment-message-id={note.id}
                data-source={note.source}
                data-delivery={note.deliveryState}
              >
                <span className="issue-timeline-gitlab-avatar" aria-hidden="true">
                  <GitBranch size={13} />
                </span>
                <div className="feedback-issue-comment-main">
                  <div className="feedback-issue-comment-header">
                    <strong>{note.authorName || "GitLab 用户"}</strong>
                    <span className="issue-timeline-channel-badge" data-source={note.source}>
                      {note.source === "orf" ? "ORF → GitLab" : "GitLab"}
                    </span>
                    <time dateTime={note.createdAt} title={new Date(note.createdAt).toLocaleString("zh-CN")}>
                      {issueTime(note.createdAt)}
                    </time>
                    {note.source === "orf" && (
                      <span className="issue-timeline-delivery-badge" data-delivery={note.deliveryState}>
                        {noteDeliveryLabel[note.deliveryState]}
                      </span>
                    )}
                    {repoBound && (note.deliveryState === "failed" || note.deliveryState === "uncertain") && (
                      <button
                        type="button"
                        className="issue-control issue-timeline-retry-btn"
                        disabled={retryingNoteId !== null}
                        onClick={() => void handleRetryGitLabNote(note.id)}
                      >
                        <RefreshCw size={12} aria-hidden="true" />
                        {retryingNoteId === note.id ? "重试中…" : note.deliveryState === "uncertain" ? "核实并重试" : "重试"}
                      </button>
                    )}
                  </div>
                  <div className="feedback-issue-comment-body">
                    <CommentBodyText
                      attachments={rendered.attachments}
                      body={rendered.body}
                      mentionUsersById={emptyMentionUsersById}
                      onOpenImage={setImagePreview}
                    />
                  </div>
                  {note.lastError && <p className="issue-gitlab-error" role="alert">{note.lastError}</p>}
                </div>
              </article>
            );
          }

          if (item.kind !== "comment") {
            return <FeedbackActivityEvent row={item} key={item.activities[0]?.id} usersById={usersById} />;
          }

          const { message, thread } = item.comment;
          return (
            <article
              className={message.id === linkedCommentMessageId ? "feedback-issue-comment-card feedback-issue-comment-card-linked" : "feedback-issue-comment-card"}
              data-comment-message-id={message.id}
              key={`${thread.id}:${message.id}`}
              ref={(element) => registerFeedbackCommentElement(commentElementRefs)(message.id, element)}
            >
              <UserAvatar avatarUrl={message.authorAvatarUrl} frame={false} name={message.author} />
              <div className="feedback-issue-comment-main">
                <div className="feedback-issue-comment-header">
                  <strong>{message.author}</strong>
                  {isGitLabIssue && <span className="issue-timeline-internal-badge">仅内部</span>}
                  <time dateTime={message.createdAt} title={new Date(message.createdAt).toLocaleString()}>{issueTime(message.createdAt)}</time>
                  {!readOnly && <div className="feedback-issue-comment-actions">
                    {canManageFeedbackComment(message, currentUser, canManageAllComments) && (
                      <FeedbackButton type="button" size="sm" variant="ghost" onClick={() => setEditingId(message.id)}>
                        <Pencil aria-hidden="true" />
                        编辑
                      </FeedbackButton>
                    )}
                    <FeedbackButton type="button" size="sm" variant="ghost" onClick={() => startReply(message)}>
                      <Reply aria-hidden="true" />
                      回复
                    </FeedbackButton>
                  </div>}
                </div>
                <div className="feedback-issue-comment-body">
                  {!readOnly && editingId === message.id ? (
                    <Suspense fallback={null}>
                      <CommentEditor
                        initialBody={message.body}
                        attachments={message.attachments}
                        currentUserId={currentUser?.id ?? ""}
                        mentionableUsers={mentionableUsers}
                        placeholder="编辑评论…"
                        submitLabel="保存评论"
                        onCancel={() => setEditingId(null)}
                        onSubmit={async (body, expectedBody) => {
                          const ok = await updateCommentMessage(thread.id, message.id, body, expectedBody);
                          if (ok) refreshFeedbackIssueData();
                          return ok;
                        }}
                        onSuccess={() => setEditingId(null)}
                        onUploadAttachment={uploadFeedbackCommentAttachment}
                      />
                    </Suspense>
                  ) : (
                    <>
                      {message.replyToAuthor && <span className="orf-comment-reply-prefix">回复{message.replyToAuthor}: </span>}
                      <CommentBodyText
                        attachments={message.attachments ?? []}
                        body={message.body}
                        mentionUsersById={mentionUsersById}
                        onOpenImage={setImagePreview}
                      />
                    </>
                  )}
                </div>
                {item.activities.length > 0 && (
                  <div className="feedback-issue-comment-changes" aria-label="本次跟进变更">
                    {item.activities.map((activity) => (
                      <span key={activity.id}>{feedbackActivityLabel(activity, usersById)}</span>
                    ))}
                  </div>
                )}
              </div>
            </article>
          );
        })}

        {visibleRows.length === 0 && filter !== "all" && (
          <p className="issue-discussion-empty">{filter === "activity" ? "暂无变更记录" : "暂无评论"}</p>
        )}
      </div>

      {!readOnly && (
        <div ref={composerRef} className="feedback-issue-composer" data-channel={effectiveChannel}>
          {isGitLabIssue && (
            <div className="issue-composer-channel-bar">
              {repoBound ? (
                <>
                  <div className="issue-composer-channels" role="group" aria-label="回复通道">
                    <button
                      type="button"
                      aria-pressed={effectiveChannel === "internal"}
                      onClick={() => setComposerChannel("internal")}
                    >
                      <Lock size={12} aria-hidden="true" />
                      内部评论
                    </button>
                    <button
                      type="button"
                      aria-pressed={effectiveChannel === "gitlab"}
                      onClick={() => setComposerChannel("gitlab")}
                    >
                      <MessageSquareShare size={12} aria-hidden="true" />
                      同步到 GitLab
                    </button>
                  </div>
                  <span role="status">
                    {effectiveChannel === "gitlab" ? "能查看此 GitLab 问题的人都能看到回复" : "仅团队内部可见"}
                  </span>
                </>
              ) : (
                <span>
                  <Lock size={12} aria-hidden="true" />
                  仓库已解绑，仅可添加内部评论
                </span>
              )}
            </div>
          )}

          {(repoBound ? [internalDraftScope, gitlabDraftScope] : [internalDraftScope]).map(scope => (
            <div
              key={issueCommentDraftKey(scope) ?? scope.channel + ":" + feedback.id}
              className="orf-comment-composer"
              hidden={scope.channel !== effectiveChannel}
            >
              <UserAvatar
                avatarUrl={currentUser?.avatarUrl}
                className="orf-comment-avatar"
                frame={false}
                name={currentUser?.name ?? "User"}
              />
              <div className="orf-comment-composer-main">
                <span className="orf-comment-author-name">{currentUser?.name ?? "User"}</span>
                {scope.channel === "internal" && draftMode.type === "reply" && (
                  <button
                    type="button"
                    className="orf-comment-draft-target"
                    aria-label={"取消回复 " + draftMode.targetAuthor}
                    onClick={() => setDraftMode({ type: "default" })}
                  >
                    <span>回复 {draftMode.targetAuthor}</span>
                    <X size={14} aria-hidden="true" />
                  </button>
                )}
              </div>
              <Suspense fallback={null}>
                <DiscussionInput
                  scope={scope}
                  mentionableUsers={scope.channel === "internal" ? mentionableUsers : undefined}
                  placeholder={scope.channel === "gitlab" ? "回复至 GitLab…" : composerPlaceholder}
                  submitLabel={scope.channel === "gitlab" ? "发送到 GitLab" : composerSubmitLabel}
                  onSubmit={body => handleSubmit(scope, body)}
                  onSuccess={scope.channel === "internal"
                    ? () => setDraftMode(current => current === draftMode ? { type: "default" } : current)
                    : undefined}
                  onUploadAttachment={uploadFeedbackCommentAttachment}
                />
              </Suspense>
            </div>
          ))}
        </div>
      )}
      {imagePreview && <ImagePreviewDialog preview={imagePreview} onClose={() => setImagePreview(null)} />}
    </section>
  );
}

function DiscussionInput({ scope, ...props }: {
  scope: IssueCommentDraftScope;
  mentionableUsers?: FeedbackWebUser[];
  placeholder: string;
  submitLabel: string;
  onSubmit: (body: string) => Promise<boolean>;
  onSuccess?: () => void;
  onUploadAttachment: (file: File) => Promise<FeedbackWebAttachment | null>;
}) {
  const { CommentEditor } = useFeedbackWebHost().components;
  // When returning to an issue mid-request, restore the draft after its receipt.
  const [initialBody, setInitialBody] = useState(() =>
    isIssueCommentRequestInFlight(scope) ? null : readIssueCommentDraft(scope));
  useEffect(() => {
    if (initialBody !== null) return;
    const restore = () => {
      if (!isIssueCommentRequestInFlight(scope)) setInitialBody(readIssueCommentDraft(scope));
    };
    const unsubscribe = subscribeIssueCommentDraft(scope, restore);
    restore();
    return unsubscribe;
  }, [scope, initialBody]);

  if (initialBody === null) return <span role="status">发送中…</span>;
  return (
    <CommentEditor
      {...props}
      initialBody={initialBody}
      currentUserId={scope.userId ?? ""}
      onBodyChange={body => writeIssueCommentDraft(scope, body)}
    />
  );
}

function FeedbackActivityEvent({ row, usersById }: {
  row: Exclude<FeedbackTimelineRow, { kind: "comment" } | { kind: "gitlabNote" }>;
  usersById: ReadonlyMap<string, FeedbackWebUser>;
}) {
  const [expanded, setExpanded] = useState(false);
  const entries = row.activities;
  const entry = entries[0];
  if (!entry) return null;
  const actor = entry.actorUserId ? usersById.get(entry.actorUserId)?.name ?? "未知成员" : "系统";
  const grouped = row.kind === "reportChanges";
  const at = grouped ? entries[entries.length - 1].at : entry.at;
  const activityText = grouped ? (
    <button type="button" className="issue-report-history" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {feedbackActivityLabel(entry, usersById)} {entries.length} 次<ChevronRight size={13} aria-hidden />
    </button>
  ) : entries.map((item) => {
    const label = feedbackActivityLabel(item, usersById);
    const note = feedbackTransitionNote(item);
    return note ? `${label} · ${note}` : label;
  }).join("，并");

  return (
    <div className="feedback-issue-event-row">
      <span aria-hidden="true" className="feedback-issue-event-dot" />
      <div>
        <strong>{actor}</strong> {activityText}
        {grouped && expanded ? (
          <ol className="issue-report-times">
            {entries.map(({ id, at: itemAt }) => <li key={id}><time dateTime={itemAt}>{new Date(itemAt).toLocaleString("zh-CN")}</time></li>)}
          </ol>
        ) : <time dateTime={at} title={new Date(at).toLocaleString("zh-CN")}>{issueTime(at)}</time>}
      </div>
    </div>
  );
}

function feedbackActivityLabel(entry: FeedbackWebActivityItem, userById: ReadonlyMap<string, FeedbackWebUser>) {
  if (entry.activityType === "feedback.report.changed") {
    if (entry.payload.source === "gitlab") return "从 GitLab 同步了原始报告";
    if (entry.payload.source === "gitlab_conflict_resolved") return "采用了 GitLab 版原始报告";
    return "更新了原始报告";
  }
  if (entry.activityType === "feedback.metadata.changed") {
    const { payload } = entry;
    const changes: string[] = [];
    if (payload.field === "externalLink") {
      changes.push(`${payload.event === "merged" ? "合并了" : "关联了"} GitLab ${payload.displayRef}`);
    }
    if ("nextTitle" in payload) changes.push("修改了标题");
    if ("nextPriority" in payload) changes.push(payload.nextPriority ? `将优先级设为 ${String(payload.nextPriority).toUpperCase()}` : "清除了优先级");
    if ("nextStartDate" in payload) changes.push(payload.nextStartDate ? `将开始时间设为 ${payload.nextStartDate}` : "清除了开始时间");
    if ("nextDueDate" in payload) changes.push(payload.nextDueDate ? `将预期时间设为 ${payload.nextDueDate}` : "清除了预期时间");
    if ("nextClosedAt" in payload) {
      const date = feedbackClosedAtSchema.safeParse(payload.nextClosedAt);
      changes.push(date.success ? `将完成时间校准为 ${issueLocalDate(new Date(date.data))}` : "校准了完成时间");
    }
    if ("nextCauseCategories" in payload) changes.push("调整了标签");
    if ("nextProjectId" in payload) changes.push("调整了所属项目");
    if ("nextMilestoneId" in payload) changes.push("调整了里程碑");
    return changes.join("，") || "更新了问题属性";
  }
  if (entry.activityType === "feedback.assignee.changed") {
    const nextAssigneeUserId = typeof entry.payload.nextAssigneeUserId === "string" ? entry.payload.nextAssigneeUserId : null;
    return `将负责人调整为 ${nextAssigneeUserId ? userById.get(nextAssigneeUserId)?.name ?? "未知成员" : "未指派"}`;
  }
  if (entry.activityType === "feedback.lifecycle.changed") {
    const nextStage = typeof entry.payload.nextStage === "string" && entry.payload.nextStage in feedbackStageLabel
      ? entry.payload.nextStage as keyof typeof feedbackStageLabel
      : null;
    return nextStage ? `将状态更新为 ${feedbackStageLabel[nextStage]}` : "更新了状态";
  }
  if (entry.activityType === "feedback.comment.edited") return "编辑了回复";
  if (entry.activityType === "feedback.relation.added") return "添加了关联";
  if (entry.activityType === "feedback.relation.removed") return "移除了关联";
  return "导入了问题";
}

function feedbackCommentEntries(threads: readonly FeedbackWebCommentThread[]): FeedbackTimelineCommentEntry[] {
  return threads
    .flatMap((thread) => thread.messages.map((message) => ({ message, thread })))
    .sort((left, right) => left.message.createdAt.localeCompare(right.message.createdAt));
}

function feedbackCommentEntryForFocusId(entries: readonly FeedbackTimelineCommentEntry[], focusedId: string) {
  return (
    entries.find((entry) => entry.message.id === focusedId) ??
    entries.find((entry) => entry.thread.id === focusedId && !entry.message.parentMessageId) ??
    entries.find((entry) => entry.thread.id === focusedId) ??
    null
  );
}

function registerFeedbackCommentElement(ref: MutableRefObject<Map<string, HTMLElement>>) {
  return (messageId: string, element: HTMLElement | null) => {
    if (element) ref.current.set(messageId, element);
    else ref.current.delete(messageId);
  };
}

function canManageFeedbackComment(message: FeedbackWebCommentMessage, currentUser: FeedbackWebUser | null, canManageAllComments: boolean) {
  if (canManageAllComments) return true;
  if (!currentUser) return false;
  return message.authorUserId ? message.authorUserId === currentUser.id : message.author === currentUser.name;
}
