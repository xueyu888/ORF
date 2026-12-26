import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Search } from "lucide-react";
import {
  isPersonalHandoff, type FeedbackBulkResult, type FeedbackEditReceipt, feedbackPrioritySchema,
  feedbackCommandResolutionValues, feedbackPriorityValues, feedbackResolutionLabel, teamFeedbackCauseOptions,
  type FeedbackCommandResolution, type FeedbackFollowUpTransition, type FeedbackWebIssue, type FeedbackWebProject,
} from "../contracts";
import {
  addFeedbackRelation, feedbackMutationFailureMessage, getFeedbackIssueDetailReadModel, submitFeedbackFollowUp,
  bulkEditIssues, updateFeedbackMetadata,
} from "./api";
import { useFeedbackWebHost } from "./runtime";
import { useFeedbackAssigneeOptions, useFeedbackReferenceOptions } from "./hooks";
import { bulkSummary, metadataPatch, milestonesToClear, undoInput, undoMetadata, type IssueEdit } from "./model/issueEdits";
import { IssuePriorityGlyph, IssueStageGlyph, LabelDot } from "./IssueGlyphs";
import { claimOnly, issueActions, type IssueAction } from "./model/issueActions";
import { emptyFeedbackFollowUpDraft, feedbackFollowUpTransition, requiresFeedbackTakeover } from "./model/followUp";

const fieldLabels = {
  stage: "状态", priority: "优先级", assignee: "负责人", dueDate: "截止日期", project: "项目", milestone: "里程碑", labels: "标签",
};
export type IssueField = keyof typeof fieldLabels;
export const priorityNames = { p0: "紧急", p1: "高", p2: "中", p3: "低" };

export function useIssueMobile() {
  const query = "(max-width: 960px)";
  const [mobile, setMobile] = useState(() => typeof window !== "undefined" && window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const sync = () => setMobile(media.matches);
    media.addEventListener("change", sync);
    sync();
    return () => media.removeEventListener("change", sync);
  }, []);
  return mobile;
}

export function IssuePicker({ title, anchor, point, align, onClose, children }: {
  point?: { x: number; y: number };
  align?: "start" | "end";
  title: string; anchor: HTMLElement; onClose: () => void; children: ReactNode;
}) {
  const { Popover, Sheet } = useFeedbackWebHost().components;
  const mobile = useIssueMobile();
  const content = <div className="issue-picker" onClick={(event) => event.stopPropagation()} aria-label={title}>
    {!mobile && <strong>{title}</strong>}
    {children}
  </div>;
  return mobile ? (
    <Sheet open side="bottom" title={title} ariaLabel={title} closeLabel="关闭" headerActions={null} initialFocus="panel" onClose={onClose}>
      {content}
    </Sheet>
  ) : (
    <Popover open role="menu" className="issue-picker-popover" align={align ?? (point ? "start" : "end")} point={point} maxHeight={500} minWidth={200} anchorRef={{ current: anchor }} onClose={onClose}>
      {content}
    </Popover>
  );
}

export type Choice = { value: string; label: string; icon?: ReactNode; selected?: boolean; hint?: string };

export function IssueChoices({ options, searchable, onPick, freeSearch }: {
  freeSearch?: (text: string) => void;
  options: readonly Choice[]; searchable?: boolean; onPick: (value: string) => void;
}) {
  const [query, setQuery] = useState("");
  const choices = options.filter((item) => item.label.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  return <div className="issue-choices" onKeyDown={(event) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button"));
    if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
      event.preventDefault();
      buttons[0]?.click();
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const index = buttons.findIndex((el) => el === event.target);
    const offset = event.key === "ArrowDown" ? 1 : -1;
    buttons[index < 0 ? (offset > 0 ? 0 : buttons.length - 1) : (index + offset + buttons.length) % buttons.length]?.focus();
  }}>
    {searchable && <label><Search size={14} />
      <input autoFocus data-autofocus="true" aria-label={freeSearch ? "搜索维度或问题" : "搜索选项"} placeholder={freeSearch ? "搜索筛选条件、问题或输入 DSL…" : "搜索…"} value={query} onChange={(e) => setQuery(e.target.value)} />
    </label>}
    {choices.map(({ value, label, icon, selected, hint }, i) => <button type="button" key={value}
      aria-label={label} aria-pressed={selected} data-autofocus={!searchable && i === 0} onClick={() => onPick(value)}>
      {icon}<span>{label}</span>{hint && <kbd>{hint}</kbd>}{selected && <Check size={14} />}
    </button>)}
    {freeSearch && query.trim() && <button type="button" onClick={() => freeSearch(query.trim())}><Search size={14} /><span>搜索「{query.trim()}」</span></button>}
    {!choices.length && !freeSearch && <small>没有匹配项</small>}
  </div>;
}

