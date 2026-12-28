import { ArrowUpRight, Cloud, Link2, LockKeyhole, MessagesSquare, NotebookPen, Pencil, Paperclip, Plus, Trash2 } from "lucide-react";
import { Suspense, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { replaceEffectiveOrfAttachmentReferences } from "@orf/rich-text";
import type { RichTextEditorProps } from "@orf/rich-text/editor";
import {
  clearDescriptionDraft, createDescriptionDraft, descriptionDraftKey, readDescriptionDraft, writeDescriptionDraft,
  type DescriptionDraft, type DescriptionFile,
} from "./model/descriptionDraft";
import { Link } from "react-router-dom";
import {
  feedbackIssueHref, feedbackRelationTypeLabel, feedbackRelationTypeValues, type FeedbackRelationType, type FeedbackWebIssue, type FeedbackWebUser,
} from "../contracts";
import {
  addFeedbackRelation, apiJson, feedbackMutationFailureMessage, FeedbackWebApiError, removeFeedbackRelation, updateFeedbackReport,
} from "./api";
import { useFeedbackReferenceOptions } from "./hooks";
import { feedbackIssueRelationSummaries } from "./model/issueMetadata";
import { isIssueContentDraftCompatible, runSerializedIssueWrite, useIssueWriteRevision } from "./model/issueWriteQueue";
import { resolveGitLabUploadMarkdown } from "./model/timeline";
import { useFeedbackWebHost, type FeedbackImagePreview } from "./runtime";
import { useIssueDraft } from "./useIssueDraft";
import { IssueStageGlyph } from "./IssueGlyphs";
import { IssueChoices, IssuePicker } from "./IssueProperties";

const interactive = 'a, img, button, input, textarea, select, summary, video, audio, [role="button"], [role="link"], .orf-comment-attachment, [data-attachment-placement]';
type DescriptionProps = {
  issue: FeedbackWebIssue;
  users: FeedbackWebUser[];
  teamId?: string;
  titleSave: RefObject<Promise<number | null> | null>;
};
type EditorInput = {
  draft: DescriptionDraft;
  doc: RichTextEditorProps["initialDocument"];
  attachments: DescriptionFile[];
  restored: boolean;
  coords?: RichTextEditorProps["initialClickCoords"];
};
type DescriptionView = { phase: "reading"; savedVersion?: number } | { phase: "opening" }
  | { phase: "editing"; input: EditorInput; readHeight?: number };

export function IssueDescription({ teamId, titleSave, issue, users }: DescriptionProps) {
  const host = useFeedbackWebHost();
  const { currentUser, notify } = host.useSession();
  const { CommentBodyText, ImagePreviewDialog } = host.components;
  const [image, setImage] = useState<FeedbackImagePreview>();
  const [view, setView] = useState<DescriptionView>({ phase: "reading" });
  const report = useRef<HTMLDivElement>(null);
  const key = teamId && currentUser && descriptionDraftKey(teamId, currentUser.id, issue.id);
  const editable = key && issue.capabilities.canEditReport;
  const ready = editable && view.phase === "reading" && (view.savedVersion ?? 0) <= issue.version;

  async function edit(coords?: EditorInput["coords"], taskIndex?: number) {
    if (!ready || !currentUser) return;
    const readHeight = report.current?.getBoundingClientRect().height;
    setView({ phase: "opening" });
    try {
      const [{ readIssueDocument }, titleVersion] = await Promise.all([import("./model/issueDocument"), titleSave.current]);
      const restored = readDescriptionDraft(key);
      const content = readIssueDocument(restored?.draft.body ?? issue.description, restored ? undefined : taskIndex);
      if (!content.doc) {
        notify(`无法安全编辑描述，${content.error}`);
        setView({ phase: "reading" });
        return;
      }
      const version = Math.max(issue.version, titleVersion ?? issue.version);
      if (taskIndex !== undefined && !restored) {
        const receipt = await runSerializedIssueWrite({
          userId: currentUser.id, issueId: issue.id, issueKey: issue.issueKey, baseVersion: version, kind: "content",
          execute: (expectedVersion) => updateFeedbackReport(issue.id, { description: content.body, expectedVersion }),
        });
        setView({ phase: "reading", savedVersion: receipt.version });
        window.dispatchEvent(new Event("orf:issues-changed"));
        return;
      }
      if (taskIndex !== undefined) notify("已恢复本机草稿，请在草稿中勾选任务");
      setView({ phase: "editing", readHeight, input: {
        draft: restored?.draft ?? createDescriptionDraft(content.body, version),
        doc: content.doc,
        attachments: restored?.attachments ?? [],
        restored: Boolean(restored),
        coords: restored && restored.draft.body !== issue.description ? undefined : coords,
      } });
    } catch (error) {
      setView({ phase: "reading" });
      notify(feedbackMutationFailureMessage(error, taskIndex === undefined ? "描述加载失败" : "任务状态保存失败"));
      if (error instanceof FeedbackWebApiError && error.status === 409) window.dispatchEvent(new Event("orf:issues-changed"));
    }
  }

  const rendered = issue.gitlabSync
    ? resolveGitLabUploadMarkdown(issue.description, issue.id, issue.reportAttachments)
    : { body: issue.description, attachments: issue.reportAttachments };
  const body = issue.description.trim() || issue.reportAttachments.length > 0 ? (
    <CommentBodyText attachments={rendered.attachments} body={rendered.body}
      mentionUsersById={new Map(users.map((user) => [user.id, user]))} onOpenImage={setImage}
      onToggleTaskItem={ready ? index => void edit(undefined, index) : undefined} />
  ) : (
    <p className="issue-description-empty">{editable ? "暂无正文，点击补充描述…" : "暂无正文"}</p>
  );
  const preview = image && <ImagePreviewDialog preview={image} onClose={() => setImage(undefined)} />;

  if (view.phase === "editing" && key && currentUser) {
    return <div className="issue-description"
      style={view.readHeight ? { "--issue-read-height": `${view.readHeight}px` } as CSSProperties : undefined}>
      <Suspense fallback={body}>
        <ReportEditor key={key} issue={issue} users={users} userId={currentUser.id} storageKey={key} input={view.input}
          latest={body} close={(savedVersion) => setView({ phase: "reading", savedVersion })} />
      </Suspense>
      {preview}
    </div>;
  }
  return <div ref={report} className="issue-description" data-editable={Boolean(ready)} onClick={(event) => {
    if (event.defaultPrevented || event.button !== 0 || event.detail > 1 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
      !(event.target instanceof Element) || !event.currentTarget.contains(event.target) || event.target.closest(interactive) ||
      window.getSelection()?.toString()) return;
    void edit({ clientX: event.clientX, clientY: event.clientY });
  }}>
    {body}
    {editable && <button type="button" className="issue-control issue-edit" aria-label="编辑描述" disabled={!ready}
      title="编辑描述" onClick={() => void edit()}><Pencil size={14} /></button>}
    {preview}
  </div>;
}

type EditorState = { phase: "editing"; pause?: "conflict" | "error" | "restored" | "rebased" } | { phase: "saving" };

function ReportEditor({ issue, users, userId, storageKey, input, latest, close }: Pick<DescriptionProps, "issue" | "users"> & {
  storageKey: string; input: EditorInput; latest: ReactNode; userId: string; close: (savedVersion?: number) => void;
}) {
  const host = useFeedbackWebHost();
  const { notify } = host.useSession();
  useIssueWriteRevision();
  const { RichTextEditor } = host.components;
  const editor = useIssueDraft({ doc: input.doc, body: input.draft.body }, users, issue.reportAttachments, input.attachments);
  const submitting = useRef(false);
  const [base, setBase] = useState(input.draft);
  const [state, setState] = useState<EditorState>({ phase: "editing", pause: input.restored ? "restored" : undefined });
  const [cacheError, setCacheError] = useState(false);
  const stored = useRef<DescriptionDraft | null>(input.restored ? input.draft : null);
  const { body, attachments, missing, fileError } = editor;
  const changed = body !== base.initial || attachments.length > 0 || missing.size > 0;
  const saving = state.phase === "saving";
  const pause = saving ? undefined : state.pause;
  const versionCompatible = isIssueContentDraftCompatible(userId, issue.id, base.version, issue.version);
  const conflict = !saving && (pause === "conflict" || !versionCompatible);
  const allowed = issue.capabilities.canEditReport && !conflict && !fileError;

  useLayoutEffect(() => {
    if (changed) {
      const draft = { ...base, body };
      if (stored.current?.body === body && stored.current.version === base.version) return;
      const success = writeDescriptionDraft(storageKey, draft, attachments);
      if (success) stored.current = draft;
      setCacheError(!success);
    } else if (stored.current) {
      setCacheError(!clearDescriptionDraft(storageKey, stored.current));
      stored.current = null;
    }
  });

  function finish(savedVersion?: number) {
    if (stored.current && !clearDescriptionDraft(storageKey, stored.current)) notify("本机草稿清除失败");
    close(savedVersion);
  }

  async function save(automatic = false) {
    if (submitting.current || saving || (automatic && pause)) return;
    if (!changed) return finish();
    if (!allowed) return;
    submitting.current = true;
    setState({ phase: "saving" });
    try {
      const receipt = await runSerializedIssueWrite({
        userId,
        issueId: issue.id,
        issueKey: issue.issueKey,
        baseVersion: base.version,
        kind: "content",
        execute: (expectedVersion) => updateFeedbackReport(issue.id, { description: body, expectedVersion, attachments }),
      });
      finish(receipt.version);
      window.dispatchEvent(new Event("orf:issues-changed"));
    } catch (error) {
      const stale = error instanceof FeedbackWebApiError && error.status === 409;
      setState({ phase: "editing", pause: stale ? "conflict" : "error" });
      notify(feedbackMutationFailureMessage(error, "描述保存失败，已保留输入"));
      if (stale) window.dispatchEvent(new Event("orf:issues-changed"));
    } finally {
      submitting.current = false;
    }
  }

  async function rebase() {
    const { readIssueDocument } = await import("./model/issueDocument");
    const current = readIssueDocument(issue.description);
    if (!current.doc) return notify(`无法安全编辑描述，${current.error}`);
    setBase(createDescriptionDraft(current.body, issue.version, body));
    setState({ phase: "editing", pause: "rebased" });
    editor.actionsRef.current?.focus();
  }

  async function removeMissing() {
    const clean = replaceEffectiveOrfAttachmentReferences(body, (ref, token) =>
      ref.kind === "pending" && missing.has(ref.pendingAttachmentId) ? "" : token);
    const { readIssueDocument } = await import("./model/issueDocument");
    const next = readIssueDocument(clean);
    if (!next.doc) return notify(next.error);
    editor.actionsRef.current?.replaceDocument(next.doc);
  }

  const notice = cacheError ? "本机存储不可用，请勿刷新" : !issue.capabilities.canEditReport ? "当前已无编辑权限" :
    conflict ? "请先对照最新描述" :
    pause === "rebased" ? "已切换到最新版本，修改后自动保存或点击保存" :
    pause === "restored" ? "已恢复草稿，修改后自动保存" :
    pause === "error" ? "保存失败，请点击保存重试" :
    attachments.length ? "刷新后需重新选择附件" : null;

  const footer = <>
    {conflict && <div className="issue-conflict" role="alert">
      问题已有变更，已保留你的输入。
      {issue.version > base.version ? <>
        <details open><summary>对照最新描述</summary>{latest}</details>
        <button type="button" className="issue-control" onClick={() => void rebase()}>基于最新版本继续编辑</button>
      </> : <button type="button" className="issue-control"
        onClick={() => window.dispatchEvent(new Event("orf:issues-changed"))}>加载最新描述</button>}
    </div>}
    {fileError && <div className="issue-conflict" role="alert">{fileError}
      {missing.size > 0 && <button type="button" className="issue-control" onClick={() => void removeMissing()}>移除失效附件</button>}
    </div>}
    <footer>
      <small role="status">{notice ?? "失焦自动保存"}</small>
      <button type="button" className="issue-control" aria-label="添加附件" title="添加附件"
        disabled={!issue.capabilities.canEditReport} onClick={() => editor.actionsRef.current?.pickFiles()}><Paperclip size={15} /></button>
      <button type="button" className="issue-control" onClick={() => finish()}>取消</button>
      <button type="button" className="issue-control issue-primary" disabled={!allowed}
        aria-label="保存描述" onClick={() => void save()}>{saving ? "保存中…" : "保存"}</button>
    </footer>
  </>;
  return <fieldset className="issue-editor" disabled={saving} data-unchanged={!changed}>
    <RichTextEditor {...editor.props} initialDocument={input.doc} initialClickCoords={input.coords}
      autoFocus autoGrow={false} placeholder="输入描述，或粘贴截图…" editable={!saving && issue.capabilities.canEditReport}
      onDocumentChange={(doc, markdown) => {
        if ((pause === "restored" || pause === "rebased") && markdown !== body) setState({ phase: "editing" });
        editor.props.onDocumentChange(doc, markdown);
      }}
      onLeave={() => void save(true)} onSubmitRequest={() => void save()}
      onCancelRequest={() => { if (!submitting.current) finish(); }} footer={footer} />
  </fieldset>;
}

export function useIssueRelations(issue: FeedbackWebIssue) {
  const [query, setQuery] = useState("");
  const [anchor, setAnchor] = useState<HTMLElement>();
  const ids = issue.relations.map((r) => r.sourceFeedbackId === issue.id ? r.targetFeedbackId : r.sourceFeedbackId);
  const options = useFeedbackReferenceOptions(ids, anchor ? 40 : 0, query, issue);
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
    <h3><Link2 size={14} />关联问题<span>{items.length}</span>
      {editable && <button type="button" aria-label="添加关联" aria-expanded={Boolean(anchor)} className="issue-control"
        onClick={(e) => setAnchor((current) => current ? undefined : e.currentTarget)}>
        <Plus size={15} />添加
      </button>}
    </h3>
    {items.map((item) => <div className="issue-relation" key={item.relationId}>
      <span>{item.direction === "incoming" ? item.type === "blocks" ? "被阻塞" : "被标记重复" : feedbackRelationTypeLabel[item.type]}</span>
      <Link to={feedbackIssueHref(item.issueKey ?? item.id)}
        state={{ issueReturn: feedbackIssueHref(issue.issueKey), issueReturnLabel: issue.issueKey }}>
        {item.issueKey && <b>{item.issueKey}</b>}{item.title}
      </Link>
      {editable && !(item.type === "duplicates" && item.direction === "outgoing" && issue.resolution === "duplicate") &&
        <button className="issue-control" type="button" disabled={pending} aria-label="移除关联"
          onClick={() => mutate(() => removeFeedbackRelation(issue.id, item.relationId, issue.version))}><Trash2 size={13} /></button>}
    </div>)}
    {anchor && <IssuePicker anchor={anchor} title="添加关联" onClose={close}>
      <fieldset disabled={pending}>
        <IssueChoices options={feedbackRelationTypeValues.map(value => ({
          value, label: feedbackRelationTypeLabel[value], selected: type === value,
        }))} onPick={value => setType(value as FeedbackRelationType)} />
        <input data-autofocus="true" placeholder="搜索问题或编号…" aria-label="搜索问题或编号" value={query} onChange={(e) => setQuery(e.target.value)} />
        {options.error ? <small role="alert">问题加载失败</small> : options.loading ? <small>查询中…</small> :
          candidates.length ? candidates.map((item) => <button type="button" key={item.id} title={item.title}
            onClick={() => mutate(() => addFeedbackRelation(issue.id, { expectedVersion: issue.version, type, targetFeedbackId: item.id }))}>
            {item.stage && <IssueStageGlyph stage={item.stage} resolution={item.resolution} size={14} />}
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
