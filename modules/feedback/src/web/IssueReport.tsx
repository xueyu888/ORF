import { ArrowUpRight, Cloud, Link2, LockKeyhole, MessagesSquare, NotebookPen, Pencil, Plus, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import {
  feedbackRelationTypeLabel, feedbackRelationTypeValues, type FeedbackRelationType, type FeedbackWebIssue, type FeedbackWebUser,
} from "../contracts";
import {
  addFeedbackRelation, apiJson, feedbackMutationFailureMessage, FeedbackWebApiError, removeFeedbackRelation, updateFeedbackReport,
} from "./api";
import { useFeedbackReferenceOptions } from "./hooks";
import { feedbackIssueRelationSummaries } from "./model/issueMetadata";
import { useFeedbackWebHost, type FeedbackImagePreview } from "./runtime";
import { useIssueDraft } from "./useIssueDraft";
import { IssuePicker } from "./IssueProperties";

export function IssueDescription({ issue, users }: { issue: FeedbackWebIssue; users: FeedbackWebUser[] }) {
  const { CommentBodyText, ImagePreviewDialog } = useFeedbackWebHost().components;
  const [image, setImage] = useState<FeedbackImagePreview>();
  const [editing, setEditing] = useState(false);
  return <div className="issue-description">
    {editing ? <ReportEditor issue={issue} users={users} close={() => setEditing(false)} /> : <>
      {issue.capabilities.canEditReport && <button type="button" className="issue-control issue-edit" aria-label="编辑描述"
        title="编辑描述" onClick={() => setEditing(true)}><Pencil size={14} /></button>}
      <CommentBodyText attachments={issue.reportAttachments} body={issue.description}
        mentionUsersById={new Map(users.map((user) => [user.id, user]))} onOpenImage={setImage} />
    </>}
    {image && <ImagePreviewDialog preview={image} onClose={() => setImage(undefined)} />}
  </div>;
}

function ReportEditor({ issue, users, close }: { issue: FeedbackWebIssue; users: FeedbackWebUser[]; close: () => void }) {
  const host = useFeedbackWebHost();
  const { currentUser, notify } = host.useSession();
  const { CommentDraftFields } = host.components;
  const { body, draft, setDraft, attachments, upload } = useIssueDraft(issue.description);
  const [version, setVersion] = useState(issue.version);
  const [saving, setSaving] = useState(false);
  async function save() {
    if (saving || !body.trim() || version !== issue.version) return;
    setSaving(true);
    try {
      await updateFeedbackReport(issue.id, { description: body, expectedVersion: version, attachments });
      close();
      window.dispatchEvent(new Event("orf:issues-changed"));
    } catch (error) {
      notify(feedbackMutationFailureMessage(error, "描述保存失败，已保留输入"));
      if (error instanceof FeedbackWebApiError && error.status === 409) window.dispatchEvent(new Event("orf:issues-changed"));
      setSaving(false);
    }
  }
  return <fieldset className="issue-editor" disabled={saving} onKeyDown={(e) => {
    if (!e.nativeEvent.isComposing && (e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      void save();
    }
  }}>
    {version !== issue.version && <div className="issue-conflict">
      问题已有变更，已保留你的输入。<details><summary>对照最新描述</summary>{issue.description}</details>
      <button type="button" className="issue-control" onClick={() => setVersion(issue.version)}>基于最新版本继续编辑</button>
    </div>}
    <CommentDraftFields currentUserId={currentUser?.id ?? ""} draft={draft} mentionableUsers={users}
      onDraftChange={setDraft} autoGrow placeholder="输入 Markdown 或粘贴图片…" idleHint=""
      showSubmitButton={false} submitOnEnter={false} onUploadAttachment={upload} />
    <footer><button type="button" className="issue-control" onClick={close}>取消</button>
      <button type="button" className="issue-control issue-primary" disabled={!body.trim() || version !== issue.version}
        onClick={save}>保存描述</button></footer>
  </fieldset>;
}

export function useIssueRelations(issue: FeedbackWebIssue) {
  const [query, setQuery] = useState("");
  const [anchor, setAnchor] = useState<HTMLElement>();
  const ids = issue.relations.map((r) => r.sourceFeedbackId === issue.id ? r.targetFeedbackId : r.sourceFeedbackId);
  const options = useFeedbackReferenceOptions(Boolean(anchor || ids.length), String(issue.version), ids, 40, query);
  const items = feedbackIssueRelationSummaries({ feedback: issue, feedbackReferences: options.references });
  return { query, setQuery, anchor, setAnchor, options, items };
}

export function IssueLinks({ issue, relations }: { issue: FeedbackWebIssue; relations: ReturnType<typeof useIssueRelations> }) {
  const host = useFeedbackWebHost();
  const { notify } = host.useSession();
  const { RelatedResourcesPanel } = host.components;
  const { items, anchor, setAnchor, query, setQuery, options } = relations;
  const [type, setType] = useState<FeedbackRelationType>("related");
  const [pending, setPending] = useState(false);
  const editable = issue.capabilities.canEditReport;
  function close() {
    setAnchor(undefined);
    setQuery("");
  }
  const candidates = options.references.filter((item) => item.id !== issue.id &&
    !items.some((r) => r.type === type && r.id === item.id && r.direction !== "incoming") &&
    (!query.trim() || `${item.issueKey} ${item.title}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())));
  async function mutate(operation: () => Promise<void>) {
    if (pending) return;
    setPending(true);
    try {
      await operation();
      close();
    } catch (error) {
      notify(feedbackMutationFailureMessage(error, "关联更新失败"));
    } finally {
      setPending(false);
      window.dispatchEvent(new Event("orf:issues-changed"));
    }
  }

  return <section className="issue-links">
    {issue.sourceRef && (issue.sourceRef.accessible ?
      <Link className="issue-source" to={host.chatMessageTargetPath(issue.sourceRef)}>
        <MessagesSquare size={16} />来源聊天<span>查看原消息</span><ArrowUpRight size={14} />
      </Link> :
      <span className="issue-source"><LockKeyhole size={15} />私有聊天来源（无访问权限）</span>)}
    <h3><Link2 size={14} />关联问题{items.length > 0 && <span>{items.length}</span>}
      {editable && <button type="button" aria-label="添加关联" className="issue-control" onClick={(e) => setAnchor(e.currentTarget)}>
        <Plus size={15} />添加
      </button>}
    </h3>
    {items.map((item) => <div className="issue-relation" key={item.relationId}>
      <span>{item.direction === "incoming" ? item.type === "blocks" ? "被阻塞" : "被标记重复" : feedbackRelationTypeLabel[item.type]}</span>
      <Link to={`/issues/${encodeURIComponent(item.issueKey ?? item.id)}`} state={{ issueReturn: issue.issueKey }}>
        {item.issueKey && <b>{item.issueKey}</b>}{item.title}
      </Link>
      {editable && !(item.type === "duplicates" && item.direction === "outgoing" && issue.resolution === "duplicate") &&
        <button className="issue-control" type="button" disabled={pending} aria-label="移除关联"
          onClick={() => mutate(() => removeFeedbackRelation(issue.id, item.relationId, issue.version))}><Trash2 size={13} /></button>}
    </div>)}
    {anchor && <IssuePicker anchor={anchor} title="添加关联" onClose={close}>
      <fieldset disabled={pending}>
        <select aria-label="关联类型" value={type} onChange={(e) => setType(e.target.value as FeedbackRelationType)}>
          {feedbackRelationTypeValues.map((value) => <option key={value} value={value}>{feedbackRelationTypeLabel[value]}</option>)}
        </select>
        <input data-autofocus="true" placeholder="搜索问题或编号…" aria-label="搜索问题或编号" value={query} onChange={(e) => setQuery(e.target.value)} />
        {options.error ? <small role="alert">问题加载失败</small> : options.loading ? <small>查询中…</small> :
          candidates.length ? candidates.map((item) => <button type="button" key={item.id} title={item.title}
            onClick={() => mutate(() => addFeedbackRelation(issue.id, { expectedVersion: issue.version, type, targetFeedbackId: item.id }))}>
            <span>{item.issueKey} {item.title}</span>
          </button>) : <small>没有匹配的问题</small>}
      </fieldset>
    </IssuePicker>}
    <RelatedWorkLogs issueId={issue.id} />
    <details className="feedback-issue-related-resources">
      <summary><Cloud size={14} />云盘资源</summary>
      <RelatedResourcesPanel canEdit={editable} contextId={issue.id} contextType="feedback" notify={notify} />
    </details>
  </section>;
}

type WorkLogLink = { id: string; workDate: string; authorNameSnapshot: string; durationMinutes: number; bodyPreview: string };

function RelatedWorkLogs({ issueId }: { issueId: string }) {
  const [logs, setLogs] = useState<WorkLogLink[]>();
  const [error, setError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void apiJson<{ entries: WorkLogLink[] }>(`/api/issues/${encodeURIComponent(issueId)}/work-logs`, { signal: controller.signal })
      .then(({ entries }) => { if (!controller.signal.aborted) setLogs(entries); })
      .catch(() => { if (!controller.signal.aborted) setError(true); });
    return () => controller.abort();
  }, [issueId]);
  return <details className="issue-log-links">
    <summary><NotebookPen size={14} />关联工作日志<span>{error ? "读取失败" : logs?.length ?? "…"}</span></summary>
    {logs?.length === 0 && <p>没有可见的关联日志</p>}
    {logs?.map((entry) => <Link key={entry.id} to={`/work-logs?view=today&date=${entry.workDate}&entry=${encodeURIComponent(entry.id)}`}>
      <span>{entry.authorNameSnapshot} · {entry.workDate} · {entry.durationMinutes} 分钟</span>
      <span>{entry.bodyPreview}</span>
    </Link>)}
  </details>;
}
