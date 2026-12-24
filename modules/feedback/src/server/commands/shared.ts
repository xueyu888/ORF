import { and, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { FeedbackCommandResult } from "../../contracts";
import type { FeedbackDomainErrorCode } from "../../domain";
import { feedback, feedbackParticipants, feedbackRelations } from "../../infrastructure/database/schema";
import type {
  FeedbackCreateReportAttachmentInput,
  FeedbackWriteActor,
  FeedbackWriteClient,
} from "./types";

export type FeedbackRow = typeof feedback.$inferSelect;
export type FeedbackParticipantDatabase = Pick<NodePgDatabase<any>, "insert">;

export function normalizeTeamId(actor: FeedbackWriteActor) {
  return actor.teamId.trim();
}

export function actorSnapshot(actor: FeedbackWriteActor, teamId: string) {
  return {
    id: actor.id,
    role: actor.role,
    status: actor.status,
    teamId,
  };
}

export function entitySnapshot(row: FeedbackRow) {
  return {
    id: row.id,
    assigneeUserId: row.assigneeUserId,
    closedAt: row.closedAt,
    closedByUserId: row.closedByUserId,
    createdByUserId: row.createdBy,
    impact: row.impact,
    priority: row.priority,
    projectId: row.projectId,
    resolution: row.resolution,
    stage: row.stage,
    teamId: row.teamId,
    version: row.version,
  };
}

export function uniqueStrings(values: readonly string[]) {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

export function normalizeCauseCategories(categories: readonly string[] | undefined) {
  if (!categories) return undefined;
  return uniqueStrings(categories);
}

export function sameStringList(left: readonly string[], right: readonly string[]) {
  if (left.length !== right.length) return false;
  return left.every((value, index) => value === right[index]);
}

export function domainErrorToCommandStatus(code: FeedbackDomainErrorCode): FeedbackCommandResult["status"] {
  if (code === "expected_version_mismatch") return "conflict";
  if (code === "forbidden" || code === "actor_inactive" || code === "actor_out_of_scope" || code === "administrative_takeover_reason_required") {
    return "forbidden";
  }
  return "invalid";
}

export function invalidReportAttachment(input: FeedbackCreateReportAttachmentInput) {
  return !input.id.trim() ||
    !input.objectKey.trim() ||
    !input.fileName.trim() ||
    !input.mimeType.trim() ||
    !Number.isFinite(input.fileSize) ||
    input.fileSize < 0;
}

export async function duplicateTargetFeedbackIds(database: FeedbackWriteClient, teamId: string, feedbackId: string) {
  const rows = await database
    .select({ targetFeedbackId: feedbackRelations.targetFeedbackId })
    .from(feedbackRelations)
    .where(
      and(
        eq(feedbackRelations.teamId, teamId),
        eq(feedbackRelations.sourceFeedbackId, feedbackId),
        eq(feedbackRelations.type, "duplicates"),
      ),
    );
  return rows.map((row) => row.targetFeedbackId);
}

export async function upsertFeedbackParticipants(
  database: FeedbackParticipantDatabase,
  input: {
    readonly feedbackId: string;
    readonly participatedAt: string;
    readonly teamId: string;
    readonly userIds: Array<string | null | undefined>;
  },
) {
  const rows = uniqueStrings(input.userIds.map((userId) => userId ?? "")).map((userId) => ({
    teamId: input.teamId,
    feedbackId: input.feedbackId,
    userId,
    firstParticipatedAt: input.participatedAt,
    lastParticipatedAt: input.participatedAt,
  }));
  if (rows.length === 0) return;

  await database
    .insert(feedbackParticipants)
    .values(rows)
    .onConflictDoUpdate({
      target: [feedbackParticipants.teamId, feedbackParticipants.feedbackId, feedbackParticipants.userId],
      set: { lastParticipatedAt: input.participatedAt },
    });
}
