import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import {
  feedbackImpactLabel,
  feedbackImpactValues,
  feedbackPriorityLabel,
  feedbackResolutionLabel,
  feedbackStageLabel,
  parseFeedbackIssueListQuery,
  type FeedbackIssueListFilters,
  type FeedbackIssueListState,
  type FeedbackIssuePriorityFilter,
  type FeedbackIssueSortKey,
  type FeedbackPriority,
  type FeedbackStage,
} from "../../contracts";
import {
  feedback,
  feedbackActivityEvents,
  feedbackCauseCategories,
  feedbackUserViews,
} from "../../infrastructure/database/schema";
import type { FeedbackListViewer, FeedbackRow } from "./types";

export function feedbackListOrderBy(sort: FeedbackIssueSortKey) {
  if (sort === "priority") {
    return [asc(feedbackPriorityRankExpression()), desc(feedback.updatedAt), desc(feedback.createdAt), desc(feedback.id)];
  }
  if (sort === "created-desc") {
    return [desc(feedback.createdAt), desc(feedback.id)];
  }
  return [desc(feedback.updatedAt), desc(feedback.createdAt), desc(feedback.id)];
}

export function feedbackListCursorCondition(cursorRow: FeedbackRow, sort: FeedbackIssueSortKey): SQL<unknown> {
  if (sort === "priority") {
    return or(
      sql`${feedbackPriorityRankExpression()} > ${feedbackPriorityRank(cursorRow.priority)}`,
      and(sql`${feedbackPriorityRankExpression()} = ${feedbackPriorityRank(cursorRow.priority)}`, feedbackListUpdatedDescCursorCondition(cursorRow)),
    ) ?? sql`false`;
  }
  if (sort === "created-desc") {
    return feedbackListCreatedDescCursorCondition(cursorRow);
  }
  return feedbackListUpdatedDescCursorCondition(cursorRow);
}

function feedbackListUpdatedDescCursorCondition(cursorRow: FeedbackRow): SQL<unknown> {
  return or(
    sql`${feedback.updatedAt} < ${cursorRow.updatedAt}`,
    and(eq(feedback.updatedAt, cursorRow.updatedAt), feedbackListCreatedDescCursorCondition(cursorRow)),
  ) ?? sql`false`;
}

function feedbackListCreatedDescCursorCondition(cursorRow: FeedbackRow): SQL<unknown> {
  return or(
    sql`${feedback.createdAt} < ${cursorRow.createdAt}`,
    and(eq(feedback.createdAt, cursorRow.createdAt), sql`${feedback.id} < ${cursorRow.id}`),
  ) ?? sql`false`;
}

function feedbackPriorityRankExpression() {
  return sql<number>`case
    when ${feedback.priority} = 'p0' then 0
    when ${feedback.priority} = 'p1' then 1
    when ${feedback.priority} = 'p2' then 2
    when ${feedback.priority} = 'p3' then 3
    else 4
  end`;
}

function feedbackPriorityRank(priority: FeedbackPriority | null) {
  if (priority === "p0") return 0;
  if (priority === "p1") return 1;
  if (priority === "p2") return 2;
  if (priority === "p3") return 3;
  return 4;
}

export function feedbackListConditions(
  input: {
    readonly filters: FeedbackIssueListFilters | null;
    readonly teamId: string;
    readonly viewer: FeedbackListViewer | null;
  },
  options: { readonly listState: FeedbackIssueListState | null },
): SQL<unknown>[] {
  const conditions: SQL<unknown>[] = [eq(feedback.teamId, input.teamId)];
  const filters = input.filters;
  if (!filters) {
    pushCondition(conditions, options.listState ? feedbackListStateCondition(options.listState, input.viewer) : null);
    return conditions;
  }

  const parsedQuery = parseFeedbackIssueListQuery(filters.query);
  pushCondition(conditions, feedbackListProjectCondition(filters.projectId));
  pushCondition(conditions, feedbackListLabelCondition(filters.cause));
  if (filters.impact !== "All") conditions.push(eq(feedback.impact, filters.impact));
  pushCondition(conditions, feedbackListPriorityFilterCondition(filters.priority));
  if (filters.resolution !== "All") conditions.push(eq(feedback.resolution, filters.resolution));
  if (filters.stage !== "All") conditions.push(feedbackStageCondition([filters.stage]));
  if (filters.assigneeUserId !== "All") conditions.push(eq(feedback.assigneeUserId, filters.assigneeUserId));
  if (filters.authorUserId !== "All") conditions.push(eq(feedback.createdBy, filters.authorUserId));

  for (const condition of feedbackListTextConditions(parsedQuery.text)) {
    conditions.push(condition);
  }
  for (const term of parsedQuery.assigneeTerms) {
    conditions.push(feedbackListAssigneeTermCondition(term) ?? sql`false`);
  }
  for (const term of parsedQuery.authorTerms) {
    conditions.push(feedbackListAuthorTermCondition(term) ?? sql`false`);
  }
  for (const term of parsedQuery.projectTerms) {
    conditions.push(feedbackListProjectTermCondition(term) ?? sql`false`);
  }
  for (const term of parsedQuery.labelTerms) {
    pushCondition(conditions, feedbackListLabelCondition(term));
  }
  for (const term of parsedQuery.impactTerms) {
    conditions.push(feedbackImpactTermCondition(term) ?? sql`false`);
  }
  for (const term of parsedQuery.priorityTerms) {
    conditions.push(feedbackPriorityTermCondition(term) ?? sql`false`);
  }
  for (const term of parsedQuery.resolutionTerms) {
    conditions.push(feedbackResolutionTermCondition(term) ?? sql`false`);
  }
  for (const term of parsedQuery.stageTerms) {
    conditions.push(feedbackStageTermCondition(term) ?? sql`false`);
  }
  pushCondition(conditions, feedbackListStateTermsCondition(parsedQuery.stateTerms, input.viewer));
  pushCondition(conditions, options.listState ? feedbackListStateCondition(options.listState, input.viewer) : null);
  return conditions;
}

