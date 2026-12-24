import { and, eq, inArray } from "drizzle-orm";
import { uniqueParticipantUserIds } from "@orf/contracts/domain/orfObjectiveParticipants";
import type { Priority, Task, TaskChecklistItem, TaskStatus } from "@orf/contracts/types/orf";
import { isDateOnlyString } from "@orf/contracts/utils/date";
import { db } from "../../db/client";
import { commentThreads, objectives, taskChecklistItems, tasks } from "../../db/schema";
import { getOrfStateSnapshot } from "../../readModels/orfTaskManagementReadModel";
import { publishOrfDataInvalidation } from "../../realtime/orfReadModelInvalidations";
import { runtimeScope, runtimeScopeStorageId } from "../../repositories/runtimeScope";
import { getActiveMemberRowsByIdsInScope, makeId, nowIso, reorderIds, today } from "./shared";

export interface CreateTaskInput {
  title: string;
  description?: string;
  assigneeUserId: string;
  actorId?: string | null;
  priority?: Priority;
  linkedObjectiveId: string;
  dueDate?: string;
}

export interface CreateChecklistItemInput {
  label?: string;
  afterItemId?: string;
}

function taskAuditUpdate(actorId?: string | null) {
  return actorId ? { updatedBy: actorId } : {};
}

function taskDefinitionContributorUserIds(current: string[] | null | undefined, actorId?: string | null) {
  const actorUserId = actorId?.trim();
  return actorUserId ? uniqueParticipantUserIds([...(current ?? []), actorUserId]) : current ?? [];
}

function statusFromChecklist(rows: readonly { done: boolean }[], fallback: TaskStatus = "Todo"): TaskStatus {
  if (rows.length === 0) {
    return fallback === "Done" ? "Todo" : fallback;
  }

  const completedCount = rows.filter((row) => row.done).length;
  return completedCount === rows.length ? "Done" : completedCount > 0 ? "In Progress" : "Todo";
}

export async function createTask(input: CreateTaskInput): Promise<Task | null> {
  const title = input.title.trim();
  if (!title) {
    return null;
  }

  const dueDate = input.dueDate?.trim();
  if (dueDate && !isDateOnlyString(dueDate)) {
    return null;
  }

  const created = await db.transaction(async (tx) => {
    const [objective] = await tx.select().from(objectives).where(eq(objectives.id, input.linkedObjectiveId)).limit(1).for("update");
    if (!objective) {
      return null;
    }

    const siblingRows = await tx.select({ sortOrder: tasks.sortOrder }).from(tasks).where(eq(tasks.linkedObjectiveId, objective.id));
    const sortOrder = siblingRows.reduce((max, row) => Math.max(max, row.sortOrder), -1) + 1;
    const id = makeId("ORF");
    const now = today();
    const assigneeUser = (await getActiveMemberRowsByIdsInScope(tx, objective.teamId, [input.assigneeUserId]))[0] ?? null;
    if (!assigneeUser) {
      return null;
    }

    await tx.insert(tasks).values({
      id,
      teamId: objective.teamId,
      title,
      description: input.description?.trim() || "执行支撑目标的下一步技术任务。",
      status: "Todo",
      priority: input.priority ?? "Medium",
      assignee: assigneeUser.name,
      assigneeUserId: assigneeUser.id,
      linkedObjectiveId: objective.id,
      dueDate: dueDate ?? now,
      tags: ["ORF"],
      createdAt: now,
      updatedAt: now,
      sortOrder,
      createdBy: input.actorId ?? null,
      updatedBy: input.actorId ?? null,
      definitionContributorUserIds: taskDefinitionContributorUserIds([], input.actorId),
    });

    return { id, scope: runtimeScope(objective.teamId) };
  });

  if (!created) {
    return null;
  }

  publishOrfDataInvalidation({
    models: ["taskManagement"],
    reason: "task.changed",
    target: { id: created.id, type: "task" },
    teamId: runtimeScopeStorageId(created.scope),
  });

  const data = await getOrfStateSnapshot({ scope: created.scope });
  return data.tasks.find((task) => task.id === created.id) ?? null;
}

