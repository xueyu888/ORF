import { loadExternalLinks, loadGitLabNotes, loadGitLabSyncSummaries } from "./externalLinks";
import { and, desc, eq, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import {
  buildFeedbackDashboardSummary,
  feedbackIssueListCursorForFeedback,
  feedbackIssueListCursorFromText,
  feedbackIssueListStates,
  type FeedbackDashboardSummary,
  type FeedbackChatSourceRef,
  type FeedbackIssueListCounts,
  type FeedbackIssueListFilters,
  type FeedbackIssueListPagination,
  type FeedbackIssueSortKey,
} from "../../contracts";
import { issueFamilies, issueFamilyDetail } from "./subIssues";
import { feedback } from "../../infrastructure/database/schema";
import { domainResolution, feedbackWorkflowColumns, verificationSubmittedBy } from "../../infrastructure/database/feedbackSnapshot";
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
  FeedbackQueryDirectory,
  FeedbackReadModelDatabase,
  FeedbackReadModelIssue,
  FeedbackReadModelListOptionFacts,
  FeedbackReadModelListPage,
  FeedbackReadModelViewer,
  FeedbackRow,
} from "./types";

export async function getFeedbackReadModelIssues(
  database: FeedbackReadModelDatabase,
  input: {
    readonly getGitLabRepoBinding?: (teamId: string, instanceKey: string, gitlabProjectId: string) => Promise<{ readonly projectId: string } | null>;
    readonly teamId: string;
    readonly viewer?: FeedbackReadModelViewer | null;
  },
): Promise<FeedbackReadModelIssue[]> {
  const feedbackRows = await getFeedbackRows(database, input.teamId);
  return getFeedbackReadModelIssuesFromRows(database, {
    feedbackRows,
    getGitLabRepoBinding: input.getGitLabRepoBinding,
    teamId: input.teamId,
    viewer: input.viewer ?? null,
  });
}

export async function prepareIssueQuery(
  database: FeedbackReadModelDatabase,
  input: {
    readonly getGitLabRepoBinding?: (teamId: string, instanceKey: string, gitlabProjectId: string) => Promise<{ readonly projectId: string } | null>;
    readonly filters: FeedbackIssueListFilters;
    readonly directory: FeedbackQueryDirectory;
    readonly teamId: string;
    readonly viewer: FeedbackReadModelViewer | null;
  },
) {
  const viewer = input.viewer ? await feedbackListViewer(database, input.viewer) : null;
  return {
    ...input,
    countsViewer: viewer,
    conditions: feedbackListConditions(input.teamId, input.filters, viewer, input.directory),
  };
}

export async function getFeedbackReadModelListPage(
  database: FeedbackReadModelDatabase,
  input: Awaited<ReturnType<typeof prepareIssueQuery>>,
  pagination: FeedbackIssueListPagination | null,
): Promise<FeedbackReadModelListPage> {
  const { conditions, teamId } = input;
  const [page, counts, totalCount, optionFacts] = await Promise.all([
    getFeedbackListPageRows(database, { conditions: conditions.selected, pagination, sort: conditions.sort, teamId }),
    getFeedbackListCounts(database, conditions.base, input.countsViewer),
    countFeedbackRows(database, [eq(feedback.teamId, teamId)]),
    getFeedbackListOptionFacts(database, conditions.base),
  ]);
  const issues = await getFeedbackReadModelListPageIssues(database, {
    feedbackRows: page.feedbackRows,
    getGitLabRepoBinding: input.getGitLabRepoBinding,
    teamId,
    viewer: input.viewer,
  });
  return {
    issues,
    facts: {
      counts,
      matchedCount: counts[input.filters.listState],
      optionFacts,
      pageInfo: page.pageInfo,
      totalCount,
    },
  };
}

