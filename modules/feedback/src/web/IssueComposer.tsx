import {
  CalendarDays, Check, CircleUserRound, FileText, Layers3,
  MessageSquareText, Milestone, Paperclip, Tag, Trash2,
} from "lucide-react";
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  feedbackPriorityLabel,
  feedbackPrioritySchema,
  feedbackPriorityValues,
  feedbackStageSchema,
  issueLocalDate,
  teamFeedbackCauseOptions,
  type FeedbackTemplate,
} from "../contracts";
import { collectEffectiveOrfReferences } from "@orf/rich-text";
import { readIssueDocument } from "./model/issueDocument";
import { IssueTemplateManager } from "./IssueTemplateManager";
import { FeedbackWebApiError } from "./api";
import { createComposedIssue, getChatDraft, type IssueChatDraft, type IssueComposerInput } from "./compose";
import { useFeedbackAssigneeOptions } from "./hooks";
import { IssuePriorityGlyph, IssueStageGlyph, LabelDot } from "./IssueGlyphs";
import { IssueChoices, IssueDateChoices, IssuePicker, priorityNames, useIssueMobile } from "./IssueProperties";
import {
  clearStoredFeedbackCreateDraft, composerFields, newRequestId,
  readStoredFeedbackCreateDraft, writeStoredFeedbackCreateDraft,
} from "./model/createDraftStorage";
import type { ComposerContext } from "./IssueComposerLauncher";
import { useFeedbackWebHost, type FeedbackWebSession } from "./runtime";
import { LINEAR_STATUS_OPTIONS, linearStatusLabel } from "./model/linearStatus";
import { useIssueDraft } from "./useIssueDraft";

const labels = teamFeedbackCauseOptions();
const stages = LINEAR_STATUS_OPTIONS.filter(option => !option.resolution || option.resolution === "resolved");

type Property = "状态" | "优先级" | "负责人" | "项目" | "里程碑" | "标签" | "开始时间" | "预期时间";

// A milestone belongs to the draft's project until the caller explicitly supplies a project.
function resumeFields(input: IssueComposerInput, draft: IssueComposerInput) {
  const fields = composerFields(input, draft);
  if (input.projectId === undefined) fields.milestoneId = draft.milestoneId;
  return fields;
}

