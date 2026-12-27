import { AlertTriangle, ArrowUpRight, CheckCircle2, Clock, GitBranch, MessageSquareShare, RefreshCw, Send } from "lucide-react";
import { useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import type {
  FeedbackGitLabSyncField,
  FeedbackGitLabSyncSummary,
  FeedbackWebIssue,
  FeedbackWebUser,
} from "../contracts";
import {
  feedbackMutationFailureMessage,
  postIssueGitLabNote,
  resolveIssueGitLabConflict,
  retryIssueGitLabNote,
  retryIssueGitLabSync,
} from "./api";
import { issueTime } from "./model/issue";
import { useFeedbackWebHost } from "./runtime";

const syncStatusText: Record<FeedbackGitLabSyncSummary["syncStatus"], string> = {
  synced: "已同步",
  pending: "同步中",
  failed: "同步失败",
  conflict: "存在冲突",
};

const conflictFieldLabel: Record<FeedbackGitLabSyncField, string> = {
  title: "标题",
  description: "正文",
  state: "开关状态",
  assignee: "负责人",
};
const conflictPreviewLength = 160;

const noteDeliveryLabel = {
  pending: "发送中…",
  synced: "已同步至 GitLab",
  failed: "发送失败",
  uncertain: "状态待核实",
} as const;

function formatConflictFullValue(
  field: FeedbackGitLabSyncField,
  value: string | number | null,
  usersById: ReadonlyMap<string, FeedbackWebUser>,
): string {
  if (value === null || value === "") return "（空）";
  if (field === "state") return value === "closed" ? "已关闭 (closed)" : "进行中 (opened)";
  if (field === "assignee" && typeof value === "string") return usersById.get(value)?.name ?? value;
  return String(value);
}

export function IssueGitLabSourceBadge({ sync }: { sync?: FeedbackGitLabSyncSummary | null }) {
  if (!sync) return null;
  const repoShort = sync.gitlabProjectPath.split("/").pop() || sync.gitlabProjectPath;
  const statusLabel = sync.repoBound === false ? "仓库已解绑（同步已暂停）" : syncStatusText[sync.syncStatus];
  const title = [
    `GitLab · ${sync.gitlabProjectPath} #${sync.issueIid}`,
    statusLabel,
    sync.lastError,
  ].filter(Boolean).join(" · ");
  return (
    <span className="issue-gitlab-row-badge" data-sync={sync.repoBound === false ? "unbound" : sync.syncStatus} title={title}>
      <GitBranch size={12} aria-hidden />
      <span className="issue-gitlab-badge-text">
        {repoShort && <span className="issue-gitlab-repo-short">{repoShort}</span>}
        #{sync.issueIid}
      </span>
      {sync.syncStatus !== "synced" && sync.repoBound !== false && <i className="issue-gitlab-dot" aria-hidden />}
    </span>
  );
}

export function IssueGitLabSyncHeader({ issue, users }: { issue: FeedbackWebIssue; users: readonly FeedbackWebUser[] }) {
  const { notify } = useFeedbackWebHost().useSession();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [expandedConflicts, setExpandedConflicts] = useState<Record<string, boolean>>({});
  const sync = issue.gitlabSync;
  if (!sync) return null;

  const repoBound = sync.repoBound !== false;
  const pendingRefreshSet = new Set(sync.pendingRefreshFields ?? []);
  const hasPausedFields = (sync.pausedFields?.length ?? 0) > 0;
  const usersById = new Map(users.map((user) => [user.id, user]));
  const conflictEntries = (Object.entries(sync.conflicts ?? {}) as Array<
    [FeedbackGitLabSyncField, NonNullable<FeedbackGitLabSyncSummary["conflicts"][FeedbackGitLabSyncField]>]
  >).filter(([, item]) => Boolean(item));

  async function handleRetry() {
    if (busyKey) return;
    setBusyKey("retry");
    try {
      await retryIssueGitLabSync(issue.id);
      notify("已重新加入 GitLab 同步队列");
      window.dispatchEvent(new Event("orf:issues-changed"));
    } catch (error) {
      notify(feedbackMutationFailureMessage(error, "触发重试失败"));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleResolve(field: FeedbackGitLabSyncField, resolution: "keep_orf" | "use_gitlab", detectedAt: string) {
    const key = `${field}:${resolution}`;
    if (busyKey) return;
    setBusyKey(key);
    try {
      await resolveIssueGitLabConflict(issue.id, field, resolution, detectedAt);
      notify(resolution === "keep_orf" ? "已保留 ORF 版本并排队写回 GitLab" : "已采用 GitLab 版本");
      window.dispatchEvent(new Event("orf:issues-changed"));
    } catch (error) {
      notify(feedbackMutationFailureMessage(error, "冲突处理失败"));
      window.dispatchEvent(new Event("orf:issues-changed"));
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <section className="issue-gitlab-banner" data-sync={sync.syncStatus} aria-label="GitLab 同步状态">
      <div className="issue-gitlab-banner-main">
        <span className="issue-gitlab-origin">
          <GitBranch size={14} aria-hidden />
          {/^https?:\/\//i.test(sync.webUrl) ? (
            <a href={sync.webUrl} target="_blank" rel="noreferrer">
              GitLab · {sync.gitlabProjectPath || sync.gitlabProjectId} #{sync.issueIid}
              <ArrowUpRight size={13} aria-hidden />
            </a>
          ) : (
            <span>GitLab · {sync.gitlabProjectPath || sync.gitlabProjectId} #{sync.issueIid}</span>
          )}
        </span>
        <span className="issue-gitlab-ext-state" data-state={sync.externalState}>
          GitLab {sync.externalState === "closed" ? "已关闭" : "打开中"}
        </span>
        {sync.externalAuthorName && <span className="issue-gitlab-meta">外部提报人：{sync.externalAuthorName}</span>}
        {sync.externalMilestoneTitle && <span className="issue-gitlab-meta">里程碑：{sync.externalMilestoneTitle}</span>}
        <span className="issue-gitlab-status" data-sync={repoBound ? sync.syncStatus : "unbound"}>
          {!repoBound ? (
            <>
              <AlertTriangle size={13} aria-hidden />
              仓库已解绑，同步已暂停
            </>
          ) : (
            <>
              {sync.syncStatus === "synced" && <CheckCircle2 size={13} aria-hidden />}
              {sync.syncStatus === "pending" && <Clock size={13} aria-hidden />}
              {(sync.syncStatus === "failed" || sync.syncStatus === "conflict") && <AlertTriangle size={13} aria-hidden />}
              {syncStatusText[sync.syncStatus]}
            </>
          )}
        </span>
        {repoBound && (sync.syncStatus === "failed" || hasPausedFields) && (
          <button type="button" className="issue-control issue-gitlab-retry" disabled={Boolean(busyKey)} onClick={() => void handleRetry()}>
            <RefreshCw size={13} aria-hidden />
            {busyKey === "retry" ? "重试中…" : "重试同步"}
          </button>
        )}
      </div>

      {!repoBound && (
        <p className="issue-gitlab-unbound-hint">
          该 GitLab 仓库已从项目解绑，双向同步已暂停；历史问题与记录已保留，如需恢复请在项目管理重新绑定该仓库。
        </p>
      )}
      {sync.lastError && <p className="issue-gitlab-error" role="alert">{sync.lastError}</p>}

      {conflictEntries.length > 0 && (
        <div className="issue-gitlab-conflicts">
          {conflictEntries.map(([field, conflict]) => {
            const isRefreshingField = pendingRefreshSet.has(field);
            const localFull = formatConflictFullValue(field, conflict.local, usersById);
            const remoteFull = formatConflictFullValue(field, conflict.remote, usersById);
            const isLong = Math.max(localFull.length, remoteFull.length) > conflictPreviewLength;
            const expanded = Boolean(expandedConflicts[field]);
            const preview = (text: string) => !expanded && text.length > conflictPreviewLength
              ? `${text.slice(0, conflictPreviewLength)}…` : text;

            return (
              <div key={field} className="issue-gitlab-conflict-item" data-verifying={isRefreshingField ? "true" : undefined}>
                <div className="issue-gitlab-conflict-head">
                  <div className="issue-gitlab-conflict-title">
                    <strong>{conflictFieldLabel[field]}存在双向修改冲突</strong>
                    {isRefreshingField && (
                      <span className="issue-gitlab-conflict-verifying" role="status">
                        <Clock size={12} aria-hidden />
                        正在核对 GitLab 最新内容…
                      </span>
                    )}
                  </div>
                  <div className="issue-gitlab-conflict-actions">
                    {isLong && (
                      <button
                        type="button"
                        className="issue-control"
                        aria-expanded={expanded}
                        onClick={() => setExpandedConflicts((prev) => ({ ...prev, [field]: !prev[field] }))}
                      >
                        {expanded ? "收起全文" : "展开完整对比"}
                      </button>
                    )}
                    <button
                      type="button"
                      className="issue-control"
                      disabled={Boolean(busyKey) || !repoBound || isRefreshingField}
                      title={
                        isRefreshingField
                          ? "正在核对 GitLab 最新内容，请稍候"
                          : !repoBound
                            ? "仓库已解绑，无法写回 GitLab"
                            : undefined
                      }
                      onClick={() => void handleResolve(field, "keep_orf", conflict.detectedAt)}
                    >
                      保留 ORF（写回 GitLab）
                    </button>
                    <button
                      type="button"
                      className="issue-control"
                      disabled={Boolean(busyKey) || isRefreshingField}
                      title={isRefreshingField ? "正在核对 GitLab 最新内容，请稍候" : undefined}
                      onClick={() => void handleResolve(field, "use_gitlab", conflict.detectedAt)}
                    >
                      采用 GitLab 版本
                    </button>
                  </div>
                </div>
                <div className="issue-gitlab-conflict-diff">
                  <div><span>ORF 当前：</span><p>{preview(localFull)}</p></div>
                  <div><span>GitLab 远端：</span><p>{preview(remoteFull)}</p></div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

export function IssueGitLabNotesSection({ issue }: { issue: FeedbackWebIssue }) {
  const { notify } = useFeedbackWebHost().useSession();
  const [body, setBody] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [retryingNoteId, setRetryingNoteId] = useState<string | null>(null);
  const pendingRequestRef = useRef<{ body: string; requestId: string } | null>(null);

  if (!issue.gitlabSync) return null;
  const repoBound = issue.gitlabSync.repoBound !== false;
  const notes = issue.gitlabNotes ?? [];

  async function handleSubmit(event?: FormEvent) {
    event?.preventDefault();
    const trimmed = body.trim();
    if (!trimmed || submitting) return;
    // R2-P1-11: reuse the same clientRequestId if retrying after a dropped browser response for identical text.
    if (!pendingRequestRef.current || pendingRequestRef.current.body !== trimmed) {
      const requestId = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
      pendingRequestRef.current = { body: trimmed, requestId };
    }
    const clientRequestId = pendingRequestRef.current.requestId;
    setSubmitting(true);
    try {
      await postIssueGitLabNote(issue.id, trimmed, clientRequestId);
      pendingRequestRef.current = null;
      setBody("");
      notify("已提交，正在同步至 GitLab");
      window.dispatchEvent(new Event("orf:issues-changed"));
    } catch (error) {
      notify(feedbackMutationFailureMessage(error, "发送到 GitLab 失败"));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleRetryNote(noteId: string) {
    if (retryingNoteId) return;
    setRetryingNoteId(noteId);
    try {
      await retryIssueGitLabNote(issue.id, noteId);
      notify("已重新排队发送至 GitLab");
      window.dispatchEvent(new Event("orf:issues-changed"));
    } catch (error) {
      notify(feedbackMutationFailureMessage(error, "重试评论发送失败"));
    } finally {
      setRetryingNoteId(null);
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      void handleSubmit();
    }
  }

  return (
    <section className="issue-gitlab-notes" aria-label="GitLab 同步评论">
      <header className="issue-gitlab-notes-head">
        <h3>
          <MessageSquareShare size={15} aria-hidden />
          GitLab 同步评论
          <small>{notes.length}</small>
        </h3>
        <span className="issue-gitlab-notes-hint">此处回复会以你的署名同步写回 GitLab</span>
      </header>

      {notes.length === 0 ? (
        <p className="issue-gitlab-notes-empty">暂无 GitLab 评论。你可以在下方直接回复到 GitLab，或在下方的内部跟进区进行纯团队内部讨论。</p>
      ) : (
        <ul className="issue-gitlab-notes-list">
          {notes.map((note) => (
            <li key={note.id} className="issue-gitlab-note-card" data-source={note.source} data-delivery={note.deliveryState}>
              <div className="issue-gitlab-note-meta">
                <strong>{note.authorName || "GitLab 用户"}</strong>
                <span className="issue-gitlab-note-source">{note.source === "orf" ? "ORF 发往 GitLab" : "GitLab"}</span>
                <time dateTime={note.createdAt} title={new Date(note.createdAt).toLocaleString("zh-CN")}>
                  {issueTime(note.createdAt)}
                </time>
                {note.source === "orf" && (
                  <span className="issue-gitlab-note-delivery" data-delivery={note.deliveryState}>
                    {noteDeliveryLabel[note.deliveryState]}
                  </span>
                )}
                {repoBound && (note.deliveryState === "failed" || note.deliveryState === "uncertain") && (
                  <button
                    type="button"
                    className="issue-control"
                    disabled={retryingNoteId === note.id}
                    onClick={() => void handleRetryNote(note.id)}
                  >
                    <RefreshCw size={12} aria-hidden />
                    {retryingNoteId === note.id ? "重试中…" : note.deliveryState === "uncertain" ? "核实并重试" : "重试"}
                  </button>
                )}
              </div>
              <div className="issue-gitlab-note-body">{note.body}</div>
              {note.lastError && <p className="issue-gitlab-error">{note.lastError}</p>}
            </li>
          ))}
        </ul>
      )}

      {issue.capabilities.canView && (
        repoBound ? (
          <form className="issue-gitlab-note-composer" onSubmit={(event) => void handleSubmit(event)}>
            <textarea
              rows={2}
              value={body}
              disabled={submitting}
              placeholder="回复到 GitLab（Ctrl/⌘ + Enter 发送）…"
              aria-label="回复到 GitLab"
              onChange={(event) => setBody(event.target.value)}
              onKeyDown={handleKeyDown}
            />
            <div className="issue-gitlab-note-composer-foot">
              <small>公开同步评论 · 不同步 ORF 内部跟进</small>
              <button type="submit" className="issue-gitlab-send-btn" disabled={submitting || !body.trim()}>
                <Send size={13} aria-hidden />
                {submitting ? "发送中…" : "发送到 GitLab"}
              </button>
            </div>
          </form>
        ) : (
          <p className="issue-gitlab-notes-empty">
            所属 GitLab 仓库已解绑，同步已暂停；此处历史评论保持只读，你仍可在下方进行 ORF 内部跟进。
          </p>
        )
      )}
    </section>
  );
}
