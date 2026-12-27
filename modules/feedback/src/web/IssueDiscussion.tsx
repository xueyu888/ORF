import { ChevronRight, Pencil, Reply, X } from "lucide-react";
import type { FormEvent, MutableRefObject } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { feedbackStageLabel } from "../contracts";
import type { FeedbackIssueReadModelData, FeedbackWebActivityItem, FeedbackWebCommentMessage, FeedbackWebCommentThread, FeedbackWebIssue, FeedbackWebUser } from "./types";
import { feedbackMutationFailureMessage, submitFeedbackFollowUp } from "./api";
import { FeedbackButton } from "./components/controls";
import {
  clearIssueCommentDraftIfMatches,
  issueCommentDraftKey,
  readIssueCommentDraft,
  writeIssueCommentDraft,
  type IssueCommentDraftScope,
} from "./model/commentDraftStorage";
import { runSerializedIssueWrite } from "./model/issueWriteQueue";
import { feedbackIssueThreads, issueTime } from "./model/issue";
import type { FeedbackIssueRelationSummary } from "./model/issueMetadata";
import {
  feedbackIssueTimelineEntries,
  feedbackTimelineRows,
  feedbackTransitionNote,
  type FeedbackTimelineCommentEntry,
  type FeedbackTimelineRow,
} from "./model/timeline";
import { useFeedbackWebHost, type FeedbackCommentDraft, type FeedbackCommentDraftMode, type FeedbackCommentMentionUser, type FeedbackImagePreview } from "./runtime";

type FeedbackCommentEntry = FeedbackTimelineCommentEntry;

