import {
  CalendarDays, CheckSquare, CircleDashed, Copy, ExternalLink, Flag, GitBranch,
  Layers, Link2, Milestone, Plus, Tag, UserCheck, UserRound,
} from "lucide-react";
import { feedbackIssueHref, issueGitBranchName, type FeedbackWebIssue } from "../contracts";
import { canAddChild, newChild } from "./IssueChildren";
import { IssueChoices, IssuePicker, canBulkEdit, canEditIssueField, issueFieldLabels, type IssueField } from "./IssueProperties";
import { useFeedbackWebHost } from "./runtime";
import { issueKindLabels } from "./model/issue";
import { fieldShortcuts } from "./shortcuts";

export async function copyIssue(issue: FeedbackWebIssue, link: boolean, notify: (text: string) => void) {
  try {
    await navigator.clipboard.writeText(link ? new URL(feedbackIssueHref(issue.issueKey), location.href).href : issue.issueKey);
    notify(link ? "已复制问题链接" : "已复制 " + issue.issueKey);
  } catch {
    notify("复制失败，请手动复制");
  }
}

export async function copyIssueBranch(
  issue: Pick<FeedbackWebIssue, "issueKey" | "title">,
  notify: (text: string) => void,
): Promise<void> {
  const branch = issueGitBranchName({ issueKey: issue.issueKey, title: issue.title });
  try {
    await navigator.clipboard.writeText(branch);
    notify("已复制分支名 " + branch);
  } catch {
    notify("复制失败，请手动复制");
  }
}

export type QuickTarget = { anchor: HTMLElement; issue: FeedbackWebIssue; point?: { x: number; y: number } };
const fields = {
  stage: CircleDashed, assignee: UserRound, priority: Flag, labels: Tag, project: Layers, milestone: Milestone,
  itemKind: Layers, startDate: CalendarDays, dueDate: CalendarDays, closedAt: CalendarDays,
};
export function IssueQuickMenu({ target, close, edit, select, selection, assignToMe }: {
  target: QuickTarget;
  close: () => void;
  edit: (field: IssueField) => void;
  select: () => void;
  selection: FeedbackWebIssue[];
  assignToMe?: () => void;
}) {
  const { notify } = useFeedbackWebHost().useSession();
  const { issue, anchor, point } = target;
  const selected = selection.length > 0;
  const options = (Object.keys(fields) as IssueField[]).filter(field => selected
    ? canBulkEdit(selection, field)
    : canEditIssueField(issue, field)).map(field => {
    const Icon = fields[field];
    const shortcut = fieldShortcuts.find(item => item.field === field);
    return { value: field, label: shortcut?.label ?? "设置" + issueFieldLabels[field],
      hint: field === "itemKind" ? issueKindLabels[issue.itemKind] : shortcut?.key.toUpperCase(), icon: <Icon size={15} /> };
  });
  return <IssuePicker title={selected ? `已选 ${selection.length} 项` : issue.issueKey} anchor={anchor} point={point} onClose={close}>
    <IssueChoices options={[
      ...options,
      ...assignToMe ? [{ value: "assignToMe", label: "指派给我", hint: "I", icon: <UserCheck size={15} /> }] : [],
      ...!selected && canAddChild(issue) ? [{ value: "child", label: "添加子问题", icon: <Plus size={15} /> }] : [],
      { value: "select", label: selected ? "取消选择" : "多选", icon: <CheckSquare size={15} /> },
      ...selected ? [] : [
        { value: "copy", label: "复制编号 " + issue.issueKey, hint: "⌘⇧C", icon: <Copy size={15} /> },
        { value: "branch", label: "复制 Git 分支名", hint: "⌘⇧.", icon: <GitBranch size={15} /> },
        { value: "link", label: "复制链接", icon: <Link2 size={15} /> },
        { value: "open", label: "新标签页打开", icon: <ExternalLink size={15} /> },
      ],
    ]} onPick={value => {
      close();
      if (value === "select") select();
      else if (value === "assignToMe") assignToMe?.();
      else if (value === "child") newChild(issue);
      else if (value === "open") window.open(feedbackIssueHref(issue.issueKey), "_blank", "noopener,noreferrer");
      else if (value === "branch") void copyIssueBranch(issue, notify);
      else if (value === "copy" || value === "link") void copyIssue(issue, value === "link", notify);
      else edit(value as IssueField);
    }} />
  </IssuePicker>;
}
