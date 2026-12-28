import { alias } from "drizzle-orm/pg-core";
import { and, count, eq, inArray, isNotNull, isNull, lte, notExists, or, sql } from "drizzle-orm";
import { feedbackNumberFromKey } from "../contracts";
import {
  feedback,
  feedbackActivityEvents as events,
  feedbackExternalLinks as links,
  feedbackGitLabIssues as issues,
  feedbackGitLabNotes as notes,
  feedbackGitLabUploadCache as uploads,
  feedbackRelations as relations,
  feedbackReportAttachments as attachments,
} from "../infrastructure/database/schema";
import type { FeedbackWriteClient, FeedbackWriteDatabase } from "./commands/types";

type GitLabRepositoryScope = Pick<typeof issues.$inferSelect, "teamId" | "instanceKey" | "gitlabProjectId">;

export async function loadGitLabUploads(
  database: Pick<FeedbackWriteClient, "select">, scope: GitLabRepositoryScope, ids: readonly string[],
) {
  if (!ids.length) return new Map<string, string>();
  const rows = await database.select({ id: uploads.attachmentId, markdown: uploads.gitlabMarkdown })
    .from(uploads).where(and(
      eq(uploads.teamId, scope.teamId),
      eq(uploads.instanceKey, scope.instanceKey),
      eq(uploads.gitlabProjectId, scope.gitlabProjectId),
      inArray(uploads.attachmentId, ids),
    ));
  return new Map(rows.map(row => [row.id, row.markdown]));
}

type FeedbackTransaction = Parameters<Parameters<FeedbackWriteDatabase["transaction"]>[0]>[0];
type ProtectedIssues = (ids: readonly string[]) => Promise<ReadonlySet<string>>;

async function uneditedMirrors(
  database: Pick<FeedbackWriteClient, "select">, scope: GitLabRepositoryScope, protectedIssues: ProtectedIssues,
  unbindCommittedAt?: string,
) {
  const repository = and(eq(issues.teamId, scope.teamId),
    eq(issues.instanceKey, scope.instanceKey), eq(issues.gitlabProjectId, scope.gitlabProjectId));
  const [{ total }] = await database.select({ total: count() }).from(issues).where(repository);
  if (!total) return { total, ids: [] };
  const child = alias(feedback, "child");
  const candidates = (ids?: string[]) => database.select({ id: feedback.id })
    .from(feedback).innerJoin(issues, eq(issues.feedbackId, feedback.id))
    .where(and(
      repository, eq(feedback.teamId, scope.teamId),
      unbindCommittedAt ? lte(issues.createdAt, unbindCommittedAt) : undefined,
      ids ? sql`${feedback.id} = any(${sql.param(ids)}::text[])` : undefined,
      eq(issues.localRevision, 0), eq(feedback.itemKind, "feedback"),
      isNull(feedback.startDate), isNull(feedback.dueDate),
      notExists(database.select({ id: child.id }).from(child).where(eq(child.parentId, feedback.id))),
      notExists(database.select({ id: relations.id }).from(relations).where(or(
        eq(relations.sourceFeedbackId, feedback.id), eq(relations.targetFeedbackId, feedback.id),
      ))),
      notExists(database.select({ id: links.id }).from(links).where(and(
        eq(links.feedbackId, feedback.id), isNotNull(links.dismissedAt),
      ))),
      notExists(database.select({ id: notes.id }).from(notes).where(and(
        eq(notes.feedbackId, feedback.id), eq(notes.source, "orf"),
      ))),
      // Local-only edits such as priority and completion time do not advance the GitLab revision.
      notExists(database.select({ id: events.id }).from(events).where(and(
        eq(events.feedbackId, feedback.id),
        sql`${events.payload}->>'source' is null`,
        inArray(events.activityType, [
          "feedback.metadata.changed", "feedback.lifecycle.changed", "feedback.relation.added", "feedback.relation.removed",
        ]),
      ))),
    ));
  // Recheck references with a fresh snapshot after concurrent writers release
  // their issue locks (including key-share locks taken by foreign keys).
  let locked: string[] | undefined;
  if (unbindCommittedAt) {
    const rows = await candidates().orderBy(sql`${feedback.id} collate "C"`).for("update");
    if (!rows.length) return { total, ids: [] };
    locked = rows.map(row => row.id);
  }
  const ids = (await candidates(locked)).map(row => row.id);
  const protectedIds = await protectedIssues(ids);
  return { total: Math.max(total, ids.length), ids: ids.filter(id => !protectedIds.has(id)) };
}

