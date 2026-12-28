import { and, asc, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import {
  activeIssueStages,
  gitLabIssueSearch,
  issueDateSortFields,
  issueDueWindow,
  resolveIssueTerms,
  parseFeedbackIssueListQuery,
  priorityRank,
  type FeedbackIssueDatePosition,
  type FeedbackIssueListFilters,
  type FeedbackIssueListState,
  type FeedbackIssueSortKey,
} from "../../contracts";
import {
  feedback,
  feedbackActivityEvents,
  feedbackCauseCategories,
  feedbackGitLabIssues,
  feedbackUserViews,
  feedbackIssueNumberCounters,
  feedbackSubscriptions,
} from "../../infrastructure/database/schema";
import type { FeedbackListViewer, FeedbackQueryDirectory, FeedbackRow } from "./types";

export function feedbackListOrderBy(sort: FeedbackIssueSortKey) {
  const dates = issueDateSortFields(sort);
  if (dates) {
    return [...dates.map(field => sql`${feedback[field]} asc nulls last`), asc(feedback.issueNumber)];
  }
  if (sort === "manual") {
    return [sql`${feedback.sortOrder} asc nulls last`, desc(feedback.issueNumber), desc(feedback.id)];
  }
  if (sort === "priority") {
    return [asc(feedbackPriorityRankExpression()), desc(feedback.updatedAt), desc(feedback.createdAt), desc(feedback.id)];
  }
  if (sort === "created-desc") {
    return [desc(feedback.createdAt), desc(feedback.id)];
  }
  return [desc(feedback.updatedAt), desc(feedback.createdAt), desc(feedback.id)];
}

export function feedbackDateCursorCondition(
  cursorRow: FeedbackIssueDatePosition, dates: NonNullable<ReturnType<typeof issueDateSortFields>>,
) {
  // PostgreSQL row comparisons stop on NULL. Walk the same NULLS LAST keys from the unique tie-breaker.
  return dates.reduceRight<SQL>((later, field) => {
    const column = feedback[field];
    const value = cursorRow[field];
    return value === null ? and(isNull(column), later)!
      : or(isNull(column), sql`${column} > ${value}`, and(eq(column, value), later))!;
  }, sql`${feedback.issueNumber} > ${cursorRow.issueNumber}`);
}

export function feedbackListCursorCondition(cursorRow: FeedbackRow, sort: FeedbackIssueSortKey): SQL<unknown> {
  const dates = issueDateSortFields(sort);
  if (dates) return feedbackDateCursorCondition(cursorRow, dates);
  if (sort === "manual") {
    const later = sql`(${feedback.issueNumber}, ${feedback.id}) < (${cursorRow.issueNumber}, ${cursorRow.id})`;
    if (cursorRow.sortOrder === null) return and(isNull(feedback.sortOrder), later)!;
    const rank = cursorRow.sortOrder.toString();
    return or(isNull(feedback.sortOrder), sql`${feedback.sortOrder} > ${rank}::bigint`,
      and(sql`${feedback.sortOrder} = ${rank}::bigint`, later))!;
  }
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
  if (parsedQuery.issueNumbers.length) conditions.push(inArray(feedback.issueNumber, parsedQuery.issueNumbers));
  const { today, through } = issueDueWindow(new Date());
  conditions.push(...feedbackListTextConditions(parsedQuery.text));
  const resolved = resolveIssueTerms(filters, parsedQuery, directory, viewer?.id);
  if (resolved.unknown) conditions.push(sql`false`);
  for (const term of resolved.groups) {
    if (term.field === "startDate" || term.field === "dueDate" || term.field === "closedAt") {
      const column = feedback[term.field];
      const match = or(...term.matches.map(value => {
        if (value === "set") return isNotNull(column);
        if (value === "none") return isNull(column);
        if (value === "soon") return sql`${feedback.stage} <> 'closed' and ${column} between ${today} and ${through}`;
        return sql`${feedback.stage} <> 'closed' and ${column} < ${today}`;
      })) ?? sql`false`;
      conditions.push(term.negated ? sql`(${match}) is not true` : match);
      continue;
    }
    if (term.field === "causeCategories") {
      const exists = or(...term.matches.filter(value => value !== null).map(feedbackCauseTermCondition)) ?? sql`false`;
      conditions.push(term.negated ? sql`not ${exists}` : exists);
      continue;
    }
    const expr = term.field === "resolution"
      ? sql`(case when ${feedback.stage} = 'pending_verification' and ${feedback.resolution} = 'unspecified' then null else ${feedback.resolution} end)`
      : feedback[term.field];
    const values = term.matches.filter(value => value !== null);
    const match = or(term.matches.includes(null) ? isNull(expr) : undefined,
      values.length ? inArray(sql`${expr}`, values) : undefined) ?? sql`false`;
    // NULL belongs to the complement of every non-null predicate.
    conditions.push(term.negated ? sql`(${match}) is not true` : match);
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
  if (state === "open") return inArray(feedback.stage, activeIssueStages);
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
    .map(feedbackTextCondition);
}

export function feedbackTextCondition(term: string) {
  const pattern = feedbackListLikePattern(term);
  const external = gitLabIssueSearch(term);
  const link = feedbackGitLabIssues;
  return or(
    sql`${feedback.id} ilike ${pattern} escape '\\'`,
    sql`${feedback.title} ilike ${pattern} escape '\\'`,
    sql`${feedback.description} ilike ${pattern} escape '\\'`,
    external ? sql`exists (
      select 1 from ${link}
      where ${link.teamId} = ${feedback.teamId} and ${link.feedbackId} = ${feedback.id}
        and ${link.issueIid} = ${external.iid}
        and ${link.gitlabProjectPath} ilike ${feedbackListLikePattern(external.path)} escape '\\'
    )` : undefined,
  )!;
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
      and (${feedbackActivityEvents.activityType} <> 'feedback.metadata.changed'
        or ${feedbackActivityEvents.payload}->>'field' is distinct from 'externalLink')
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
