import { and, eq } from "drizzle-orm";
import {
  canDeleteObjectiveByFlow,
  canMutateObjectiveCommentsAsChallengerByFlow,
  canMutateObjectiveCommentsByFlow,
  canMutateObjectiveResultsByFlow,
  isObjectiveReestimateWindowOpen,
} from "@orf/contracts/domain/orfLifecycle";
import {
  isObjectiveAssignedChallenger,
  isObjectiveChallenger,
} from "@orf/contracts/domain/orfObjectiveParticipants";
import { objectiveWorkItemMutationAccess } from "@orf/contracts/domain/orfWorkItems";
import type { Objective } from "@orf/contracts/types/orf";
import { db } from "../../db/client";
import { objectives, results, taskChecklistItems, tasks } from "../../db/schema";
import { runtimeScope, runtimeScopeStorageId, type RuntimeScope } from "../../repositories/runtimeScope";

export type ObjectiveWorkItemTarget =
  | { type: "objective"; id: string }
  | { type: "result"; id: string }
  | { type: "task"; id: string }
  | { type: "subtask"; id: string; taskId?: string };

export type ObjectiveWorkItemActor = {
  id: string;
  role: "admin" | "member";
  scope?: RuntimeScope | null;
};

export type ObjectiveCommentActor = ObjectiveWorkItemActor & {
  canManageAllComments?: boolean;
};

export type ObjectiveWorkItemMutationOutcome = "allowed" | "forbidden" | "notFound";

export type ObjectiveStateMutationAccess =
  | { status: "allowed"; flowStatus: Objective["flowStatus"] }
  | { status: "locked"; flowStatus: Objective["flowStatus"] }
  | { status: "notFound" };

export type ResolvedObjectiveWorkItemTarget = {
  objectiveId: string;
  storageScopeId: string;
  title: string;
};

type ObjectiveAccessRow = {
  assignedChallengerUserIds: string[];
  challengerUserIds: string[];
  confirmationDueAt: string | null;
  flowStatus: Objective["flowStatus"];
  teamId: string;
};

function storageScope(id: string | null | undefined): RuntimeScope | null {
  const storageId = id?.trim();
  return storageId ? runtimeScope(storageId) : null;
}

function subtaskTargetCondition(target: Extract<ObjectiveWorkItemTarget, { type: "subtask" }>) {
  return target.taskId
    ? and(eq(taskChecklistItems.id, target.id), eq(taskChecklistItems.taskId, target.taskId))
    : eq(taskChecklistItems.id, target.id);
}

async function loadObjectiveAccessRow(objectiveId: string): Promise<ObjectiveAccessRow | undefined> {
  const [objective] = await db
    .select({
      assignedChallengerUserIds: objectives.assignedChallengerUserIds,
      challengerUserIds: objectives.challengerUserIds,
      confirmationDueAt: objectives.confirmationDueAt,
      flowStatus: objectives.flowStatus,
      teamId: objectives.teamId,
    })
    .from(objectives)
    .where(eq(objectives.id, objectiveId))
    .limit(1);
  return objective;
}

async function loadObjectiveAccessRowForResult(resultId: string): Promise<ObjectiveAccessRow | undefined> {
  const [row] = await db
    .select({
      assignedChallengerUserIds: objectives.assignedChallengerUserIds,
      challengerUserIds: objectives.challengerUserIds,
      confirmationDueAt: objectives.confirmationDueAt,
      flowStatus: objectives.flowStatus,
      teamId: objectives.teamId,
    })
    .from(results)
    .innerJoin(objectives, eq(objectives.id, results.objectiveId))
    .where(eq(results.id, resultId))
    .limit(1);
  return row;
}

function objectiveStateAccess(
  row: Pick<ObjectiveAccessRow, "flowStatus"> | undefined,
  predicate: (objective: Pick<Objective, "flowStatus">) => boolean,
): ObjectiveStateMutationAccess {
  if (!row) {
    return { status: "notFound" };
  }

  return predicate(row)
    ? { status: "allowed", flowStatus: row.flowStatus }
    : { status: "locked", flowStatus: row.flowStatus };
}

function canChallengerEditDuringReestimate(
  row: ObjectiveAccessRow | undefined,
  userId: string,
  storageScopeId?: string,
): boolean {
  const actorUserId = userId.trim();
  if (!actorUserId || !row) return false;
  if (storageScopeId && row.teamId !== storageScopeId) return false;
  return isObjectiveReestimateWindowOpen(row) && isObjectiveChallenger(row, actorUserId);
}

