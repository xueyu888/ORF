import { Link2, Link2Off, Plus, Search, UserRound, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import {
  feedbackIssueHref,
  feedbackPrioritySchema,
  feedbackPriorityValues,
  type FeedbackEditReceipt,
  type FeedbackSubIssue,
  type FeedbackWebIssue,
  type FeedbackWebUser,
} from "../contracts";
import {
  createFeedback,
  feedbackMutationFailureMessage,
  submitFeedbackFollowUp,
  updateFeedbackMetadata,
  updateIssueParent,
} from "./api";
import { openIssueComposer } from "./compose";
import { useFeedbackAssigneeOptions, useFeedbackIssueListReadModel } from "./hooks";
import { IssuePriorityGlyph, IssueStageGlyph } from "./IssueGlyphs";
import {
  IssueChoices,
  IssuePicker,
  priorityNames,
} from "./IssueProperties";
import { runSerializedIssueWrite } from "./model/issueWriteQueue";
import { isLinearStatusActive, LINEAR_STATUS_OPTIONS, linearStatusLabel } from "./model/linearStatus";
import { useFeedbackWebHost } from "./runtime";

type SubIssueField = "stage" | "priority" | "assignee";
type SubIssuePickerState = { childId: string; field: SubIssueField; anchor: HTMLElement };

export function canAddChild(issue: FeedbackWebIssue) {
  return !issue.parentId && issue.stage !== "closed" && issue.capabilities.canView;
}

export function newChild(issue: FeedbackWebIssue) {
  openIssueComposer({
    parent: { id: issue.id, issueKey: issue.issueKey },
    projectId: issue.projectId ?? null,
    priority: issue.priority ?? null,
    assigneeUserId: issue.assigneeUserId ?? null,
  });
}

function parseSubIssueTitles(raw: string): string[] {
  return raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function FindChild({ parent, pick, disabled }: {
  parent: FeedbackWebIssue; pick: (child: FeedbackSubIssue) => void; disabled: boolean;
}) {
  const [input, setInput] = useState("");
  const [q, setQuery] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(input.trim()), 180);
    return () => window.clearTimeout(timer);
  }, [input]);
  const { data, loading, error, hasMore, loadMore, loadingMore } = useFeedbackIssueListReadModel(
    new URLSearchParams({ view: "all", sort: "updated-desc", q }).toString(),
  );
  const matches = data.list?.items.filter(({ feedback: item }) => item.id !== parent.id && !item.parentId &&
    !item.subIssueStats?.total && item.capabilities.canEditReport) ?? [];
  return (
    <div className="issue-find-child">
      <label>
        <Search size={14} />
        <input
          autoFocus
          aria-label="搜索独立问题"
          placeholder="输入编号或标题关联已有问题"
          value={input}
          onChange={(event) => setInput(event.target.value)}
        />
      </label>
      <div>
        {loading || q !== input.trim() ? <small>搜索中…</small> : error ? <small role="alert">{error}</small> : (
          <>
            {matches.map(({ feedback: item }) => (
              <button type="button" key={item.id} disabled={disabled} onClick={() => pick(item)}>
                <IssueStageGlyph stage={item.stage} resolution={item.resolution} />
                <b>{item.issueKey}</b>
                <span>{item.title}</span>
              </button>
            ))}
            {!matches.length && !hasMore && <small>没有可关联的独立问题</small>}
            {hasMore && <button type="button" disabled={loadingMore} onClick={() => void loadMore()}>加载更多</button>}
          </>
        )}
      </div>
    </div>
  );
}

export function IssueChildren({
  issue,
  users,
}: {
  issue: FeedbackWebIssue;
  users?: readonly FeedbackWebUser[];
}) {
  const stats = issue.subIssueStats;
  if (issue.parentId || !stats || (!stats.total && !canAddChild(issue))) return null;
  return <IssueChildrenContent issue={issue} users={users} />;
}