export async function createChecklistItem(taskId: string, input: CreateChecklistItemInput, actorId?: string | null): Promise<TaskChecklistItem | null> {
  const created = await db.transaction(async (tx) => {
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).limit(1).for("update");
    if (!task) {
      return null;
    }

    const rows = await tx
      .select({ id: taskChecklistItems.id })
      .from(taskChecklistItems)
      .where(eq(taskChecklistItems.taskId, taskId))
      .orderBy(taskChecklistItems.sortOrder);
    const id = makeId("ck");
    const label = input.label?.trim() || "新子任务";
    const updatedAt = today();
    const afterIndex = input.afterItemId ? rows.findIndex((row) => row.id === input.afterItemId) : -1;
    const insertIndex = afterIndex >= 0 ? afterIndex + 1 : rows.length;
    const orderedIds = [...rows.map((row) => row.id)];
    orderedIds.splice(insertIndex, 0, id);

    await tx.insert(taskChecklistItems).values({
      id,
      taskId,
      label,
      done: false,
      sortOrder: insertIndex,
      updatedAt,
    });

    for (const [index, itemId] of orderedIds.entries()) {
      await tx.update(taskChecklistItems).set({ sortOrder: index }).where(and(eq(taskChecklistItems.taskId, taskId), eq(taskChecklistItems.id, itemId)));
    }
    await tx
      .update(tasks)
      .set({ status: task.status === "Done" ? "In Progress" : task.status, updatedAt, ...taskAuditUpdate(actorId) })
      .where(eq(tasks.id, taskId));

    return { item: { id, label, done: false, updatedAt }, teamId: task.teamId };
  });

  if (!created) {
    return null;
  }

  publishOrfDataInvalidation({
    actorUserId: actorId,
    models: ["taskManagement"],
    reason: "task.changed",
    target: { id: created.item.id, type: "subtask" },
    teamId: created.teamId,
  });
  return created.item;
}

export async function updateTaskTitle(taskId: string, title: string, actorId?: string | null): Promise<boolean> {
  const nextTitle = title.trim();
  if (!nextTitle) {
    return false;
  }

  const updatedTask = await db.transaction(async (tx) => {
    const [task] = await tx
      .select({
        definitionContributorUserIds: tasks.definitionContributorUserIds,
        teamId: tasks.teamId,
      })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .limit(1)
      .for("update");
    if (!task) {
      return null;
    }

    await tx
      .update(tasks)
      .set({
        title: nextTitle,
        updatedAt: today(),
        ...taskAuditUpdate(actorId),
        definitionContributorUserIds: taskDefinitionContributorUserIds(task.definitionContributorUserIds, actorId),
      })
      .where(eq(tasks.id, taskId));

    await tx
      .update(commentThreads)
      .set({ targetTitle: nextTitle, updatedAt: nowIso() })
      .where(and(eq(commentThreads.targetType, "task"), eq(commentThreads.targetId, taskId)));
    return { teamId: task.teamId };
  });

  if (!updatedTask) {
    return false;
  }

  publishOrfDataInvalidation({
    actorUserId: actorId,
    models: ["taskManagement"],
    reason: "task.changed",
    target: { id: taskId, type: "task" },
    teamId: updatedTask.teamId,
  });
  return true;
}