export async function getFeedbackReadModelIssue(
  database: FeedbackReadModelDatabase,
  input: {
    readonly getGitLabRepoBinding?: (teamId: string, instanceKey: string, gitlabProjectId: string) => Promise<{ readonly projectId: string } | null>;
    readonly feedbackId: string;
    readonly teamId: string;
    readonly viewer?: FeedbackReadModelViewer | null;
    readonly canReadSource?: (userId: string, source: FeedbackChatSourceRef) => Promise<boolean>;
  },
): Promise<FeedbackReadModelIssue | null> {
  const feedbackId = input.feedbackId.trim();
  if (!feedbackId) return null;
  const feedbackRows = await getFeedbackRowsByIdOrKey(database, input.teamId, feedbackId);
  const [issue] = await getFeedbackReadModelIssuesFromRows(database, {
    feedbackRows,
    includeGitLabNotes: true,
    getGitLabRepoBinding: input.getGitLabRepoBinding,
    teamId: input.teamId,
    viewer: input.viewer ?? null,
  });
  if (!issue) return null;
  const { parent, subIssues, ...stats } = await issueFamilyDetail(database, feedbackRows[0]);
  const family = {
    ...stats,
    parent: parent && { ...parent, resolution: domainResolution(parent) },
    subIssues: subIssues.map(child => ({ ...child, resolution: domainResolution(child) })),
  };
  const source = feedbackRows[0].sourceRef;
  if (!source) return { ...issue, ...family, sourceRef: null };
  const accessible = input.viewer && await input.canReadSource?.(input.viewer.id, source);
  return {
    ...issue,
    ...family,
    sourceRef: accessible
      ? { kind: source.kind, channelId: source.channelId, messageId: source.messageId, accessible: true }
      : { accessible: false },
  };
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
      resolution: domainResolution(item),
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
    readonly includeGitLabNotes?: boolean;
    readonly getGitLabRepoBinding?: (teamId: string, instanceKey: string, gitlabProjectId: string) => Promise<{ readonly projectId: string } | null>;
    readonly teamId: string;
    readonly viewer: FeedbackReadModelViewer | null;
  },
): Promise<FeedbackReadModelIssue[]> {
  const feedbackRows = input.feedbackRows;
  const feedbackIds = feedbackRows.map((item) => item.id);
  const [causeRows, activityRows, relationRows, reportAttachmentRows, userViewRows, external, gitlabSyncMap, gitlabNotesMap] = await Promise.all([
    getFeedbackCauseRows(database, feedbackIds),
    getFeedbackActivityRows(database, feedbackIds),
    getFeedbackRelationRows(database, feedbackIds),
    getFeedbackReportAttachmentRows(database, feedbackIds),
    getFeedbackUserViewRows(database, input.teamId, feedbackIds, input.viewer?.id),
    loadExternalLinks(database, input.teamId, feedbackIds),
    loadGitLabSyncSummaries(database, input.teamId, feedbackIds, input.getGitLabRepoBinding),
    input.includeGitLabNotes ? loadGitLabNotes(database, input.teamId, feedbackIds) : Promise.resolve(new Map()),
  ]);

  return mapFeedbackIssueRows({
    activityRows,
    causeRows,
    feedbackRows,
    relationRows,
    reportAttachmentRows,
    userViewRows,
    viewer: input.viewer,
  }).map((issue) => ({
    ...issue,
    resolution: domainResolution(issue),
    externalLinks: external.byFeedbackId.get(issue.id) ?? [],
    gitlabSync: gitlabSyncMap.get(issue.id) ?? null,
    ...(input.includeGitLabNotes ? { gitlabNotes: gitlabNotesMap.get(issue.id) ?? [] } : {}),
  }));
}

