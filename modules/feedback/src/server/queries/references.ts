import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { feedbackTextCondition } from "./listFilters";
import type { FeedbackScope } from "../applicationPorts";
import { feedbackIssueKey, feedbackNumberFromKey, type FeedbackReferenceSummary, type FeedbackStage, type FeedbackProjectStats } from "../../contracts";
import { domainResolution, verificationSubmittedBy } from "../../infrastructure/database/feedbackSnapshot";
import { feedback, feedbackActivityEvents, feedbackRelations } from "../../infrastructure/database/schema";

export type { FeedbackReferenceSummary } from "../../contracts";

export type FeedbackReferenceDatabase = Pick<NodePgDatabase<any>, "select">;

export type FeedbackCommentTargetReference = {
  readonly feedbackId: string;
  readonly storageScopeId: string;
  readonly title: string;
};

export type FeedbackCommentNotificationFacts = {
  readonly verificationSubmittedBy: string | null;
  readonly stage: FeedbackStage;
  readonly assigneeUserId: string | null;
  readonly createdBy: string;
  readonly projectId: string | null;
  readonly teamId: string;
  readonly title: string;
};

function uniqueFeedbackIds(feedbackIds: readonly string[]) {
  return Array.from(new Set(feedbackIds.map((value) => value.trim()).filter(Boolean))).slice(0, 100);
}

const referenceFields = {
  id: feedback.id,
  title: feedback.title,
  stage: feedback.stage,
  resolution: feedback.resolution,
  issueNumber: feedback.issueNumber,
  issueKey: sql`${feedback.issueNumber}`.mapWith(feedbackIssueKey),
};

export async function findFeedbackTeamId(
  database: FeedbackReferenceDatabase,
  feedbackId: string,
): Promise<string | null> {
  const [target] = await database.select({ teamId: feedback.teamId }).from(feedback).where(eq(feedback.id, feedbackId)).limit(1);
  return target?.teamId ?? null;
}

function normalizeReference<T extends { stage: FeedbackStage; resolution: FeedbackReferenceSummary["resolution"] }>(row: T): T {
  const resolution = domainResolution({ stage: row.stage, resolution: row.resolution ?? null });
  return resolution === row.resolution ? row : { ...row, resolution };
}

export async function getFeedbackReferences(
  database: FeedbackReferenceDatabase,
  input: { readonly feedbackIds: readonly string[]; readonly teamId: string },
): Promise<FeedbackReferenceSummary[]> {
  const teamId = input.teamId.trim();
  const ids = uniqueFeedbackIds(input.feedbackIds);
  if (!teamId || ids.length === 0) return [];

  const numbers = ids.map(feedbackNumberFromKey).filter((n) => n !== null);
  const rows = (await database
    .select(referenceFields)
    .from(feedback)
    .where(and(eq(feedback.teamId, teamId), or(inArray(feedback.id, ids), inArray(feedback.issueNumber, numbers)))))
    .map(normalizeReference);

  const byId = new Map(rows.map((row) => [row.id, row]));
  const byKey = new Map(rows.map((row) => [row.issueKey, row]));
  return [...new Set(ids.map((id) => byId.get(id) ?? byKey.get(id.toUpperCase())).filter((item) => item !== undefined))];
}

export async function listFeedbackReferences(
  database: FeedbackReferenceDatabase,
  input: { readonly limit?: number; readonly teamId: string },
): Promise<FeedbackReferenceSummary[]> {
  const teamId = input.teamId.trim();
  if (!teamId) return [];

  return (await database
    .select(referenceFields)
    .from(feedback)
    .where(eq(feedback.teamId, teamId))
    .orderBy(desc(feedback.updatedAt), desc(feedback.createdAt), feedback.id)
    .limit(Math.max(1, Math.min(120, input.limit ?? 20))))
    .map(normalizeReference);
}

