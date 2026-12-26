import { and, desc, eq, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import {
  buildFeedbackDashboardSummary,
  feedbackIssueListCursorForFeedback,
  feedbackIssueListCursorFromText,
  feedbackIssueListEffectiveSort,
  type FeedbackDashboardSummary,
  type FeedbackIssueListCounts,
  type FeedbackIssueListFilters,
  type FeedbackIssueListPagination,
  type FeedbackIssueSortKey,
} from "../../contracts";
import { feedback } from "../../infrastructure/database/schema";
import { feedbackVerificationRecipients } from "../../domain/verification";
import {
  feedbackListConditions,
  feedbackListCursorCondition,
  feedbackListOrderBy,
  feedbackListStateCondition,
} from "./listFilters";
import {
  getFeedbackActivityRows,
  getFeedbackActivitySummaryRows,
  getFeedbackCauseRows,
  getFeedbackDashboardSummaryRows,
  getFeedbackListCursorRow,
  getFeedbackRelationRows,
  getFeedbackReportAttachmentRows,
  getFeedbackRows,
  getFeedbackRowsByIdOrKey,
  getFeedbackUserViewRows,
} from "./rowLoaders";
import {
  groupFeedbackCauseCategories,
  mapFeedbackIssueListRows,
  mapFeedbackIssueRows,
} from "./rowMappers";
import type {
  FeedbackListOptionRow,
  FeedbackListViewer,
  FeedbackReadModelDatabase,
  FeedbackReadModelIssue,
  FeedbackReadModelListOptionFacts,
  FeedbackReadModelListPage,
  FeedbackReadModelViewer,
  FeedbackRow,
} from "./types";

export async function getFeedbackReadModelIssues(
  database: FeedbackReadModelDatabase,
  input: { readonly teamId: string; readonly viewer?: FeedbackReadModelViewer | null },
): Promise<FeedbackReadModelIssue[]> {
  const feedbackRows = await getFeedbackRows(database, input.teamId);
  return getFeedbackReadModelIssuesFromRows(database, {
    feedbackRows,
    teamId: input.teamId,
    viewer: input.viewer ?? null,
  });
}

export async function getFeedbackReadModelListPage(
  database: FeedbackReadModelDatabase,
  input: {
    readonly filters?: FeedbackIssueListFilters | null;
    readonly pagination?: FeedbackIssueListPagination | null;
    readonly teamId: string;
    readonly viewer?: FeedbackReadModelViewer | null;
  },
): Promise<FeedbackReadModelListPage> {
  const queryResult = await getFeedbackListQueryRows(database, {
    filters: input.filters ?? null,
    pagination: input.pagination ?? null,
    teamId: input.teamId,
    viewer: input.viewer ? await feedbackListViewer(database, input.viewer) : null,
  });
  const issues = await getFeedbackReadModelListPageIssues(database, {
    feedbackRows: queryResult.feedbackRows,
    teamId: input.teamId,
    viewer: input.viewer ?? null,
  });

  return {
    facts: queryResult.facts,
    issues,
  };
}

export async function getFeedbackReadModelIssue(
  database: FeedbackReadModelDatabase,
  input: { readonly feedbackId: string; readonly teamId: string; readonly viewer?: FeedbackReadModelViewer | null },
): Promise<FeedbackReadModelIssue | null> {
  const feedbackId = input.feedbackId.trim();
  if (!feedbackId) return null;
  const feedbackRows = await getFeedbackRowsByIdOrKey(database, input.teamId, feedbackId);
  const [issue] = await getFeedbackReadModelIssuesFromRows(database, {
    feedbackRows,
    teamId: input.teamId,
    viewer: input.viewer ?? null,
  });
  return issue ?? null;
}

export async function getFeedbackDashboardSummary(
  database: FeedbackReadModelDatabase,
  input: { readonly teamId: string },
): Promise<FeedbackDashboardSummary> {
  const feedbackRows = await getFeedbackDashboardSummaryRows(database, input.teamId);
  const causeRows = await getFeedbackCauseRows(database, feedbackRows.map((item) => item.id));
  const causeCategoriesByFeedback = groupFeedbackCauseCategories(causeRows);

  return buildFeedbackDashboardSummary({
    feedback: feedbackRows.map((item) => ({
      assigneeUserId: item.assigneeUserId,
      causeCategories: causeCategoriesByFeedback.get(item.id) ?? [],
      description: item.description,
      id: item.id,
      impact: item.impact,
      resolution: item.resolution,
      stage: item.stage,
      title: item.title,
      updatedAt: item.updatedAt,
    })),
  });
}

async function getFeedbackReadModelIssuesFromRows(
  database: FeedbackReadModelDatabase,
  input: {
    readonly feedbackRows: readonly FeedbackRow[];
    readonly teamId: string;
    readonly viewer: FeedbackReadModelViewer | null;
  },
): Promise<FeedbackReadModelIssue[]> {
  const feedbackRows = input.feedbackRows;
  const feedbackIds = feedbackRows.map((item) => item.id);
  const [causeRows, activityRows, relationRows, reportAttachmentRows, userViewRows] = await Promise.all([
    getFeedbackCauseRows(database, feedbackIds),
    getFeedbackActivityRows(database, feedbackIds),
    getFeedbackRelationRows(database, feedbackIds),
    getFeedbackReportAttachmentRows(database, feedbackIds),
    getFeedbackUserViewRows(database, input.teamId, feedbackIds, input.viewer?.id),
  ]);

  return mapFeedbackIssueRows({
    activityRows,
    causeRows,
    feedbackRows,
    relationRows,
    reportAttachmentRows,
    userViewRows,
    viewer: input.viewer,
  });
}

async function getFeedbackReadModelListPageIssues(
  database: FeedbackReadModelDatabase,
  input: {
    readonly feedbackRows: readonly FeedbackRow[];
    readonly teamId: string;
    readonly viewer: FeedbackReadModelViewer | null;
  },
): Promise<FeedbackReadModelIssue[]> {
  const feedbackRows = input.feedbackRows;
  const feedbackIds = feedbackRows.map((item) => item.id);
  const [causeRows, activityRows, relationRows, userViewRows] = await Promise.all([
    getFeedbackCauseRows(database, feedbackIds),
    getFeedbackActivitySummaryRows(database, feedbackIds),
    getFeedbackRelationRows(database, feedbackIds),
    getFeedbackUserViewRows(database, input.teamId, feedbackIds, input.viewer?.id),
  ]);

  return mapFeedbackIssueListRows({
    activityRows,
    causeRows,
    feedbackRows,
    relationRows,
    userViewRows,
    viewer: input.viewer,
  });
}

// Resolve the small pending set once before filtering, counting and paging the list.
async function feedbackListViewer(database: FeedbackReadModelDatabase, viewer: FeedbackReadModelViewer): Promise<FeedbackListViewer> {
  const pending = await database.select({
    id: feedback.id,
    teamId: feedback.teamId,
    stage: feedback.stage,
    assigneeUserId: feedback.assigneeUserId,
    createdByUserId: feedback.createdBy,
  }).from(feedback).where(and(eq(feedback.teamId, viewer.teamId), eq(feedback.stage, "pending_verification")));
  const verificationIds = pending
    .filter((issue) => feedbackVerificationRecipients(issue, viewer.members).includes(viewer.id))
    .map((issue) => issue.id);
  return { id: viewer.id, verificationIds };
}

async function getFeedbackListQueryRows(
  database: FeedbackReadModelDatabase,
  input: {
    readonly filters: FeedbackIssueListFilters | null;
    readonly pagination: FeedbackIssueListPagination | null;
    readonly teamId: string;
    readonly viewer: FeedbackListViewer | null;
  },
) {
  const sort = input.filters ? feedbackIssueListEffectiveSort(input.filters) : "updated-desc";
  const page = await getFeedbackListPageRows(database, { ...input, sort });
  const counts = await getFeedbackListCounts(database, input);
  const totalCount = await countFeedbackRows(database, [eq(feedback.teamId, input.teamId)]);
  const optionFacts = await getFeedbackListOptionFacts(database, input);

  return {
    feedbackRows: page.feedbackRows,
    facts: {
      counts,
      matchedCount: input.filters ? counts[input.filters.listState] : counts.all,
      optionFacts,
      pageInfo: page.pageInfo,
      totalCount,
    },
  };
}

async function getFeedbackListPageRows(
  database: FeedbackReadModelDatabase,
  input: {
    readonly filters: FeedbackIssueListFilters | null;
    readonly pagination: FeedbackIssueListPagination | null;
    readonly sort: FeedbackIssueSortKey;
    readonly teamId: string;
    readonly viewer: FeedbackListViewer | null;
  },
) {
  const conditions = feedbackListConditions(input, { listState: input.filters?.listState ?? null });
  const cursor = feedbackIssueListCursorFromText(input.pagination?.cursor ?? null);
  if (cursor?.sort === input.sort) {
    const cursorRow = await getFeedbackListCursorRow(database, input.teamId, cursor.feedbackId);
    if (cursorRow) {
      conditions.push(feedbackListCursorCondition(cursorRow, input.sort));
    }
  }

  const query = database
    .select()
    .from(feedback)
    .where(and(...conditions))
    .orderBy(...feedbackListOrderBy(input.sort));
  const rows = input.pagination ? await query.limit(input.pagination.limit + 1) : await query;
  const feedbackRows = input.pagination ? rows.slice(0, input.pagination.limit) : rows;
  const hasMore = input.pagination ? rows.length > input.pagination.limit : false;
  const lastRow = feedbackRows.at(-1) ?? null;

  return {
    feedbackRows,
    pageInfo: {
      cursor: input.pagination?.cursor ?? null,
      hasMore,
      limit: input.pagination?.limit ?? null,
      nextCursor: hasMore && lastRow ? feedbackIssueListCursorForFeedback(lastRow, input.sort) : null,
    },
  };
}

async function getFeedbackListCounts(
  database: FeedbackReadModelDatabase,
  input: {
    readonly filters: FeedbackIssueListFilters | null;
    readonly teamId: string;
    readonly viewer: FeedbackListViewer | null;
  },
): Promise<FeedbackIssueListCounts> {
  const [row] = await database
    .select({
      all: sql<number>`count(*)::int`,
      assigned: countFeedbackRowsWhere(feedbackListStateCondition("assigned", input.viewer)),
      closed: countFeedbackRowsWhere(feedbackListStateCondition("closed", input.viewer)),
      open: countFeedbackRowsWhere(feedbackListStateCondition("open", input.viewer)),
      triage: countFeedbackRowsWhere(feedbackListStateCondition("triage", input.viewer)),
      unread: countFeedbackRowsWhere(feedbackListStateCondition("unread", input.viewer)),
      verification: countFeedbackRowsWhere(feedbackListStateCondition("verification", input.viewer)),
    })
    .from(feedback)
    .where(and(...feedbackListConditions(input, { listState: null })));

  return {
    all: numberFromCount(row?.all),
    assigned: numberFromCount(row?.assigned),
    closed: numberFromCount(row?.closed),
    open: numberFromCount(row?.open),
    triage: numberFromCount(row?.triage),
    unread: numberFromCount(row?.unread),
    verification: numberFromCount(row?.verification),
  };
}

async function getFeedbackListOptionFacts(
  database: FeedbackReadModelDatabase,
  input: {
    readonly filters: FeedbackIssueListFilters | null;
    readonly teamId: string;
    readonly viewer: FeedbackListViewer | null;
  },
): Promise<FeedbackReadModelListOptionFacts> {
  const optionRows: FeedbackListOptionRow[] = await database
    .select({
      assigneeUserId: feedback.assigneeUserId,
      createdBy: feedback.createdBy,
      id: feedback.id,
    })
    .from(feedback)
    .where(and(...feedbackListConditions(input, { listState: null })))
    .orderBy(desc(feedback.updatedAt), desc(feedback.createdAt), desc(feedback.id));
  const causeRows = await getFeedbackCauseRows(database, optionRows.map((row) => row.id));

  return {
    assigneeUserIds: uniqueTexts(optionRows.map((row) => row.assigneeUserId ?? "")),
    authorUserIds: uniqueTexts(optionRows.map((row) => row.createdBy)),
    labelOptions: uniqueTexts(causeRows.map((row) => row.category))
      .map((category) => ({ label: category, value: category }))
      .sort((left, right) => left.label.localeCompare(right.label, "zh-Hans-CN")),
  };
}

async function countFeedbackRows(database: FeedbackReadModelDatabase, conditions: readonly SQL<unknown>[]) {
  const [row] = await database
    .select({ count: sql<number>`count(*)::int` })
    .from(feedback)
    .where(and(...conditions));
  return numberFromCount(row?.count);
}

function countFeedbackRowsWhere(condition: SQL<unknown>) {
  return sql<number>`count(*) filter (where ${condition})::int`;
}

function numberFromCount(value: unknown) {
  return Number(value ?? 0);
}

function uniqueTexts(values: readonly string[]) {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}