export function feedbackListStateCondition(state: FeedbackIssueListState, viewer: FeedbackListViewer | null): SQL<unknown> {
  const viewerUserId = viewer?.id;
  if (state === "all") return sql`true`;
  if (state === "assigned") {
    return viewerUserId
      ? and(or(eq(feedback.stage, "open"), eq(feedback.stage, "in_progress")), eq(feedback.assigneeUserId, viewerUserId)) ?? sql`false`
      : sql`false`;
  }
  if (state === "closed") return eq(feedback.stage, "closed");
  if (state === "open") return sql`${feedback.stage} <> 'closed'`;
  if (state === "triage") return and(sql`${feedback.stage} <> 'closed'`, isNull(feedback.priority)) ?? sql`false`;
  if (state === "unread") return viewerUserId ? feedbackUnreadCondition(viewerUserId) : sql`false`;
  if (!viewer) return sql`false`;
  return and(eq(feedback.stage, "pending_verification"), inArray(feedback.id, [...viewer.verificationIds])) ?? sql`false`;
}

function feedbackListTextConditions(text: string): SQL<unknown>[] {
  return normalizeFeedbackListSearchText(text)
    .split(" ")
    .map((term) => term.trim())
    .filter(Boolean)
    .map((term) => or(
      sql`${feedback.id} ilike ${feedbackListLikePattern(term)} escape '\\'`,
      sql`${feedback.title} ilike ${feedbackListLikePattern(term)} escape '\\'`,
      sql`${feedback.description} ilike ${feedbackListLikePattern(term)} escape '\\'`,
    ) ?? sql`false`);
}

function feedbackListAssigneeTermCondition(term: string): SQL<unknown> | null {
  const normalizedTerm = normalizeFeedbackListSearchText(term);
  if (!normalizedTerm) return null;
  return sql`${feedback.assigneeUserId} ilike ${feedbackListLikePattern(normalizedTerm)} escape '\\'`;
}

function feedbackListAuthorTermCondition(term: string): SQL<unknown> | null {
  const normalizedTerm = normalizeFeedbackListSearchText(term);
  if (!normalizedTerm) return null;
  return sql`${feedback.createdBy} ilike ${feedbackListLikePattern(normalizedTerm)} escape '\\'`;
}

function feedbackListProjectTermCondition(term: string): SQL<unknown> | null {
  const normalizedTerm = normalizeFeedbackListSearchText(term);
  if (!normalizedTerm) return null;
  if (["unassigned", "none", "null", "未归属", "无项目"].some((value) => normalizeFeedbackListSearchText(value).includes(normalizedTerm))) {
    return isNull(feedback.projectId);
  }
  return sql`${feedback.projectId} ilike ${feedbackListLikePattern(normalizedTerm)} escape '\\'`;
}

function feedbackListProjectCondition(projectId: string): SQL<unknown> | null {
  if (projectId === "All") return null;
  if (projectId === "unassigned") return isNull(feedback.projectId);
  return eq(feedback.projectId, projectId);
}

function feedbackListPriorityFilterCondition(priority: FeedbackIssuePriorityFilter): SQL<unknown> | null {
  if (priority === "All") return null;
  if (priority === "untriaged") return isNull(feedback.priority);
  return eq(feedback.priority, priority);
}

function feedbackListLabelCondition(term: string): SQL<unknown> | null {
  if (term === "All") return null;
  const normalizedTerm = normalizeFeedbackListSearchText(term);
  if (!normalizedTerm) return null;
  return feedbackCauseTermCondition(normalizedTerm);
}