function IssueChildrenContent({
  issue,
  users,
}: {
  issue: FeedbackWebIssue;
  users?: readonly FeedbackWebUser[];
}) {
  const host = useFeedbackWebHost();
  const { UserAvatar } = host.components;
  const { currentUser, notify } = host.useSession();
  const members = host.useMembers();
  const assigneeOptions = useFeedbackAssigneeOptions(users ?? [], currentUser);
  const location = useLocation();
  const section = useRef<HTMLElement>(null);
  const quickInputRef = useRef<HTMLTextAreaElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const [adding, setAdding] = useState<"quick" | "link">();
  const [draftTitle, setDraftTitle] = useState("");
  const [pending, setPending] = useState(false);
  const [picker, setPicker] = useState<SubIssuePickerState>();
  const stats = issue.subIssueStats!;
  const titles = useMemo(() => parseSubIssueTitles(draftTitle), [draftTitle]);
  const lineCount = draftTitle ? draftTitle.split(/\r?\n/).length : 1;

  const usersById = useMemo(() => {
    const map = new Map<string, { id: string; name: string; avatarUrl?: string | null }>();
    for (const person of members) map.set(person.id, person);
    for (const person of users ?? []) map.set(person.id, person);
    for (const person of assigneeOptions) map.set(person.id, person);
    return map;
  }, [assigneeOptions, members, users]);

  useEffect(() => {
    if (location.hash === "#sub-issues") section.current?.scrollIntoView({ block: "center" });
  }, [location.hash]);

  function closeAdd() {
    setDraftTitle("");
    setAdding(undefined);
    window.requestAnimationFrame(() => {
      if (document.activeElement === document.body) addButton.current?.focus({ preventScroll: true });
    });
  }

  function closePicker() {
    setPicker(undefined);
    picker?.anchor.focus({ preventScroll: true });
  }

  const activeChild = picker ? issue.subIssues?.find((item) => item.id === picker.childId) : undefined;

  async function updateSubIssue(
    child: FeedbackSubIssue,
    execute: (expectedVersion: number) => Promise<FeedbackEditReceipt>,
    successMessage: string,
  ) {
    if (pending) return;
    setPicker(undefined);
    setPending(true);
    try {
      const receipt = await runSerializedIssueWrite({
        userId: currentUser?.id,
        issueId: child.id,
        issueKey: child.issueKey,
        baseVersion: child.version,
        kind: "latest",
        execute,
      });
      notify(receipt.changed ? successMessage : "无需修改");
      return true;
    } catch (error) {
      notify(feedbackMutationFailureMessage(error, "更新子问题失败"));
    } finally {
      window.dispatchEvent(new Event("orf:issues-changed"));
      setPending(false);
      if (picker) window.requestAnimationFrame(() => {
        if (document.activeElement === document.body) picker.anchor.focus({ preventScroll: true });
      });
    }
  }

  async function change(child: FeedbackSubIssue, parentId: string | null) {
    const saved = await updateSubIssue(child, (expectedVersion) => updateIssueParent(child.id, { expectedVersion, parentId }),
      child.issueKey + (parentId ? " 已关联" : " 已解除关联"));
    if (saved && parentId) closeAdd();
  }

  async function quickCreate() {
    if (!titles.length || pending) return;
    setPending(true);
    let createdCount = 0;
    let lastKey = "";
    const remaining: string[] = [];
    try {
      for (let index = 0; index < titles.length; index += 1) {
        const title = titles[index];
        try {
          const result = await createFeedback({
            title,
            description: "",
            parentId: issue.id,
            projectId: issue.projectId ?? null,
            priority: issue.priority ?? null,
            assigneeUserId: null,
            causeCategories: [],
            createIntent: "team",
          });
          createdCount += 1;
          lastKey = result.issueKey;
        } catch (error) {
          remaining.push(...titles.slice(index));
          notify(
            createdCount > 0
              ? `已创建 ${createdCount} 个子问题，其余失败：${feedbackMutationFailureMessage(error, "创建子问题失败")}`
              : feedbackMutationFailureMessage(error, "创建子问题失败"),
          );
          break;
        }
      }
      if (remaining.length === 0) {
        setDraftTitle("");
        notify(createdCount === 1 ? `已创建子问题 ${lastKey}` : `已创建 ${createdCount} 个子问题`);
      } else {
        setDraftTitle(remaining.join("\n"));
      }
    } finally {
      window.requestAnimationFrame(() => {
        if (document.activeElement === document.body || section.current?.contains(document.activeElement)) quickInputRef.current?.focus();
      });
      if (createdCount > 0) {
        window.dispatchEvent(new Event("orf:issues-changed"));
      }
      setPending(false);
    }
  }

  const pickerTitle = activeChild && picker
    ? `${activeChild.issueKey} · ${picker.field === "stage" ? "状态" : picker.field === "priority" ? "优先级" : "负责人"}`
    : "";

  return (
    <section ref={section} className="issue-children" aria-label="子问题">
      {(stats.total > 0 || adding) && <header>
        子问题 <b>{stats.resolved} / {stats.total}</b>
        {stats.total > 0 && <progress aria-label="子问题解决比例" max={stats.total} value={stats.resolved} />}
        {issue.stage === "closed" && stats.open > 0 && <small>仍有 {stats.open} 项未关闭</small>}
      </header>}
      {issue.subIssues?.map((child) => {
        const childAssignee = child.assigneeUserId ? usersById.get(child.assigneeUserId) : undefined;
        const priorityLabel = child.priority
          ? `${child.priority.toUpperCase()} · ${priorityNames[child.priority]}`
          : "无优先级";
        return (
          <div className="issue-child" key={child.id}>
            <button
              type="button"
              className="issue-control issue-child-action"
              title={`状态：${linearStatusLabel(child)}`}
              aria-label={`修改 ${child.issueKey} 状态`}
              disabled={pending || !issue.capabilities.canView}
              onClick={(event) => setPicker({ childId: child.id, field: "stage", anchor: event.currentTarget })}
            >
              <IssueStageGlyph stage={child.stage} resolution={child.resolution} />
            </button>
            <Link
              to={feedbackIssueHref(child.issueKey)}
              state={{ issueReturn: feedbackIssueHref(issue.issueKey), issueReturnLabel: issue.issueKey }}
            >
              <b>{child.issueKey}</b>
              <span>{child.title}</span>
            </Link>
            <div className="issue-child-meta">
              <button
                type="button"
                className="issue-control issue-child-action"
                title={`优先级：${priorityLabel}`}
                aria-label={`修改 ${child.issueKey} 优先级`}
                disabled={pending || !issue.capabilities.canSetPriority}
                onClick={(event) => setPicker({ childId: child.id, field: "priority", anchor: event.currentTarget })}
              >
                <IssuePriorityGlyph priority={child.priority ?? null} />
              </button>
              <button
                type="button"
                className="issue-control issue-child-action"
                title={`负责人：${childAssignee?.name ?? "未指派"}`}
                aria-label={`修改 ${child.issueKey} 负责人`}
                disabled={pending || !issue.capabilities.canChangeAssignee}
                onClick={(event) => setPicker({ childId: child.id, field: "assignee", anchor: event.currentTarget })}
              >
                {childAssignee ? (
                  <UserAvatar
                    className="issue-avatar"
                    name={childAssignee.name}
                    avatarUrl={childAssignee.avatarUrl}
                    frame={false}
                  />
                ) : (
                  <UserRound size={15} />
                )}
              </button>
              <button
                type="button"
                className="issue-control issue-child-unlink"
                title="解除关联"
                aria-label={`解除关联 ${child.issueKey}`}
                disabled={pending}
                onClick={() => void change(child, null)}
              >
                <Link2Off size={14} />
              </button>
            </div>
          </div>
        );
      })}
      {canAddChild(issue) && (adding ? (
        <div className="issue-child-add">
          <div className="issue-child-quick">
            <textarea
              ref={quickInputRef}
              autoFocus
              rows={Math.min(Math.max(lineCount, 1), 6)}
              aria-label="快速新建子问题"
              placeholder="每行一个子问题，Shift+Enter 换行，Ctrl/⌘+Enter 批量创建"
              disabled={pending}
              value={draftTitle}
              onChange={(event) => setDraftTitle(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === "Escape") {
                  event.preventDefault();
                  closeAdd();
                  return;
                }
                if (event.key !== "Enter") return;
                if (event.metaKey || event.ctrlKey) {
                  event.preventDefault();
                  void quickCreate();
                  return;
                }
                if (!event.shiftKey && !draftTitle.includes("\n")) {
                  event.preventDefault();
                  void quickCreate();
                }
              }}
            />
            <div className="issue-child-quick-actions">
              <button
                type="button"
                className="issue-control issue-primary"
                disabled={pending || titles.length === 0}
                onClick={() => void quickCreate()}
              >
                {pending ? "创建中…" : titles.length > 1 ? `批量创建 (${titles.length})` : "创建"}
              </button>
              <button
                type="button"
                className="issue-control"
                disabled={pending}
                onClick={() => newChild(issue)}
              >
                <Plus size={14} />详细创建
              </button>
              <button
                type="button"
                className="issue-control"
                aria-expanded={adding === "link"}
                disabled={pending}
                onClick={() => setAdding(adding === "link" ? "quick" : "link")}
              >
                <Link2 size={14} />关联已有问题
              </button>
              <button
                type="button"
                className="issue-control issue-child-quick-cancel"
                aria-label="取消添加"
                disabled={pending}
                onClick={closeAdd}
              >
                <X size={15} />
              </button>
            </div>
          </div>
          {adding === "link" && (
            <FindChild parent={issue} pick={(child) => void change(child, issue.id)} disabled={pending} />
          )}
        </div>
      ) : (
        <button ref={addButton} type="button" className="issue-control issue-add-child" onClick={() => setAdding("quick")}>
          <Plus size={15} />添加子问题
        </button>
      ))}
      {picker && activeChild && (
        <IssuePicker
          title={pickerTitle}
          anchor={picker.anchor}
          align={picker.field === "stage" ? "start" : "end"}
          onClose={() => !pending && setPicker(undefined)}
        >
          {picker.field === "stage" && (
            <IssueChoices
              options={LINEAR_STATUS_OPTIONS.map((option) => ({
                value: option.value,
                label: option.label,
                icon: <IssueStageGlyph stage={option.stage} resolution={option.resolution} />,
                selected: isLinearStatusActive(activeChild, option),
              }))}
              onPick={(pickedValue) => {
                const option = LINEAR_STATUS_OPTIONS.find((item) => item.value === pickedValue);
                if (!option) return;
                if (isLinearStatusActive(activeChild, option)) {
                  closePicker();
                  return;
                }
                void updateSubIssue(
                  activeChild,
                  (expectedVersion) => submitFeedbackFollowUp(activeChild.id, {
                    expectedVersion,
                    transition: { type: "set_status", stage: option.stage, resolution: option.resolution },
                  }),
                  `${activeChild.issueKey} 状态已更新为${option.label}`,
                );
              }}
            />
          )}
          {picker.field === "priority" && (
            <IssueChoices
              options={[...feedbackPriorityValues, null].map((priority) => ({
                value: priority ?? "",
                label: priority ? `${priority.toUpperCase()} · ${priorityNames[priority]}` : "无优先级",
                icon: <IssuePriorityGlyph priority={priority} />,
                selected: (activeChild.priority ?? null) === priority,
              }))}
              onPick={(pickedValue) => {
                const priority = pickedValue ? feedbackPrioritySchema.parse(pickedValue) : null;
                if ((activeChild.priority ?? null) === priority) {
                  closePicker();
                  return;
                }
                void updateSubIssue(
                  activeChild,
                  (expectedVersion) => updateFeedbackMetadata(activeChild.id, { expectedVersion, priority }),
                  `${activeChild.issueKey} 优先级已更新`,
                );
              }}
            />
          )}
          {picker.field === "assignee" && (
            <IssueChoices
              searchable
              options={[
                { value: "", label: "未指派", selected: !activeChild.assigneeUserId },
                ...assigneeOptions.map((person) => ({
                  value: person.id,
                  label: person.name,
                  icon: (
                    <UserAvatar
                      avatarUrl={person.avatarUrl}
                      name={person.name}
                      frame={false}
                      className="issue-avatar"
                    />
                  ),
                  selected: activeChild.assigneeUserId === person.id,
                })),
              ]}
              onPick={(pickedValue) => {
                const assigneeUserId = pickedValue || null;
                if ((activeChild.assigneeUserId ?? null) === assigneeUserId) {
                  closePicker();
                  return;
                }
                void updateSubIssue(
                  activeChild,
                  (expectedVersion) => submitFeedbackFollowUp(activeChild.id, { expectedVersion, assigneeUserId }),
                  assigneeUserId === currentUser?.id
                    ? `${activeChild.issueKey} 已接手`
                    : `${activeChild.issueKey} 负责人已更新`,
                );
              }}
            />
          )}
        </IssuePicker>
      )}
    </section>
  );
}