export async function updateChecklistItemLabel(taskId: string, itemId: string, label: string, actorId?: string | null): Promise<boolean> {
  const nextLabel = label.trim();
  if (!nextLabel) {
    return false;
  }

  const updatedItem = await db.transaction(async (tx) => {
    const [task] = await tx.select({ teamId: tasks.teamId }).from(tasks).where(eq(tasks.id, taskId)).limit(1).for("update");
    if (!task) {
      return null;
    }
    const updated = await tx
      .update(taskChecklistItems)
      .set({ label: nextLabel, updatedAt: today() })
      .where(and(eq(taskChecklistItems.taskId, taskId), eq(taskChecklistItems.id, itemId)))
      .returning({ id: taskChecklistItems.id });

    if (updated.length === 0) {
      return null;
    }

    await tx.update(tasks).set({ updatedAt: today(), ...taskAuditUpdate(actorId) }).where(eq(tasks.id, taskId));
    await tx
      .update(commentThreads)
      .set({ targetTitle: nextLabel, updatedAt: nowIso() })
      .where(and(eq(commentThreads.targetType, "subtask"), eq(commentThreads.targetId, itemId)));
    return { teamId: task.teamId };
  });

  if (!updatedItem) {
    return false;
  }

  publishOrfDataInvalidation({
    actorUserId: actorId,
    models: ["taskManagement"],
    reason: "task.changed",
    target: { id: itemId, type: "subtask" },
    teamId: updatedItem.teamId,
  });
  return true;
}

export async function deleteTask(taskId: string): Promise<boolean> {
  const deletedTask = await db.transaction(async (tx) => {
    const [task] = await tx.select({ id: tasks.id, teamId: tasks.teamId }).from(tasks).where(eq(tasks.id, taskId)).limit(1);
    if (!task) {
      return null;
    }

    const checklistRows = await tx.select({ id: taskChecklistItems.id }).from(taskChecklistItems).where(eq(taskChecklistItems.taskId, taskId));
    const checklistIds = checklistRows.map((item) => item.id);

    if (checklistIds.length > 0) {
      await tx.delete(commentThreads).where(and(eq(commentThreads.targetType, "subtask"), inArray(commentThreads.targetId, checklistIds)));
    }
    await tx.delete(commentThreads).where(and(eq(commentThreads.targetType, "task"), eq(commentThreads.targetId, taskId)));

    const deleted = await tx.delete(tasks).where(eq(tasks.id, taskId)).returning({ id: tasks.id });
    return deleted.length > 0 ? { teamId: task.teamId } : null;
  });

  if (!deletedTask) {
    return false;
  }

  publishOrfDataInvalidation({
    models: ["taskManagement"],
    reason: "task.changed",
    target: { id: taskId, type: "task" },
    teamId: deletedTask.teamId,
  });
  return true;
}

export async function deleteChecklistItem(taskId: string, itemId: string, actorId?: string | null): Promise<boolean> {
  const deletedItem = await db.transaction(async (tx) => {
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).limit(1).for("update");
    if (!task) {
      return null;
    }

    const deleted = await tx
      .delete(taskChecklistItems)
      .where(and(eq(taskChecklistItems.taskId, taskId), eq(taskChecklistItems.id, itemId)))
      .returning({ id: taskChecklistItems.id });
    if (deleted.length === 0) {
      return null;
    }

    await tx.delete(commentThreads).where(and(eq(commentThreads.targetType, "subtask"), eq(commentThreads.targetId, itemId)));
    const rows = await tx
      .select({ id: taskChecklistItems.id, done: taskChecklistItems.done })
      .from(taskChecklistItems)
      .where(eq(taskChecklistItems.taskId, taskId))
      .orderBy(taskChecklistItems.sortOrder);
    for (const [index, row] of rows.entries()) {
      await tx.update(taskChecklistItems).set({ sortOrder: index }).where(eq(taskChecklistItems.id, row.id));
    }
    await tx
      .update(tasks)
      .set({ status: statusFromChecklist(rows, task.status), updatedAt: today(), ...taskAuditUpdate(actorId) })
      .where(eq(tasks.id, taskId));
    return { teamId: task.teamId };
  });

  if (!deletedItem) {
    return false;
  }

  publishOrfDataInvalidation({
    actorUserId: actorId,
    models: ["taskManagement"],
    reason: "task.changed",
    target: { id: itemId, type: "subtask" },
    teamId: deletedItem.teamId,
  });
  return true;
}