function feedbackCauseTermCondition(normalizedTerm: string): SQL<unknown> {
  return sql`exists (
    select 1
    from ${feedbackCauseCategories}
    where ${feedbackCauseCategories.teamId} = ${feedback.teamId}
      and ${feedbackCauseCategories.feedbackId} = ${feedback.id}
      and ${feedbackCauseCategories.category} ilike ${feedbackListLikePattern(normalizedTerm)} escape '\\'
  )`;
}

function feedbackImpactTermCondition(term: string): SQL<unknown> | null {
  const normalizedTerm = normalizeFeedbackListSearchText(term);
  if (!normalizedTerm) return null;
  const matchingImpacts = feedbackImpactValues.filter((impact) =>
    normalizeFeedbackListSearchText(impact).includes(normalizedTerm) ||
    normalizeFeedbackListSearchText(feedbackImpactLabel[impact]).includes(normalizedTerm),
  );
  return matchingImpacts.length > 0 ? inArray(feedback.impact, matchingImpacts) : null;
}

function feedbackPriorityTermCondition(term: string): SQL<unknown> | null {
  const normalizedTerm = normalizeFeedbackListSearchText(term);
  if (!normalizedTerm) return null;
  const matchingPriorities = feedbackListKeysMatchingTerm(feedbackPriorityLabel, normalizedTerm);
  const conditions: SQL<unknown>[] = [];
  if (["untriaged", "none", "null", "未分诊"].some((value) => normalizeFeedbackListSearchText(value).includes(normalizedTerm))) {
    conditions.push(isNull(feedback.priority));
  }
  if (matchingPriorities.length > 0) conditions.push(inArray(feedback.priority, matchingPriorities));
  return or(...conditions) ?? null;
}

function feedbackResolutionTermCondition(term: string): SQL<unknown> | null {
  const normalizedTerm = normalizeFeedbackListSearchText(term);
  if (!normalizedTerm) return null;
  const matchingResolutions = feedbackListKeysMatchingTerm(feedbackResolutionLabel, normalizedTerm);
  const conditions: SQL<unknown>[] = [];
  if (["none", "null", "无结论"].some((value) => normalizeFeedbackListSearchText(value).includes(normalizedTerm))) {
    conditions.push(isNull(feedback.resolution));
  }
  if (matchingResolutions.length > 0) conditions.push(inArray(feedback.resolution, matchingResolutions));
  return or(...conditions) ?? null;
}

function feedbackStageTermCondition(term: string): SQL<unknown> | null {
  const normalizedTerm = normalizeFeedbackListSearchText(term);
  if (!normalizedTerm) return null;
  const matchingStages = feedbackListKeysMatchingTerm(feedbackStageLabel, normalizedTerm);
  return matchingStages.length > 0 ? feedbackStageCondition(matchingStages) : null;
}

// On 0103, casting a query parameter to the missing enum value "triage" would abort the query.
function feedbackStageCondition(stages: FeedbackStage[]) {
  return stages.includes("triage") ? inArray(sql`${feedback.stage}::text`, stages) : inArray(feedback.stage, stages);
}

function feedbackListKeysMatchingTerm<T extends string>(labels: Record<T, string>, normalizedTerm: string): T[] {
  return (Object.keys(labels) as T[]).filter((key) =>
    normalizeFeedbackListSearchText(key).includes(normalizedTerm) ||
    normalizeFeedbackListSearchText(labels[key]).includes(normalizedTerm),
  );
}

function feedbackListStateTermsCondition(
  states: readonly FeedbackIssueListState[],
  viewer: FeedbackListViewer | null,
): SQL<unknown> | null {
  if (states.length === 0 || states.includes("all")) return null;
  const stateConditions = states.map((state) => feedbackListStateCondition(state, viewer));
  return or(...stateConditions) ?? sql`false`;
}

function feedbackUnreadCondition(viewerUserId: string): SQL<unknown> {
  return sql`exists (
    select 1
    from ${feedbackActivityEvents}
    left join ${feedbackUserViews}
      on ${feedbackUserViews.teamId} = ${feedback.teamId}
      and ${feedbackUserViews.feedbackId} = ${feedback.id}
      and ${feedbackUserViews.userId} = ${viewerUserId}
    where ${feedbackActivityEvents.teamId} = ${feedback.teamId}
      and ${feedbackActivityEvents.feedbackId} = ${feedback.id}
      and ${feedbackActivityEvents.actorUserId} is distinct from ${viewerUserId}
      and ${feedbackActivityEvents.sequence} > coalesce(${feedbackUserViews.lastSeenSequence}, 0)
  )`;
}

function pushCondition(conditions: SQL<unknown>[], condition: SQL<unknown> | null | undefined) {
  if (condition) conditions.push(condition);
}

function feedbackListLikePattern(value: string) {
  return `%${value.replace(/[\\%_]/g, "\\$&")}%`;
}

function normalizeFeedbackListSearchText(value: string) {
  return value.trim().replace(/\s+/g, " ").toLocaleLowerCase();
}