export async function searchFeedbackReferences(
  database: FeedbackReferenceDatabase,
  input: { readonly feedbackIds?: readonly string[]; readonly limit?: number; readonly query: string; readonly teamId: string },
): Promise<FeedbackReferenceSummary[]> {
  const teamId = input.teamId.trim();
  const normalizedQuery = input.query.trim();
  if (!teamId || !normalizedQuery) return [];

  const number = feedbackNumberFromKey(normalizedQuery);
  return (await database
    .select({ ...referenceFields, priority: feedback.priority, projectId: feedback.projectId, assigneeUserId: feedback.assigneeUserId })
    .from(feedback)
    .where(and(
      eq(feedback.teamId, teamId),
      input.feedbackIds ? inArray(feedback.id, [...input.feedbackIds]) : undefined,
      number ? eq(feedback.issueNumber, number) : feedbackTextCondition(normalizedQuery),
    ))
    .orderBy(desc(feedback.updatedAt), desc(feedback.createdAt), feedback.id)
    .limit(Math.max(1, Math.min(120, input.limit ?? 20))))
    .map(normalizeReference);
}

export async function hasFeedbackLinkedToProject(
  database: FeedbackReferenceDatabase,
  input: { readonly projectId: string; readonly storageScopeId: string },
) {
  const [target] = await database
    .select({ id: feedback.id })
    .from(feedback)
    .where(and(eq(feedback.teamId, input.storageScopeId), eq(feedback.projectId, input.projectId)))
    .limit(1);
  return Boolean(target);
}

export async function hasFeedbackUserReference(
  database: FeedbackReferenceDatabase,
  input: {
    readonly storageScopeId: string;
    readonly userId: string;
  },
) {
  const [target] = await database
    .select({ id: feedback.id })
    .from(feedback)
    .where(and(
      eq(feedback.teamId, input.storageScopeId),
      or(
        eq(feedback.createdBy, input.userId),
        eq(feedback.updatedBy, input.userId),
        eq(feedback.assigneeUserId, input.userId),
      ),
    ))
    .limit(1);
  return Boolean(target);
}

export async function resolveFeedbackCommentTarget(
  database: FeedbackReferenceDatabase,
  feedbackId: string,
): Promise<FeedbackCommentTargetReference | null> {
  const [target] = await database
    .select({ feedbackId: feedback.id, teamId: feedback.teamId, title: feedback.title })
    .from(feedback)
    .where(eq(feedback.id, feedbackId))
    .limit(1);
  return target ? { feedbackId: target.feedbackId, storageScopeId: target.teamId, title: target.title } : null;
}

export async function lockFeedbackCommentTarget(
  database: FeedbackReferenceDatabase,
  feedbackId: string,
) {
  const [target] = await database
    .select({ id: feedback.id })
    .from(feedback)
    .where(eq(feedback.id, feedbackId))
    .limit(1)
    .for("update");
  return Boolean(target);
}

export async function getFeedbackCommentNotificationFacts(
  database: FeedbackReferenceDatabase,
  feedbackId: string,
  teamId: string,
): Promise<FeedbackCommentNotificationFacts | null> {
  const [target] = await database
    .select({
      stage: feedback.stage,
      verificationSubmittedBy,
      assigneeUserId: feedback.assigneeUserId,
      createdBy: feedback.createdBy,
      projectId: feedback.projectId,
      teamId: feedback.teamId,
      title: feedback.title,
    })
    .from(feedback)
    .where(and(eq(feedback.id, feedbackId), eq(feedback.teamId, teamId)))
    .limit(1);
  return target ?? null;
}

export function createFeedbackReferenceProvider(database: FeedbackReferenceDatabase) {
  return {
    protocolVersion: 1 as const,
    getReferences: (scope: FeedbackScope, ids: readonly string[]) =>
      getFeedbackReferences(database, { teamId: scope.storageScopeId, feedbackIds: ids }),
    getProjectStats: (scope: FeedbackScope, ids: readonly string[]) =>
      projectStats(database, scope.storageScopeId, ids, feedback.projectId),
    getMilestoneStats: (scope: FeedbackScope, ids: readonly string[]) =>
      projectStats(database, scope.storageScopeId, ids, feedback.milestoneId),
    getParticipatedIssues: (scope: FeedbackScope, userId: string, date: string) =>
      participatedIssues(database, scope.storageScopeId, userId, date),
    findTeamId: findFeedbackTeamId,
    hasProjectReference: hasFeedbackLinkedToProject,
    hasUserReference: hasFeedbackUserReference,
  };
}

