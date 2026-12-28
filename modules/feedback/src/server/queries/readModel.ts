import type { FeedbackServerApplicationPorts } from "../applicationPorts";
import { loadExternalLinks, loadGitLabNotes, loadGitLabSyncSummaries } from "./externalLinks";
import { and, eq, ne, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import {
  buildFeedbackDashboardSummary,
  issueDateSortFields,
  feedbackIssueListCursorForFeedback,
  feedbackIssueListCursorFromText,
  feedbackIssueListStates,
  isActiveFeedbackHuman,
  type FeedbackActorSnapshot,
  type FeedbackDashboardSummary,
  type FeedbackChatSourceRef,
  type FeedbackIssueListCounts,
  type FeedbackIssueListFilters,
  type FeedbackIssueListPagination,
  type FeedbackIssueSidebarCounts,
  type FeedbackIssueSortKey,
} from "../../contracts";
import { issueFamilies, issueFamilyDetail } from "./subIssues";
import { feedback, feedbackCauseCategories } from "../../infrastructure/database/schema";
import { domainResolution, feedbackWorkflowColumns, verificationSubmittedBy } from "../../infrastructure/database/feedbackSnapshot";
import { feedbackVerificationRecipients, feedbackVerificationRole } from "../../domain/verification";
import {
  feedbackListConditions,
  feedbackDateCursorCondition,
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
  getFeedbackRowsByIdOrKey,
  getFeedbackUserViewRows,
} from "./rowLoaders";
import {
  groupFeedbackCauseCategories,
  mapFeedbackIssueListRows,
  mapFeedbackIssueRows,
} from "./rowMappers";
import type {
  FeedbackListViewer,
  FeedbackQueryDirectory,
  FeedbackReadModelDatabase,
  FeedbackReadModelIssue,
  FeedbackReadModelListOptionFacts,
  FeedbackReadModelListPage,
  FeedbackReadModelViewer,
  FeedbackRow,
} from "./types";

type GitLabRepoLookups = Pick<FeedbackServerApplicationPorts, "getGitLabRepoBinding" | "getGitLabRepoBindings">;

export async function prepareIssueQuery(
  database: FeedbackReadModelDatabase,
  input: GitLabRepoLookups & {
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
    getGitLabRepoBindings: input.getGitLabRepoBindings,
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

export async function getFeedbackSidebarCounts(
  database: FeedbackReadModelDatabase,
  teamId: string,
  viewer: FeedbackActorSnapshot | null,
  resolveActiveMemberIds?: (userIds: readonly string[]) => Promise<readonly string[]>,
): Promise<FeedbackIssueSidebarCounts> {
  const normalizedTeamId = teamId.trim();
  if (!normalizedTeamId) return { triage: 0, verification: 0 };

  const activeViewer = viewer && isActiveFeedbackHuman(viewer) && viewer.teamId === normalizedTeamId ? viewer : null;
  const pendingQuery = activeViewer
    ? database
        .select({
          id: feedback.id,
          teamId: feedback.teamId,
          stage: feedback.stage,
          assigneeUserId: feedback.assigneeUserId,
          createdByUserId: feedback.createdBy,
          verificationSubmittedBy,
        })
        .from(feedback)
        .where(and(
          eq(feedback.teamId, normalizedTeamId),
          eq(feedback.stage, "pending_verification"),
          activeViewer.role === "admin" ? undefined : eq(feedback.createdBy, activeViewer.id),
        ))
    : Promise.resolve([]);

  const [triage, pending] = await Promise.all([
    countFeedbackRows(database, [eq(feedback.teamId, normalizedTeamId), eq(feedback.stage, "triage")]),
    pendingQuery,
  ]);

  if (!activeViewer || pending.length === 0) {
    return { triage, verification: 0 };
  }

  if (activeViewer.role !== "admin") {
    const verification = pending.filter((issue) => feedbackVerificationRole(issue, activeViewer) === "reporter").length;
    return { triage, verification };
  }

  const otherCreatorIds = uniqueTexts(
    pending
      .filter((issue) => issue.createdByUserId !== activeViewer.id)
      .map((issue) => issue.createdByUserId),
  );
  const activeCreatorIds = otherCreatorIds.length > 0 && resolveActiveMemberIds
    ? await resolveActiveMemberIds(otherCreatorIds)
    : [];
  const members: FeedbackActorSnapshot[] = [
    activeViewer,
    ...activeCreatorIds
      .filter((id) => id !== activeViewer.id)
      .map((id): FeedbackActorSnapshot => ({
        authLinked: true,
        id,
        role: "member",
        status: "active",
        teamId: normalizedTeamId,
      })),
  ];
  const verification = pending.filter((issue) => feedbackVerificationRecipients(issue, members).includes(activeViewer.id)).length;
  return { triage, verification };
}

export async function getFeedbackReadModelIssue(
  database: FeedbackReadModelDatabase,
  input: GitLabRepoLookups & {
    readonly feedbackId: string;
    readonly teamId: string;
    readonly viewer?: FeedbackReadModelViewer | null;
    readonly canReadSource?: (userId: string, source: FeedbackChatSourceRef) => Promise<boolean>;
  },
): Promise<FeedbackReadModelIssue | null> {
  const feedbackId = input.feedbackId.trim();
  if (!feedbackId) return null;
  const feedbackRows = await getFeedbackRowsByIdOrKey(database, input.teamId, feedbackId);
  const row = feedbackRows[0];
  if (!row) return null;
  const ids = [row.id];
  const { teamId, viewer = null } = input;
  const [causeRows, activityRows, relationRows, reportAttachmentRows, userViewRows, external, sync, gitlabNotes] = await Promise.all([
    getFeedbackCauseRows(database, ids),
    getFeedbackActivityRows(database, ids),
    getFeedbackRelationRows(database, teamId, ids),
    getFeedbackReportAttachmentRows(database, ids),
    getFeedbackUserViewRows(database, teamId, ids, viewer?.id),
    loadExternalLinks(database, teamId, ids),
    loadGitLabSyncSummaries(database, teamId, ids, input.getGitLabRepoBinding, input.getGitLabRepoBindings),
    loadGitLabNotes(database, teamId, row.id),
  ]);
  const [issue] = mapFeedbackIssueRows({
    activityRows, causeRows, feedbackRows, relationRows, reportAttachmentRows, userViewRows, viewer,
  });
  const family = await issueFamilyDetail(database, row);
  const source = row.sourceRef;
  const accessible = source && viewer && await input.canReadSource?.(viewer.id, source);
  return {
    ...issue,
    ...family,
    externalLinks: external.byFeedbackId.get(row.id) ?? [],
    gitlabSync: sync.get(row.id) ?? null,
    gitlabNotes,
    sourceRef: !source ? null : accessible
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

async function getFeedbackReadModelListPageIssues(
  database: FeedbackReadModelDatabase,
  input: GitLabRepoLookups & {
    readonly feedbackRows: readonly FeedbackRow[];
    readonly teamId: string;
    readonly viewer: FeedbackReadModelViewer | null;
  },
): Promise<FeedbackReadModelIssue[]> {
  const feedbackRows = input.feedbackRows;
  const feedbackIds = feedbackRows.map((item) => item.id);
  const [families, causeRows, activitySummaries, relationRows, userViewRows, external, gitlabSyncMap] = await Promise.all([
    issueFamilies(database, input.teamId, feedbackRows),
    getFeedbackCauseRows(database, feedbackIds),
    getFeedbackActivitySummaryRows(database, input.teamId, feedbackIds, input.viewer?.id),
    getFeedbackRelationRows(database, input.teamId, feedbackIds),
    getFeedbackUserViewRows(database, input.teamId, feedbackIds, input.viewer?.id),
    loadExternalLinks(database, input.teamId, feedbackIds, { onlyMergeRequests: true }),
    loadGitLabSyncSummaries(database, input.teamId, feedbackIds, input.getGitLabRepoBinding, input.getGitLabRepoBindings),
  ]);

  return mapFeedbackIssueListRows({
    activitySummaries,
    causeRows,
    feedbackRows,
    relationRows,
    userViewRows,
    viewer: input.viewer,
  }).map((issue) => ({
    ...issue,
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
    const dates = issueDateSortFields(input.sort);
    if (cursor.position && dates) {
      conditions.push(ne(feedback.id, cursor.feedbackId), feedbackDateCursorCondition(cursor.position, dates));
    } else {
      const cursorRow = await getFeedbackListCursorRow(database, input.teamId, cursor.feedbackId);
      if (cursorRow) conditions.push(feedbackListCursorCondition(cursorRow, input.sort));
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
  const where = and(...conditions);
  const [assigneeRows, authorRows, labelRows] = await Promise.all([
    database
      .select({ assigneeUserId: feedback.assigneeUserId })
      .from(feedback)
      .where(and(where, sql`${feedback.assigneeUserId} is not null`))
      .groupBy(feedback.assigneeUserId),
    database
      .select({ createdBy: feedback.createdBy })
      .from(feedback)
      .where(where)
      .groupBy(feedback.createdBy),
    database
      .select({ category: feedbackCauseCategories.category })
      .from(feedbackCauseCategories)
      .innerJoin(
        feedback,
        and(
          eq(feedbackCauseCategories.teamId, feedback.teamId),
          eq(feedbackCauseCategories.feedbackId, feedback.id),
        ),
      )
      .where(where)
      .groupBy(feedbackCauseCategories.category),
  ]);

  return {
    assigneeUserIds: uniqueTexts(assigneeRows.map((row) => row.assigneeUserId ?? "")),
    authorUserIds: uniqueTexts(authorRows.map((row) => row.createdBy)),
    labelOptions: uniqueTexts(labelRows.map((row) => row.category))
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
