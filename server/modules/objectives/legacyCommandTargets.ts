import { and, asc, desc, eq, inArray } from "drizzle-orm";
import type { LegacyCommandTargets } from "@orf/contracts/domain/orfReadModel";
import { isObjectiveChallenger, objectiveParticipantSnapshot } from "@orf/contracts/domain/orfObjectiveParticipants";
import type { OrfUser } from "@orf/contracts/types/orf";
import { db } from "../../db/client";
import { objectives, results, taskChecklistItems, tasks } from "../../db/schema";
import { getUserMapsForStorageScope, nameForUserId } from "../../readModels/orfReadModelMappers";

// Only the optional objective group of an open command menu needs these search fields.
export async function legacyCommandTargets(teamId: string, user: OrfUser): Promise<LegacyCommandTargets> {
  const rows = await db.select({
    id: objectives.id, title: objectives.title, cycle: objectives.cycle, description: objectives.description,
    whyItMatters: objectives.whyItMatters, boundary: objectives.boundary, successDefinition: objectives.successDefinition,
    status: objectives.status, flowStatus: objectives.flowStatus,
    challengerUserIds: objectives.challengerUserIds, assignedChallengerUserIds: objectives.assignedChallengerUserIds,
  }).from(objectives).where(eq(objectives.teamId, teamId)).orderBy(desc(objectives.createdAt), desc(objectives.id));
  const visible = rows.filter((row) => user.role === "admin" || isObjectiveChallenger(row, user.id));
  const ids = visible.map((row) => row.id);
  if (!ids.length) return { objectives: [], results: [], tasks: [] };

  const [{ userNameById }, metrics, actions] = await Promise.all([
    getUserMapsForStorageScope(teamId),
    db.select({
      id: results.id, objectiveId: results.objectiveId, title: results.title, detail: results.detail,
      definer: results.definer, definerUserId: results.definerUserId, unit: results.unit,
      reviewCadence: results.reviewCadence, status: results.status,
    }).from(results).where(and(eq(results.teamId, teamId), inArray(results.objectiveId, ids))).orderBy(asc(results.sortOrder)),
    db.select({
      id: tasks.id, linkedObjectiveId: tasks.linkedObjectiveId, title: tasks.title, description: tasks.description,
      assignee: tasks.assignee, assigneeUserId: tasks.assigneeUserId, priority: tasks.priority, status: tasks.status, tags: tasks.tags,
    }).from(tasks).where(and(eq(tasks.teamId, teamId), inArray(tasks.linkedObjectiveId, ids))).orderBy(asc(tasks.sortOrder)),
  ]);
  const items = actions.length ? await db.select({
    id: taskChecklistItems.id, label: taskChecklistItems.label, taskId: taskChecklistItems.taskId,
  }).from(taskChecklistItems).where(inArray(taskChecklistItems.taskId, actions.map((task) => task.id)))
    .orderBy(asc(taskChecklistItems.sortOrder)) : [];
  return {
    objectives: visible.map(({ challengerUserIds, assignedChallengerUserIds, ...objective }) => {
      const { challengers, assignedChallengers } = objectiveParticipantSnapshot({ challengerUserIds, assignedChallengerUserIds, userNameById });
      return { ...objective, challengers, assignedChallengers };
    }),
    results: metrics.map(({ definerUserId, ...result }) => ({
      ...result, definer: nameForUserId(userNameById, definerUserId, result.definer),
    })),
    tasks: actions.map(({ assigneeUserId, ...task }) => ({
      ...task, assignee: nameForUserId(userNameById, assigneeUserId, task.assignee),
      checklist: items.filter((item) => item.taskId === task.id).map(({ id, label }) => ({ id, label })),
    })),
  };
}
