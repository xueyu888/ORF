import { and, desc, eq, gte, gt, inArray, isNull, lt, lte, sql } from "drizzle-orm";
import type { ProjectMilestone } from "@orf/contracts/types/orf";
import { db } from "../../db/client";
import { projectMilestones as milestones } from "../../db/schema";
import { makeId } from "../../recordId";
import { runtimeScopeStorageId, type RuntimeScope } from "../../repositories/runtimeScope";

type Fields = Pick<ProjectMilestone, "name" | "description" | "targetDate" | "sortOrder">;
export type MilestoneCommand =
  | { type: "create"; data: Pick<Fields, "name"> & Partial<Fields> }
  | { type: "patch"; id: string; data: Partial<Fields> & { archived?: boolean } }
  | { type: "delete"; id: string };

const fields = {
  id: milestones.id, name: milestones.name, projectId: milestones.projectId, description: milestones.description,
  targetDate: milestones.targetDate, sortOrder: milestones.sortOrder, archivedAt: milestones.archivedAt,
  createdAt: milestones.createdAt, updatedAt: milestones.updatedAt,
};

function projectFilter(teamId: string, projectId: string) {
  return and(eq(milestones.teamId, teamId), eq(milestones.projectId, projectId));
}

export async function hasActiveMilestone(
  scope: { storageScopeId: string }, projectId: string, milestoneId: string, database: Pick<typeof db, "select">,
) {
  // Hold the active check through issue assignment, including a concurrent archive or delete.
  const [row] = await database.select({ id: milestones.id }).from(milestones).where(and(
    projectFilter(scope.storageScopeId, projectId), eq(milestones.id, milestoneId), isNull(milestones.archivedAt),
  )).for("share");
  return !!row;
}

export async function hasProjectMilestones(database: Pick<typeof db, "select">, teamId: string, projectId: string) {
  const [row] = await database.select({ id: milestones.id }).from(milestones).where(projectFilter(teamId, projectId)).limit(1);
  return !!row;
}

export async function listProjectMilestones(scope: RuntimeScope, projectIds: readonly string[]): Promise<ProjectMilestone[]> {
  if (!projectIds.length) return [];
  return db.select(fields).from(milestones).where(and(
    eq(milestones.teamId, runtimeScopeStorageId(scope)), inArray(milestones.projectId, [...projectIds]),
  )).orderBy(milestones.sortOrder, milestones.id);
}

export async function writeMilestone(
  tx: Pick<typeof db, "select" | "insert" | "update" | "delete">,
  teamId: string, projectId: string, userId: string, command: MilestoneCommand,
) {
  const scope = projectFilter(teamId, projectId);
  const order = milestones.sortOrder;
  const now = new Date().toISOString();
  const audit = { updatedAt: now, updatedBy: userId };
  if (command.type === "create") {
    let sortOrder = command.data.sortOrder;
    if (sortOrder === undefined) {
      const [last] = await tx.select({ order }).from(milestones).where(scope).orderBy(desc(order)).limit(1);
      sortOrder = (last?.order ?? -1) + 1;
    } else {
      await tx.update(milestones).set({ sortOrder: sql`${order} + 1` }).where(and(scope, gte(order, sortOrder)));
    }
    const [milestone] = await tx.insert(milestones).values({
      ...command.data, sortOrder, id: makeId("milestone"), projectId, teamId, createdAt: now, createdBy: userId, ...audit,
    }).returning(fields);
    return milestone;
  }
  const target = and(scope, eq(milestones.id, command.id));
  if (command.type === "delete") {
    // The issue FK also protects references created while this transaction was waiting.
    const [deleted] = await tx.delete(milestones).where(target).returning(fields);
    return deleted;
  }
  const { archived, sortOrder, ...patch } = command.data;
  const [previous] = await tx.select(fields).from(milestones).where(target);
  if (!previous) return null;
  if (sortOrder !== undefined && sortOrder !== previous.sortOrder) {
    const up = sortOrder < previous.sortOrder;
    await tx.update(milestones).set({ sortOrder: up ? sql`${order} + 1` : sql`${order} - 1` }).where(and(scope, up
      ? and(gte(order, sortOrder), lt(order, previous.sortOrder))
      : and(gt(order, previous.sortOrder), lte(order, sortOrder))));
  }
  const [milestone] = await tx.update(milestones).set({
    ...patch, sortOrder, ...audit,
    archivedAt: archived === undefined ? undefined : archived ? previous.archivedAt ?? now : null,
  }).where(target).returning(fields);
  return milestone;
}