async function getFeedbackReadModelListPageIssues(
  database: FeedbackReadModelDatabase,
  input: {
    readonly feedbackRows: readonly FeedbackRow[];
    readonly getGitLabRepoBinding?: (teamId: string, instanceKey: string, gitlabProjectId: string) => Promise<{ readonly projectId: string } | null>;
    readonly teamId: string;
    readonly viewer: FeedbackReadModelViewer | null;
  },
): Promise<FeedbackReadModelIssue[]> {
  const feedbackRows = input.feedbackRows;
  const feedbackIds = feedbackRows.map((item) => item.id);
  const [families, causeRows, activityRows, relationRows, userViewRows, external, gitlabSyncMap] = await Promise.all([
    issueFamilies(database, input.teamId, feedbackRows),
    getFeedbackCauseRows(database, feedbackIds),
    getFeedbackActivitySummaryRows(database, feedbackIds),
    getFeedbackRelationRows(database, feedbackIds),
    getFeedbackUserViewRows(database, input.teamId, feedbackIds, input.viewer?.id),
    loadExternalLinks(database, input.teamId, feedbackIds),
    loadGitLabSyncSummaries(database, input.teamId, feedbackIds, input.getGitLabRepoBinding),
  ]);

  return mapFeedbackIssueListRows({
    activityRows,
    causeRows,
    feedbackRows,
    relationRows,
    userViewRows,
    viewer: input.viewer,
  }).map((issue) => ({
    ...issue,
    resolution: domainResolution(issue),
    externalLinks: external.byFeedbackId.get(issue.id) ?? [],
    gitlabSync: gitlabSyncMap.get(issue.id) ?? null,
    parentKey: issue.parentId ? families.get(issue.parentId)?.key ?? null : null,
    subIssueStats: families.get(issue.id)?.stats,
  }));
}

// Resolve the small pending set once before filtering, counting and paging the list.
async function feedbackListViewer(database: FeedbackReadModelDatabase, viewer: FeedbackReadModelViewer): Promise<FeedbackListViewer> {
  const pending = await database.select({
    id: feedback.id,
    teamId: feedback.teamId,
    stage: feedback.stage,
    assigneeUserId: feedback.assigneeUserId,
    createdByUserId: feedback.createdBy,
    verificationSubmittedBy,
  }).from(feedback).where(and(eq(feedback.teamId, viewer.teamId), eq(feedback.stage, "pending_verification")));
  const verificationIds = pending
    .filter((issue) => feedbackVerificationRecipients(issue, viewer.members).includes(viewer.id))
    .map((issue) => issue.id);
  return { id: viewer.id, verificationIds };
}

async function getFeedbackListPageRows(
  database: FeedbackReadModelDatabase,
  input: {
    readonly conditions: readonly SQL[];
    readonly pagination: FeedbackIssueListPagination | null;
    readonly sort: FeedbackIssueSortKey;
    readonly teamId: string;
  },
) {
  const conditions = [...input.conditions];
  const cursor = feedbackIssueListCursorFromText(input.pagination?.cursor ?? null);
  if (cursor?.sort === input.sort) {
    const cursorRow = await getFeedbackListCursorRow(database, input.teamId, cursor.feedbackId);
    if (cursorRow) {
      conditions.push(feedbackListCursorCondition(cursorRow, input.sort));
    }
  }

  const query = database
    .select(feedbackWorkflowColumns)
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
  conditions: readonly SQL[],
  viewer: FeedbackListViewer | null,
): Promise<FeedbackIssueListCounts> {
  const columns = Object.fromEntries(feedbackIssueListStates.map((state) => [
    state, countFeedbackRowsWhere(feedbackListStateCondition(state, viewer)),
  ]));
  const [row] = await database.select(columns).from(feedback).where(and(...conditions));
  return Object.fromEntries(feedbackIssueListStates.map((state) => [state, numberFromCount(row?.[state])])) as FeedbackIssueListCounts;
}

async function getFeedbackListOptionFacts(
  database: FeedbackReadModelDatabase,
  conditions: readonly SQL[],
): Promise<FeedbackReadModelListOptionFacts> {
  const optionRows: FeedbackListOptionRow[] = await database
    .select({
      assigneeUserId: feedback.assigneeUserId,
      createdBy: feedback.createdBy,
      id: feedback.id,
    })
    .from(feedback)
    .where(and(...conditions))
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
