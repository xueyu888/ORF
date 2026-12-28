import { z } from "zod";
import {
  defaultFeedbackIssueListFilters, feedbackIssueListFiltersFromInput, feedbackIssueListStates,
  feedbackIssueSortKeys, issueDatePresence, issueDateSortFields, issueDueFilters, parseFeedbackIssueListQuery, type FeedbackIssueListFilterInput,
} from "./issueList";
import { feedbackImpactValues, feedbackPriorityValues, feedbackResolutionValues, feedbackStageValues } from "./values";

const term = z.string().trim().min(1);
const view = z.enum([...feedbackIssueListStates, "my_assigned", "my_verification"]);
const columns = z.enum(["priority", "key", "labels", "project", "startDate", "dueDate", "closedAt", "assignee", "time"]);
// Accept filter names at the boundary. Store and enumerate the actual issue column keys.
export const issueColumnSchema = Object.assign(z.preprocess(
  key => key === "start" ? "startDate" : key === "completed" ? "closedAt" : key, columns,
), { options: columns.options });
export const issueDisplaySchema = z.strictObject({
  layout: z.enum(["list", "board"]).optional(),
  group: z.enum(["stage", "priority", "project", "assignee", "none"]).optional(),
  split: z.boolean().optional(),
  triageColumn: z.enum(["auto", "show", "hide"]).optional(),
  sourceRoute: z.enum(["/issues", "/triage", "/my-issues"]).optional(),
  hiddenColumns: z.array(issueColumnSchema).optional(),
});
const savedFilters = z.strictObject({
  display: issueDisplaySchema.optional(),
  start: z.enum(issueDatePresence).optional(),
  completed: z.enum(issueDatePresence).optional(),
  due: z.enum(issueDueFilters).optional(),
  view: view.optional(),
  state: view.optional(),
  project: term.optional(),
  assignee: term.optional(),
  author: term.optional(),
  label: term.optional(),
  stage: z.enum(feedbackStageValues).optional(),
  priority: z.enum([...feedbackPriorityValues, "none", "untriaged"]).optional(),
  resolution: z.enum(feedbackResolutionValues).optional(),
  impact: z.enum(feedbackImpactValues).optional(),
}).refine((filters) => !filters.view || !filters.state, "请只指定一个视图");

// v0.1.55 saved this retired filter in filters_json. Keep other unknown keys invalid.
export const issueSavedFiltersSchema = z.preprocess(value => {
  if (!value || typeof value !== "object" || !("kind" in value)) return value;
  const { kind, ...filters } = value;
  return filters;
}, savedFilters);

export type IssueSavedFilters = z.infer<typeof issueSavedFiltersSchema>;

const savedViewFields = z.strictObject({
  scope: z.enum(["personal", "team"]),
  name: term,
  queryText: z.string().trim(),
  filtersJson: issueSavedFiltersSchema,
  sortKey: z.enum(feedbackIssueSortKeys),
});

export const createIssueViewSchema = savedViewFields.extend({
  scope: savedViewFields.shape.scope.default("personal"),
  queryText: savedViewFields.shape.queryText.default(""),
  filtersJson: savedViewFields.shape.filtersJson.default({}),
  sortKey: savedViewFields.shape.sortKey.default(defaultFeedbackIssueListFilters.sort),
});
export const updateIssueViewSchema = savedViewFields.partial().refine((changes) => Object.keys(changes).length > 0);

export type IssueViewInput = z.infer<typeof createIssueViewSchema>;
export type IssueViewChanges = z.infer<typeof updateIssueViewSchema>;
export type IssueSavedView = IssueViewInput & {
  id: string;
  ownerUserId: string;
  teamId: string;
  createdAt: string;
  updatedAt: string;
};

export function issueFiltersFromView(view: IssueViewInput): FeedbackIssueListFilterInput {
  const { display, ...filters } = view.filtersJson;
  return {
    ...filters,
    ...(!filters.state && !filters.view ? { view: "all" } : {}),
    q: view.queryText,
    sort: view.sortKey,
  };
}

export function requiresExtendedIssueView(view: Pick<IssueViewInput, "queryText" | "filtersJson" | "sortKey">) {
  const filters = feedbackIssueListFiltersFromInput({ ...view.filtersJson, q: view.queryText, sort: view.sortKey });
  const parsed = parseFeedbackIssueListQuery(filters.query);
  return filters.sort === "manual" || Boolean(issueDateSortFields(filters.sort)) || parsed.requiresExtendedView
    || filters.start !== "All" || filters.completed !== "All" || filters.due !== "All";
}

export type IssueTrendPoint = {
  date: string;
  created: number;
  resolved: number;
  reopened: number;
};

export type IssueInsights = {
  matchedCount: number;
  triage: { count: number; averageHours: number | null; medianHours: number | null };
  inProgress: { count: number; stalledOver7Days: number };
  pendingVerification: { count: number; measuredCount: number; averageHours: number | null };
  days: 14 | 30;
  activityStartAt: string | null;
  trend: IssueTrendPoint[];
  workload: { userId: string; todo: number; inProgress: number; pendingVerification: number }[];
};
