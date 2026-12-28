import {
  ArrowLeft, ArrowUpRight, Ban, Bell, BellOff, Calendar, Check, ChevronLeft, ChevronRight, CircleUserRound, Copy,
  Ellipsis, GitBranch, Layers, Link2, Milestone, SlidersHorizontal, Tag, UserPlus, X,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import {
  feedbackImpactLabel,
  feedbackIssueAssignee,
  feedbackIssueAuthor,
  feedbackIssueHref,
  issueDueWindow,
  type FeedbackIssueReadModelData,
  type FeedbackSubscriptionMode,
  type FeedbackWebIssue,
} from "../contracts";
import {
  feedbackMutationFailureMessage,
  FeedbackWebApiError,
  getFeedbackSubscription,
  markFeedbackViewed,
  submitFeedbackFollowUp,
  updateFeedbackMetadata,
  updateFeedbackSubscription,
} from "./api";
import { useFeedbackIssueDetailReadModel } from "./hooks";
import { canAddChild, IssueChildren, newChild } from "./IssueChildren";
import { IssueDiscussion } from "./IssueDiscussion";
import { IssueExternalLinks } from "./IssueExternalLinks";
import { IssueGitLabSyncHeader } from "./IssueGitLabSyncPanel";
import { IssuePriorityGlyph, IssueSkeleton, IssueStageGlyph, LabelDot } from "./IssueGlyphs";
import {
  canEditIssueField,
  IssueCloseDialog,
  issueCloseWarning,
  issueFieldLabels,
  issueFields,
  IssuePicker,
  IssuePropertyMenu,
  type IssueCloseWarning,
  type IssueField,
} from "./IssueProperties";
import { copyIssue, copyIssueBranch } from "./IssueQuickMenu";
import { IssueDescription, IssueLinks, useIssueRelations } from "./IssueReport";
import { linearStatusLabel } from "./model/linearStatus";
import { bulkActionPatch } from "./model/issueEdits";
import { dateFields, feedbackIssueThreads, issueDateValue } from "./model/issue";
import { registerIssueCommandContext, type IssueCommandActionId } from "./model/issueCommandContext";
import { prefetchIssueDetail } from "./model/issueDetailCache";
import { feedbackIssueParticipants } from "./model/issueMetadata";
import { enqueueIssueWrite, isIssueContentDraftCompatible, runSerializedIssueWrite, useIssueWriteRevision, useOptimisticIssue } from "./model/issueWriteQueue";
import { clearReturnListPositions } from "./model/workbench";
import { useFeedbackWebHost } from "./runtime";
import { isTriageAction, issueShortcut, shortcutField, triageCommands, triageShortcut, type TriageAction } from "./shortcuts";

type PanelProps = {
  idOrKey?: string;
  onClose?: () => void;
  onOpenFullPage?: () => void;
  navKeys?: readonly string[];
  focusCommentId?: string | null;
  breadcrumbContext?: { readonly label: string; readonly to: string };
};

type DetailLocationState = {
  issueReturn?: string;
  issueReturnLabel?: string;
  issueListKeys?: readonly string[];
} | null;

export function IssueDetailPanel({ idOrKey, ...props }: PanelProps) {
  const { idOrKey: key, feedbackId } = useParams();
  const { currentUser } = useFeedbackWebHost().useSession();
  const target = idOrKey ?? key ?? feedbackId ?? "";
  return (
    <IssueDetail
      key={currentUser?.id ?? "anon"}
      target={target}
      {...props}
    />
  );
}

function IssueDetail({
  target,
  onClose,
  ...props
}: Omit<PanelProps, "idOrKey"> & { target: string }) {
  const { currentUser, feedbackDetailChanges, notify } = useFeedbackWebHost().useSession();
  const { data, error, reload } = useFeedbackIssueDetailReadModel(target, currentUser?.id, feedbackDetailChanges);
  const issue = data.feedback[0];
  const location = useLocation();
  const navigate = useNavigate();
  const locationState = (location.state as DetailLocationState) ?? null;

  useEffect(() => {
    const userId = currentUser?.id;
    if (onClose || !userId) return;
    return () => {
      queueMicrotask(() => {
        const current = window.location.pathname;
        if (!current.startsWith("/issues/") && !current.startsWith("/feedback/")) {
          clearReturnListPositions(userId);
        }
      });
    };
  }, [onClose, currentUser?.id]);

  const back = useCallback(() => {
    if (onClose) onClose();
    else if (locationState?.issueReturn) navigate(-1);
    else navigate("/issues");
  }, [locationState?.issueReturn, navigate, onClose]);

  useEffect(() => {
    const onChanged = () => {
      void reload();
    };
    window.addEventListener("orf:issues-changed", onChanged);
    return () => window.removeEventListener("orf:issues-changed", onChanged);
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
  }, [issue?.id, issue?.lastActivitySequence, issue?.lastSeenSequence, notify, onClose]);

  useEffect(() => {
    if (location.pathname.startsWith("/feedback/") && issue && !onClose) {
      navigate(`/issues/${issue.issueKey}${location.search}${location.hash}`, { replace: true, state: location.state });
    }
  }, [issue, location, navigate, onClose]);

  return (
    <div className="issue-detail" data-preview={Boolean(onClose)}>
      {!issue ? (
        <div className="issue-blank-detail">
          {error ? (
            <>
              <span role="alert">问题不可见，或加载失败</span>
              <button className="issue-control" onClick={() => void reload()}>重试</button>
            </>
          ) : (
            <IssueSkeleton />
          )}
          <button className="issue-control" onClick={back}>返回</button>
        </div>
      ) : (
        <IssueCanvas
          key={issue.id}
          data={data}
          issue={issue}
          back={back}
          preview={Boolean(onClose)}
          {...props}
        />
      )}
    </div>
  );
}

type IssueCanvasProps = Omit<PanelProps, "idOrKey" | "onClose"> & {
  data: FeedbackIssueReadModelData;
  issue: FeedbackWebIssue;
  back: () => void;
  preview: boolean;
};
type DetailOverlay =
  | { type: "property"; field: IssueField; anchor: HTMLElement; mode?: "duplicate" | "triageAssign" }
  | { type: "inspector"; field?: IssueField }
  | { type: "more"; anchor: HTMLElement }
  | { type: "decline"; warning: IssueCloseWarning };

const triageButtonIcons: Record<TriageAction, typeof Check> = {
  triageAccept: Check,
  triageAcceptAndAssign: UserPlus,
  triageDecline: X,
  triageDuplicate: Ban,
};
const triageButtons = triageCommands.map((command) => ({
  id: command.action,
  label: command.shortLabel,
  hint: command.hint,
  key: command.key,
  Icon: triageButtonIcons[command.action],
}));

function IssueCanvas({ data, issue, back, preview, navKeys, focusCommentId, breadcrumbContext, onOpenFullPage }: IssueCanvasProps) {
  const host = useFeedbackWebHost();
  const { Sheet, UserAvatar, ProjectMark } = host.components;
  const { currentUser, notify } = host.useSession();
  const titleSave = useRef<Promise<number | null> | null>(null);
  useEffect(() => {
    const pending = titleSave.current;
    void pending?.then((version) => {
      if (pending === titleSave.current && (version == null || version <= issue.version)) titleSave.current = null;
    });
  }, [issue.version]);

  const location = useLocation();
  const navigate = useNavigate();
  const locationState = (location.state as DetailLocationState) ?? null;
  const listKeys = navKeys ?? locationState?.issueListKeys;
  const currentIndex = listKeys?.length
    ? listKeys.findIndex((item) => item.toUpperCase() === issue.issueKey.toUpperCase())
    : -1;
  const prevKey = currentIndex > 0 ? listKeys![currentIndex - 1] : null;
  const nextKey = currentIndex >= 0 && listKeys && currentIndex < listKeys.length - 1
    ? listKeys[currentIndex + 1]
    : null;
  const canStep = !preview && currentIndex >= 0 && Boolean(prevKey || nextKey);

  const stepTo = useCallback((targetKey: string | null) => {
    if (!targetKey) return;
    navigate(`/issues/${encodeURIComponent(targetKey)}`, { replace: true, state: location.state });
  }, [location.state, navigate]);

  useEffect(() => {
    if (preview || !currentUser?.id || currentIndex < 0 || !listKeys) return;
    if (prevKey) void prefetchIssueDetail(currentUser.id, prevKey);
    if (nextKey) void prefetchIssueDetail(currentUser.id, nextKey);
  }, [currentIndex, currentUser?.id, listKeys, nextKey, prevKey, preview]);

  const [overlay, setOverlay] = useState<DetailOverlay>();
  const showInspector = overlay?.type === "inspector";
  const mobileField = showInspector ? overlay.field : undefined;
  const closeOverlay = () => setOverlay(undefined);
  const canvasRef = useRef<HTMLDivElement>(null);
  const inspector = useRef<HTMLDivElement>(null);
  const popupTrigger = useRef<HTMLButtonElement>(null);
  const assignTrigger = useRef<HTMLButtonElement>(null);
  const duplicateTrigger = useRef<HTMLButtonElement>(null);
  const relations = useIssueRelations(issue);
  const value = useOptimisticIssue(currentUser?.id, issue);
  const project = data.projects.find((item) => item.id === value.projectId);
  const source = breadcrumbContext ?? (locationState?.issueReturn && locationState.issueReturnLabel
    ? { label: locationState.issueReturnLabel, to: locationState.issueReturn }
    : undefined);
  const breadcrumb = project
    ? { label: project.name, to: `/projects/${encodeURIComponent(project.id)}` }
    : source ?? { label: "全部问题", to: "/issues" };
  const copyModifier = /Mac|iPhone|iPad|iPod/.test(navigator.platform) ? "⌘⇧" : "Ctrl+Shift+";
  const canTriage = value.stage === "triage" && value.capabilities.canView;
  const assignee = feedbackIssueAssignee(value, data.users);
  const author = feedbackIssueAuthor(issue, data.users);
  const participants = feedbackIssueParticipants({ feedback: issue, users: data.users, threads: data.comments });
  const stageLabel = linearStatusLabel(value);
  const stageGlyph = <IssueStageGlyph stage={value.stage} resolution={value.resolution} />;

  const scrolledFocusKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const focused = focusCommentId?.trim();
    if (!focused) {
      scrolledFocusKeyRef.current = null;
      return;
    }
    const focusKey = `${issue.id}:${focused}`;
    const threads = feedbackIssueThreads(data.comments, issue.id);
    const messages = threads.flatMap((thread) => thread.messages.map((message) => ({ message, thread })));
    const matched =
      messages.find((entry) => entry.message.id === focused) ??
      messages.find((entry) => entry.thread.id === focused && !entry.message.parentMessageId) ??
      messages.find((entry) => entry.thread.id === focused);
    const targetMessageId = matched?.message.id ?? focused;

    let highlighted: HTMLElement | null = null;
    const frameId = window.requestAnimationFrame(() => {
      const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(targetMessageId)
        : targetMessageId.replace(/["\\]/g, "\\$&");
      const element = canvasRef.current?.querySelector<HTMLElement>(`[data-comment-message-id="${escaped}"]`);
      if (!element) return;
      highlighted = element;
      element.setAttribute("data-focused-comment", "true");
      if (scrolledFocusKeyRef.current !== focusKey) {
        scrolledFocusKeyRef.current = focusKey;
        element.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    });

    return () => {
      window.cancelAnimationFrame(frameId);
      highlighted?.removeAttribute("data-focused-comment");
    };
  }, [data.comments, focusCommentId, issue.id]);

  const openFieldEditor = useCallback((field: IssueField) => {
    if (!canEditIssueField(value, field)) return false;
    const row = inspector.current?.querySelector<HTMLElement>(`[data-property="${field}"]`);
    const trigger = popupTrigger.current;
    const anchor = row?.offsetWidth ? row : trigger?.offsetWidth ? trigger
      : canvasRef.current?.querySelector<HTMLButtonElement>(".issue-inline-state");
    if (!anchor) return false;
    setOverlay({ type: "property", field, anchor });
    return true;
  }, [value]);

  const assignToMe = useCallback(() => {
    if (!currentUser?.authLinked || !canEditIssueField(value, "assignee")) return;
    if (value.assigneeUserId === currentUser.id) {
      notify("已是你负责");
      return;
    }
    const targetIssue = value;
    const userId = currentUser.id;
    void enqueueIssueWrite({
      userId,
      issue: targetIssue,
      patch: (item) => ({ ...item, assigneeUserId: userId }),
      execute: (expectedVersion) => submitFeedbackFollowUp(targetIssue.id, {
        expectedVersion,
        assigneeUserId: userId,
      }),
    })
      .then((receipt) => {
        notify(receipt.changed ? "已指派给我" : "已是你负责");
        window.dispatchEvent(new Event("orf:issues-changed"));
      })
      .catch((reason) => {
        notify(feedbackMutationFailureMessage(reason, "指派失败，请重试"));
        window.dispatchEvent(new Event("orf:issues-changed"));
      });
  }, [currentUser?.authLinked, currentUser?.id, notify, value]);

  const decide = useCallback((stage: "open" | "closed") => {
    if (!canTriage) return;
    const accepting = stage === "open";
    const resolution = accepting ? null : "not_needed";
    const message = accepting ? "已采纳进入待办" : "已拒绝，标记为无需解决";
    const userId = currentUser?.id;
    const targetIssue = value;
    void enqueueIssueWrite({
      userId,
      issue: targetIssue,
      patch: bulkActionPatch({ type: "setStatus", stage, resolution }, userId),
      execute: (expectedVersion) => submitFeedbackFollowUp(targetIssue.id, {
        expectedVersion,
        transition: { type: "set_status", stage, resolution },
      }),
    })
      .then((receipt) => {
        notify(receipt.changed ? message : "无需修改");
        window.dispatchEvent(new Event("orf:issues-changed"));
      })
      .catch((reason) => {
        notify(feedbackMutationFailureMessage(reason, "更新失败，请重试"));
        window.dispatchEvent(new Event("orf:issues-changed"));
      });
  }, [canTriage, currentUser?.id, notify, value]);

  const runTriage = useCallback((action: TriageAction) => {
    if (!canTriage) return;
    if (action === "triageAcceptAndAssign") {
      const anchor = assignTrigger.current;
      if (anchor) setOverlay({ type: "property", field: "assignee", anchor, mode: "triageAssign" });
    } else if (action === "triageDuplicate") {
      const anchor = duplicateTrigger.current;
      if (anchor) setOverlay({ type: "property", field: "stage", anchor, mode: "duplicate" });
    } else {
      const stage = action === "triageDecline" ? "closed" : "open";
      const warning = issueCloseWarning([value], stage);
      if (warning) return setOverlay({ type: "decline", warning });
      decide(stage);
    }
  }, [canTriage, decide, value]);

  useLayoutEffect(() => {
    if (preview) return;
    const availableActions: IssueCommandActionId[] = canTriage ? triageButtons.map(button => button.id) : [];
    if (currentUser?.authLinked && currentUser.id !== value.assigneeUserId && canEditIssueField(value, "assignee")) {
      availableActions.push("assignToMe");
    }
    for (const field of issueFields) {
      if (canEditIssueField(value, field)) {
        availableActions.push(field);
      }
    }
    availableActions.push("copyBranch", "copyKey", "copyLink");
    if (canAddChild(value)) {
      availableActions.push("addSubIssue");
    }

    return registerIssueCommandContext({
      id: `issue-detail:${value.id}`,
      label: `当前问题 · ${value.issueKey}`,
      availableActions,
      execute(action) {
        if (isTriageAction(action)) return runTriage(action);
        switch (action) {
          case "assignToMe":
            assignToMe();
            return;
          case "copyBranch":
            void copyIssueBranch(value, notify);
            return;
          case "copyKey":
            void copyIssue(value, false, notify);
            return;
          case "copyLink":
            void copyIssue(value, true, notify);
            return;
          case "addSubIssue":
            if (canAddChild(value)) newChild(value);
            return;
          default:
            openFieldEditor(action);
        }
      },
    });
  }, [assignToMe, canTriage, currentUser?.authLinked, currentUser?.id, notify, openFieldEditor, preview, runTriage, value]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const key = issueShortcut(event);
      if (!key) return;
      if (canStep && (key === "j" || key === "k")) {
        const destination = key === "j" ? nextKey : prevKey;
        if (!destination) return;
        event.preventDefault();
        stepTo(destination);
        return;
      }
      if (preview && document.querySelector(".issue-workbench")) return;
      const action = !preview && canTriage && triageShortcut(key);
      if (action) {
        event.preventDefault();
        runTriage(action);
        return;
      }
      if (key === "i") {
        if (!currentUser?.authLinked || !canEditIssueField(value, "assignee")) return;
        event.preventDefault();
        assignToMe();
        return;
      }
      if (key === "mod+shift+.") {
        event.preventDefault();
        void copyIssueBranch(value, notify);
        return;
      }
      if (key === "mod+shift+c") {
        event.preventDefault();
        void copyIssue(value, false, notify);
        return;
      }
      const field = shortcutField(key);
      if (!field) return;
      if (openFieldEditor(field)) {
        event.preventDefault();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [assignToMe, canStep, canTriage, currentUser?.authLinked, nextKey, notify, openFieldEditor, prevKey, preview, runTriage, stepTo, value]);

  const due = issueDueWindow(new Date());
  const urgency = !value.dueDate || value.stage === "closed" ? undefined
    : value.dueDate < due.today ? "overdue" : value.dueDate <= due.through ? "soon" : undefined;
  const row = (field: IssueField, icon: ReactNode, content: string, empty = false) => (
    <button
      type="button"
      className="issue-property"
      key={field}
      data-property={field}
      data-empty={empty || undefined}
      data-due={field === "dueDate" ? urgency : undefined}
      disabled={!canEditIssueField(value, field)}
      onClick={(e) => {
        setOverlay(showInspector ? { type: "inspector", field } : { type: "property", field, anchor: e.currentTarget });
      }}
    >
      <span>{issueFieldLabels[field]}</span>{icon}<span title={content}>{content}</span>
    </button>
  );

  const properties = (
    <div className="issue-properties" ref={inspector}>
      {row("stage", stageGlyph, stageLabel)}
      {row("priority", <IssuePriorityGlyph priority={value.priority} />, value.priority?.toUpperCase() ?? "无优先级", !value.priority)}
      {row(
        "assignee",
        assignee.id
          ? <UserAvatar className="issue-avatar" name={assignee.name} avatarUrl={assignee.avatarUrl} frame={false} />
          : <CircleUserRound size={16} />,
        assignee.name,
        !assignee.id,
      )}
      {dateFields.map(field => {
        const date = issueDateValue(value, field);
        return row(field, date && <Calendar size={15} />, date || (field === "closedAt" ? "未完成" : "未设置"), !date);
      })}
      {row("project", project ? <ProjectMark id={project.id} size={12} /> : <Layers size={15} />, project?.name ?? "无项目", !project)}
      {project && row("milestone", <Milestone size={15} />, project.milestones?.find((m) => m.id === value.milestoneId)?.name ?? "无里程碑", !value.milestoneId)}
      {row("labels", value.causeCategories.length ? <LabelDot name={value.causeCategories[0]} /> : <Tag size={15} />, value.causeCategories.join(" · ") || "无标签", !value.causeCategories.length)}
      <IssueNotifications issue={issue} />
      <div className="issue-property-meta">
        <span>创建人</span>
        <div><UserAvatar className="issue-avatar" frame={false} name={author.name} avatarUrl={author.avatarUrl} />{author.name}</div>
        <span>创建于</span><time dateTime={issue.createdAt}>{new Date(issue.createdAt).toLocaleDateString("zh-CN")}</time>
        {participants.length > 1 && (
          <>
            <span>参与者</span>
            <div>
              {participants.map((user) => (
                <UserAvatar key={user.id ?? user.name} className="issue-avatar" name={user.name} avatarUrl={user.avatarUrl} frame={false} />
              ))}
            </div>
          </>
        )}
        {issue.impact && <><span>历史影响</span><span>{feedbackImpactLabel[issue.impact]}</span></>}
      </div>
    </div>
  );

  function openInspector() {
    setOverlay({ type: "inspector" });
    if (mobileField) {
      window.requestAnimationFrame(() => {
        inspector.current?.querySelector<HTMLElement>(`[data-property="${mobileField}"]`)?.focus({ preventScroll: true });
      });
    }
  }

  const parentHref = issue.parent && feedbackIssueHref(issue.parent.issueKey);
  const parentLink = issue.parent && parentHref && breadcrumb.to !== parentHref && (
    <Link className="issue-parent" title={issue.parent.title}
      state={{ issueReturn: feedbackIssueHref(issue.issueKey), issueReturnLabel: issue.issueKey }}
      to={parentHref}>
      <span>父问题 </span>{issue.parent.issueKey}
    </Link>
  );
  const copyActions = [
    { label: "复制链接", Icon: Link2, run: () => copyIssue(value, true, notify) },
    { label: "复制 Git 分支名", hint: copyModifier + ".", Icon: GitBranch, run: () => copyIssueBranch(value, notify) },
  ];
  const fullPageProps = {
    className: "issue-control issue-full-link",
    "aria-label": "完整页面打开",
    title: "完整页面打开",
    children: <><span>完整页面打开</span><ArrowUpRight size={15} /></>,
  };

  return (
    <>
      <div className="issue-detail-top">
        <header className="issue-detail-head">
          <button type="button" className="issue-control issue-detail-back" onClick={back} title={preview ? "收起详情" : "返回列表 (Esc)"} aria-label="返回">
            <ArrowLeft size={16} />
          </button>
          <Link className="issue-breadcrumb" to={breadcrumb.to} title={breadcrumb.label}>
            {project && <ProjectMark id={project.id} size={12} />}<span>{breadcrumb.label}</span>
          </Link>
          <ChevronRight size={13} />
          {parentLink && <>{parentLink}<ChevronRight size={13} /></>}
          <button type="button" className="issue-control issue-number" onClick={() => void copyIssue(value, false, notify)} title={`复制问题编号 (${copyModifier}C)`}>
            {issue.issueKey}<Copy size={12} />
          </button>
          {canStep && listKeys && (
            <div className="issue-nav-group" role="group" aria-label="切换上下条问题">
              <button
                type="button"
                className="issue-control"
                disabled={!prevKey}
                title="上一条 (K)"
                aria-label="上一条"
                onClick={() => stepTo(prevKey)}
              >
                <ChevronLeft size={15} />
              </button>
              <span className="issue-nav-pos" aria-hidden="true">{currentIndex + 1}/{listKeys.length}</span>
              <button
                type="button"
                className="issue-control"
                disabled={!nextKey}
                title="下一条 (J)"
                aria-label="下一条"
                onClick={() => stepTo(nextKey)}
              >
                <ChevronRight size={15} />
              </button>
            </div>
          )}
          {copyActions.map(({ label, hint, Icon, run }) => (
            <button key={label} type="button" className="issue-control issue-copy-action"
              aria-label={label} title={hint ? `${label} (${hint})` : label} onClick={() => void run()}>
              <Icon size={15} />
            </button>
          ))}
          {preview && (onOpenFullPage ? (
            <button type="button" {...fullPageProps} onClick={onOpenFullPage} />
          ) : (
            <Link {...fullPageProps}
              state={{
                issueReturn: location.pathname + location.search,
                issueReturnLabel: source?.label,
                ...(listKeys?.length ? { issueListKeys: [...listKeys] } : {}),
              }}
              to={focusCommentId
                ? `${feedbackIssueHref(issue.issueKey)}?comment=${encodeURIComponent(focusCommentId)}`
                : feedbackIssueHref(issue.issueKey)}
            />
          ))}
          <button
            type="button"
            className="issue-control issue-show-properties"
            ref={popupTrigger}
            aria-label="问题属性"
            onClick={openInspector}
          >
            <SlidersHorizontal size={16} /><span>属性</span>
          </button>
          <button type="button" className="issue-control issue-head-more" aria-label="更多问题操作"
            aria-expanded={overlay?.type === "more"} onClick={(e) => setOverlay({ type: "more", anchor: e.currentTarget })}>
            <Ellipsis size={16} />
          </button>
        </header>
        {canTriage && (
          <div className="issue-triage-bar" role="group" aria-label="分诊快捷操作">
            {triageButtons.map(({ id, label, hint, key, Icon }) => (
              <button key={id} type="button" data-action={id}
                ref={id === "triageAcceptAndAssign" ? assignTrigger : id === "triageDuplicate" ? duplicateTrigger : undefined}
                title={key ? `${hint} (${key})` : hint}
                aria-keyshortcuts={!preview && key ? key : undefined}
                onClick={() => runTriage(id)}>
                <span className={id === "triageAccept" ? "issue-control issue-primary" : "issue-control"}>
                  <Icon size={14} aria-hidden />{label}
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="issue-detail-layout" ref={canvasRef}>
        <div className="issue-detail-scroll">
          <section className="issue-canvas">
            <IssueTitle issue={issue} titleSave={titleSave} />
            <button className="issue-inline-state issue-control" onClick={openInspector}>
              {stageGlyph}{stageLabel}
              <IssuePriorityGlyph priority={value.priority} /><span>{assignee.name}</span><ChevronRight size={13} />
            </button>
            <IssueGitLabSyncHeader issue={issue} users={data.users} />
            <IssueDescription teamId={data.teamId} titleSave={titleSave} issue={issue} users={data.users} />
            <IssueChildren issue={value} users={data.users} />
            <IssueExternalLinks
              links={issue.externalLinks}
              feedbackId={issue.id}
              canUnlink={issue.capabilities.canEditReport}
            />
            <IssueLinks issue={issue} relations={relations} />
            <IssueDiscussion feedback={issue} feedbackData={data} />
          </section>
        </div>
        <div className="issue-inspector">{!showInspector && properties}</div>
      </div>
      {overlay?.type === "more" && (
        <IssuePicker title="更多问题操作" anchor={overlay.anchor} onClose={closeOverlay}>
          {parentLink}
          {copyActions.map(({ label, hint, Icon, run }) => (
            <button type="button" key={label} onClick={() => { closeOverlay(); void run(); }}>
              <Icon size={15} /><span>{label}</span>{hint && <kbd>{hint}</kbd>}
            </button>
          ))}
        </IssuePicker>
      )}
      {canTriage && overlay?.type === "decline" && (
        <IssueCloseDialog warning={overlay.warning} title={`拒绝 ${value.issueKey}？`}
          subtitle={`${value.title} · 以「无需解决」关闭`} confirmLabel="确认拒绝"
          onClose={closeOverlay}
          onConfirm={() => { closeOverlay(); decide("closed"); }} />
      )}
      {showInspector && !mobileField && (
        <Sheet open side="bottom" title="问题属性" ariaLabel="问题属性" closeLabel="关闭问题属性"
          initialFocus="panel" headerActions={stageGlyph} onClose={closeOverlay}>
          {properties}
        </Sheet>
      )}
      {mobileField && (
        <IssuePropertyMenu key={mobileField} field={mobileField} projects={data.projects} issues={[value]}
          backToProperties={openInspector} onClose={saved => saved === false ? openInspector() : closeOverlay()} />
      )}
      {overlay?.type === "property" && (
        <IssuePropertyMenu
          projects={data.projects}
          key={overlay.mode ?? overlay.field}
          field={overlay.field}
          anchor={overlay.anchor}
          duplicate={overlay.mode === "duplicate"}
          triageAssign={overlay.mode === "triageAssign"}
          issues={[value]}
          onClose={closeOverlay}
        />
      )}
    </>
  );
}

function IssueTitle({ issue, titleSave }: { issue: FeedbackWebIssue; titleSave: RefObject<Promise<number | null> | null> }) {
  const { currentUser, notify } = useFeedbackWebHost().useSession();
  useIssueWriteRevision();
  const [draft, setDraft] = useState<{ value: string; version: number; conflicted?: boolean }>();
  const [saving, setSaving] = useState(false);
  const cancelled = useRef(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const draftCompatible = draft
    ? isIssueContentDraftCompatible(currentUser?.id, issue.id, draft.version, issue.version)
    : true;
  const hasConflict = Boolean(draft && (draft.conflicted || !draftCompatible));

  async function save(overrideVersion?: number) {
    if (saving || !issue.capabilities.canEditReport) return;
    if (cancelled.current || !draft) {
      cancelled.current = false;
      setDraft(undefined);
      return;
    }
    const nextTitle = draft.value.trim();
    if (!nextTitle || nextTitle === issue.title) {
      setDraft(undefined);
      return;
    }
    if (overrideVersion === undefined && hasConflict) {
      return;
    }
    const expectedVersion = overrideVersion ?? draft.version;
    setSaving(true);
    try {
      const request = runSerializedIssueWrite({
        userId: currentUser?.id,
        issueId: issue.id,
        issueKey: issue.issueKey,
        baseVersion: expectedVersion,
        kind: "content",
        patch: (item) => ({ ...item, title: nextTitle }),
        execute: (version) => updateFeedbackMetadata(issue.id, { title: nextTitle, expectedVersion: version }),
      });
      titleSave.current = request.then((receipt) => receipt.version, () => null);
      await request;
      setDraft(undefined);
      window.dispatchEvent(new Event("orf:issues-changed"));
    } catch (error) {
      notify(feedbackMutationFailureMessage(error, "标题保存失败，已保留输入"));
      if (error instanceof FeedbackWebApiError && error.status === 409) {
        setDraft((current) => (current ? { ...current, conflicted: true } : current));
        window.dispatchEvent(new Event("orf:issues-changed"));
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <textarea
        ref={inputRef}
        rows={1}
        aria-label="问题标题"
        className="issue-title"
        value={draft?.value ?? issue.title}
        readOnly={!issue.capabilities.canEditReport || saving}
        onFocus={() => { cancelled.current = false; }}
        onChange={(event) => setDraft((current) => ({
          value: event.target.value.replace(/\n/g, " "),
          version: current?.version ?? issue.version,
          conflicted: current?.conflicted,
        }))}
        onBlur={() => void save()}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === "Escape") cancelled.current = true;
          if (e.key === "Enter" || e.key === "Escape") {
            e.preventDefault();
            e.currentTarget.blur();
          }
        }}
      />
      {draft && !issue.capabilities.canEditReport ? (
        <div className="issue-conflict" role="alert">已无标题编辑权限，输入已保留，可复制后退出。</div>
      ) : draft && hasConflict && (
        <div className="issue-conflict" role="alert">
          {!draftCompatible ? (
            <>
              最新标题为「{issue.title}」，你的输入已保留。
              <button type="button" className="issue-control" disabled={saving} onClick={() => setDraft(undefined)}>使用最新标题</button>
              <button
                type="button"
                className="issue-control"
                disabled={saving || !draft.value.trim()}
                onClick={() => void save(issue.version)}
              >以我的标题覆盖保存</button>
              <button
                type="button"
                className="issue-control"
                disabled={saving}
                onClick={() => {
                  setDraft({ value: draft.value, version: issue.version });
                  inputRef.current?.focus();
                }}
              >基于最新继续编辑</button>
            </>
          ) : (
            <>
              问题已被其他人更新，正在获取最新标题，你的输入已保留。
              <button type="button" className="issue-control" disabled={saving} onClick={() => setDraft(undefined)}>使用当前标题</button>
              <button
                type="button"
                className="issue-control"
                disabled={saving}
                onClick={() => window.dispatchEvent(new Event("orf:issues-changed"))}
              >刷新最新标题</button>
            </>
          )}
        </div>
      )}
    </>
  );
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
  return (
    <div className="issue-notifications">
      <span>通知</span>
      {error ? <span>读取失败</span> : (
        <>
          <button
            type="button"
            className="issue-control"
            disabled={!mode || busy}
            aria-pressed={mode === "subscribed"}
            onClick={() => toggle("subscribed")}
          ><Bell size={14} />{mode === "subscribed" ? "已关注" : "关注"}</button>
          <button
            type="button"
            className="issue-control"
            disabled={!mode || busy}
            aria-pressed={mode === "muted"}
            onClick={() => toggle("muted")}
          ><BellOff size={14} />{mode === "muted" ? "已静音" : "静音"}</button>
        </>
      )}
    </div>
  );
}
