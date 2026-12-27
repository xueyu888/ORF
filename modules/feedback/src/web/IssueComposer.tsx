import {
  CalendarDays, Check, ChevronDown, ChevronRight, CircleUserRound, FileText, Layers3,
  MessageSquareText, Milestone, Paperclip, Tag, Trash2, X,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import {
  canCreateTeamFeedback,
  feedbackIssueListStateForQueryValue,
  feedbackPriorityLabel,
  feedbackPrioritySchema,
  feedbackPriorityValues,
  feedbackStageSchema,
  issueLocalDate,
  offsetIssueDate,
  parseFeedbackIssueListQuery,
  resolveIssueTerms,
  teamFeedbackCauseOptions,
  type FeedbackPriority,
  type FeedbackStage,
  type FeedbackTemplate,
} from "../contracts";
import { matchOrfAttachmentMarkdownTokens } from "@orf/rich-text/tokens";
import { IssueTemplateManager } from "./IssueTemplateManager";
import { FeedbackWebApiError } from "./api";
import { createComposedIssue, getChatDraft, onIssueComposerOpen, type IssueChatDraft, type IssueComposerInput } from "./compose";
import { useFeedbackAssigneeOptions } from "./hooks";
import { IssuePriorityGlyph, IssueStageGlyph, LabelDot } from "./IssueGlyphs";
import { IssueChoices, IssuePicker } from "./IssueProperties";
import {
  clearStoredFeedbackCreateDraft, feedbackCreateDraftStorageKey, newRequestId,
  readStoredFeedbackCreateDraft, writeStoredFeedbackCreateDraft,
} from "./model/createDraftStorage";
import { feedbackIssueListUrlStateFromSearchParams } from "./model/issueListViewState";
import { useFeedbackWebHost, type FeedbackWebSession } from "./runtime";
import { useIssueDraft } from "./useIssueDraft";

const labels = teamFeedbackCauseOptions();
const myIssuesPersonalViews = new Set(["assigned", "verification", "my_created", "my_subscribed"]);

const stageOrder: readonly FeedbackStage[] = ["triage", "open", "in_progress", "pending_verification", "closed"];

const stageOptionLabel: Record<FeedbackStage, string> = {
  triage: "待分诊",
  open: "待办",
  in_progress: "进行中",
  pending_verification: "待验证",
  closed: "已完成",
};

const priorityDetail: Record<FeedbackPriority, string> = {
  p0: "紧急",
  p1: "高",
  p2: "中",
  p3: "低",
};

function isAssignedMyIssuesView(pathname: string, search: string) {
  if (pathname !== "/my-issues") return false;
  const params = new URLSearchParams(search);
  const requested = feedbackIssueListStateForQueryValue(params.get("view") ?? params.get("state") ?? "");
  return !requested || requested === "assigned" || !myIssuesPersonalViews.has(requested);
}

function uniqueTermId(
  terms: ReturnType<typeof resolveIssueTerms>["terms"],
  field: "projectId" | "milestoneId",
) {
  const fieldTerms = terms.filter((term) => term.field === field);
  const included = fieldTerms.filter((term) => !term.negated);
  if (included.length !== 1 || included[0].matches.length !== 1) return undefined;
  const [id] = included[0].matches;
  if (id && !fieldTerms.some((term) => term.negated && term.matches.includes(id))) return id;
  return undefined;
}

function resolveComposerInput(
  rawInput: IssueComposerInput | undefined,
  context: {
    pathname: string;
    search: string;
    projects: FeedbackWebSession["projects"];
    userId: string;
  },
): IssueComposerInput {
  const input = rawInput ?? {};
  const { pathname, search, projects, userId } = context;
  const stage: FeedbackStage = input.stage ?? (pathname === "/triage" ? "triage" : "open");
  let assigneeUserId = input.assigneeUserId;
  let projectId = input.projectId;
  let milestoneId = input.milestoneId;

  if (!input.parent && !input.chatMessageId) {
    if (assigneeUserId === undefined && isAssignedMyIssuesView(pathname, search)) {
      assigneeUserId = userId;
    }

    const isListRoute = pathname === "/issues" || pathname === "/my-issues" || pathname === "/triage" || pathname.startsWith("/projects/");
    if (isListRoute && (projectId === undefined || milestoneId === undefined)) {
      const filters = feedbackIssueListUrlStateFromSearchParams(new URLSearchParams(search));
      const { terms } = resolveIssueTerms(filters, parseFeedbackIssueListQuery(filters.query), { projects, users: [] });
      const listProjectId = uniqueTermId(terms, "projectId");
      const listMilestoneId = uniqueTermId(terms, "milestoneId");

      if (projectId === undefined) {
        if (listProjectId) {
          projectId = listProjectId;
        } else if (listMilestoneId) {
          const ownerProject = projects.find((project) =>
            project.milestones?.some((item) => item.id === listMilestoneId && !item.archivedAt));
          if (ownerProject) projectId = ownerProject.id;
        }
      }

      if (milestoneId === undefined && listMilestoneId && projectId) {
        const ownerProject = projects.find((project) => project.id === projectId);
        if (ownerProject?.milestones?.some((item) => item.id === listMilestoneId && !item.archivedAt)) {
          milestoneId = listMilestoneId;
        }
      }
    }
  }

  return {
    ...input,
    stage,
    ...(assigneeUserId !== undefined ? { assigneeUserId } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
    ...(milestoneId !== undefined ? { milestoneId: projectId ? milestoneId : null } : {}),
  };
}

function dueDatePresets(now = new Date()) {
  const today = issueLocalDate(now);
  const weekday = new Date(`${today}T00:00:00Z`).getUTCDay();
  const fridayOffset = (5 - weekday + 7) % 7;
  const nextMondayOffset = (8 - weekday) % 7 || 7;
  return [
    { label: "今天", value: today },
    { label: "明天", value: offsetIssueDate(today, 1) },
    { label: "本周五", value: offsetIssueDate(today, fridayOffset) },
    { label: "下周一", value: offsetIssueDate(today, nextMondayOffset) },
    { label: "一周后", value: offsetIssueDate(today, 7) },
  ].map((item) => ({ ...item, hint: item.value.slice(5).replace("-", "/") }));
}

export function IssueComposer() {
  const session = useFeedbackWebHost().useSession();
  const { currentUser, notify, projects } = session;
  const { pathname, search } = useLocation();
  const [active, setActive] = useState<{ input: IssueComposerInput; userId: string; open: boolean } | null>(null);

  useLayoutEffect(() => onIssueComposerOpen((rawInput) => {
    if (!canCreateTeamFeedback(currentUser)) {
      notify("需要启用中的团队成员身份才能新建问题");
      return;
    }
    const input = resolveComposerInput(rawInput, { pathname, search, projects, userId: currentUser.id });
    setActive({ input, userId: currentUser.id, open: true });
  }), [currentUser, notify, pathname, projects, search]);
  useEffect(() => { setActive((old) => old?.userId === currentUser?.id ? old : null); }, [currentUser?.id]);

  if (!active || !currentUser || currentUser.id !== active.userId) return null;
  const storageKey = feedbackCreateDraftStorageKey(currentUser.id, active.input);
  return <ComposerForm key={storageKey} session={session} input={active.input} storageKey={storageKey} open={active.open}
    onClose={(preserve) => setActive(preserve ? { ...active, open: false } : null)}
    onContinue={(input) => setActive({ ...active, input })} />;
}

type Property = "状态" | "优先级" | "负责人" | "项目" | "里程碑" | "标签" | "截止日期";

function ComposerForm({ session, input, open, onClose, onContinue, storageKey }: {
  session: FeedbackWebSession;
  input: IssueComposerInput;
  open: boolean;
  onClose: (preserve: boolean) => void;
  onContinue: (input: IssueComposerInput) => void;
  storageKey: string;
}) {
  const { currentUser, notify, projects, projectsLoaded } = session;
  const { components: { Dialog, CommentDraftFields, UserAvatar, ProjectMark }, commentDraft } = useFeedbackWebHost();
  const templateButton = useRef<HTMLButtonElement>(null);
  const [templates, setTemplates] = useState<HTMLElement>();
  const user = currentUser!;
  const assignees = useFeedbackAssigneeOptions([], user);
  const titleInput = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const [restored] = useState(() => readStoredFeedbackCreateDraft(storageKey));
  const defaultStage: FeedbackStage = input.stage ?? "open";
  const [requestId, setRequestId] = useState(() => restored?.requestId || newRequestId());
  const [title, setTitle] = useState(restored?.title ?? "");
  const editor = useIssueDraft(restored?.body ?? "");
  const [stage, setStage] = useState<FeedbackStage>(() =>
    restored?.stage ?? (restored?.createIntent === "team" ? "triage" : restored?.createIntent ? "open" : defaultStage));
  const [priority, setPriority] = useState(restored ? restored.priority : input.priority ?? null);
  const [assigneeId, setAssigneeId] = useState(() =>
    restored
      ? restored.assigneeUserId || (restored.createIntent === "personal" && !restored.stage ? user.id : "")
      : input.assigneeUserId ?? "");
  const [projectId, setProjectId] = useState(restored?.projectId ?? input.projectId ?? "");
  const [milestoneId, setMilestoneId] = useState(() =>
    restored ? restored.milestoneId ?? "" : input.milestoneId ?? "");
  const [causes, setCauses] = useState<string[]>(restored?.causes ?? (restored?.cause ? [restored.cause] : []));
  const [dueDate, setDueDate] = useState(restored?.dueDate ?? "");
  const [droppedFiles, setDroppedFiles] = useState(restored?.droppedAttachmentCount ?? 0);
  const missingFiles = Math.max(0, droppedFiles - editor.attachments.length);
  const [saveFailed, setSaveFailed] = useState(false);
  const [source, setSource] = useState<IssueChatDraft>();
  const [copyText, setCopyText] = useState(false);
  const [copyFiles, setCopyFiles] = useState(false);
  const [postBack, setPostBack] = useState(false);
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
  const hasContent = Boolean(title || editor.body || droppedFiles);
  const { chatMessageId } = input;
  const datePresets = useMemo(() => (picker?.title === "截止日期" ? dueDatePresets() : []), [picker?.title]);

  useEffect(() => {
    if (projectsLoaded && milestoneId && !activeMilestones.some((item) => item.id === milestoneId)) {
      setMilestoneId("");
    }
  }, [projectsLoaded, milestoneId, activeMilestones]);

  useEffect(() => {
    if (input.openTemplates && open && templateButton.current) setTemplates(templateButton.current);
  }, [input, open]);

  function applyTemplate(template: FeedbackTemplate, mode: "replace" | "append") {
    let body: string;
    if (mode === "append") {
      body = [editor.body, template.descriptionTemplate].filter(Boolean).join("\n\n");
    } else {
      // Keep the editor's existing upload handles alive and carry over the corresponding Markdown tokens.
      const uploads = matchOrfAttachmentMarkdownTokens(editor.body)
        .filter(({ reference }) => reference.kind === "pending")
        .map(({ token }) => token);
      body = [template.descriptionTemplate, ...uploads].filter(Boolean).join("\n\n");
      setTitle(template.defaultTitlePrefix);
      if (template.defaultPriority) setPriority(template.defaultPriority);
      if (template.defaultProjectId) {
        if (template.defaultProjectId !== projectId) setMilestoneId("");
        setProjectId(template.defaultProjectId);
      }
      if (template.defaultLabels.length) setCauses(template.defaultLabels);
    }
    editor.setDraft(commentDraft.fromStoredBody(body, new Map()));
    setTemplates(undefined);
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
    if (!open) return;
    setSaveFailed(!writeStoredFeedbackCreateDraft(storageKey, {
      requestId,
      stage,
      assigneeUserId: assigneeId,
      body: editor.body,
      title,
      priority,
      dueDate,
      projectId,
      milestoneId: projectId ? milestoneId || null : null,
      causes,
      droppedAttachmentCount: missingFiles + editor.attachments.length,
    }));
  }, [open, storageKey, requestId, stage, assigneeId, editor.body, editor.attachments.length, title, priority, dueDate, projectId, milestoneId, causes, missingFiles]);

  function clear() {
    clearStoredFeedbackCreateDraft(storageKey, requestId);
    setRequestId(newRequestId());
    setTitle("");
    editor.reset();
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
    if (templates || request.current || (chatMessageId && !source)) return;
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
        projectId: input.parent && projectId === (input.projectId ?? "") ? undefined : projectId || null,
        milestoneId: projectId && milestone ? milestone.id : undefined,
        dueDate: dueDate || null,
        description: editor.body.trim(),
        assigneeUserId: assigneeId || null,
        causeCategories: causes,
        attachments: editor.attachments,
      }, controller.signal, source ? { source, copyText, copyFiles, postBack } : undefined);
      if (controller.signal.aborted) return;
      clearStoredFeedbackCreateDraft(storageKey, requestId);
      window.dispatchEvent(new Event("orf:issues-changed"));
      notify(result.postBackWarning ? `${result.issueKey} · ${result.postBackWarning}`
        : result.replayed ? `${result.issueKey} 已创建，未重复提交` : `已创建问题 ${result.issueKey}`);
      if (!continuous) onClose(false);
      else {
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
    return <button type="button" aria-label={label} data-filled={Boolean(value)} title={value || label}
      onClick={(event) => setPicker({ title: label, anchor: event.currentTarget })}>
      {icon}<span>{value || label}</span>
    </button>;
  }

  function picked(value: string) {
    switch (picker?.title) {
      case "状态": setStage(feedbackStageSchema.parse(value)); break;
      case "优先级": setPriority(value ? feedbackPrioritySchema.parse(value) : null); break;
      case "负责人": setAssigneeId(value); break;
      case "项目":
        if (value !== projectId) setMilestoneId("");
        setProjectId(value);
        break;
      case "里程碑": setMilestoneId(value); break;
      case "标签":
        setCauses((list) => list.includes(value) ? list.filter((item) => item !== value) : [...list, value]);
        return;
      case "截止日期": setDueDate(value); break;
    }
    setPicker(undefined);
  }

  if (!open) return null;
  return (
    <Dialog open size="lg" title={input.parent ? `${input.parent.issueKey} · 新建子问题` : "新建问题"} subtitle="" bodyClassName="issue-compose" onClose={dismiss}
      footer={<div className="issue-compose-actions">
        <label><input type="checkbox" role="switch" checked={continuous} disabled={saving}
          onChange={(event) => setContinuous(event.target.checked)} />连续创建</label>
        <button type="button" disabled={saving} onClick={dismiss}>取消</button>
        <button type="button" disabled={saving || Boolean(chatMessageId && !source)} onClick={() => void submit()}>
          {saving ? "创建中…" : "创建问题"}<kbd>{/Mac/.test(navigator.platform) ? "⌘" : "Ctrl"} ↵</kbd>
        </button>
      </div>}>
      <fieldset disabled={saving} onKeyDownCapture={(event) => {
        if (picker || templates || event.nativeEvent.isComposing || event.keyCode === 229 || event.repeat) return;
        if (event.key.toLowerCase() === "k" && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
          event.preventDefault();
          event.stopPropagation();
          if (templateButton.current) setTemplates(templateButton.current);
        }
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
          event.preventDefault();
          event.stopPropagation();
          void submit();
        }
      }}>
        <div className="issue-compose-options">
          <div className="issue-compose-context">
            {project && <>
              <ProjectMark id={project.id} size={12} />
              <span>{project.name}</span>
              <ChevronRight size={12} aria-hidden="true" />
            </>}
            {input.parent ? <>
              <span className="issue-compose-key">{input.parent.issueKey}</span>
              <ChevronRight size={12} aria-hidden="true" />
              <strong>新建子问题</strong>
            </> : <strong>新建问题</strong>}
          </div>
          <button type="button" ref={templateButton} className="issue-compose-template" aria-label="模板" aria-expanded={Boolean(templates)}
            title="选择问题模板 (Ctrl / ⌘ K)" aria-keyshortcuts="Control+k Meta+k" onClick={() => setTemplates(templates ? undefined : templateButton.current ?? undefined)}>
            <FileText size={14} />模板<ChevronDown size={13} />
          </button>
        </div>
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
        <CommentDraftFields autoGrow draft={editor.draft} currentUserId={user.id} idleHint="" mentionableUsers={[]}
          onDraftChange={editor.setDraft} onUploadAttachment={editor.upload} placeholder="添加描述（选填），支持 Markdown 或直接粘贴截图…"
          showSubmitButton={false} submitOnEnter={false} />
        {editor.attachments.length > 0 && <div className="issue-compose-files">
          {editor.attachments.map(({ id, file, previewUrl }) => <button key={id} type="button"
            aria-label={`移除附件 ${file.name}`} title={`移除附件 ${file.name}`} onClick={() => editor.removeAttachment(id)}>
            {file.type.startsWith("image/") ? <img alt="" src={previewUrl} /> : <Paperclip size={14} />}
            <span>{file.name}</span><X size={14} />
          </button>)}
        </div>}
        <div className="issue-compose-properties">
          {property("状态", <IssueStageGlyph stage={stage} resolution={stage === "closed" ? "resolved" : null} size={14} />, stageOptionLabel[stage])}
          {property("优先级", <IssuePriorityGlyph priority={priority} size={14} />, priority ? feedbackPriorityLabel[priority] : "")}
          {property("负责人", assignee ? <UserAvatar name={assignee.name} frame={false} avatarUrl={assignee.avatarUrl}
            className="issue-compose-avatar" /> : <CircleUserRound size={14} />, assignee?.name)}
          {property("项目", project ? <ProjectMark id={project.id} size={12} /> : <Layers3 size={14} />, project?.name)}
          {project && activeMilestones.length > 0 && property("里程碑", <Milestone size={14} />, milestone?.name)}
          {property("标签", causes.length ? <LabelDot name={causes[0]} /> : <Tag size={14} />, causes.length > 1 ? `${causes[0]} +${causes.length - 1}` : causes[0])}
          {property("截止日期", <CalendarDays size={14} />, dueDate)}
        </div>
        {picker && <IssuePicker {...picker} onClose={() => setPicker(undefined)}>
          {picker.title === "截止日期" ? (
            <div className="issue-compose-date">
              <div className="issue-compose-date-presets" role="group" aria-label="快捷截止日期"
                onKeyDown={(event) => {
                  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                  event.preventDefault();
                  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button"));
                  const index = buttons.findIndex((el) => el === event.target);
                  const offset = event.key === "ArrowDown" ? 1 : -1;
                  buttons[index < 0 ? 0 : (index + offset + buttons.length) % buttons.length]?.focus();
                }}>
                {datePresets.map((preset, index) => (
                  <button key={preset.label} type="button" aria-pressed={dueDate === preset.value}
                    data-autofocus={index === 0 || undefined} onClick={() => picked(preset.value)}>
                    <span>{preset.label}</span>
                    <kbd>{preset.hint}</kbd>
                  </button>
                ))}
              </div>
              <div className="issue-compose-date-custom">
                <input type="date" aria-label="截止日期" value={dueDate} onChange={(event) => picked(event.target.value)} />
                <button type="button" onClick={() => picked("")}>清除日期</button>
              </div>
            </div>
          ) : <IssueChoices searchable={picker.title !== "状态" && picker.title !== "优先级"} onPick={picked}
            options={picker.title === "状态" ? stageOrder.map((value) => ({
              value,
              label: stageOptionLabel[value],
              icon: <IssueStageGlyph stage={value} resolution={value === "closed" ? "resolved" : null} />,
              selected: value === stage,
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
                label: value ? `${feedbackPriorityLabel[value]} · ${priorityDetail[value]}` : "无优先级",
                icon: <IssuePriorityGlyph priority={value} />,
                selected: value === priority,
              }))} />}
        </IssuePicker>}
        {error && <p role="alert">{error}</p>}
        {hasContent && <div className="issue-compose-saved" role="status">
          <Check size={13} />{saveFailed ? "本机存储不可用，请勿刷新页面" : missingFiles ? `已恢复草稿，${missingFiles} 个附件需重新选择`
            : editor.attachments.length ? "文字已保存，刷新后需重选附件" : "草稿已保存在本机"}
          <button type="button" onClick={clear}><Trash2 size={13} />清空草稿</button>
        </div>}
      </fieldset>
      {templates && <IssueTemplateManager anchor={templates} hasContent={hasContent} onApply={applyTemplate}
        onClose={() => setTemplates(undefined)} />}
    </Dialog>
  );
}
