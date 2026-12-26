import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import {
  feedback,
  feedbackActivityEvents,
  feedbackCauseCategories,
  feedbackRelations,
  feedbackReportAttachments,
  feedbackUserViews,
} from "../../infrastructure/database/schema";
import type {
  FeedbackActivitySummaryRow,
  FeedbackDashboardSummaryRow,
  FeedbackReadModelDatabase,
} from "./types";

export async function getFeedbackRows(database: FeedbackReadModelDatabase, storageScopeId: string) {
  return database
    .select()
    .from(feedback)
    .where(eq(feedback.teamId, storageScopeId))
    .orderBy(desc(feedback.updatedAt), desc(feedback.createdAt), desc(feedback.id));
}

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
    .select()
    .from(feedback)
    .where(and(eq(feedback.teamId, teamId), eq(feedback.id, feedbackId)));
  return row ?? null;
}

export async function getFeedbackRowsByIdOrKey(
  database: FeedbackReadModelDatabase,
  storageScopeId: string,
  idOrKey: string,
) {
  const byId = eq(feedback.id, idOrKey);
  const issueNumber = /^ORF-([1-9]\d*)$/i.exec(idOrKey)?.[1];
  // 0103 尚无 issue_number，读取整行的 JSON 键会得到 NULL。旧主键始终优先。
  const byNumber = issueNumber ? sql`to_jsonb(${feedback}) ->> 'issue_number' = ${issueNumber}` : undefined;
  return database
    .select()
    .from(feedback)
    .where(and(eq(feedback.teamId, storageScopeId), or(byId, byNumber)))
    .orderBy(desc(byId))
    .limit(1);
}

export async function getFeedbackCauseRows(database: FeedbackReadModelDatabase, feedbackIssueIds: string[]) {
  if (feedbackIssueIds.length === 0) return [];
  return database.select().from(feedbackCauseCategories).where(inArray(feedbackCauseCategories.feedbackId, feedbackIssueIds));
}

export async function getFeedbackActivityRows(database: FeedbackReadModelDatabase, feedbackIssueIds: string[]) {
  if (feedbackIssueIds.length === 0) return [];
  return database.select().from(feedbackActivityEvents).where(inArray(feedbackActivityEvents.feedbackId, feedbackIssueIds));
}

export async function getFeedbackActivitySummaryRows(
  database: FeedbackReadModelDatabase,
  feedbackIssueIds: string[],
): Promise<FeedbackActivitySummaryRow[]> {
  if (feedbackIssueIds.length === 0) return [];
  return database
    .select({
      actorUserId: feedbackActivityEvents.actorUserId,
      feedbackId: feedbackActivityEvents.feedbackId,
      sequence: feedbackActivityEvents.sequence,
    })
    .from(feedbackActivityEvents)
    .where(inArray(feedbackActivityEvents.feedbackId, feedbackIssueIds));
}

export async function getFeedbackReportAttachmentRows(database: FeedbackReadModelDatabase, feedbackIssueIds: string[]) {
  if (feedbackIssueIds.length === 0) return [];
  return database.select().from(feedbackReportAttachments).where(inArray(feedbackReportAttachments.feedbackId, feedbackIssueIds));
}

export async function getFeedbackRelationRows(database: FeedbackReadModelDatabase, feedbackIssueIds: string[]) {
  if (feedbackIssueIds.length === 0) return [];
  return database
    .select()
    .from(feedbackRelations)
    .where(or(inArray(feedbackRelations.sourceFeedbackId, feedbackIssueIds), inArray(feedbackRelations.targetFeedbackId, feedbackIssueIds)));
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
        inArray(feedbackUserViews.feedbackId, feedbackIssueIds),
      ),
    );
}