export function IssueDiscussion({ feedback, feedbackData }: {
  feedback: FeedbackWebIssue;
  feedbackData: FeedbackIssueReadModelData;
  relations?: readonly FeedbackIssueRelationSummary[];
}) {
  const [searchParams] = useSearchParams();
  const host = useFeedbackWebHost();
  const {
    CommentBodyText,
    CommentDraftFields,
    CommentInlineEditor,
    ImagePreviewDialog,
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
  const draftScope = useMemo<IssueCommentDraftScope>(() => ({
    teamId: feedbackData.teamId,
    userId: currentUser?.id,
    feedbackId: feedback.id,
    channel: "internal",
  }), [currentUser?.id, feedback.id, feedbackData.teamId]);
  const draftKey = issueCommentDraftKey(draftScope) ?? `internal:${currentUser?.id ?? "anon"}:${feedback.id}`;
  const [draft, setDraft] = useState<FeedbackCommentDraft>(() => {
    const stored = readIssueCommentDraft(draftScope);
    return stored ? host.commentDraft.fromStoredBody(stored, usersById) : host.commentDraft.empty();
  });
  const [draftMode, setDraftMode] = useState<FeedbackCommentDraftMode>({ type: "default" });
  const [submitting, setSubmitting] = useState(false);
  const [editState, setEditState] = useState<{ draft: FeedbackCommentDraft; messageId: string; threadId: string } | null>(null);
  const [imagePreview, setImagePreview] = useState<FeedbackImagePreview | null>(null);
  const [mentionableUsers, setMentionableUsers] = useState<FeedbackCommentMentionUser[]>([]);
  const composerRef = useRef<HTMLDivElement>(null);
  const commentElementRefs = useRef(new Map<string, HTMLElement>());
  const loadMentionableUsersRef = useRef(loadCommentMentionableUsers);
  loadMentionableUsersRef.current = loadCommentMentionableUsers;
  const submittingRef = useRef(false);
  const activeDraftKeyRef = useRef(draftKey);
  const commentDraftRef = useRef(host.commentDraft);
  commentDraftRef.current = host.commentDraft;
  const usersByIdRef = useRef(usersById);
  usersByIdRef.current = usersById;
  const latestSerializedDraftRef = useRef<string | null>(null);
  if (latestSerializedDraftRef.current === null) {
    latestSerializedDraftRef.current = host.commentDraft.serialize(draft);
  }
  const threads = useMemo(() => feedbackIssueThreads(feedbackData.comments, feedback.id), [feedback.id, feedbackData.comments]);
  const entries = useMemo(() => feedbackCommentEntries(threads), [threads]);
  const timelineRows = useMemo(
    () => feedbackTimelineRows(feedbackIssueTimelineEntries(feedback.activity, entries)),
    [entries, feedback.activity],
  );
  const linkedCommentId = useMemo(() => searchParams.get("comment")?.trim() || null, [searchParams]);
  const linkedCommentEntry = useMemo(
    () => linkedCommentId ? feedbackCommentEntryForFocusId(entries, linkedCommentId) : null,
    [entries, linkedCommentId],
  );
  const linkedCommentMessageId = linkedCommentEntry?.message.id ?? null;
  const mentionUsersById = useMemo(() => new Map(mentionableUsers.map((user) => [user.id, user])), [mentionableUsers]);
  const feedbackTargetId = feedback.id;
  const refreshFeedbackIssueData = () => window.dispatchEvent(new Event("orf:issues-changed"));

  const uploadFeedbackCommentAttachment = async (file: File) => {
    const upload = await uploadCommentAttachment({ file, targetId: feedback.id, targetType: "feedback" });
    return upload ? { markdown: upload.markdown, previewUrl: upload.attachment.contentUrl } : null;
  };

  useEffect(() => {
    if (activeDraftKeyRef.current === draftKey) return;
    activeDraftKeyRef.current = draftKey;
    const stored = readIssueCommentDraft(draftScope);
    const nextDraft = stored
      ? commentDraftRef.current.fromStoredBody(stored, usersByIdRef.current)
      : commentDraftRef.current.empty();
    latestSerializedDraftRef.current = commentDraftRef.current.serialize(nextDraft);
    setDraft(nextDraft);
    setDraftMode({ type: "default" });
    setEditState(null);
    setImagePreview(null);
  }, [draftKey, draftScope]);

  useEffect(() => {
    if (editState && !entries.some((entry) => entry.message.id === editState.messageId)) {
      setEditState(null);
    }
  }, [editState, entries]);

  useEffect(() => {
    if (!linkedCommentMessageId) return;

    const frameId = window.requestAnimationFrame(() => {
      const element = commentElementRefs.current.get(linkedCommentMessageId);
      element?.scrollIntoView({ behavior: "smooth", block: "center" });
    });

    return () => window.cancelAnimationFrame(frameId);
  }, [linkedCommentMessageId]);

  useEffect(() => {
    let cancelled = false;
    loadMentionableUsersRef.current({ targetId: feedbackTargetId, targetType: "feedback" })
      .then((users) => {
        if (!cancelled) setMentionableUsers(users.filter((user) => user.status === "active"));
      })
      .catch(() => {
        if (!cancelled) setMentionableUsers([]);
      });

    return () => {
      cancelled = true;
    };
  }, [feedbackTargetId]);

  const readOnly = !feedback.capabilities.canView;

  const handleDraftChange = (nextDraft: FeedbackCommentDraft) => {
    const serialized = host.commentDraft.serialize(nextDraft);
    latestSerializedDraftRef.current = serialized;
    setDraft(nextDraft);
    writeIssueCommentDraft(draftScope, serialized);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (submittingRef.current) return;
    const submittedSerialized = host.commentDraft.serialize(draft);
    const submittedTrimmed = submittedSerialized.trim();
    if (!submittedTrimmed) {
      notify("请填写评论内容");
      return;
    }

    const submittedFeedbackId = feedback.id;
    const submittedDraftKey = draftKey;
    const submittedDraftScope = draftScope;
    submittingRef.current = true;
    setSubmitting(true);
    try {
      await runSerializedIssueWrite({
        userId: currentUser?.id,
        issueId: submittedFeedbackId,
        issueKey: feedback.issueKey,
        baseVersion: feedback.version,
        kind: "latest",
        execute: (expectedVersion) => submitFeedbackFollowUp(submittedFeedbackId, {
          expectedVersion,
          comment: {
            body: submittedTrimmed,
            ...(draftMode.type === "reply" ? {
              parentMessageId: draftMode.rootMessageId,
              ...(draftMode.targetMessageId !== draftMode.rootMessageId ? { replyToMessageId: draftMode.targetMessageId } : {}),
            } : {}),
          },
        }),
      });
      refreshFeedbackIssueData();
      clearIssueCommentDraftIfMatches(submittedDraftScope, submittedSerialized);
      if (
        activeDraftKeyRef.current === submittedDraftKey
        && (latestSerializedDraftRef.current ?? "").trim() === submittedTrimmed
      ) {
        latestSerializedDraftRef.current = "";
        setDraft(host.commentDraft.empty());
        setDraftMode({ type: "default" });
      }
      notify("评论已发布");
    } catch (error) {
      notify(feedbackMutationFailureMessage(error, "评论发布失败"));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const focusComposer = () => {
    composerRef.current?.querySelector("textarea")?.focus({ preventScroll: true });
    composerRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  };

  const startReply = (message: FeedbackWebCommentMessage) => {
    setEditState(null);
    setDraftMode({
      type: "reply",
      rootMessageId: message.parentMessageId ?? message.id,
      targetAuthor: message.author,
      targetMessageId: message.id,
    });
    focusComposer();
  };
  const startEdit = (entry: FeedbackCommentEntry) => {
    setEditState({
      draft: host.commentDraft.fromStoredBody(entry.message.body, mentionUsersById),
      messageId: entry.message.id,
      threadId: entry.thread.id,
    });
  };
  const updateEditDraft = (messageId: string, nextDraft: FeedbackCommentDraft) => {
    setEditState((current) => (current?.messageId === messageId ? { ...current, draft: nextDraft } : current));
  };
  const submitEdit = async (event: FormEvent, messageId: string) => {
    event.preventDefault();
    if (!editState || editState.messageId !== messageId) return;
    const body = host.commentDraft.serialize(editState.draft).trim();
    if (!body) return;
    const ok = await updateCommentMessage(editState.threadId, editState.messageId, body);
    if (!ok) return;
    refreshFeedbackIssueData();
    setEditState(null);
  };

  return (
    <section className="issue-discussion">
      <h3>
        {feedback.gitlabSync ? "ORF 内部跟进与动态" : "动态与评论"}
        {feedback.gitlabSync && <small className="issue-discussion-private-hint">仅团队内部可见，不同步至 GitLab</small>}
      </h3>
      <div className="feedback-issue-timeline">
        {timelineRows.map((item) => {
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
              <UserAvatar avatarUrl={message.authorAvatarUrl} className="feedback-avatar-32" frame={false} name={message.author} />
              <div className="feedback-issue-comment-main">
                <div className="feedback-issue-comment-header">
                  <strong>{message.author}</strong>
                  <time dateTime={message.createdAt} title={new Date(message.createdAt).toLocaleString()}>{issueTime(message.createdAt)}</time>
                  {!readOnly && <div className="feedback-issue-comment-actions">
                    {canManageFeedbackComment(message, currentUser, canManageAllComments) && (
                      <FeedbackButton type="button" size="sm" variant="ghost" onClick={() => startEdit({ message, thread })}>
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
                  {!readOnly && editState?.messageId === message.id ? (
                    <CommentInlineEditor
                      currentUserId={currentUser?.id ?? ""}
                      draft={editState.draft}
                      mentionableUsers={mentionableUsers}
                      onCancel={() => setEditState(null)}
                      onDraftChange={(nextDraft) => updateEditDraft(message.id, nextDraft)}
                      onSubmit={(event) => submitEdit(event, message.id)}
                      onUploadAttachment={uploadFeedbackCommentAttachment}
                    />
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
      </div>

      {!readOnly && <div ref={composerRef} className="feedback-issue-composer">
        <form className="orf-comment-composer" onSubmit={handleSubmit}>
          <UserAvatar
            avatarUrl={currentUser?.avatarUrl}
            className="orf-comment-avatar"
            frame={false}
            name={currentUser?.name ?? "User"}
          />
          <div className="orf-comment-composer-main">
            <span className="orf-comment-author-name">{currentUser?.name ?? "User"}</span>
            {draftMode.type === "reply" && (
              <button
                type="button"
                className="orf-comment-draft-target"
                aria-label={`取消回复 ${draftMode.targetAuthor}`}
                onClick={() => setDraftMode({ type: "default" })}
              >
                <span>{`回复 ${draftMode.targetAuthor}`}</span>
                <X size={14} aria-hidden="true" />
              </button>
            )}
          </div>
          <CommentDraftFields
            currentUserId={currentUser?.id ?? ""}
            draft={draft}
            idleHint="Ctrl/⌘ + Enter 发送"
            mentionableUsers={mentionableUsers}
            onDraftChange={handleDraftChange}
            onUploadAttachment={uploadFeedbackCommentAttachment}
            placeholder={draftMode.type === "reply" ? `回复 ${draftMode.targetAuthor}…` : feedback.gitlabSync ? "添加 ORF 内部评论（Ctrl/⌘ + Enter 发送）…" : "添加评论（Ctrl/⌘ + Enter 发送）…"}
            submitLabel={submitting ? "正在发布" : draftMode.type === "reply" ? "发送回复" : "发布评论"}
            submitOnEnter={false}
          />
        </form>
      </div>}
      {imagePreview && <ImagePreviewDialog preview={imagePreview} onClose={() => setImagePreview(null)} />}
    </section>
  );
}

function FeedbackActivityEvent({ row, usersById }: {
  row: Exclude<FeedbackTimelineRow, { kind: "comment" }>;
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
            {entries.map(({ id, at }) => <li key={id}><time dateTime={at}>{new Date(at).toLocaleString("zh-CN")}</time></li>)}
          </ol>
        ) : <time dateTime={at} title={new Date(at).toLocaleString("zh-CN")}>{issueTime(at)}</time>}
      </div>
    </div>
  );
}

function feedbackActivityLabel(entry: FeedbackWebActivityItem, userById: ReadonlyMap<string, FeedbackWebUser>) {
  if (entry.activityType === "feedback.created") return "创建了问题";
  if (entry.activityType === "feedback.report.changed") {
    if (entry.payload.source === "gitlab") return "从 GitLab 同步了原始报告";
    if (entry.payload.source === "gitlab_conflict_resolved") return "采用了 GitLab 版原始报告";
    return "更新了原始报告";
  }
  if (entry.activityType === "feedback.metadata.changed") {
    if (entry.payload.field === "externalLink") {
      return `${entry.payload.event === "merged" ? "合并了" : "关联了"} GitLab ${entry.payload.displayRef}`;
    }
    if ("nextMilestoneId" in entry.payload && !("nextProjectId" in entry.payload)) return "调整了里程碑";
    if ("nextPriority" in entry.payload) return entry.payload.nextPriority ? `将优先级设为 ${String(entry.payload.nextPriority).toUpperCase()}` : "清除了优先级";
    if ("nextTitle" in entry.payload) return "修改了标题";
    if ("nextDueDate" in entry.payload) return entry.payload.nextDueDate ? `将截止日期设为 ${entry.payload.nextDueDate}` : "清除了截止日期";
    if ("nextCauseCategories" in entry.payload) return "调整了标签";
    if ("nextProjectId" in entry.payload) return "调整了所属项目";
    return "更新了问题属性";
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
  if (entry.activityType === "feedback.comment.created") return "回复了问题";
  if (entry.activityType === "feedback.comment.edited") return "编辑了回复";
  if (entry.activityType === "feedback.relation.added") return "添加了关联";
  if (entry.activityType === "feedback.relation.removed") return "移除了关联";
  return "导入了问题";
}

function feedbackCommentEntries(threads: readonly FeedbackWebCommentThread[]): FeedbackCommentEntry[] {
  return threads
    .flatMap((thread) => thread.messages.map((message) => ({ message, thread })))
    .sort((left, right) => left.message.createdAt.localeCompare(right.message.createdAt));
}

function feedbackCommentEntryForFocusId(entries: readonly FeedbackCommentEntry[], focusedId: string) {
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
