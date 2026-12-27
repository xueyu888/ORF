import { and, eq, inArray, or, sql } from "drizzle-orm";
import { feedbackNumberFromKey } from "../contracts";
import {
  feedback,
  feedbackGitLabIssues as issues,
  feedbackGitLabNotes as notes,
  feedbackGitLabUploadCache as uploads,
  feedbackReportAttachments as attachments,
} from "../infrastructure/database/schema";
import type { FeedbackWriteClient } from "./commands/types";

type UploadScope = Pick<typeof uploads.$inferSelect, "teamId" | "instanceKey" | "gitlabProjectId">;

export async function loadGitLabUploads(
  database: Pick<FeedbackWriteClient, "select">, scope: UploadScope, ids: readonly string[],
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

export function createFeedbackGitLabStorage(database: Pick<FeedbackWriteClient, "select" | "insert">) {
  return {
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

    loadUploads: (scope: UploadScope, ids: readonly string[]) => loadGitLabUploads(database, scope, ids),

    async rememberUpload(scope: UploadScope, attachmentId: string, uploaded: { markdown: string; url: string }) {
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