export function createFeedbackGitLabStorage(database: Pick<FeedbackWriteClient, "select" | "insert">) {
  return {
    async countUneditedIssues(scope: GitLabRepositoryScope, protectedIssues: ProtectedIssues) {
      const { total, ids } = await uneditedMirrors(database, scope, protectedIssues);
      return { cleanableIssueCount: ids.length, skippedIssueCount: total - ids.length };
    },

    async cleanupUneditedIssues(
      tx: FeedbackTransaction, scope: GitLabRepositoryScope, protectedIssues: ProtectedIssues, unbindCommittedAt: string,
    ) {
      const { total, ids } = await uneditedMirrors(tx, scope, protectedIssues, unbindCommittedAt);
      const removed = ids.length ? await tx.delete(feedback).where(and(
        eq(feedback.teamId, scope.teamId), sql`${feedback.id} = any(${sql.param(ids)}::text[])`,
      )).returning({ id: feedback.id }) : [];
      return { cleanedIssueCount: removed.length, skippedIssueCount: total - removed.length };
    },

    async listProjectGitLabSyncHealth(teamId: string) {
      // Count failed notes per issue first, so multiple notes never multiply the issue counts.
      const failures = database.select({
        feedbackId: notes.feedbackId,
        total: sql<number>`count(*)`.as("failed_notes"),
      }).from(notes).where(and(
        eq(notes.teamId, teamId), inArray(notes.deliveryState, ["failed", "uncertain"]),
      )).groupBy(notes.feedbackId).as("failures");
      const countStatus = (status: typeof issues.$inferSelect.syncStatus) =>
        sql<number>`count(*) filter (where ${issues.syncStatus} = ${status})::int`;
      const rows = await database.select({
        instanceKey: issues.instanceKey,
        gitlabProjectId: issues.gitlabProjectId,
        syncedCount: countStatus("synced"),
        pendingCount: countStatus("pending"),
        failedCount: countStatus("failed"),
        conflictCount: countStatus("conflict"),
        failedNoteCount: sql<number>`coalesce(sum(${failures.total}), 0)::int`,
      }).from(issues).leftJoin(failures, eq(failures.feedbackId, issues.feedbackId))
        .where(eq(issues.teamId, teamId)).groupBy(issues.instanceKey, issues.gitlabProjectId);
      return new Map(rows.map(({ instanceKey, gitlabProjectId, ...health }) =>
        [`${instanceKey}\0${gitlabProjectId}`, health]));
    },

    async getIssueUploadProject(teamId: string, idOrKey: string) {
      const number = feedbackNumberFromKey(idOrKey);
      const [project] = await database.select({
        instanceKey: issues.instanceKey,
        gitlabProjectId: issues.gitlabProjectId,
        gitlabProjectPath: issues.gitlabProjectPath,
      }).from(issues).innerJoin(feedback, and(eq(feedback.id, issues.feedbackId), eq(feedback.teamId, issues.teamId)))
        .where(and(eq(issues.teamId, teamId), or(
          eq(feedback.id, idOrKey), number === null ? undefined : eq(feedback.issueNumber, number),
        ))).limit(1);
      return project ?? null;
    },

    async getReportAttachments(teamId: string, ids: readonly string[]) {
      if (!ids.length) return [];
      return database.select({
        id: attachments.id, objectKey: attachments.objectKey, fileName: attachments.fileName,
        mimeType: attachments.mimeType, fileSize: attachments.fileSize,
      }).from(attachments).where(and(eq(attachments.teamId, teamId), inArray(attachments.id, ids)));
    },

    loadUploads: (scope: GitLabRepositoryScope, ids: readonly string[]) => loadGitLabUploads(database, scope, ids),

    async rememberUpload(scope: GitLabRepositoryScope, attachmentId: string, uploaded: { markdown: string; url: string }) {
      const [inserted] = await database.insert(uploads).values({
        ...scope, attachmentId, gitlabMarkdown: uploaded.markdown, gitlabUrl: uploaded.url,
      }).onConflictDoNothing().returning({ markdown: uploads.gitlabMarkdown });
      if (inserted) return inserted.markdown;
      // Concurrent workers and subsequent reconciliation must all use the first stored URL.
      const winner = (await loadGitLabUploads(database, scope, [attachmentId])).get(attachmentId);
      if (!winner) throw new Error("Missing GitLab attachment cache entry after concurrent upload");
      return winner;
    },
  };
}