async function participatedIssues(database: FeedbackReferenceDatabase, teamId: string, userId: string, date: string) {
  const start = sql`${date}::date::timestamp at time zone 'Asia/Shanghai'`;
  const end = sql`(${date}::date + 1)::timestamp at time zone 'Asia/Shanghai'`;
  const acted = database.select({ id: feedbackActivityEvents.feedbackId }).from(feedbackActivityEvents)
    .where(and(eq(feedbackActivityEvents.teamId, teamId), eq(feedbackActivityEvents.actorUserId, userId),
      sql`${feedbackActivityEvents.createdAt} >= ${start} and ${feedbackActivityEvents.createdAt} < ${end}`));
  return database.select(referenceFields).from(feedback).where(and(eq(feedback.teamId, teamId), or(
    inArray(feedback.id, acted),
    and(eq(feedback.createdBy, userId), sql`${feedback.createdAt} >= ${start} and ${feedback.createdAt} < ${end}`),
    and(eq(feedback.assigneeUserId, userId), sql`${feedback.createdAt} < ${end}`,
      sql`(${feedback.closedAt} is null or ${feedback.closedAt} >= ${start})`),
  ))).orderBy(desc(feedback.updatedAt), feedback.id);
}

async function projectStats(
  database: FeedbackReferenceDatabase, teamId: string, ids: readonly string[],
  groupBy: typeof feedback.projectId | typeof feedback.milestoneId,
) {
  const stats: Record<string, FeedbackProjectStats> = Object.create(null);
  if (!ids.length) return stats;
  for (const id of ids) {
    stats[id] = { resolved: 0, inProgress: 0, pendingVerification: 0, todo: 0, triage: 0, blocked: 0,
      cannotResolve: 0, unspecified: 0, adoptedTotal: 0, resolutionRate: null };
  }
  const blockers = database.select({ id: feedbackRelations.targetFeedbackId }).from(feedbackRelations)
    .innerJoin(feedback, eq(feedback.id, feedbackRelations.sourceFeedbackId))
    .where(and(eq(feedbackRelations.teamId, teamId), eq(feedback.teamId, teamId), eq(feedbackRelations.type, "blocks"),
      sql`${feedback.stage} <> 'closed'`));
  const rows = await database.select({
    groupId: groupBy, stage: feedback.stage, resolution: feedback.resolution,
    adopted: feedback.teamAdopted, blocked: inArray(feedback.id, blockers).mapWith(Boolean),
  }).from(feedback).where(and(eq(feedback.teamId, teamId), inArray(groupBy, [...ids])));
  const adoptedResolved = new Map<string, number>();
  for (const row of rows) {
    if (!row.groupId) continue;
    const counts = stats[row.groupId];
    if (row.stage === "triage") {
      counts.triage++;
      continue;
    }
    if (row.stage === "closed") {
      if (row.resolution === "duplicate" || row.resolution === "not_needed") continue;
      if (row.resolution === "cannot_resolve") counts.cannotResolve++;
      if (row.resolution === "unspecified") counts.unspecified++;
      if (row.resolution === "resolved") {
        counts.resolved++;
        if (row.adopted) adoptedResolved.set(row.groupId, (adoptedResolved.get(row.groupId) ?? 0) + 1);
      }
    } else {
      if (row.stage === "in_progress") counts.inProgress++;
      if (row.stage === "pending_verification") counts.pendingVerification++;
      if (row.stage === "open") counts.todo++;
      if (row.blocked) counts.blocked++;
    }
    if (row.adopted) counts.adoptedTotal++;
  }
  for (const id of ids) {
    const counts = stats[id];
    if (counts.adoptedTotal) counts.resolutionRate = (adoptedResolved.get(id) ?? 0) / counts.adoptedTotal;
  }
  return stats;
}