export async function moveTask(
  taskId: string,
  input: { objectiveId: string; referenceTaskId?: string; placement?: "before" | "after" },
  actorId?: string | null,
): Promise<boolean> {
  const movedTask = await db.transaction(async (tx) => {
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    const [objective] = await tx.select({ id: objectives.id }).from(objectives).where(eq(objectives.id, input.objectiveId)).limit(1).for("update");
    if (!task || !objective || task.linkedObjectiveId !== objective.id) {
      return null;
    }
    if (input.referenceTaskId) {
      const [referenceTask] = await tx.select().from(tasks).where(eq(tasks.id, input.referenceTaskId)).limit(1);
      if (!referenceTask || referenceTask.linkedObjectiveId !== objective.id || referenceTask.id === task.id) {
        return null;
      }
    }

    await tx.update(tasks).set({ updatedAt: today(), ...taskAuditUpdate(actorId) }).where(eq(tasks.id, taskId));

    const rows = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.linkedObjectiveId, objective.id))
      .orderBy(tasks.sortOrder);
    const ids = rows.map((row) => row.id);
    const orderedIds = input.referenceTaskId
      ? reorderIds(ids, taskId, input.referenceTaskId, input.placement ?? "after")
      : ids.filter((id) => id !== taskId).concat(taskId);

    for (const [index, id] of orderedIds.entries()) {
      await tx.update(tasks).set({ sortOrder: index }).where(eq(tasks.id, id));
    }

    return { teamId: task.teamId };
  });

  if (!movedTask) {
    return false;
  }

  publishOrfDataInvalidation({
    actorUserId: actorId,
    models: ["taskManagement"],
    reason: "task.changed",
    target: { id: taskId, type: "task" },
    teamId: movedTask.teamId,
  });
  return true;
}

export async function moveChecklistItem(
  taskId: string,
  itemId: string,
  input: { toTaskId: string; referenceItemId?: string; placement?: "before" | "after" },
  actorId?: string | null,
): Promise<boolean> {
  const movedItem = await db.transaction(async (tx) => {
    const [item] = await tx
      .select()
      .from(taskChecklistItems)
      .where(and(eq(taskChecklistItems.taskId, taskId), eq(taskChecklistItems.id, itemId)))
      .limit(1);
    const [targetTask] = await tx.select().from(tasks).where(eq(tasks.id, input.toTaskId)).limit(1);
    const [sourceTask] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
    if (!item || !targetTask || !sourceTask) {
      return null;
    }
    const affectedTaskIds = Array.from(new Set([taskId, input.toTaskId])).sort();
    const lockedTasks = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(inArray(tasks.id, affectedTaskIds))
      .for("update");
    if (lockedTasks.length !== affectedTaskIds.length) {
      return null;
    }
    if (input.referenceItemId) {
      const [referenceItem] = await tx.select().from(taskChecklistItems).where(eq(taskChecklistItems.id, input.referenceItemId)).limit(1);
      if (!referenceItem || referenceItem.taskId !== input.toTaskId || referenceItem.id === itemId) {
        return null;
      }
    }

    await tx.update(taskChecklistItems).set({ taskId: input.toTaskId, updatedAt: today() }).where(eq(taskChecklistItems.id, itemId));

    for (const currentTaskId of affectedTaskIds) {
      const rows = await tx
        .select({ id: taskChecklistItems.id, done: taskChecklistItems.done })
        .from(taskChecklistItems)
        .where(eq(taskChecklistItems.taskId, currentTaskId))
        .orderBy(taskChecklistItems.sortOrder);
      const ids = rows.map((row) => row.id);
      const orderedIds =
        currentTaskId === input.toTaskId && input.referenceItemId
          ? reorderIds(ids, itemId, input.referenceItemId, input.placement ?? "after")
          : currentTaskId === input.toTaskId
            ? ids.filter((id) => id !== itemId).concat(itemId)
          : ids;

      for (const [index, id] of orderedIds.entries()) {
        await tx.update(taskChecklistItems).set({ sortOrder: index }).where(eq(taskChecklistItems.id, id));
      }
      const fallback = currentTaskId === sourceTask.id ? sourceTask.status : targetTask.status;
      await tx
        .update(tasks)
        .set({ status: statusFromChecklist(rows, fallback), updatedAt: today(), ...taskAuditUpdate(actorId) })
        .where(eq(tasks.id, currentTaskId));
    }

    return { teamId: sourceTask.teamId };
  });

  if (!movedItem) {
    return false;
  }

  publishOrfDataInvalidation({
    actorUserId: actorId,
    models: ["taskManagement"],
    reason: "task.changed",
    target: { id: itemId, type: "subtask" },
    teamId: movedItem.teamId,
  });
  return true;
}

