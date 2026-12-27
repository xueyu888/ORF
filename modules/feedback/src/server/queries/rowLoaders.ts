import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { feedbackWorkflowColumns } from "../../infrastructure/database/feedbackSnapshot";
import { feedbackNumberFromKey } from "../../contracts/links";
import {
  feedback,
  feedbackActivityEvents,
  feedbackCauseCategories,
  feedbackRelations,
  feedbackReportAttachments,
  feedbackUserViews,
} from "../../infrastructure/database/schema";
import type {
  FeedbackDashboardSummaryRow,
  FeedbackReadModelDatabase,
} from "./types";

export type FeedbackActivityAggregateRow = {
  readonly feedbackId: string;
  readonly lastActivitySequence: number;
  readonly lastActivityByUserId: string | null;
  readonly lastOtherActivitySequence: number;
};

export async function getFeedbackDashboardSummaryRows(
  database: FeedbackReadModelDatabase,
  storageScopeId: string,
): Promise<FeedbackDashboardSummaryRow[]> {
  return database
    .select({
      assigneeUserId: feedback.assigneeUserId,
      description: feedback.description,
      id: feedback.id,
      impact: feedback.impact,
      resolution: feedback.resolution,
      stage: feedback.stage,
      title: feedback.title,
      updatedAt: feedback.updatedAt,
    })
    .from(feedback)
    .where(and(eq(feedback.teamId, storageScopeId), inArray(feedback.stage, ["open", "in_progress", "pending_verification"])))
    .orderBy(desc(feedback.updatedAt), desc(feedback.createdAt), desc(feedback.id));
}

export async function getFeedbackListCursorRow(database: FeedbackReadModelDatabase, teamId: string, feedbackId: string) {
  const [row] = await database
    .select(feedbackWorkflowColumns)
    .from(feedback)
    .where(and(eq(feedback.teamId, teamId), eq(feedback.id, feedbackId)));
  return row ?? null;
}

export async function getFeedbackRowsByIdOrKey(
  database: FeedbackReadModelDatabase,
  storageScopeId: string,
  idOrKey: string,
) {
  const number = feedbackNumberFromKey(idOrKey);
  const byId = eq(feedback.id, idOrKey);
  const byNumber = number === null ? undefined : eq(feedback.issueNumber, number);
  return database
    .select(feedbackWorkflowColumns)
    .from(feedback)
    .where(and(eq(feedback.teamId, storageScopeId), or(byId, byNumber)))
    .orderBy(desc(byId))
    .limit(1);
}

export async function getFeedbackCauseRows(database: FeedbackReadModelDatabase, feedbackIssueIds: string[]) {
  if (feedbackIssueIds.length === 0) return [];
  return database
    .select()
    .from(feedbackCauseCategories)
    .where(sql`${feedbackCauseCategories.feedbackId} = any(${sql.param(feedbackIssueIds)}::text[])`);
}

export async function getFeedbackActivityRows(database: FeedbackReadModelDatabase, feedbackIssueIds: string[]) {
  if (feedbackIssueIds.length === 0) return [];
  return database
    .select()
    .from(feedbackActivityEvents)
    .where(sql`${feedbackActivityEvents.feedbackId} = any(${sql.param(feedbackIssueIds)}::text[])`);
}

export async function getFeedbackActivitySummaryRows(
  database: FeedbackReadModelDatabase,
  teamId: string,
  feedbackIssueIds: string[],
  viewerUserId?: string | null,
): Promise<FeedbackActivityAggregateRow[]> {
  if (feedbackIssueIds.length === 0) return [];
  const normalizedViewerUserId = viewerUserId?.trim() || null;
  return database
    .select({
      feedbackId: feedbackActivityEvents.feedbackId,
      lastActivitySequence: sql<number>`coalesce(max(${feedbackActivityEvents.sequence}), 0)`.mapWith(Number),
      lastActivityByUserId: sql<string | null>`(array_agg(${feedbackActivityEvents.actorUserId}::text order by ${feedbackActivityEvents.sequence} desc))[1]`,
      lastOtherActivitySequence: normalizedViewerUserId
        ? sql<number>`coalesce(max(${feedbackActivityEvents.sequence}) filter (where ${feedbackActivityEvents.actorUserId}::text is distinct from ${normalizedViewerUserId}), 0)`.mapWith(Number)
        : sql<number>`0`.mapWith(Number),
    })
    .from(feedbackActivityEvents)
    .where(and(
      eq(feedbackActivityEvents.teamId, teamId),
      sql`${feedbackActivityEvents.feedbackId} = any(${sql.param(feedbackIssueIds)}::text[])`,
      sql`(${feedbackActivityEvents.activityType} <> 'feedback.metadata.changed' or ${feedbackActivityEvents.payload}->>'field' is distinct from 'externalLink')`,
    ))
    .groupBy(feedbackActivityEvents.feedbackId);
}

export async function getFeedbackReportAttachmentRows(database: FeedbackReadModelDatabase, feedbackIssueIds: string[]) {
  if (feedbackIssueIds.length === 0) return [];
  return database
    .select()
    .from(feedbackReportAttachments)
    .where(sql`${feedbackReportAttachments.feedbackId} = any(${sql.param(feedbackIssueIds)}::text[])`);
}

export async function getFeedbackRelationRows(
  database: FeedbackReadModelDatabase,
  teamId: string,
  feedbackIssueIds: string[],
) {
  if (feedbackIssueIds.length === 0) return [];
  return database
    .select()
    .from(feedbackRelations)
    .where(and(
      eq(feedbackRelations.teamId, teamId),
      or(
        sql`${feedbackRelations.sourceFeedbackId} = any(${sql.param(feedbackIssueIds)}::text[])`,
        sql`${feedbackRelations.targetFeedbackId} = any(${sql.param(feedbackIssueIds)}::text[])`,
      ),
    ));
}

export async function getFeedbackUserViewRows(
  database: FeedbackReadModelDatabase,
  teamId: string,
  feedbackIssueIds: string[],
  viewerUserId: string | null | undefined,
) {
  const normalizedViewerUserId = viewerUserId?.trim();
  if (!normalizedViewerUserId || feedbackIssueIds.length === 0) return [];
  return database
    .select({
      feedbackId: feedbackUserViews.feedbackId,
      lastSeenSequence: feedbackUserViews.lastSeenSequence,
    })
    .from(feedbackUserViews)
    .where(
      and(
        eq(feedbackUserViews.teamId, teamId),
        eq(feedbackUserViews.userId, normalizedViewerUserId),
        sql`${feedbackUserViews.feedbackId} = any(${sql.param(feedbackIssueIds)}::text[])`,
      ),
    );
}
