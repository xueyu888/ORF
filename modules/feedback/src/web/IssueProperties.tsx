import { useEffect, useRef, useState, type ReactNode } from "react";
import { Ban, Check, ChevronLeft, Search } from "lucide-react";
import {
  feedbackCommandResolutionValues,
  issueLocalDate,
  offsetIssueDate,
  feedbackPrioritySchema,
  feedbackPriorityValues,
  teamFeedbackCauseOptions,
  type FeedbackBulkInput,
  type FeedbackEditReceipt,
  type FeedbackWebIssue,
  type FeedbackWebProject,
} from "../contracts";
import {
  bulkEditIssues,
  feedbackMutationFailureMessage,
  submitFeedbackFollowUp,
  updateFeedbackMetadata,
} from "./api";
import { useFeedbackAssigneeOptions, useFeedbackReferenceOptions } from "./hooks";
import { IssuePriorityGlyph, IssueStageGlyph, LabelDot } from "./IssueGlyphs";
import { dateFieldNames, issueDateValue, type DateField } from "./model/issue";
import { invalidateCachedIssue } from "./model/issueDetailCache";
import { bulkActionPatch, bulkSummary, metadataPatch, milestonesToClear, undoInput, undoLabelChange, undoMetadata, type IssueEdit } from "./model/issueEdits";
import { enqueueIssueWrite, runSerializedBulkWrite } from "./model/issueWriteQueue";
import {
  isLinearStatusActive,
  LINEAR_STATUS_OPTIONS,
  linearStatusLabel,
  linearStatusOptionsForIssue,
  type LinearStatusOption,
} from "./model/linearStatus";
import { useFeedbackWebHost } from "./runtime";

export const issueFieldLabels = {
  stage: "状态",
  priority: "优先级",
  assignee: "负责人",
  ...dateFieldNames,
  project: "项目",
  milestone: "里程碑",
  labels: "标签",
} as const;
export type IssueField = keyof typeof issueFieldLabels;
export const issueFields = Object.keys(issueFieldLabels) as IssueField[];
export const priorityNames = { p0: "紧急", p1: "高", p2: "中", p3: "低" };