export async function resolveObjectiveWorkItemTarget(
  target: ObjectiveWorkItemTarget,
): Promise<ResolvedObjectiveWorkItemTarget | null> {
  if (target.type === "objective") {
    const [objective] = await db
      .select({ objectiveId: objectives.id, teamId: objectives.teamId, title: objectives.title })
      .from(objectives)
      .where(eq(objectives.id, target.id))
      .limit(1);
    return objective
      ? { objectiveId: objective.objectiveId, storageScopeId: objective.teamId, title: objective.title }
      : null;
  }

  if (target.type === "result") {
    const [result] = await db
      .select({ objectiveId: results.objectiveId, teamId: results.teamId, title: results.title })
      .from(results)
      .where(eq(results.id, target.id))
      .limit(1);
    return result
      ? { objectiveId: result.objectiveId, storageScopeId: result.teamId, title: result.title }
      : null;
  }

  if (target.type === "task") {
    const [task] = await db
      .select({ objectiveId: tasks.linkedObjectiveId, teamId: tasks.teamId, title: tasks.title })
      .from(tasks)
      .where(eq(tasks.id, target.id))
      .limit(1);
    return task
      ? { objectiveId: task.objectiveId, storageScopeId: task.teamId, title: task.title }
      : null;
  }

  const [item] = await db
    .select({ objectiveId: tasks.linkedObjectiveId, teamId: tasks.teamId, title: taskChecklistItems.label })
    .from(taskChecklistItems)
    .innerJoin(tasks, eq(tasks.id, taskChecklistItems.taskId))
    .where(subtaskTargetCondition(target))
    .limit(1);
  return item
    ? { objectiveId: item.objectiveId, storageScopeId: item.teamId, title: item.title }
    : null;
}

export async function resolveObjectiveIdForWorkItem(target: ObjectiveWorkItemTarget): Promise<string | null> {
  return (await resolveObjectiveWorkItemTarget(target))?.objectiveId ?? null;
}

export async function resolveRuntimeScopeForWorkItem(target: ObjectiveWorkItemTarget): Promise<RuntimeScope | null> {
  return storageScope((await resolveObjectiveWorkItemTarget(target))?.storageScopeId);
}

export async function canEditResultDuringReestimate(resultId: string, userId: string): Promise<boolean> {
  if (!userId.trim()) return false;
  return canChallengerEditDuringReestimate(await loadObjectiveAccessRowForResult(resultId), userId);
}

export async function canEditObjectiveResultsDuringReestimate(
  objectiveId: string,
  memberUserId: string,
  scope: RuntimeScope,
): Promise<boolean> {
  if (!memberUserId.trim()) return false;
  return canChallengerEditDuringReestimate(
    await loadObjectiveAccessRow(objectiveId),
    memberUserId,
    runtimeScopeStorageId(scope),
  );
}

export async function canMutateObjectiveResults(objectiveId: string): Promise<ObjectiveStateMutationAccess> {
  return objectiveStateAccess(await loadObjectiveAccessRow(objectiveId), canMutateObjectiveResultsByFlow);
}

export async function canMutateResult(resultId: string): Promise<ObjectiveStateMutationAccess> {
  return objectiveStateAccess(await loadObjectiveAccessRowForResult(resultId), canMutateObjectiveResultsByFlow);
}

export async function canDeleteObjective(objectiveId: string): Promise<ObjectiveStateMutationAccess> {
  return objectiveStateAccess(await loadObjectiveAccessRow(objectiveId), canDeleteObjectiveByFlow);
}

export async function canMutateObjectiveWorkItem(
  actor: ObjectiveWorkItemActor,
  objectiveId: string,
): Promise<ObjectiveWorkItemMutationOutcome> {
  const storageScopeId = actor.scope ? runtimeScopeStorageId(actor.scope) : "";
  const objective = await loadObjectiveAccessRow(objectiveId);
  if (!objective || (storageScopeId && objective.teamId !== storageScopeId)) {
    return "notFound";
  }

  const access = objectiveWorkItemMutationAccess(objective, actor);
  return access.status === "allowed" ? "allowed" : "forbidden";
}

export async function canMutateObjectiveComment(
  actor: ObjectiveCommentActor,
  objectiveId: string,
): Promise<ObjectiveWorkItemMutationOutcome> {
  const storageScopeId = actor.scope ? runtimeScopeStorageId(actor.scope) : "";
  const objective = await loadObjectiveAccessRow(objectiveId);
  if (!objective || (storageScopeId && objective.teamId !== storageScopeId)) {
    return "notFound";
  }

  if (!canMutateObjectiveCommentsByFlow(objective)) {
    return "forbidden";
  }

  if (actor.role === "admin" || actor.canManageAllComments === true) {
    return "allowed";
  }

  const actorUserId = actor.id.trim();
  return actorUserId &&
    canMutateObjectiveCommentsAsChallengerByFlow(objective) &&
    isObjectiveChallenger(objective, actorUserId)
    ? "allowed"
    : "forbidden";
}

export async function canReadObjectiveComment(
  actor: ObjectiveCommentActor,
  objectiveId: string,
): Promise<ObjectiveWorkItemMutationOutcome> {
  const storageScopeId = actor.scope ? runtimeScopeStorageId(actor.scope) : "";
  const objective = await loadObjectiveAccessRow(objectiveId);
  if (!objective || (storageScopeId && objective.teamId !== storageScopeId)) {
    return "notFound";
  }

  if (actor.role === "admin" || actor.canManageAllComments === true) {
    return "allowed";
  }

  const actorUserId = actor.id.trim();
  return actorUserId && (isObjectiveChallenger(objective, actorUserId) || isObjectiveAssignedChallenger(objective, actorUserId))
    ? "allowed"
    : "forbidden";
}
