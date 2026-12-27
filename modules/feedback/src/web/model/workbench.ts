import type { FeedbackPriority, FeedbackStage, FeedbackWebIssue } from "../../contracts";
import { feedbackPriorityValues, feedbackBaseStageValues } from "../../contracts/values";
import { feedbackStageLabel } from "../../contracts/labels";
import { feedbackIssueAssignee, feedbackIssueLabels, feedbackIssueListStateForQueryValue, type FeedbackIssueListItem, type FeedbackIssueListState } from "../../contracts/issueList";
import { issueFiltersFromView, issueSavedFiltersSchema, type IssueSavedView, type IssueViewInput } from "../../contracts/issueViews";
import { feedbackIssueListFilterQueryFromSearchParams, feedbackIssueListUrlStateFromSearchParams } from "./issueListViewState";
import type { FeedbackIssueReadModelData } from "../types";

export const personalViews = ["assigned", "verification", "my_created", "my_subscribed"] as const;
export const triageViews = ["triage", "legacy_review"] as const;
export const viewNames: Record<FeedbackIssueListState, string> = {
  assigned: "我负责的", verification: "待我验证", my_created: "我创建的", my_subscribed: "我关注的",
  all: "全部", open: "未关闭", closed: "已关闭", triage: "待分诊", legacy_review: "存量复核", unread: "未读",
};

export const groupingNames = { stage: "阶段", priority: "优先级", project: "项目", assignee: "负责人", none: "不分组" };
export type Grouping = keyof typeof groupingNames;
export type QueryChanges = Record<string, string | null>;

export function withChanges(params: URLSearchParams, changes: QueryChanges) {
  const next = new URLSearchParams(params);
  for (const [key, value] of Object.entries(changes)) {
    if (value) next.set(key, value);
    else next.delete(key);
  }
  return next;
}

export function issueViewUrl(view: IssueSavedView) {
  const params = new URLSearchParams({ saved: view.id });
  for (const [key, value] of Object.entries(issueFiltersFromView(view))) {
    if (typeof value === "string" && value) params.set(key, value);
  }
  return `/issues?${params}`;
}

export function resolveIssueView(search: URLSearchParams, allowed?: readonly FeedbackIssueListState[]) {
  const requested = feedbackIssueListStateForQueryValue(search.get("view") ?? search.get("state") ?? "");
  return requested && (!allowed || allowed.includes(requested)) ? requested : allowed?.[0] ?? "all";
}

// Only the canonical list query may cross the API boundary. Layout, selection and
// disclosure live in the URL or the current history entry, never in filtersJson.
export function workbenchLocation(pathname: string, search: URLSearchParams, projectId?: string) {
  const personal = pathname === "/my-issues";
  const triage = pathname === "/triage";
  const views: readonly FeedbackIssueListState[] = personal ? personalViews : triage ? triageViews : ["all", "open", "closed"];
  const view = resolveIssueView(search, personal || triage ? views : undefined);
  const params = withChanges(search, { state: null, view, ...(projectId ? { project: projectId } : {}) });
  const filters = feedbackIssueListUrlStateFromSearchParams(params);
  const normalized = new URLSearchParams(feedbackIssueListFilterQueryFromSearchParams(params));
  normalized.delete("state");
  normalized.set("view", view);
  const query = normalized.toString();
  normalized.delete("q");
  normalized.delete("sort");
  const savedFilters = issueSavedFiltersSchema.parse(Object.fromEntries(normalized));
  const save: Pick<IssueViewInput, "filtersJson" | "queryText" | "sortKey"> = {
    filtersJson: savedFilters, queryText: filters.query, sortKey: filters.sort,
  };
  const groupName = params.get("group");
  const group = groupName && Object.hasOwn(groupingNames, groupName) ? groupName as Grouping : "stage";
  const board = params.get("layout") === "board";
  const showTriage = params.get("triageColumn");
  const triageColumn = view === "triage" ? "show" : showTriage === "show" || showTriage === "hide" ? showTriage : "auto";
  const split = triage && !board && params.get("split") !== "0";
  return {
    board, filters, group, params, personal, projectId, query, save, split, triage, triageColumn, view, views,
    insights: params.get("insights") === "1",
    title: personal ? "我的工作" : triage ? "分诊" : projectId ? "问题" : "全部问题",
  };
}

export type WorkbenchLocation = ReturnType<typeof workbenchLocation>;
export type IssueGroup = {
  key: string;
  name: string;
  items: FeedbackIssueListItem[];
  priority?: FeedbackPriority | null;
  stage?: FeedbackStage;
  assigneeUserId?: string;
  projectId?: string;
};

export function issueGroups(items: FeedbackIssueListItem[], group: Grouping, board: boolean, triageColumn: string) {
  if (group === "none" && !board) return [{ key: "none", name: "全部问题", items }];
  const groups = new Map<string, IssueGroup>();
  if (board || group === "stage") {
    for (const stage of ["triage", ...feedbackBaseStageValues] as const) {
      const name = feedbackStageLabel[stage];
      groups.set(stage, { key: stage, stage, name, items: [] });
    }
  } else if (group === "priority") {
    for (const priority of [...feedbackPriorityValues, null]) {
      const key = priority ?? "none";
      groups.set(key, { key, priority, name: priority?.toUpperCase() ?? "无优先级", items: [] });
    }
  }
  for (const item of items) {
    const { feedback: issue } = item;
    const key = board || group === "stage" ? issue.stage
      : group === "priority" ? issue.priority ?? "none"
      : group === "project" ? issue.projectId ?? ""
      : issue.assigneeUserId ?? "";
    let section = groups.get(key);
    if (!section) {
      section = group === "project"
        ? { key, name: item.projectName ?? "无项目", projectId: key || undefined, items: [] }
        : { key, name: item.assigneeName, assigneeUserId: key || undefined, items: [] };
      groups.set(key, section);
    }
    section.items.push(item);
  }
  return [...groups.values()].filter((section) => {
    if (!board) return section.items.length > 0;
    if (section.stage !== "triage") return true;
    return triageColumn === "show" || (triageColumn === "auto" && section.items.length > 0);
  });
}

export function optimisticItems(data: FeedbackIssueReadModelData, changes: FeedbackWebIssue[]) {
  const edits = new Map(changes.map((issue) => [issue.id, issue]));
  return (data.list?.items ?? []).map((item) => {
    const feedback = edits.get(item.feedback.id);
    if (!feedback) return item;
    const assignee = feedbackIssueAssignee(feedback, data.users);
    return {
      ...item, feedback, labels: feedbackIssueLabels(feedback),
      assigneeName: assignee.name, assigneeAvatarUrl: assignee.avatarUrl,
    };
  });
}
