import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import {
  feedbackImpactLabel,
  issueDueWindow,
  feedbackImpactValues,
  feedbackPriorityLabel,
  feedbackResolutionLabel,
  feedbackStageLabel,
  parseFeedbackIssueListQuery,
  priorityRank,
  type FeedbackIssueListFilters,
  type FeedbackIssueListState,
  type FeedbackIssuePriorityFilter,
  type FeedbackIssueSortKey,
} from "../../contracts";
import {
  feedback,
  feedbackActivityEvents,
  feedbackCauseCategories,
  feedbackUserViews,
  feedbackIssueNumberCounters,
  feedbackSubscriptions,
} from "../../infrastructure/database/schema";
import type { FeedbackListViewer, FeedbackQueryDirectory, FeedbackRow } from "./types";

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
      sql`${feedbackPriorityRankExpression()} > ${priorityRank(cursorRow.priority)}`,
      and(sql`${feedbackPriorityRankExpression()} = ${priorityRank(cursorRow.priority)}`, feedbackListUpdatedDescCursorCondition(cursorRow)),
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

export function feedbackListConditions(
  teamId: string,
  filters: FeedbackIssueListFilters,
  viewer: FeedbackListViewer | null,
  directory: FeedbackQueryDirectory,
) {
  const conditions: SQL[] = [eq(feedback.teamId, teamId)];
  const parsedQuery = parseFeedbackIssueListQuery(filters.query);
  for (const number of parsedQuery.issueNumbers) conditions.push(eq(feedback.issueNumber, number));
  if (parsedQuery.unassigned) conditions.push(isNull(feedback.assigneeUserId));
  const { today, through } = issueDueWindow(new Date());
  for (const term of parsedQuery.dueTerms) {
    if (term === "none") conditions.push(isNull(feedback.dueDate));
    else if (term === "soon") conditions.push(sql`${feedback.stage} <> 'closed' and ${feedback.dueDate} between ${today} and ${through}`);
    else if (term === "overdue") conditions.push(sql`${feedback.stage} <> 'closed' and ${feedback.dueDate} < ${today}`);
    else conditions.push(sql`false`);
  }
  if (filters.projectId !== "All") parsedQuery.projectTerms.push(filters.projectId);
  if (filters.assigneeUserId !== "All") parsedQuery.assigneeTerms.push(filters.assigneeUserId);
  if (filters.authorUserId !== "All") parsedQuery.authorTerms.push(filters.authorUserId);
  pushCondition(conditions, feedbackListLabelCondition(filters.cause));
  if (filters.impact !== "All") conditions.push(eq(feedback.impact, filters.impact));
  pushCondition(conditions, feedbackListPriorityFilterCondition(filters.priority));
  if (filters.resolution !== "All") conditions.push(eq(feedback.resolution, filters.resolution));
  if (filters.stage !== "All") conditions.push(eq(feedback.stage, filters.stage));
  conditions.push(...feedbackListTextConditions(parsedQuery.text));

  // Resolve against this team's directory first. Unknown names match nothing,
  // and a shared name selects all of its IDs without guessing between members.
  for (const term of parsedQuery.assigneeTerms) {
    conditions.push(inArray(feedback.assigneeUserId, directoryIds(directory.users, term, viewer)));
  }
  for (const term of parsedQuery.authorTerms) {
    conditions.push(inArray(feedback.createdBy, directoryIds(directory.users, term, viewer)));
  }
  for (const term of parsedQuery.projectTerms) {
    conditions.push(["unassigned", "none", "null", "未归属", "无项目"].includes(normalizeFeedbackListSearchText(term))
      ? isNull(feedback.projectId)
      : inArray(feedback.projectId, directoryIds(directory.projects, term)));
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
  pushCondition(conditions, feedbackListStateTermsCondition(parsedQuery.stateTerms, viewer));
  return {
    base: conditions,
    selected: [...conditions, feedbackListStateCondition(filters.listState, viewer)],
    sort: parsedQuery.sort ?? filters.sort,
  };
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
  if (state === "triage") return eq(feedback.stage, "triage");
  if (state === "legacy_review") {
    return sql`${feedback.stage} = 'open' and ${feedback.priority} is null and ${feedback.issueNumber} <= (
      select ${feedbackIssueNumberCounters.legacyMaxNumber} from ${feedbackIssueNumberCounters}
      where ${feedbackIssueNumberCounters.teamId} = ${feedback.teamId}
    )`;
  }
  if (state === "my_created") return viewerUserId ? eq(feedback.createdBy, viewerUserId) : sql`false`;
  if (state === "my_subscribed") {
    return viewerUserId ? sql`exists (
      select 1 from ${feedbackSubscriptions}
      where ${feedbackSubscriptions.teamId} = ${feedback.teamId}
        and ${feedbackSubscriptions.feedbackId} = ${feedback.id}
        and ${feedbackSubscriptions.userId} = ${viewerUserId}
        and ${feedbackSubscriptions.mode} = 'subscribed'
    )` : sql`false`;
  }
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

function directoryIds(entries: readonly { id: string; name: string }[], term: string, viewer?: FeedbackListViewer | null) {
  const normalized = normalizeFeedbackListSearchText(term);
  if (viewer !== undefined && normalized === "me") return viewer ? [viewer.id] : [];
  const byId = entries.find((entry) => normalizeFeedbackListSearchText(entry.id) === normalized);
  if (byId) return [byId.id];
  return entries.filter((entry) => normalizeFeedbackListSearchText(entry.name) === normalized).map((entry) => entry.id);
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
  if (["untriaged", "none", "null", "未分诊", "无优先级"].some((value) => normalizeFeedbackListSearchText(value).includes(normalizedTerm))) {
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
  return matchingStages.length > 0 ? inArray(feedback.stage, matchingStages) : null;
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
