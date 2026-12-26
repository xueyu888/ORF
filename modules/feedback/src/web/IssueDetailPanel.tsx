import {
  ArrowLeft, ArrowUpRight, Ban, Bell, BellOff, Calendar, Check, ChevronRight, CircleUserRound, Copy,
  Layers, Milestone, Link2, Play, SlidersHorizontal, Tag, Undo2, X,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import {
  feedbackImpactLabel, feedbackLifecycleLabel, feedbackResolutionLabel,
  type FeedbackIssueReadModelData, type FeedbackSubscriptionMode, type FeedbackWebIssue,
} from "../contracts";
import {
  feedbackMutationFailureMessage, FeedbackWebApiError, getFeedbackSubscription, markFeedbackViewed,
  updateFeedbackMetadata, updateFeedbackSubscription,
} from "./api";
import { useFeedbackIssueDetailReadModel } from "./hooks";
import { IssueDiscussion } from "./IssueDiscussion";
import { IssueChildren } from "./IssueChildren";
import { copyIssue } from "./IssueQuickMenu";
import { IssuePriorityGlyph, IssueStageGlyph, IssueSkeleton, LabelDot } from "./IssueGlyphs";
import { IssueExternalLinks } from "./IssueExternalLinks";
import { IssueGitLabNotesSection, IssueGitLabSyncHeader } from "./IssueGitLabSyncPanel";
import { IssueDescription, IssueLinks, useIssueRelations } from "./IssueReport";
import { canEditIssueField, IssuePropertyMenu, type IssueField } from "./IssueProperties";
import { feedbackIssueAssignee, feedbackIssueAuthor, feedbackIssueParticipants } from "./model/issueMetadata";
import { issueActions, type IssueAction } from "./model/issueActions";
import { feedbackTransitionNote } from "./model/timeline";
import { useFeedbackWebHost } from "./runtime";
import { issueShortcut, shortcutField } from "./shortcuts";

type PanelProps = { idOrKey?: string; onClose?: () => void };

export function IssueDetailPanel({ idOrKey, onClose }: PanelProps) {
  const { idOrKey: key, feedbackId } = useParams();
  const { currentUser } = useFeedbackWebHost().useSession();
  const target = idOrKey ?? key ?? feedbackId ?? "";
  return <IssueDetail key={`${currentUser?.id}:${target}`} target={target} onClose={onClose} />;
}

function IssueDetail({ target, onClose }: Pick<PanelProps, "onClose"> & { target: string }) {
  const { currentUser, feedbackInvalidationKey, notify } = useFeedbackWebHost().useSession();
  const { data, error, reload } = useFeedbackIssueDetailReadModel(target, Boolean(currentUser), feedbackInvalidationKey);
  const issue = data.feedback[0];
  const location = useLocation();
  const navigate = useNavigate();
  const back = () => {
    if (onClose) onClose();
    else if (location.state?.issueReturn) navigate(-1);
    else navigate("/issues");
  };

  useEffect(() => {
    window.addEventListener("orf:issues-changed", reload);
    return () => window.removeEventListener("orf:issues-changed", reload);
  }, [reload]);

  useEffect(() => {
    if (onClose) return;
    const onKey = (event: KeyboardEvent) => {
      if (issueShortcut(event) !== "escape") return;
      event.preventDefault();
      back();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, back]);

  // A preview is not a read receipt. In the inbox only the explicit read commands advance the cursor.
  useEffect(() => {
    if (onClose || !issue || issue.lastActivitySequence <= issue.lastSeenSequence) return;
    const timer = window.setTimeout(() => {
      if (document.visibilityState !== "visible") return;
      void markFeedbackViewed(issue.id, issue.lastActivitySequence)
        .then(() => window.dispatchEvent(new Event("orf:inbox-changed")))
        .catch(() => notify("未能同步阅读进度"));
    }, 300);
    return () => window.clearTimeout(timer);
  }, [issue?.id, issue?.lastActivitySequence, issue?.lastSeenSequence, onClose]);

  useEffect(() => {
    if (location.pathname.startsWith("/feedback/") && issue && !onClose) {
      navigate(`/issues/${issue.issueKey}${location.search}${location.hash}`, { replace: true, state: location.state });
    }
  }, [issue, location, navigate, onClose]);

  return <div className="issue-detail" data-preview={Boolean(onClose)}>
    {!issue ? <div className="issue-blank-detail">
      {error ? <><span role="alert">问题不可见，或加载失败</span><button className="issue-control" onClick={reload}>重试</button></> :
        <IssueSkeleton />}
      <button className="issue-control" onClick={back}>返回</button>
    </div> : <IssueCanvas data={data} issue={issue} back={back} preview={Boolean(onClose)} />}
  </div>;
}

type IssueCanvasProps = { data: FeedbackIssueReadModelData; issue: FeedbackWebIssue; back: () => void; preview: boolean };
type EditTarget = { field: IssueField; anchor: HTMLElement; action?: IssueAction };

function IssueCanvas({ data, issue, back, preview }: IssueCanvasProps) {
  const host = useFeedbackWebHost();
  const { Sheet, UserAvatar, ProjectMark } = host.components;
  const { currentUser, notify } = host.useSession();
  const titleSave = useRef<Promise<number | null> | null>(null);
  useEffect(() => {
    const pending = titleSave.current;
    void pending?.then(version => {
      if (pending === titleSave.current && (version == null || version <= issue.version)) titleSave.current = null;
    });
  }, [issue.version]);
  const location = useLocation();
  const [edit, setEdit] = useState<EditTarget>();
  const [showInspector, setShowInspector] = useState(false);
  const [optimistic, setOptimistic] = useState<FeedbackWebIssue>();
  const inspector = useRef<HTMLDivElement>(null);
  const popupTrigger = useRef<HTMLButtonElement>(null);
  const relations = useIssueRelations(issue);
  const value = optimistic?.version === issue.version ? optimistic : issue;
  const project = data.projects.find((item) => item.id === value.projectId);
  const assignee = feedbackIssueAssignee(value, data.users);
  const author = feedbackIssueAuthor(issue, data.users);
  const participants = feedbackIssueParticipants({ feedback: issue, users: data.users, threads: data.comments });
  const actions = issueActions(issue);
  const pending = issue.stage === "pending_verification";
  const bannerActions = pending || issue.stage === "triage" ? actions :
    actions.filter((action) => action.id === "complete_self");
  const primary = actions.find((action) => !bannerActions.includes(action) && action.id !== "withdraw");
  const stageLabel = feedbackLifecycleLabel(value);
  const stageGlyph = <IssueStageGlyph stage={value.stage} resolution={value.resolution} />;
  const stageButton = (action: IssueAction, main = false) => {
    const Icon = actionIcon(action.id);
    return <button type="button" key={action.id} className={main ? "issue-control issue-primary" : "issue-control"}
      onClick={(event) => setEdit({ field: "stage", action, anchor: event.currentTarget })}>
      <Icon size={14} />{action.label}
    </button>;
  };

  useEffect(() => setOptimistic(undefined), [issue]);
  useEffect(() => {
    if (preview) return;
    const onKey = (event: KeyboardEvent) => {
      const key = issueShortcut(event);
      if (!key) return;
      const field = shortcutField(key);
      if (!field) return;
      const row = inspector.current?.querySelector<HTMLElement>(`[data-property="${field}"]`);
      const anchor = row?.offsetWidth ? row : popupTrigger.current;
      if (!anchor) return;
      event.preventDefault();
      setEdit({ field, anchor });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [preview]);

  const row = (field: IssueField, name: string, icon: ReactNode, content: string) => (
    <button type="button" className="issue-property" data-property={field} disabled={!canEditIssueField(issue, field)}
      onClick={(e) => setEdit({ field, anchor: e.currentTarget })}>
      <span>{name}</span>{icon}<span title={content}>{content}</span>
    </button>
  );
  const properties = <div className="issue-properties">
    {primary && <div className="issue-main-action">
      {stageButton(primary, true)}
      {actions.length > 1 && <button type="button" className="issue-control" aria-label="更多状态动作" title="更多状态动作 (S)"
        onClick={(e) => setEdit({ field: "stage", anchor: e.currentTarget })}><SlidersHorizontal size={15} /></button>}
    </div>}
    {row("stage", "状态", stageGlyph, stageLabel)}
    {row("priority", "优先级", <IssuePriorityGlyph priority={value.priority} />, value.priority?.toUpperCase() ?? "无优先级")}
    {row("assignee", "负责人", assignee.id ? <UserAvatar className="issue-avatar" name={assignee.name} avatarUrl={assignee.avatarUrl} frame={false} /> :
      <CircleUserRound size={16} />, assignee.name)}
    {row("dueDate", "截止日期", <Calendar size={15} />, value.dueDate ?? "未设置")}
    {row("project", "项目", project ? <ProjectMark id={project.id} size={12} /> : <Layers size={15} />, project?.name ?? "无项目")}
    {project && row("milestone", "里程碑", <Milestone size={15} />, project.milestones?.find(m => m.id === value.milestoneId)?.name ?? "无里程碑")}
    {row("labels", "标签", value.causeCategories.length ? <LabelDot name={value.causeCategories[0]} /> : <Tag size={15} />, value.causeCategories.join(" · ") || "无标签")}
    <IssueNotifications issue={issue} />
    <div className="issue-property-meta">
      <span>创建人</span>
      <div><UserAvatar className="issue-avatar" frame={false} name={author.name} avatarUrl={author.avatarUrl} />{author.name}</div>
      <span>创建于</span><time dateTime={issue.createdAt}>{new Date(issue.createdAt).toLocaleDateString("zh-CN")}</time>
      {participants.length > 1 && <><span>参与者</span><div>{participants.map((user) =>
        <UserAvatar key={user.id ?? user.name} className="issue-avatar" name={user.name} avatarUrl={user.avatarUrl} frame={false} />)}</div></>}
      {issue.impact && <><span>历史影响</span><span>{feedbackImpactLabel[issue.impact]}</span></>}
    </div>
  </div>;
  const latestSubmission = pending && [...issue.activity].reverse()
    .find((activity) => activity.activityType === "feedback.lifecycle.changed" && activity.payload.nextStage === "pending_verification");
  const note = latestSubmission && feedbackTransitionNote(latestSubmission);

  return <>
    <header className="issue-detail-head">
      <button type="button" className="issue-control" onClick={back} title={preview ? "收起详情" : "返回列表 (Esc)"} aria-label="返回">
        <ArrowLeft size={16} />
      </button>
      <Link className="issue-breadcrumb" to={project ? `/projects/${encodeURIComponent(project.id)}` : "/issues"}>
        {project && <ProjectMark id={project.id} size={12} />}<span>{project?.name ?? "全部问题"}</span>
      </Link>
      <ChevronRight size={13} />
      {issue.parent && <><Link className="issue-parent" title={issue.parent.title} state={{ issueReturn: location.pathname }}
        to={`/issues/${issue.parent.issueKey}`}>{issue.parent.issueKey}</Link><ChevronRight size={13} /></>}
      <button type="button" className="issue-control issue-number" onClick={() => void copyIssue(issue, false, notify)} title="复制问题编号">{issue.issueKey}<Copy size={12} /></button>
      <button className="issue-control" aria-label="复制链接" title="复制链接" onClick={() => void copyIssue(issue, true, notify)}><Link2 size={15} /></button>
      {preview && <Link className="issue-control issue-full-link" aria-label="完整页面打开" title="完整页面打开"
        state={{ issueReturn: location.pathname + location.search }} to={`/issues/${issue.issueKey}`}><span>完整页面打开</span><ArrowUpRight size={15} /></Link>}
      <button type="button" className="issue-control issue-show-properties" ref={popupTrigger} aria-label="问题属性"
        onClick={() => setShowInspector(true)}><SlidersHorizontal size={16} /><span>属性</span></button>
    </header>
    <div className="issue-detail-layout">
      <div className="issue-detail-scroll">
        <section className="issue-canvas">
          {(bannerActions.length > 0 || pending || issue.stage === "triage") && <div className="issue-decision">
            {pending && <div>
              <strong>{stageGlyph}{assignee.name} 提交了验证{issue.resolution && ` · 建议结论：${feedbackResolutionLabel[issue.resolution]}`}</strong>
              {note && <p>{note}</p>}
              {currentUser?.id === issue.assigneeUserId && <span>等待提报人或管理员独立验收，当前负责人已冻结。</span>}
              {issue.capabilities.verificationRole === "admin_takeover" && <span>管理员接管验收时需填写原因。</span>}
            </div>}
            {issue.stage === "triage" && !bannerActions.length && <strong>{stageGlyph}等待管理员分诊</strong>}
            {bannerActions.map((action, index) => stageButton(action, index === 0 && !["withdraw", "reject_verification"].includes(action.id)))}
          </div>}
          <IssueTitle issue={issue} titleSave={titleSave} />
          <IssueGitLabSyncHeader issue={issue} users={data.users} />
          <button className="issue-inline-state issue-control" onClick={() => setShowInspector(true)}>{stageGlyph}{stageLabel}
            <IssuePriorityGlyph priority={value.priority} />{assignee.name}<ChevronRight size={13} /></button>
          <IssueDescription teamId={data.teamId} titleSave={titleSave} issue={issue} users={data.users} />
          <IssueChildren issue={issue} />
          <IssueExternalLinks links={issue.externalLinks} />
          <IssueLinks issue={issue} relations={relations} />
          <IssueGitLabNotesSection issue={issue} />
          <IssueDiscussion feedback={issue} feedbackData={data} relations={relations.items} />
        </section>
      </div>
      <div ref={inspector} className="issue-inspector">{!showInspector && properties}</div>
    </div>
    {showInspector && <Sheet open side="bottom" title="问题属性" ariaLabel="问题属性" closeLabel="关闭问题属性"
      initialFocus="panel" headerActions={stageGlyph} onClose={() => setShowInspector(false)}>{properties}</Sheet>}
    {edit && <IssuePropertyMenu projects={data.projects} key={edit.field} {...edit} issues={[issue]} onOptimistic={([item]) => setOptimistic(item)} onClose={(saved) => {
      setEdit(undefined);
      if (saved) setShowInspector(false);
    }} />}
  </>;
}

function actionIcon(id: IssueAction["id"]) {
  if (id === "accept_and_start" || id === "start") return Play;
  if (id === "duplicate") return Ban;
  if (id === "reject_triage") return X;
  if (id === "withdraw" || id === "reject_verification" || id === "reopen") return Undo2;
  return Check;
}

function IssueTitle({ issue, titleSave }: { issue: FeedbackWebIssue; titleSave: RefObject<Promise<number | null> | null> }) {
  const { notify } = useFeedbackWebHost().useSession();
  const [draft, setDraft] = useState<{ value: string; version: number }>();
  const [saving, setSaving] = useState(false);
  const cancelled = useRef(false);
  async function save() {
    if (cancelled.current || !draft || saving || !draft.value.trim() || draft.value.trim() === issue.title) {
      setDraft(undefined);
      return;
    }
    setSaving(true);
    try {
      const request = updateFeedbackMetadata(issue.id, { title: draft.value.trim(), expectedVersion: draft.version });
      titleSave.current = request.then(receipt => receipt.version, () => null);
      await request;
      setDraft(undefined);
      window.dispatchEvent(new Event("orf:issues-changed"));
    } catch (error) {
      notify(feedbackMutationFailureMessage(error, "标题保存失败，已保留输入"));
      if (error instanceof FeedbackWebApiError && error.status === 409) window.dispatchEvent(new Event("orf:issues-changed"));
    } finally {
      setSaving(false);
    }
  }
  return <>
    {draft && draft.version !== issue.version && <div className="issue-conflict">
      最新标题为「{issue.title}」，你的输入已保留。
      <button className="issue-control" onClick={() => setDraft(undefined)}>使用最新标题</button>
      <button className="issue-control" onClick={() => setDraft({ ...draft, version: issue.version })}>继续编辑</button>
    </div>}
    <textarea rows={1} aria-label="问题标题" className="issue-title" value={draft?.value ?? issue.title}
      readOnly={!issue.capabilities.canEditReport || saving} onFocus={() => { cancelled.current = false; }}
      onChange={(event) => setDraft({ value: event.target.value.replace(/\n/g, " "), version: draft?.version ?? issue.version })}
      onBlur={save} onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "Escape") cancelled.current = true;
        if (e.key === "Enter" || e.key === "Escape") {
          e.preventDefault();
          e.currentTarget.blur();
        }
      }} />
  </>;
}

function IssueNotifications({ issue }: { issue: FeedbackWebIssue }) {
  const { notify } = useFeedbackWebHost().useSession();
  const [mode, setMode] = useState<FeedbackSubscriptionMode>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => {
    let active = true;
    getFeedbackSubscription(issue.id).then(({ subscription }) => {
      if (active) {
        setMode(subscription.mode);
        setError(false);
      }
    }).catch(() => { if (active) setError(true); });
    return () => { active = false; };
  }, [issue]);
  async function toggle(next: "muted" | "subscribed") {
    if (busy || !mode) return;
    setBusy(true);
    try {
      const { subscription } = await updateFeedbackSubscription(issue.id, next === mode ? "none" : next);
      setMode(subscription.mode);
      window.dispatchEvent(new Event("orf:issues-changed"));
    } catch {
      notify("无法更新通知偏好，请重试");
    } finally {
      setBusy(false);
    }
  }
  return <div className="issue-notifications">
    <span>通知</span>
    {error ? <span>读取失败</span> : <>
      <button type="button" className="issue-control" disabled={!mode || busy} aria-pressed={mode === "subscribed"}
        onClick={() => toggle("subscribed")}><Bell size={14} />{mode === "subscribed" ? "已关注" : "关注"}</button>
      <button type="button" className="issue-control" disabled={!mode || busy} aria-pressed={mode === "muted"}
        onClick={() => toggle("muted")}><BellOff size={14} />{mode === "muted" ? "已静音" : "静音"}</button>
    </>}
  </div>;
}