type MenuProps = {
  issues: FeedbackWebIssue[];
  field: IssueField;
  anchor: HTMLElement;
  onClose: (saved?: boolean) => void;
  onOptimistic?: (issues: FeedbackWebIssue[]) => void;
  point?: { x: number; y: number };
  bulk?: boolean;
  onBulkSaved?: (failed: string[]) => void;
  action?: IssueAction;
  labels?: readonly string[];
  projects?: readonly FeedbackWebProject[];
};

export function canEditIssueField(issue: FeedbackWebIssue, field: IssueField) {
  if (field === "milestone") return !!issue.projectId && issue.capabilities.canEditReport;
  if (field === "assignee") return issue.capabilities.canChangeAssignee;
  if (field === "stage") return issueActions(issue).length > 0;
  if (field === "priority") return issue.capabilities.canSetPriority;
  return issue.capabilities.canEditReport;
}

export function IssuePropertyMenu({ issues, field, anchor, action, labels, projects: directory, onClose, onOptimistic, bulk, point, onBulkSaved }: MenuProps) {
  const host = useFeedbackWebHost();
  const { currentUser, notify, projects } = host.useSession();
  const [issue] = issues;
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const [error, setError] = useState("");
  const multiple = Boolean(bulk);
  const editableCount = issues.filter(item => canEditIssueField(item, field)).length;
  const [handoff, setHandoff] = useState<{ id: string; count: number }>();
  const [move, setMove] = useState<{ projectId: string | null; count: number }>();
  if (!issue) return null;
  const milestones = (directory ?? projects).find(project => project.id === issue.projectId)?.milestones ?? [];

  async function apply(
    operation: (item: FeedbackWebIssue) => Promise<void | FeedbackEditReceipt | FeedbackBulkResult>,
    optimistic?: (item: FeedbackWebIssue) => FeedbackWebIssue,
    message = fieldLabels[field] + "已更新",
    edit?: IssueEdit,
  ) {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setError("");
    if (optimistic) onOptimistic?.([optimistic(issue)]);
    try {
      const result = await operation(issue);
      if (result && "results" in result) {
        onBulkSaved?.(result.failed.map(item => item.id));
        notify(bulkSummary(result));
      } else {
        const reverse = result && edit && undoInput(issue, edit, result);
        notify(result && !result.changed ? "无需修改" : message, reverse ? {
          label: "撤销",
          run: async () => {
            const outcome = await undoMetadata(issue.id, reverse);
            window.dispatchEvent(new Event("orf:issues-changed"));
            notify(outcome);
          },
        } : undefined);
      }
      onClose(true);
    } catch (reason) {
      if (optimistic) onOptimistic?.([]);
      setError(feedbackMutationFailureMessage(reason, "更新失败，请重试"));
    } finally {
      busy.current = false;
      setPending(false);
      window.dispatchEvent(new Event("orf:issues-changed"));
    }
  }

  function change(edit: IssueEdit) {
    if (edit.type === "setProject" && !edit.clearMismatchedMilestone) {
      const count = milestonesToClear(issues, edit.projectId);
      if (count) return setMove({ projectId: edit.projectId, count });
    }
    if (multiple) {
      const items = issues.map(({ id, version }) => ({ id, expectedVersion: version }));
      return void apply(() => bulkEditIssues({ items, action: edit }));
    }
    const expectedVersion = issue.version;
    if (edit.type === "setAssignee") {
      const { assigneeUserId } = edit;
      return void apply(item => submitFeedbackFollowUp(item.id, { expectedVersion, assigneeUserId }),
        item => ({ ...item, assigneeUserId }), assigneeUserId === currentUser?.id ? "已接手" : "负责人已更新");
    }
    const patch = metadataPatch(issue, edit);
    if (patch.causeCategories?.length === 0) return setError("每个问题至少保留一个标签");
    void apply(item => updateFeedbackMetadata(item.id, { expectedVersion, ...patch }),
      item => edit.type === "setProject"
        ? { ...item, projectId: edit.projectId, milestoneId: edit.clearMismatchedMilestone ? null : item.milestoneId }
        : { ...item, ...patch }, undefined, edit);
  }

  function assign(id: string) {
    const count = multiple && currentUser?.role === "member" && id ? issues.filter(item =>
      item.capabilities.canChangeAssignee && item.assigneeUserId !== id && (item.assigneeUserId || id === currentUser.id) &&
      isPersonalHandoff(item.teamAdopted, item.createdBy, currentUser.id, id)).length : 0;
    if (count) return setHandoff({ id, count });
    change({ type: "setAssignee", assigneeUserId: id || null });
  }

  const { ProjectMark } = host.components;
  const title = fieldLabels[field] + (multiple ? ` · ${editableCount}/${issues.length} 项可编辑` : "");
  const blocked = field === "assignee" && issue.stage === "pending_verification" ? "待验证期间负责人已冻结" : "当前没有可用操作";
  const labelsAvailable = [...new Set([...teamFeedbackCauseOptions(), ...(labels ?? []), ...issues.flatMap(item => item.causeCategories)])];
  const labelChoices = labelsAvailable.flatMap(label => {
    const present = issues.filter(item => item.causeCategories.includes(label)).length;
    const icon = <LabelDot name={label} />;
    if (!multiple) return [{ value: label, label, icon, selected: Boolean(present) }];
    return [
      ...(present < issues.length ? [{ value: "+" + label, label: "添加 · " + label, icon }] : []),
      ...(present ? [{ value: "-" + label, label: "移除 · " + label, icon }] : []),
    ];
  });
  return <IssuePicker title={title} anchor={anchor} point={point} onClose={() => !pending && onClose()}>
    {!multiple && !editableCount ? <small>{blocked}</small> :
      <fieldset disabled={pending}>
        {field === "stage" && <IssueTransitions issue={issue} action={action} apply={apply} />}
        {field === "priority" && <IssueChoices options={[...feedbackPriorityValues, null].map((priority) => ({
          value: priority ?? "", selected: !multiple && issue.priority === priority,
          label: priority ? `${priority.toUpperCase()} · ${priorityNames[priority]}` : "无优先级",
          icon: <IssuePriorityGlyph priority={priority} />,
        }))} onPick={(value) => change({ type: "setPriority", priority: value ? feedbackPrioritySchema.parse(value) : null })} />}
        {field === "project" && (move ? <>
          <small>切换项目将同时清空原项目里程碑{multiple ? `，涉及 ${move.count} 个问题。同项目的问题保留原里程碑。` : "。"}</small>
          <button type="button" className="issue-primary"
            onClick={() => change({ type: "setProject", projectId: move.projectId, clearMismatchedMilestone: true })}>确认切换</button>
          <button type="button" onClick={() => setMove(undefined)}>取消</button>
        </> : <IssueChoices searchable options={[
          { value: "", label: "无项目", selected: !multiple && !issue.projectId },
          ...projects.map(({ id, name }) => ({ value: id, label: name, icon: <ProjectMark id={id} size={12} />, selected: !multiple && issue.projectId === id })),
        ]} onPick={(value) => change({ type: "setProject", projectId: value || null })} />)}
        {field === "milestone" && !multiple && <IssueChoices searchable options={[
          { value: "", label: "无里程碑", selected: !issue.milestoneId },
          ...milestones.filter(item => !item.archivedAt).map(({ id, name }) => ({
            value: id, label: name, selected: issue.milestoneId === id,
          })),
        ]} onPick={value => {
          const milestoneId = value || null;
          void apply(item => updateFeedbackMetadata(item.id, { expectedVersion: item.version, milestoneId }),
            item => ({ ...item, milestoneId }));
        }} />}
        {field === "assignee" && (handoff ? <>
          <small>将指派 {issues.length} 个问题，其中 {handoff.count} 个个人问题将进入待分诊</small>
          <button type="button" className="issue-primary" onClick={() => change({ type: "setAssignee", assigneeUserId: handoff.id })}>确认指派</button>
          <button type="button" onClick={() => setHandoff(undefined)}>返回</button>
        </> : <AssigneeChoices issues={issues} onPick={assign} bulk={multiple} />)}
        {field === "dueDate" && <>
          <input aria-label="截止日期" type="date" defaultValue={multiple ? "" : issue.dueDate ?? ""}
            onChange={(event) => change({ type: "setDueDate", dueDate: event.target.value || null })} />
          <button type="button" onClick={() => change({ type: "setDueDate", dueDate: null })}>清除日期</button>
        </>}
        {field === "labels" && <IssueChoices searchable options={labelChoices} onPick={value => {
          const remove = multiple ? value.startsWith("-") : issue.causeCategories.includes(value);
          change({ type: remove ? "removeLabel" : "addLabel", label: multiple ? value.slice(1) : value });
        }} />}
      </fieldset>}
    {pending && <small role="status">正在保存…</small>}
    {error && <small role="alert">{error}</small>}
  </IssuePicker>;
}

