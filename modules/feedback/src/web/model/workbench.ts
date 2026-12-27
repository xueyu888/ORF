import type { FeedbackBulkInput, FeedbackPriority, FeedbackStage, FeedbackWebIssue } from "../../contracts";
import { isActiveFeedbackHuman } from "../../contracts/membership";
import { feedbackPriorityValues, feedbackBaseStageValues } from "../../contracts/values";
import { feedbackStageLabel } from "../../contracts/labels";
import { feedbackIssueAssignee, feedbackIssueLabels, feedbackIssueListStateForQueryValue, type FeedbackIssueListItem, type FeedbackIssueListState } from "../../contracts/issueList";
import { issueColumnSchema, issueFiltersFromView, issueSavedFiltersSchema, type IssueSavedView, type IssueViewInput } from "../../contracts/issueViews";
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
  const display = view.filtersJson.display;
  if (display?.layout) params.set("layout", display.layout);
  if (display?.group) params.set("group", display.group);
  if (display?.split !== undefined) params.set("split", display.split ? "1" : "0");
  if (display?.triageColumn) params.set("triageColumn", display.triageColumn);
  if (display?.hiddenColumns) params.set("hiddenColumns", display.hiddenColumns.join(",") || "none");
  return `${display?.sourceRoute ?? "/issues"}?${params}`;
}

export function resolveIssueView(search: URLSearchParams, allowed?: readonly FeedbackIssueListState[]) {
  const requested = feedbackIssueListStateForQueryValue(search.get("view") ?? search.get("state") ?? "");
  return requested && (!allowed || allowed.includes(requested)) ? requested : allowed?.[0] ?? "open";
}

// Keep display preferences out of the list API query and cursor identity.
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
  const groupName = params.get("group");
  const group = groupName && Object.hasOwn(groupingNames, groupName) ? groupName as Grouping : "stage";
  const board = params.get("layout") === "board";
  const showTriage = params.get("triageColumn");
  const triageColumn = view === "triage" ? "show" : showTriage === "show" || showTriage === "hide" ? showTriage : "auto";
  const split = params.has("split") ? params.get("split") === "1" : triage && !board;
  const hiddenColumns = params.get("hiddenColumns")?.split(",").filter(
    (name): name is typeof issueColumnSchema.options[number] => issueColumnSchema.safeParse(name).success,
  );
  const save: Pick<IssueViewInput, "filtersJson" | "queryText" | "sortKey"> = {
    filtersJson: issueSavedFiltersSchema.parse({
      ...Object.fromEntries(normalized),
      display: {
        sourceRoute: personal || triage ? pathname : "/issues",
        layout: board ? "board" : "list", group, split, triageColumn, hiddenColumns,
      },
    }),
    queryText: filters.query, sortKey: filters.sort,
  };
  return {
    board, filters, group, hiddenColumns, params, personal, projectId, query, save, split, triage, triageColumn, view, views,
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
  assigneeUserId?: string | null;
  projectId?: string | null;
};

export function issueGroups(
  items: FeedbackIssueListItem[], group: Grouping, board: boolean, triageColumn: string,
  directory?: Pick<FeedbackIssueReadModelData, "projects" | "users">, projectId?: string,
): IssueGroup[] {
  if (group === "none") {
    if (!board) return [{ key: "none", name: "全部问题", items }];
    group = "stage";
  }
  const groups = new Map<string, IssueGroup>();
  if (group === "stage") {
    for (const stage of ["triage", ...feedbackBaseStageValues] as const) {
      const name = feedbackStageLabel[stage];
      groups.set(stage, { key: stage, stage, name, items: [] });
    }
  } else if (group === "priority") {
    for (const priority of [...feedbackPriorityValues, null]) {
      const key = priority ?? "none";
      groups.set(key, { key, priority, name: priority?.toUpperCase() ?? "无优先级", items: [] });
    }
  } else if (board && group === "project") {
    if (!projectId) groups.set("", { key: "", name: "无项目", projectId: null, items: [] });
    for (const project of directory?.projects ?? []) {
      if (projectId && projectId !== project.id) continue;
      groups.set(project.id, { key: project.id, name: project.name, projectId: project.id, items: [] });
    }
  } else if (board && group === "assignee") {
    groups.set("", { key: "", name: "未指派", assigneeUserId: null, items: [] });
    for (const user of directory?.users ?? []) {
      if (!isActiveFeedbackHuman(user)) continue;
      groups.set(user.id, { key: user.id, name: user.name, assigneeUserId: user.id, items: [] });
    }
  }
  for (const item of items) {
    const { feedback: issue } = item;
    const key = group === "stage" ? issue.stage
      : group === "priority" ? issue.priority ?? "none"
      : group === "project" ? issue.projectId ?? ""
      : issue.assigneeUserId ?? "";
    let section = groups.get(key);
    if (!section) {
      section = group === "project"
        ? { key, name: item.projectName ?? "无项目", projectId: key || null, items: [] }
        : { key, name: item.assigneeName, assigneeUserId: key || null, items: [] };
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

export type MoveAction = Extract<FeedbackBulkInput["action"], {
  type: "setStatus" | "setPriority" | "setAssignee" | "setProject";
}>;

export function groupAction(group: IssueGroup): MoveAction {
  if (group.stage) return { type: "setStatus", stage: group.stage };
  if (group.priority !== undefined) return { type: "setPriority", priority: group.priority };
  if (group.projectId !== undefined) return { type: "setProject", projectId: group.projectId };
  return { type: "setAssignee", assigneeUserId: group.assigneeUserId ?? null };
}

export function movedIssue(issue: FeedbackWebIssue, action: MoveAction): FeedbackWebIssue {
  switch (action.type) {
    case "setStatus": return {
      ...issue, stage: action.stage, teamAdopted: action.stage !== "triage",
      resolution: action.stage === "closed" ? action.resolution ?? "resolved" : null,
    };
    case "setPriority": return { ...issue, priority: action.priority };
    case "setProject": return { ...issue, projectId: action.projectId, milestoneId: null };
    case "setAssignee": return { ...issue, assigneeUserId: action.assigneeUserId };
  }
}

export function optimisticItems(
  data: FeedbackIssueReadModelData,
  transform: (issue: FeedbackWebIssue) => FeedbackWebIssue,
) {
  return (data.list?.items ?? []).map((item) => {
    const feedback = transform(item.feedback);
    if (feedback === item.feedback) return item;
    const assignee = feedbackIssueAssignee(feedback, data.users);
    const project = data.projects.find(candidate => candidate.id === feedback.projectId);
    return {
      ...item, feedback, labels: feedbackIssueLabels(feedback),
      projectName: project?.name ?? null,
      milestoneName: project?.milestones?.find(milestone => milestone.id === feedback.milestoneId)?.name,
      assigneeName: assignee.name, assigneeAvatarUrl: assignee.avatarUrl,
    };
  });
}