export async function updateTaskStatus(taskId: string, status: TaskStatus, actorId?: string | null): Promise<boolean> {
  const updated = await db
    .update(tasks)
    .set({ status, updatedAt: today(), ...taskAuditUpdate(actorId) })
    .where(eq(tasks.id, taskId))
    .returning({ id: tasks.id, teamId: tasks.teamId });
  if (updated.length === 0) {
    return false;
  }

  publishOrfDataInvalidation({
    actorUserId: actorId,
    models: ["taskManagement"],
    reason: "task.changed",
    target: { id: taskId, type: "task" },
    teamId: updated[0]!.teamId,
  });
  return true;
}

export async function setTaskCompletion(taskId: string, done: boolean, actorId?: string | null): Promise<boolean> {
  const status: TaskStatus = done ? "Done" : "Todo";
  const updatedTask = await db.transaction(async (tx) => {
    const updated = await tx
      .update(tasks)
      .set({ status, updatedAt: today(), ...taskAuditUpdate(actorId) })
      .where(eq(tasks.id, taskId))
      .returning({ id: tasks.id, teamId: tasks.teamId });
    if (updated.length === 0) {
      return null;
    }

    await tx.update(taskChecklistItems).set({ done, updatedAt: today() }).where(eq(taskChecklistItems.taskId, taskId));
    return { teamId: updated[0]!.teamId };
  });

  if (!updatedTask) {
    return false;
  }

  publishOrfDataInvalidation({
    actorUserId: actorId,
    models: ["taskManagement"],
    reason: "task.changed",
    target: { id: taskId, type: "task" },
    teamId: updatedTask.teamId,
  });
  return true;
}

export async function updateChecklistItem(taskId: string, itemId: string, done: boolean, actorId?: string | null): Promise<boolean> {
  const updatedItem = await db.transaction(async (tx) => {
    const updated = await tx
      .update(taskChecklistItems)
      .set({ done, updatedAt: today() })
      .where(and(eq(taskChecklistItems.taskId, taskId), eq(taskChecklistItems.id, itemId)))
      .returning({ id: taskChecklistItems.id });

    if (updated.length === 0) {
      return null;
    }

    const [task] = await tx.select({ teamId: tasks.teamId }).from(tasks).where(eq(tasks.id, taskId)).limit(1);
    if (!task) {
      return null;
    }

    const checklist = await tx.select({ done: taskChecklistItems.done }).from(taskChecklistItems).where(eq(taskChecklistItems.taskId, taskId));
    const completedCount = checklist.filter((item) => item.done).length;
    const status: TaskStatus = completedCount === checklist.length ? "Done" : completedCount > 0 ? "In Progress" : "Todo";

    await tx.update(tasks).set({ status, updatedAt: today(), ...taskAuditUpdate(actorId) }).where(eq(tasks.id, taskId));
    return { teamId: task.teamId };
  });

  if (!updatedItem) {
    return false;
  }

  publishOrfDataInvalidation({
    actorUserId: actorId,
    models: ["taskManagement"],
    reason: "task.changed",
    target: { id: itemId, type: "subtask" },
    teamId: updatedItem.teamId,
  });
  return true;
}