export default function ComposerForm({ session, input, defaults, open, onClose, onContinue, storageKey }: ComposerContext & {
  session: FeedbackWebSession;
  open: boolean;
  onClose: (preserve: boolean) => void;
  onContinue: (input: IssueComposerInput) => void;
  storageKey: string;
}) {
  const { currentUser, notify, projects, projectsLoaded } = session;
  const { components: { Dialog, RichTextEditor, UserAvatar, ProjectMark } } = useFeedbackWebHost();
  const templateButton = useRef<HTMLButtonElement>(null);
  const [templates, setTemplates] = useState<HTMLElement>();
  const user = currentUser!;
  const assignees = useFeedbackAssigneeOptions([], user);
  const titleInput = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const [restored] = useState(() => {
    const draft = readStoredFeedbackCreateDraft(storageKey);
    return draft && (draft.title.trim() || draft.body.trim() || draft.droppedAttachmentCount) ? draft : null;
  });
  const [requestId, setRequestId] = useState(() => restored?.requestId || newRequestId());
  const [title, setTitle] = useState(restored?.title ?? "");
  const [initial] = useState(() => readIssueDocument(restored?.body ?? ""));
  const editor = useIssueDraft(initial, assignees);
  const [fields, setFields] = useState(() => {
    if (!restored) return composerFields(input, defaults);
    return resumeFields(input, {
      ...restored,
      projectId: restored.projectId || null,
      stage: restored.stage ?? (restored.createIntent === "team" ? "triage" : "open"),
      assigneeUserId: restored.assigneeUserId || (restored.createIntent === "personal" && !restored.stage ? user.id : null),
    });
  });
  // Reopen in place so pending files and unsaved changes survive.
  if (fields.source !== input) setFields(resumeFields(input, fields));
  const { stage, priority, assigneeUserId: assigneeId, projectId, milestoneId } = fields;
  const [causes, setCauses] = useState<string[]>(restored?.causes ?? (restored?.cause ? [restored.cause] : []));
  const [startDate, setStartDate] = useState(restored?.startDate);
  const [dueDate, setDueDate] = useState(restored?.dueDate ?? "");
  const [droppedFiles, setDroppedFiles] = useState(restored?.droppedAttachmentCount ?? 0);
  const missingFiles = Math.max(0, droppedFiles - editor.attachments.length);
  const [saveFailed, setSaveFailed] = useState(false);
  const [source, setSource] = useState<IssueChatDraft>();
  const [copyText, setCopyText] = useState(false);
  const [copyFiles, setCopyFiles] = useState(false);
  const [postBack, setPostBack] = useState(false);
  const mobile = useIssueMobile();
  const [continuous, setContinuous] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [picker, setPicker] = useState<{ title: Property; anchor: HTMLElement }>();
  const assignee = assignees.find((person) => person.id === assigneeId);
  const project = projects.find((item) => item.id === projectId);
  const activeMilestones = useMemo(
    () => (project?.milestones ?? []).filter((item) => !item.archivedAt),
    [project],
  );
  const milestone = activeMilestones.find((item) => item.id === milestoneId);
  const milestoneLabel = milestone?.name ?? (milestoneId && (projectsLoaded ? "里程碑不可用" : "加载中…"));
  const hasContent = Boolean(title.trim() || editor.body.trim() || droppedFiles);
  const { chatMessageId } = input;

  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    const dialog = titleInput.current?.closest<HTMLElement>('[role="dialog"]');
    if (!mobile || !open || !viewport || !dialog) return;
    const syncViewport = () => {
      const inset = viewport.scale === 1 ? Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop) : 0;
      dialog.style.setProperty("--compose-inset", inset + "px");
      dialog.style.setProperty("--compose-height", viewport.height + "px");
    };
    syncViewport();
    viewport.addEventListener("resize", syncViewport);
    viewport.addEventListener("scroll", syncViewport);
    return () => {
      viewport.removeEventListener("resize", syncViewport);
      viewport.removeEventListener("scroll", syncViewport);
      dialog.style.removeProperty("--compose-inset");
      dialog.style.removeProperty("--compose-height");
    };
  }, [mobile, open]);

  useEffect(() => {
    if (input.openTemplates && open && templateButton.current) setTemplates(templateButton.current);
  }, [input, open]);

  function applyTemplate(template: FeedbackTemplate, mode: "replace" | "append") {
    const retained = mode === "append" ? [editor.body] : collectEffectiveOrfReferences(editor.body).attachments
      .filter(({ reference }) => reference.kind === "pending")
      .map(({ token }) => token);
    const parts = mode === "append" ? [...retained, template.descriptionTemplate] : [template.descriptionTemplate, ...retained];
    const next = readIssueDocument(parts.filter(Boolean).join("\n\n"));
    setTemplates(undefined);
    if (!next.doc) return setError(next.error);
    editor.actionsRef.current?.replaceDocument(next.doc);
    if (mode === "replace") {
      setTitle(template.defaultTitlePrefix);
      setFields({
        ...fields,
        priority: template.defaultPriority ?? priority,
        projectId: template.defaultProjectId || projectId,
        milestoneId: template.defaultProjectId && template.defaultProjectId !== projectId ? null : milestoneId,
      });
      if (template.defaultLabels.length) setCauses(template.defaultLabels);
    }
    setError("");
    titleInput.current?.focus();
  }

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    if (chatMessageId) {
      void getChatDraft(chatMessageId, controller.signal).then((draft) => {
        if (!controller.signal.aborted) setSource(draft);
      }).catch(() => {
        if (!controller.signal.aborted) setError("无法读取原消息，请确认它仍存在且你有权访问。");
      });
    }
    return () => {
      controller.abort();
      request.current?.abort();
    };
  }, [open, chatMessageId]);

  useEffect(() => {
    if (!open || editor.error) return;
    setSaveFailed(!writeStoredFeedbackCreateDraft(storageKey, {
      requestId,
      stage,
      assigneeUserId: assigneeId ?? "",
      body: editor.body,
      title,
      priority,
      // The draft reader decodes "" as omitted. null explicitly clears the automatic start date.
      startDate: startDate === undefined ? "" : startDate,
      dueDate,
      projectId: projectId ?? "",
      milestoneId: projectId ? milestoneId || null : null,
      causes,
      droppedAttachmentCount: missingFiles + editor.attachments.length,
    }));
  }, [open, storageKey, requestId, stage, assigneeId, editor.error, editor.body, editor.attachments.length, title, priority, startDate, dueDate, projectId, milestoneId, causes, missingFiles]);

  function clear() {
    clearStoredFeedbackCreateDraft(storageKey, requestId);
    setRequestId(newRequestId());
    setTitle("");
    editor.reset(readIssueDocument(""));
    setDroppedFiles(0);
    setCopyText(false);
    setCopyFiles(false);
    setPostBack(false);
    setError("");
    titleInput.current?.focus();
  }

  function dismiss() {
    if (request.current) return;
    setPicker(undefined);
    setTemplates(undefined);
    setSource(undefined);
    setCopyText(false);
    setCopyFiles(false);
    setPostBack(false);
    setError("");
    onClose(hasContent);
  }

  async function submit() {
    if (templates || request.current || editor.error || (chatMessageId && !source)) return;
    if (editor.fileError) return setError(editor.fileError);
    if (!title.trim()) {
      titleInput.current?.focus();
      return setError("请输入问题标题");
    }
    if (projectId && !project) return setError(projectsLoaded ? "项目已不可用，请重新选择" : "正在加载项目");
    if (milestoneId && !milestone) return setError(projectsLoaded ? "里程碑已不可用，请重新选择" : "正在加载项目");
    if (assigneeId && !assignee) return setError("请确认负责人仍是有效成员");
    const controller = new AbortController();
    request.current = controller;
    setSaving(true);
    setError("");
    try {
      const result = await createComposedIssue({
        requestId,
        title: title.trim(),
        stage,
        priority,
        parentId: input.parent?.id,
        projectId: input.parent && projectId === undefined ? undefined : projectId || null,
        milestoneId: projectId && milestone ? milestone.id : undefined,
        startDate,
        dueDate: dueDate || null,
        description: editor.body,
        assigneeUserId: assigneeId || null,
        causeCategories: causes,
        attachments: editor.attachments,
      }, controller.signal, source ? { source, copyText, copyFiles, postBack } : undefined);
      if (controller.signal.aborted) return;
      window.dispatchEvent(new Event("orf:issues-changed"));
      notify(result.postBackWarning ? `${result.issueKey} · ${result.postBackWarning}`
        : result.replayed ? `${result.issueKey} 已创建，未重复提交` : `已创建问题 ${result.issueKey}`);
      if (!continuous) {
        clearStoredFeedbackCreateDraft(storageKey, requestId);
        onClose(false);
      } else {
        clear();
        if (source) {
          onContinue({
            stage,
            projectId: projectId || null,
            milestoneId: projectId && milestone ? milestone.id : null,
            priority,
            assigneeUserId: assigneeId || null,
          });
        }
      }
    } catch (reason) {
      if (controller.signal.aborted) return;
      setError(reason instanceof FeedbackWebApiError
        ? reason.status === 413 ? "附件过大，请移除部分附件" : `创建失败，请检查权限和填写内容（${reason.status}）`
        : "网络或附件读取失败，草稿已保留，请重试。");
    } finally {
      request.current = null;
      setSaving(false);
    }
  }

  function property(label: Property, icon: ReactNode, value?: string) {
    const date = label === "开始时间" || label === "预期时间";
    let display = value;
    if (date && value) {
      const thisYear = issueLocalDate(new Date()).slice(0, 4);
      const shortDate = value.startsWith(thisYear) ? value.slice(5) : value.slice(2);
      display = label.slice(0, 2) + " " + shortDate.replaceAll("-", "/");
    }
    return <button type="button" aria-label={label} data-filled={Boolean(value)} title={value || label}
      data-compact={date || label === "状态" || label === "优先级"}
      onClick={(event) => setPicker({ title: label, anchor: event.currentTarget })}>
      {icon}<span>{display || label}</span>
    </button>;
  }

  function picked(value: string) {
    switch (picker?.title) {
      case "状态": setFields({ ...fields, stage: feedbackStageSchema.parse(value) }); break;
      case "优先级": setFields({ ...fields, priority: value ? feedbackPrioritySchema.parse(value) : null }); break;
      case "负责人": setFields({ ...fields, assigneeUserId: value || null }); break;
      case "项目":
        if (value !== projectId) setFields({ ...fields, projectId: value || null, milestoneId: null });
        break;
      case "里程碑": setFields({ ...fields, milestoneId: value || null }); break;
      case "标签":
        setCauses((list) => list.includes(value) ? list.filter((item) => item !== value) : [...list, value]);
        return;
      case "开始时间": setStartDate(value || null); break;
      case "预期时间": setDueDate(value); break;
    }
    setPicker(undefined);
  }

  const handleShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat ||
        saving || picker || templates || !editor.doc || !(event.ctrlKey || event.metaKey) || event.altKey) return;
    // The rich text editor owns link editing and submits through onSubmitRequest.
    if (event.target instanceof HTMLElement && event.target.isContentEditable) return;
    if (event.key === "Enter") void submit();
    else if (event.key.toLowerCase() === "k" && !event.shiftKey && templateButton.current) {
      setTemplates(templateButton.current);
    } else return;
    event.preventDefault();
    event.stopPropagation();
  });

  useLayoutEffect(() => {
    if (!open) return;
    const dialog = titleInput.current?.closest<HTMLElement>('[role="dialog"]');
    if (!dialog) return;
    dialog.addEventListener("keydown", handleShortcut);
    return () => dialog.removeEventListener("keydown", handleShortcut);
  }, [open]);

  if (!open) return null;
  const saved = hasContent && <div className="issue-compose-saved" role="status">
    <Check size={13} />{saveFailed ? "本机存储不可用，请勿刷新页面" : missingFiles ? `已恢复草稿，${missingFiles} 个附件需重新选择`
      : editor.attachments.length ? "文字已保存，刷新后需重选附件" : "草稿已保存在本机"}
    <button type="button" disabled={saving} onClick={clear}><Trash2 size={13} />清空草稿</button>
  </div>;
  return (
    <Dialog open size="lg" title={input.parent ? `${input.parent.issueKey} · 新建子问题` : "新建问题"} subtitle="" bodyClassName="issue-compose" onClose={dismiss}
      footer={<><div className="issue-compose-actions">
        <button type="button" disabled={saving || !editor.doc} ref={templateButton} aria-label="模板" aria-expanded={Boolean(templates)}
          title="选择问题模板 (Ctrl / ⌘ K)" aria-keyshortcuts="Control+k Meta+k" onClick={event => setTemplates(templates ? undefined : event.currentTarget)}>
          <FileText size={16} />
        </button>
        <button type="button" disabled={saving || !editor.doc} aria-label="添加附件" title="添加附件"
          onClick={() => editor.actionsRef.current?.pickFiles()}><Paperclip size={16} /></button>
        <label><input type="checkbox" role="switch" checked={continuous} disabled={saving}
          onChange={(event) => setContinuous(event.target.checked)} />连续创建</label>
        <button type="button" disabled={saving || !editor.doc || Boolean(chatMessageId && !source)} onClick={() => void submit()}>
          {saving ? "创建中…" : "创建问题"}<kbd>{/Mac/.test(navigator.platform) ? "⌘" : "Ctrl"} ↵</kbd>
        </button>
      </div>
      {mobile && <div className="issue-compose-dock">
        {saved || <small>输入 / 插入内容，@ 提及成员</small>}
      </div>}</>}>
      <fieldset disabled={saving}>
        {chatMessageId && <aside className="issue-compose-source">
          <strong><MessageSquareText size={14} />目标问题将对团队可见</strong>
          {source ? <>
            <p>{source.source.authorName} · {source.draft.description || "附件消息"}</p>
            {source.draft.attachments.length > 0 && <p>附件 · {source.draft.attachments.map((item) => item.fileName).join("、")}</p>}
            <div>
              {source.draft.description && <label><input type="checkbox" checked={copyText} onChange={(event) => setCopyText(event.target.checked)} />复制原正文</label>}
              {source.draft.attachments.length > 0 && <label>
                <input type="checkbox" checked={copyFiles} onChange={(event) => setCopyFiles(event.target.checked)} />复制附件（{source.draft.attachments.length}）</label>}
              <label><input type="checkbox" checked={postBack} onChange={(event) => setPostBack(event.target.checked)} />
                创建后回发问题卡片至原{source.source.rootMessageId ? "话题" : "频道"}</label>
            </div>
          </> : !error && <p>正在获取聊天来源…</p>}
        </aside>}
        <input className="issue-compose-title" ref={titleInput} aria-label="问题标题" data-autofocus="true" placeholder="问题标题"
          value={title} onChange={(event) => {
            setTitle(event.target.value);
            if (error) setError("");
          }} />
        {editor.doc ? <RichTextEditor key={requestId} initialDocument={editor.doc} {...editor.props}
          editable={!saving} autoGrow={false} placeholder="添加描述，或粘贴截图…" onSubmitRequest={() => void submit()} />
          : <p role="alert">本机草稿无法安全编辑。{editor.error}</p>}
        <div className="issue-compose-properties">
          {property("状态", <IssueStageGlyph stage={stage} resolution={stage === "closed" ? "resolved" : null} size={14} />, linearStatusLabel({ stage, resolution: null }))}
          {property("优先级", <IssuePriorityGlyph priority={priority} size={14} />, priority ? feedbackPriorityLabel[priority] : "")}
          {property("负责人", assignee ? <UserAvatar name={assignee.name} frame={false} avatarUrl={assignee.avatarUrl}
            className="issue-compose-avatar" /> : <CircleUserRound size={14} />, assignee?.name)}
          {property("项目", project ? <ProjectMark id={project.id} size={12} /> : <Layers3 size={14} />, project?.name)}
          {(milestoneId || activeMilestones.length > 0) && property("里程碑", <Milestone size={14} />, milestoneLabel ?? "")}
          {property("标签", causes.length ? <LabelDot name={causes[0]} /> : <Tag size={14} />, causes.length > 1 ? `${causes[0]} +${causes.length - 1}` : causes[0])}
          {property("开始时间", <CalendarDays size={14} />, startDate ?? "")}
          {property("预期时间", <CalendarDays size={14} />, dueDate)}
        </div>
        {picker && <IssuePicker {...picker} onClose={() => setPicker(undefined)}>
          {picker.title === "开始时间" || picker.title === "预期时间" ? (
            <IssueDateChoices field={picker.title === "开始时间" ? "startDate" : "dueDate"} value={picker.title === "开始时间" ? startDate ?? "" : dueDate} onPick={picked} />
          ) : <IssueChoices searchable={picker.title !== "状态" && picker.title !== "优先级"} onPick={picked}
            options={picker.title === "状态" ? stages.map(({ stage: value, label, resolution }) => ({
              value, label, icon: <IssueStageGlyph stage={value} resolution={resolution} />, selected: value === stage,
            }))
              : picker.title === "项目" ? [{ label: "不归属项目", value: "", selected: !projectId },
                ...projects.map((item) => ({ value: item.id, label: item.name, icon: <ProjectMark id={item.id} size={12} />, selected: item.id === projectId }))]
              : picker.title === "里程碑" ? [{ label: "无里程碑", value: "", selected: !milestoneId },
                ...activeMilestones.map((item) => ({ value: item.id, label: item.name, icon: <Milestone size={14} />, selected: item.id === milestoneId }))]
              : picker.title === "负责人" ? [{ label: "未指派", value: "", selected: !assigneeId },
                ...assignees.map((item) => ({
                  value: item.id,
                  label: item.name,
                  icon: <UserAvatar avatarUrl={item.avatarUrl} name={item.name} frame={false} className="issue-avatar" />,
                  selected: item.id === assigneeId,
                }))]
              : picker.title === "标签" ? [...new Set([...labels, ...causes])].map((label) => ({ value: label, label, icon: <LabelDot name={label} />, selected: causes.includes(label) }))
              : [null, ...feedbackPriorityValues].map((value) => ({
                value: value ?? "",
                label: value ? `${feedbackPriorityLabel[value]} · ${priorityNames[value]}` : "无优先级",
                icon: <IssuePriorityGlyph priority={value} />,
                selected: value === priority,
              }))} />}
        </IssuePicker>}
        {error && <p role="alert">{error}</p>}
        {!mobile && saved}
      </fieldset>
      {templates && <IssueTemplateManager anchor={templates} hasContent={hasContent} onApply={applyTemplate}
        onClose={() => setTemplates(undefined)} />}
    </Dialog>
  );
}
