import { and, eq, or, sql } from "drizzle-orm";
import { localDateString } from "@orf/contracts/utils/date";
import { db } from "../../db/client";
import { evidence, objectiveAlignmentRequests, objectiveLoot, objectiveTrialReviews, objectives, pointLedger, results, tasks } from "../../db/schema";
import type { DetachProjectReferences } from "../projects";

// Keep the existing audit fields in the same transaction as the FK's SET NULL.
export const detachObjectiveProjects: DetachProjectReferences = async (tx, { projectId, storageScopeId, userId }) => {
  await tx.update(objectives)
    .set({ projectId: null, updatedAt: localDateString(new Date()), updatedBy: userId })
    .where(and(eq(objectives.teamId, storageScopeId), eq(objectives.projectId, projectId)));
};

export async function hasObjectiveUserReference(storageScopeId: string, userId: string) {
  const references = await Promise.all([
    db
      .select({ id: objectives.id })
      .from(objectives)
      .where(
        and(
          eq(objectives.teamId, storageScopeId),
          or(
            eq(objectives.createdBy, userId),
            eq(objectives.updatedBy, userId),
            sql`${objectives.challengerUserIds} ? ${userId}`,
            sql`${objectives.assignedChallengerUserIds} ? ${userId}`,
            sql`exists (
              select 1
              from jsonb_array_elements(${objectives.challengeApplications}) as application(value)
              where application.value->>'applicantUserId' = ${userId}
            )`,
          ),
        ),
      )
      .limit(1),
    db
      .select({ id: results.id })
      .from(results)
      .where(and(eq(results.teamId, storageScopeId), or(eq(results.createdBy, userId), eq(results.updatedBy, userId), eq(results.definerUserId, userId))))
      .limit(1),
    db
      .select({ id: tasks.id })
      .from(tasks)
      .where(and(eq(tasks.teamId, storageScopeId), or(eq(tasks.createdBy, userId), eq(tasks.updatedBy, userId), eq(tasks.assigneeUserId, userId))))
      .limit(1),
    db
      .select({ id: evidence.id })
      .from(evidence)
      .where(and(eq(evidence.teamId, storageScopeId), or(eq(evidence.createdBy, userId), eq(evidence.updatedBy, userId), eq(evidence.ownerUserId, userId))))
      .limit(1),
    db
      .select({ id: objectiveLoot.id })
      .from(objectiveLoot)
      .where(and(eq(objectiveLoot.teamId, storageScopeId), eq(objectiveLoot.submittedByUserId, userId)))
      .limit(1),
    db
      .select({ id: pointLedger.id })
      .from(pointLedger)
      .where(and(eq(pointLedger.teamId, storageScopeId), eq(pointLedger.userId, userId)))
      .limit(1),
    db
      .select({ id: objectiveTrialReviews.id })
      .from(objectiveTrialReviews)
      .where(and(eq(objectiveTrialReviews.teamId, storageScopeId), or(eq(objectiveTrialReviews.requestedByUserId, userId), eq(objectiveTrialReviews.reviewedByUserId, userId))))
      .limit(1),
    db
      .select({ id: objectiveAlignmentRequests.id })
      .from(objectiveAlignmentRequests)
      .where(and(eq(objectiveAlignmentRequests.teamId, storageScopeId), or(eq(objectiveAlignmentRequests.requestedByUserId, userId), eq(objectiveAlignmentRequests.reviewedByUserId, userId))))
      .limit(1),
  ]);
  return references.some((rows) => rows.length > 0);
}