function AssigneeChoices({ issues, onPick, bulk }: { bulk: boolean; issues: FeedbackWebIssue[]; onPick: (id: string) => void }) {
  const host = useFeedbackWebHost();
  const { currentUser } = host.useSession();
  const users = useFeedbackAssigneeOptions([], currentUser);
  const { UserAvatar } = host.components;
  const claim = !bulk && claimOnly(issues, currentUser?.role);
  const options = users.filter((user) => !claim || user.id === currentUser?.id).map((user) => ({
    value: user.id, label: claim ? `我来认领 · ${user.name}` : user.name,
    icon: <UserAvatar avatarUrl={user.avatarUrl} name={user.name} frame={false} className="issue-avatar" />,
    selected: issues.every((item) => item.assigneeUserId === user.id),
  }));
  return <IssueChoices searchable={!claim} options={claim ? options : [
    { value: "", label: "未指派", selected: issues.every((item) => !item.assigneeUserId) }, ...options,
  ]} onPick={onPick} />;
}

type TransitionProps = {
  issue: FeedbackWebIssue;
  action?: IssueAction;
  apply: (operation: (item: FeedbackWebIssue) => Promise<void>, optimistic?: undefined, message?: string) => Promise<void>;
};

function IssueTransitions({ issue, action, apply }: TransitionProps) {
  const { currentUser } = useFeedbackWebHost().useSession();
  const actions = issueActions(issue);
  const [selected, setSelected] = useState(action);
  const [version, setVersion] = useState(issue.version);
  const [draft, setDraft] = useState(emptyFeedbackFollowUpDraft);
  const [body, setBody] = useState("");
  const [warning, setWarning] = useState("");
  const started = useRef(false);
  const legal = actions.find((option) => option.id === selected?.id);
  const takeover = requiresFeedbackTakeover(issue, currentUser) && legal &&
    ["reopen", "withdraw", "accept_verification", "reject_verification"].includes(legal.id);
  const needsNote = legal && ["submit_verification", "withdraw", "reopen", "reject_verification"].includes(legal.id);
  const duplicate = legal?.id === "duplicate" || (legal?.id === "submit_verification" && draft.resolution === "duplicate");
  const openChildren = issue.subIssueStats?.open ?? 0;
  const closing = legal?.stage === "closed" && openChildren > 0;
  const confirm = closing || needsNote || takeover || duplicate || legal?.id === "reject_triage";
  const duplicateId = duplicate ? draft.duplicateTargetFeedbackId : "";
  const linked = issue.relations.some((r) => r.type === "duplicates" && r.sourceFeedbackId === issue.id && r.targetFeedbackId === duplicateId);

  function run(option: IssueAction) {
    const id = option.id;
    let transition: FeedbackFollowUpTransition | undefined;
    if (id === "accept_triage" || id === "accept_and_start") transition = { type: "accept_triage", startImmediately: id === "accept_and_start" };
    else if (id === "reject_triage" || id === "duplicate") transition = {
      type: "reject_triage", resolution: id === "duplicate" ? "duplicate" : "not_needed",
      ...(duplicateId ? { duplicateTargetFeedbackId: duplicateId } : {}), ...(body.trim() ? { note: body.trim() } : {}),
    };
    else if (id === "complete_self") transition = { type: "complete_self", resolution: "resolved" };
    else if (id === "pause") transition = { type: "pause" };
    else {
      const result = feedbackFollowUpTransition({ body, currentUser, feedback: issue, draft: { ...draft, lifecycle: id } });
      if (!result.transition) {
        setWarning(result.error ?? "请选择状态动作");
        return;
      }
      transition = result.transition;
    }
    void apply(async (item) => {
      let expectedVersion = item.version;
      if (duplicateId && !linked) {
        await addFeedbackRelation(item.id, { expectedVersion, type: "duplicates", targetFeedbackId: duplicateId });
        const latest = (await getFeedbackIssueDetailReadModel(item.id)).feedback[0];
        if (!latest || latest.version !== expectedVersion + 1 || latest.stage !== item.stage) {
          throw new Error("问题已有变更，请确认最新状态后重试");
        }
        expectedVersion = latest.version;
      }
      await submitFeedbackFollowUp(item.id, { expectedVersion, transition });
    }, undefined, `已${option.label}`);
  }

  useEffect(() => {
    if (!legal || confirm || started.current || version !== issue.version) return;
    started.current = true;
    run(legal);
  }, [legal, confirm, version, issue.version]);

  if (!selected) return <IssueChoices options={actions.map((item) => ({
    value: item.id, label: item.label,
    icon: <IssueStageGlyph stage={item.stage} resolution={item.id === "complete_self" ? "resolved" : item.id === "accept_verification" ? issue.resolution : null} />,
  }))} onPick={(value) => {
    setVersion(issue.version);
    setSelected(actions.find((option) => option.id === value));
  }} />;
  if (!legal) return <small>问题状态已变更，请重新选择操作</small>;
  if (version !== issue.version) return <><small>问题已有变更，请先确认最新内容。</small>
    <button type="button" onClick={() => setSelected(undefined)}>重新选择操作</button></>;
  if (!confirm) return <button type="button" onClick={() => run(legal)}>{legal.label}</button>;
  return <>
    {closing && <small role="status">还有 {openChildren} 个子问题未关闭。关闭当前问题不会同时关闭子问题。</small>}
    {legal.id === "submit_verification" && <>
      <small>建议结论</small>
      <IssueChoices options={feedbackCommandResolutionValues.map(value => ({
        value, label: feedbackResolutionLabel[value], selected: draft.resolution === value,
        icon: <IssueStageGlyph stage="closed" resolution={value} />,
      }))} onPick={value => setDraft({ ...draft, resolution: value as FeedbackCommandResolution })} />
    </>}
    {duplicate && <DuplicateTarget issue={issue} value={duplicateId} onChange={(id) => setDraft({ ...draft, duplicateTargetFeedbackId: id })} />}
    {duplicateId && !linked && <small>先添加重复关系，再提交状态。</small>}
    {(needsNote || legal.id === "reject_triage") && <textarea autoFocus aria-label="处理说明" rows={3} placeholder={needsNote ? "填写处理说明…" : "拒绝原因（选填）"}
      value={body} onChange={(e) => setBody(e.target.value)} />}
    {takeover && <input placeholder="请填写管理员接管原因" aria-label="管理员接管原因" value={draft.adminReason}
      onChange={(e) => setDraft({ ...draft, adminReason: e.target.value })} />}
    {warning && <small role="alert">{warning}</small>}
    <button type="button" className="issue-primary" disabled={Boolean(duplicate && !duplicateId)}
      onClick={() => run(legal)}>{legal.label}</button>
  </>;
}

function DuplicateTarget({ issue, value, onChange }: { issue: FeedbackWebIssue; value: string; onChange: (id: string) => void }) {
  const [query, setQuery] = useState("");
  const { references, loading, error } = useFeedbackReferenceOptions(true, "", [
    ...issue.relations.filter((r) => r.type === "duplicates").map((r) => r.targetFeedbackId), value,
  ], 30, query);
  const selected = references.find(item => item.id === value);
  if (selected) return <button type="button" onClick={() => onChange("")}>
    <Check size={14} /><span>{selected.issueKey} {selected.title}</span>更换
  </button>;
  return <>
    <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索重复问题…" aria-label="搜索重复问题" />
    {loading ? <small>搜索中…</small> : <div className="issue-duplicate-targets" aria-label="重复问题">
      <IssueChoices options={references.filter(item => item.id !== issue.id).map(item => ({
        value: item.id, label: item.issueKey + " " + item.title, selected: item.id === value,
      }))} onPick={onChange} />
    </div>}
    {error && <small role="alert">无法读取问题列表</small>}
  </>;
}