export function IssueDateChoices({ field, value, onPick }: {
  field: DateField; value: string; onPick: (value: string) => void;
}) {
  const completed = field === "closedAt";
  const today = issueLocalDate(new Date());
  const weekday = new Date(`${today}T00:00:00Z`).getUTCDay();
  const fridayOffset = (5 - weekday + 7) % 7;
  const nextMondayOffset = (8 - weekday) % 7 || 7;
  const presets = completed ? { 今天: 0, 昨天: -1 } : { 今天: 0, 明天: 1, 周五: fridayOffset, 下周一: nextMondayOffset, 一周后: 7 };
  const options = Object.entries(presets).map(([label, offset]) => {
    const date = offsetIssueDate(today, offset);
    return { label, value: date, selected: date === value, hint: date.slice(5).replace("-", "/") };
  });
  return <>
    <IssueChoices options={options} onPick={onPick} />
    <div className="issue-date-custom">
      <input type="date" aria-label={dateFieldNames[field]} required={completed} value={value}
        onChange={event => {
          const input = event.currentTarget;
          if (input.validity.valid) onPick(input.value);
        }} />
      {!completed && <button type="button" onClick={() => onPick("")}>清除日期</button>}
    </div>
  </>;
}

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
  title: string;
  anchor: HTMLElement;
  onClose: () => void;
  children: ReactNode;
}) {
  const { Popover, Sheet } = useFeedbackWebHost().components;
  const mobile = useIssueMobile();
  const content = (
    <div className="issue-picker" onClick={(event) => event.stopPropagation()} aria-label={title}>
      {!mobile && <strong>{title}</strong>}
      {children}
    </div>
  );
  return mobile ? (
    <Sheet open side="bottom" title={title} ariaLabel={title} closeLabel="关闭" headerActions={null} initialFocus="first" onClose={onClose}>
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
  options: readonly Choice[];
  searchable?: boolean;
  onPick: (value: string) => void;
}) {
  const [query, setQuery] = useState("");
  const choices = options.filter((item) => item.label.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  return (
    <div className="issue-choices" onKeyDown={(event) => {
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
      {searchable && (
        <label>
          <Search size={14} />
          <input
            autoFocus
            data-autofocus="true"
            aria-label={freeSearch ? "搜索维度或问题" : "搜索选项"}
            placeholder={freeSearch ? "搜索筛选条件、问题或输入 DSL…" : "搜索…"}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
      )}
      {choices.map(({ value, label, icon, selected, hint }, i) => (
        <button
          type="button"
          key={`${value}:${label}`}
          aria-label={label}
          aria-pressed={selected}
          data-autofocus={!searchable && i === 0}
          onClick={() => onPick(value)}
        >
          {icon}<span>{label}</span>{hint && <kbd>{hint}</kbd>}{selected && <Check size={14} />}
        </button>
      ))}
      {freeSearch && query.trim() && (
        <button type="button" onClick={() => freeSearch(query.trim())}>
          <Search size={14} /><span>搜索「{query.trim()}」</span>
        </button>
      )}
      {!choices.length && !freeSearch && <small>没有匹配项</small>}
    </div>
  );
}

type MenuProps = {
  issues: FeedbackWebIssue[];
  field: IssueField;
  anchor?: HTMLElement | null;
  onClose: (saved?: boolean) => void;
  point?: { x: number; y: number };
  bulk?: boolean;
  onBulkSaved?: (failed: string[]) => void;
  duplicate?: boolean;
  labels?: readonly string[];
  projects?: readonly FeedbackWebProject[];
  backToProperties?: () => void;
  triageAssign?: boolean;
};

export function canEditIssueField(issue: FeedbackWebIssue, field: IssueField) {
  if (field === "closedAt" && issue.stage !== "closed") return false;
  if (field === "milestone") return !!issue.projectId && issue.capabilities.canEditReport;
  if (field === "assignee") return issue.capabilities.canChangeAssignee;
  if (field === "stage") return linearStatusOptionsForIssue(issue).length > 0;
  if (field === "priority") return issue.capabilities.canSetPriority;
  return issue.capabilities.canEditReport;
}

export function canBulkEdit(issues: FeedbackWebIssue[], field: IssueField) {
  if (field === "milestone") return false;
  if (field === "closedAt" && issues.some(issue => issue.stage !== "closed")) return false;
  return issues.some(issue => canEditIssueField(issue, field));
}

// The shared list also serves creation, which exposes fewer closing resolutions.
const additionalResolutions = feedbackCommandResolutionValues
  .filter(resolution => !LINEAR_STATUS_OPTIONS.some(option => option.resolution === resolution))
  .map((resolution): LinearStatusOption => ({
    value: `closed:${resolution}`, stage: "closed", resolution,
    label: linearStatusLabel({ stage: "closed", resolution }),
  }));

export type IssueCloseWarning = { parentCount: number; openChildren: number };

export function issueCloseWarning(issues: readonly FeedbackWebIssue[], stage: FeedbackWebIssue["stage"]): IssueCloseWarning | undefined {
  if (stage !== "closed") return;
  let parentCount = 0;
  let openChildren = 0;
  for (const item of issues) {
    const open = item.subIssueStats?.open ?? 0;
    if (item.stage === "closed" || open <= 0 || !canEditIssueField(item, "stage")) continue;
    parentCount++;
    openChildren += open;
  }
  if (parentCount) return { parentCount, openChildren };
}

export function IssueCloseDialog({ warning, title, subtitle, confirmLabel, onClose, onConfirm }: {
  warning: IssueCloseWarning;
  title: string;
  subtitle: string;
  confirmLabel: string;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { Dialog } = useFeedbackWebHost().components;
  return (
    <Dialog open size="lg" title={title} subtitle={subtitle} bodyClassName="issue-close-confirm" onClose={onClose}
      footer={<>
        <button type="button" className="issue-control" data-autofocus="true" onClick={onClose}>取消</button>
        <button type="button" className="issue-control issue-primary" onClick={onConfirm}>{confirmLabel}</button>
      </>}>
      {warning.parentCount} 个父问题还有 {warning.openChildren} 个未关闭的子问题。关闭父问题不会自动关闭子问题。
    </Dialog>
  );
}

type StatusChange = { option: LinearStatusOption; duplicateTargetFeedbackId?: string };
type StatusStep =
  | { type: "select" }
  | { type: "duplicate" }
  | ({ type: "confirm"; warning: IssueCloseWarning } & StatusChange);

export function IssuePropertyMenu({
  issues,
  field,
  anchor,
  duplicate,
  labels,
  projects: directory,
  onClose: dismiss,
  bulk,
  point,
  onBulkSaved,
  backToProperties,
  triageAssign,
}: MenuProps) {
  const host = useFeedbackWebHost();
  const { currentUser, notify, projects } = host.useSession();
  const [issue] = issues;
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const [error, setError] = useState("");
  const multiple = Boolean(bulk);
  const editableCount = issues.filter((item) => canEditIssueField(item, field)).length;
  const [move, setMove] = useState<{ projectId: string | null; count: number }>();
  const [statusStep, setStatusStep] = useState<StatusStep>(() => ({
    type: !multiple && duplicate ? "duplicate" : "select",
  }));

  function onClose(saved?: boolean) {
    dismiss(saved);
    if (!anchor) return;
    // An outside click may already have moved focus to the next control.
    window.requestAnimationFrame(() => {
      if (anchor.isConnected && document.activeElement === document.body) anchor.focus({ preventScroll: true });
    });
  }

  function applyOptimistic(
    execute: (expectedVersion: number) => Promise<FeedbackEditReceipt>,
    patch: (item: FeedbackWebIssue) => FeedbackWebIssue,
    message = issueFieldLabels[field] + "已更新",
    edit?: IssueEdit,
  ) {
    if (!issue || busy.current) return;
    busy.current = true;
    const userId = currentUser?.id;
    const targetIssue = issue;
    let confirmedBefore: FeedbackWebIssue | null = null;
    onClose(true);

    void enqueueIssueWrite({
      userId,
      issue: targetIssue,
      patch,
      execute: (expectedVersion, previousIssue) => {
        confirmedBefore = previousIssue;
        return execute(expectedVersion);
      },
    })
      .then((result) => {
        const undoAction = !result.changed || !edit
          ? undefined
          : edit.type === "addLabel" || edit.type === "removeLabel"
            ? {
                label: "撤销",
                run: async () => {
                  const outcome = await undoLabelChange(targetIssue.id, edit, result.version, userId);
                  invalidateCachedIssue(userId, targetIssue.id);
                  window.dispatchEvent(new Event("orf:issues-changed"));
                  notify(outcome);
                },
              }
            : (() => {
                const reverse = confirmedBefore ? undoInput(confirmedBefore, edit, result) : undefined;
                return reverse ? {
                  label: "撤销",
                  run: async () => {
                    const outcome = await undoMetadata(targetIssue.id, reverse, userId);
                    invalidateCachedIssue(userId, targetIssue.id);
                    window.dispatchEvent(new Event("orf:issues-changed"));
                    notify(outcome);
                  },
                } : undefined;
              })();
        notify(result.changed ? message : "无需修改", undoAction);
        window.dispatchEvent(new Event("orf:issues-changed"));
      })
      .catch((reason) => {
        notify(feedbackMutationFailureMessage(reason, "更新失败，请重试"));
        window.dispatchEvent(new Event("orf:issues-changed"));
      });
  }

  async function applyBulk(bulkAction: FeedbackBulkInput["action"]) {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setError("");
    const userId = currentUser?.id;
    try {
      const result = await runSerializedBulkWrite({
        userId,
        items: issues.map(({ id, version }) => ({ id, version })),
        patch: bulkActionPatch(bulkAction, userId),
        execute: (resolvedItems) => bulkEditIssues({ items: resolvedItems, action: bulkAction }),
      });
      for (const item of issues) invalidateCachedIssue(userId, item.id);
      onBulkSaved?.(result.failed.map((item) => item.id));
      notify(bulkSummary(result));
      onClose(true);
    } catch (reason) {
      setError(feedbackMutationFailureMessage(reason, "更新失败，请重试"));
    } finally {
      busy.current = false;
      setPending(false);
      window.dispatchEvent(new Event("orf:issues-changed"));
    }
  }

  function applyStatus(option: LinearStatusOption, duplicateTargetFeedbackId?: string) {
    if (!issue || busy.current) return;
    if (!multiple && option.resolution === "duplicate" && statusStep.type === "select") {
      setStatusStep({ type: "duplicate" });
      return;
    }
    if (!multiple && !duplicateTargetFeedbackId && isLinearStatusActive(issue, option)) {
      onClose(false);
      return;
    }
    const change = { option, duplicateTargetFeedbackId };
    const warning = issueCloseWarning(multiple ? issues : [issue], option.stage);
    if (warning) return setStatusStep({ type: "confirm", ...change, warning });
    submitStatus(change);
  }

  function submitStatus({ option, duplicateTargetFeedbackId }: StatusChange) {
    const { stage, resolution } = option;
    if (multiple) return void applyBulk({ type: "setStatus", stage, resolution });
    const transition = {
      type: "set_status" as const,
      stage,
      resolution,
      ...(duplicateTargetFeedbackId ? { duplicateTargetFeedbackId } : {}),
    };
    applyOptimistic(
      (expectedVersion) => submitFeedbackFollowUp(issue.id, { expectedVersion, transition }),
      bulkActionPatch({ type: "setStatus", stage, resolution }, currentUser?.id),
      `状态已更新为${option.label}`,
    );
  }

  if (!issue) return null;
  if (statusStep.type === "confirm") {
    const resetStatus = () => setStatusStep({ type: "select" });
    return <IssueCloseDialog warning={statusStep.warning}
      title={multiple ? "批量关闭问题？" : `关闭 ${issue.issueKey}？`}
      subtitle={`${multiple ? `已选 ${issues.length} 个问题` : issue.title} · 改为「${statusStep.option.label}」`}
      confirmLabel={multiple ? "确认批量关闭" : "确认关闭"}
      onClose={duplicate ? () => onClose() : resetStatus}
      onConfirm={() => { resetStatus(); submitStatus(statusStep); }} />;
  }
  const availableProjects = directory ?? projects;
  const milestones = availableProjects.find((project) => project.id === issue.projectId)?.milestones ?? [];

  function change(edit: IssueEdit) {
    if (edit.type === "setProject" && !edit.clearMismatchedMilestone) {
      const count = milestonesToClear(issues, edit.projectId);
      if (count) return setMove({ projectId: edit.projectId, count });
    }
    if (multiple) {
      return void applyBulk(edit);
    }
    if (edit.type === "setAssignee") {
      const { assigneeUserId } = edit;
      if (triageAssign) {
        return applyOptimistic(
          (expectedVersion) => submitFeedbackFollowUp(issue.id, {
            expectedVersion,
            transition: { type: "accept_triage", assigneeUserId },
          }),
          (item) => ({ ...item, stage: "open", resolution: null, teamAdopted: true, assigneeUserId }),
          assigneeUserId ? "已采纳并指派" : "已采纳进入待办",
        );
      }
      if (issue.assigneeUserId === assigneeUserId) {
        onClose(false);
        return;
      }
      return applyOptimistic(
        (expectedVersion) => submitFeedbackFollowUp(issue.id, { expectedVersion, assigneeUserId }),
        (item) => ({ ...item, assigneeUserId }),
        assigneeUserId === currentUser?.id ? "已接手" : "负责人已更新",
      );
    }
    if (edit.type === "addLabel" || edit.type === "removeLabel") {
      return applyOptimistic(
        async (expectedVersion) => {
          const result = await bulkEditIssues({ items: [{ id: issue.id, expectedVersion }], action: edit });
          const receipt = result.results[0];
          if (!receipt?.ok) throw new Error(receipt?.message ?? "标签更新失败，请重试");
          return receipt;
        },
        (item) => ({
          ...item,
          causeCategories: edit.type === "addLabel"
            ? [...new Set([...item.causeCategories, edit.label])]
            : item.causeCategories.filter((name) => name !== edit.label),
        }),
        undefined,
        edit,
      );
    }
    const patch = metadataPatch(issue, edit);
    applyOptimistic(
      (expectedVersion) => updateFeedbackMetadata(issue.id, { expectedVersion, ...patch }),
      (item) => edit.type === "setProject"
        ? { ...item, projectId: edit.projectId, milestoneId: edit.clearMismatchedMilestone ? null : item.milestoneId }
        : { ...item, ...patch },
      undefined,
      edit,
    );
  }

  const { ProjectMark, Sheet } = host.components;
  const title = triageAssign
    ? "采纳并指派"
    : statusStep.type === "duplicate"
      ? "标记重复"
      : issueFieldLabels[field] + (multiple ? ` · ${editableCount}/${issues.length} 项可编辑` : "");
  const blocked = "当前没有可用操作";
  const labelsAvailable = [...new Set([...teamFeedbackCauseOptions(), ...(labels ?? []), ...issues.flatMap((item) => item.causeCategories)])];
  const labelChoices = labelsAvailable.flatMap((label) => {
    const present = issues.filter((item) => item.causeCategories.includes(label)).length;
    const icon = <LabelDot name={label} />;
    if (!multiple) return [{ value: label, label, icon, selected: Boolean(present) }];
    return [
      ...(present < issues.length ? [{ value: "+" + label, label: "添加 · " + label, icon }] : []),
      ...(present ? [{ value: "-" + label, label: "移除 · " + label, icon }] : []),
    ];
  });
  const statusOptions = [...(multiple ? LINEAR_STATUS_OPTIONS : linearStatusOptionsForIssue(issue)), ...additionalResolutions];
  const duplicateStatus = statusOptions.find(option => option.resolution === "duplicate");

  const body = (
    <>
      {(multiple ? !canBulkEdit(issues, field) : !editableCount) ? <small>{blocked}</small> : (
        <fieldset disabled={pending}>
          {field === "stage" && (statusStep.type === "duplicate" && duplicateStatus ? (
            <DuplicateTargetPicker
              issue={issue}
              canGoBack={!duplicate}
              onBack={() => setStatusStep({ type: "select" })}
              onConfirm={(targetId) => applyStatus(duplicateStatus, targetId)}
            />
          ) : (
            <IssueChoices
              options={statusOptions.map((option) => ({
                value: option.value,
                label: option.label,
                icon: <IssueStageGlyph stage={option.stage} resolution={option.resolution} />,
                selected: !multiple && isLinearStatusActive(issue, option),
              }))}
              onPick={(value) => {
                const picked = statusOptions.find((option) => option.value === value);
                if (picked) applyStatus(picked);
              }}
            />
          ))}
          {field === "priority" && (
            <IssueChoices
              options={[...feedbackPriorityValues, null].map((priority) => ({
                value: priority ?? "",
                selected: !multiple && issue.priority === priority,
                label: priority ? `${priority.toUpperCase()} · ${priorityNames[priority]}` : "无优先级",
                icon: <IssuePriorityGlyph priority={priority} />,
              }))}
              onPick={(value) => change({ type: "setPriority", priority: value ? feedbackPrioritySchema.parse(value) : null })}
            />
          )}
          {field === "project" && (move ? (
            <>
              <small>切换项目将同时清空原项目里程碑{multiple ? `，涉及 ${move.count} 个问题。同项目的问题保留原里程碑。` : "。"}</small>
              <button
                type="button"
                className="issue-primary"
                onClick={() => change({ type: "setProject", projectId: move.projectId, clearMismatchedMilestone: true })}
              >确认切换</button>
              <button type="button" onClick={() => setMove(undefined)}>取消</button>
            </>
          ) : (
            <IssueChoices
              searchable
              options={[
                { value: "", label: "无项目", selected: !multiple && !issue.projectId },
                ...availableProjects.map(({ id, name }) => ({
                  value: id,
                  label: name,
                  icon: <ProjectMark id={id} size={12} />,
                  selected: !multiple && issue.projectId === id,
                })),
              ]}
              onPick={(value) => change({ type: "setProject", projectId: value || null })}
            />
          ))}
          {field === "milestone" && !multiple && (
            <IssueChoices
              searchable
              options={[
                { value: "", label: "无里程碑", selected: !issue.milestoneId },
                ...milestones.filter((item) => !item.archivedAt).map(({ id, name }) => ({
                  value: id,
                  label: name,
                  selected: issue.milestoneId === id,
                })),
              ]}
              onPick={(value) => {
                const milestoneId = value || null;
                if (issue.milestoneId === milestoneId) {
                  onClose(false);
                  return;
                }
                applyOptimistic(
                  (expectedVersion) => updateFeedbackMetadata(issue.id, { expectedVersion, milestoneId }),
                  (item) => ({ ...item, milestoneId }),
                );
              }}
            />
          )}
          {field === "assignee" && (
            <AssigneeChoices
              issues={issues}
              onPick={(id) => change({ type: "setAssignee", assigneeUserId: id || null })}
            />
          )}
          {(field === "startDate" || field === "dueDate" || field === "closedAt") && (
            <IssueDateChoices field={field}
              value={multiple ? "" : issueDateValue(issue, field)}
              onPick={value => {
                if (field === "startDate") change({ type: "setStartDate", startDate: value || null });
                else if (field === "dueDate") change({ type: "setDueDate", dueDate: value || null });
                else if (value) change({ type: "setClosedAt", closedAt: value });
              }} />
          )}
          {field === "labels" && (
            <IssueChoices
              searchable
              options={labelChoices}
              onPick={(value) => {
                const remove = multiple ? value.startsWith("-") : issue.causeCategories.includes(value);
                change({ type: remove ? "removeLabel" : "addLabel", label: multiple ? value.slice(1) : value });
              }}
            />
          )}
        </fieldset>
      )}
      {pending && <small role="status">正在保存…</small>}
      {error && <small role="alert">{error}</small>}
    </>
  );

  if (backToProperties) {
    return (
      <Sheet open side="bottom" title={title} ariaLabel={title} closeLabel="关闭问题属性"
        initialFocus="panel" onClose={() => onClose()}
        headerActions={<button type="button" className="issue-control" onClick={backToProperties}>
          <ChevronLeft size={15} />返回属性
        </button>}>
        <div className="issue-picker issue-picker-inline" onClick={event => event.stopPropagation()} aria-label={title}>
          {body}
        </div>
      </Sheet>
    );
  }
  if (!anchor) return null;

  return (
    <IssuePicker title={title} anchor={anchor} point={point} onClose={() => !pending && onClose()}>
      {body}
    </IssuePicker>
  );
}

function AssigneeChoices({ issues, onPick }: { issues: FeedbackWebIssue[]; onPick: (id: string) => void }) {
  const host = useFeedbackWebHost();
  const { currentUser } = host.useSession();
  const users = useFeedbackAssigneeOptions([], currentUser);
  const { UserAvatar } = host.components;
  const options = users.map((user) => ({
    value: user.id,
    label: user.name,
    icon: <UserAvatar avatarUrl={user.avatarUrl} name={user.name} frame={false} className="issue-avatar" />,
    selected: issues.every((item) => item.assigneeUserId === user.id),
  }));
  return (
    <IssueChoices
      searchable
      options={[
        { value: "", label: "未指派", selected: issues.every((item) => !item.assigneeUserId) },
        ...options,
      ]}
      onPick={onPick}
    />
  );
}

function DuplicateTargetPicker({
  issue,
  canGoBack,
  onBack,
  onConfirm,
}: {
  issue: FeedbackWebIssue;
  canGoBack: boolean;
  onBack: () => void;
  onConfirm: (targetFeedbackId?: string) => void;
}) {
  const [query, setQuery] = useState("");
  const existingDuplicateIds = issue.relations
    .filter((relation) => relation.type === "duplicates")
    .map((relation) => relation.targetFeedbackId);
  const { references, loading, error } = useFeedbackReferenceOptions(existingDuplicateIds, 30, query);
  const candidates = references.filter((item) => item.id !== issue.id);

  return (
    <div className="issue-duplicate-picker">
      {canGoBack && (
        <button type="button" className="issue-picker-back" onClick={onBack}>
          <ChevronLeft size={14} /><span>返回状态</span>
        </button>
      )}
      <button type="button" className="issue-primary" onClick={() => onConfirm()}>
        <Ban size={14} /><span>直接标记为重复（不关联目标）</span>
      </button>
      <label className="issue-duplicate-search">
        <Search size={14} />
        <input
          autoFocus
          data-autofocus="true"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索重复目标问题（选填）"
          aria-label="搜索重复问题"
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Enter" && query.trim() && candidates[0]) {
              event.preventDefault();
              onConfirm(candidates[0].id);
            }
          }}
        />
      </label>
      {loading ? <small>搜索中…</small> : (
        <div className="issue-duplicate-targets" aria-label="重复问题">
          <IssueChoices
            options={candidates.map((item) => ({
              value: item.id,
              label: `${item.issueKey} ${item.title}`,
              icon: item.stage ? <IssueStageGlyph stage={item.stage} resolution={item.resolution} size={14} /> : undefined,
            }))}
            onPick={(targetId) => onConfirm(targetId)}
          />
        </div>
      )}
      {error && <small role="alert">无法读取问题列表</small>}
    </div>
  );
}
