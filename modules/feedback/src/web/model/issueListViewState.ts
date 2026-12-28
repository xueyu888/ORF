import { defaultFeedbackIssueListFilters, feedbackIssueListFiltersFromInput, type FeedbackIssueListFilters } from "../../contracts/issueList";

type FeedbackWebFilterPreferenceRecord = {
  values: Record<string, string | string[]>;
  version: 1;
};

type StoredFeedbackIssueListFilterPreference = {
  query: string;
  version: 1;
};

export function feedbackIssueListUrlStateFromSearchParams(searchParams: URLSearchParams): FeedbackIssueListFilters {
  return feedbackIssueListFiltersFromInput({
    kind: searchParams.get("kind"),
    start: searchParams.get("start"),
    due: searchParams.get("due"),
    completed: searchParams.get("completed"),
    assignee: searchParams.get("assignee"),
    author: searchParams.get("author"),
    impact: searchParams.get("impact"),
    label: searchParams.get("label"),
    priority: searchParams.get("priority"),
    project: searchParams.get("project"),
    q: searchParams.get("q"),
    resolution: searchParams.get("resolution"),
    sort: searchParams.get("sort"),
    stage: searchParams.get("stage"),
    state: searchParams.get("state"),
    view: searchParams.get("view"),
  });
}

export function feedbackIssueListFilterQueryFromSearchParams(searchParams: URLSearchParams) {
  const preference = feedbackIssueListFilterPreferenceRecordFromSearchParams(searchParams);
  return new URLSearchParams(preference?.values).toString();
}

export function feedbackIssueListFilterPreferenceRecordFromSearchParams(
  searchParams: URLSearchParams,
) {
  const state = feedbackIssueListUrlStateFromSearchParams(searchParams);
  const query = state.query.trim();
  const values: Record<string, string> = {};

  for (const key of ["kind", "start", "due", "completed"] as const) {
    if (state[key] !== "All") values[key] = state[key];
  }
  if (state.projectId !== "All") values.project = state.projectId;
  if (query) values.q = query;
  if (state.listState !== "open") values.state = state.listState;
  if (state.stage !== "All") values.stage = state.stage;
  if (state.resolution !== "All") values.resolution = state.resolution;
  if (state.assigneeUserId !== "All") values.assignee = state.assigneeUserId;
  if (state.authorUserId !== "All") values.author = state.authorUserId;
  if (state.cause !== "All") values.label = state.cause;
  if (state.impact !== "All") values.impact = state.impact;
  if (state.priority !== "All") values.priority = state.priority;
  if (state.sort !== defaultFeedbackIssueListFilters.sort) values.sort = state.sort;

  return Object.keys(values).length > 0 ? { values, version: 1 as const } : null;
}

export function feedbackIssueListFilterParamsFromPreferenceRecord(
  record: FeedbackWebFilterPreferenceRecord | null | undefined,
) {
  if (!record) return null;

  const searchParams = new URLSearchParams();
  for (const key of ["kind", "start", "due", "completed", "project", "q", "state", "stage", "resolution", "assignee", "author", "label", "impact", "priority", "sort"]) {
    const value = filterPreferenceStringValue(record, key);
    if (value) searchParams.set(key, value);
  }
  const queryString = feedbackIssueListFilterQueryFromSearchParams(searchParams);
  return queryString ? new URLSearchParams(queryString) : null;
}

export function parseStoredFeedbackIssueListFilterParams(raw: string | null) {
  if (!raw) return null;

  try {
    const stored = JSON.parse(raw) as Partial<StoredFeedbackIssueListFilterPreference>;
    if (stored.version !== 1 || typeof stored.query !== "string") return null;

    const query = feedbackIssueListFilterQueryFromSearchParams(new URLSearchParams(stored.query));
    return query ? new URLSearchParams(query) : null;
  } catch {
    return null;
  }
}

function filterPreferenceStringValue(record: FeedbackWebFilterPreferenceRecord, key: string) {
  const value = record.values[key];
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) return value.find((item) => item.trim())?.trim() ?? "";
  return "";
}
