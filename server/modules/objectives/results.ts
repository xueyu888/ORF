import { and, eq } from "drizzle-orm";
import { canMutateObjectiveResultsByFlow } from "@orf/contracts/domain/orfLifecycle";
import { objectiveMetricExecutionCompletionAccess } from "@orf/contracts/domain/orfMetricExecution";
import type { BountySource, MetricDirection, Objective, OrfUser, Result } from "@orf/contracts/types/orf";
import { db } from "../../db/client";
import { commentMessages, commentThreads, objectives, results } from "../../db/schema";
import { getOrfStateSnapshot } from "../../readModels/orfTaskManagementReadModel";
import { publishOrfDataInvalidation } from "../../realtime/orfReadModelInvalidations";
import { runtimeScope, runtimeScopeStorageId, type RuntimeScope } from "../../repositories/runtimeScope";
import { getActiveMemberRowsByIdsInScope, makeId, nowIso, reorderIds, today } from "./shared";

export interface CreateResultInput {
  objectiveId: string;
  title: string;
  actorId?: string | null;
  detail?: string | null;
  baseline?: number;
  current?: number;
  target?: number;
  unit?: string;
  direction?: MetricDirection;
  source?: BountySource;
  definerUserId: string;
}

export async function createResult(input: CreateResultInput): Promise<Result | null> {
  const title = input.title.trim();
  if (!title) {
    return null;
  }

  const created = await db.transaction(async (tx) => {
    const [objective] = await tx.select().from(objectives).where(eq(objectives.id, input.objectiveId)).limit(1).for("update");
    if (!objective) {
      return null;
    }
    if (!canMutateObjectiveResultsByFlow(objective)) {
      return null;
    }

    const siblingRows = await tx.select({ sortOrder: results.sortOrder }).from(results).where(eq(results.objectiveId, input.objectiveId));
    const sortOrder = siblingRows.reduce((max, row) => Math.max(max, row.sortOrder), -1) + 1;
    const id = makeId("res");
    const now = today();
    const resolvedDefiner = (await getActiveMemberRowsByIdsInScope(tx, objective.teamId, [input.definerUserId]))[0] ?? null;
    if (!resolvedDefiner) {
      return null;
    }

    await tx.insert(results).values({
      id,
      teamId: objective.teamId,
      objectiveId: objective.id,
      title,
      detail: input.detail?.trim() ?? "",
      uncertaintyLevel: null,
      baseline: input.baseline ?? 0,
      current: input.current ?? 0,
      target: input.target ?? 100,
      unit: input.unit?.trim() || "%",
      direction: input.direction ?? "increase",
      status: "Draft",
      confidence: 50,
      source: input.source ?? "managerDefined",
      definer: resolvedDefiner.name,
      definerUserId: resolvedDefiner.id,
      uncertaintyScore: 0,
      acceptedResult: "unreviewed",
      reviewCadence: "Weekly",
      sortOrder,
      createdAt: now,
      updatedAt: now,
      createdBy: input.actorId ?? null,
      updatedBy: input.actorId ?? null,
    });

    return { id, scope: runtimeScope(objective.teamId) };
  });

  if (!created) {
    return null;
  }

  publishOrfDataInvalidation({
    models: ["taskManagement", "bountyHall"],
    reason: "result.changed",
    target: { id: created.id, type: "result" },
    teamId: runtimeScopeStorageId(created.scope),
  });

  const data = await getOrfStateSnapshot({ scope: created.scope });
  return data.results.find((result) => result.id === created.id) ?? null;
}

export async function updateResultConfidence(resultId: string, confidence: number, actorId: string): Promise<boolean> {
  const updatedResult = await db.transaction(async (tx) => {
    const [target] = await tx
      .select({ flowStatus: objectives.flowStatus, teamId: results.teamId })
      .from(results)
      .innerJoin(objectives, eq(objectives.id, results.objectiveId))
      .where(eq(results.id, resultId))
      .limit(1)
      .for("update");
    if (!target || !canMutateObjectiveResultsByFlow(target)) {
      return false;
    }

    const updated = await tx
      .update(results)
      .set({ confidence, updatedAt: today(), updatedBy: actorId })
      .where(eq(results.id, resultId))
      .returning({ id: results.id });
    return updated.length > 0 ? { teamId: target.teamId } : null;
  });

  if (!updatedResult) {
    return false;
  }

  publishOrfDataInvalidation({
    actorUserId: actorId,
    models: ["taskManagement", "bountyHall"],
    reason: "result.changed",
    target: { id: resultId, type: "result" },
    teamId: updatedResult.teamId,
  });
  return true;
}

export type ResultExecutionCompletionMutationOutcome =
  | { status: "updated" }
  | { status: "notFound" }
  | { status: "forbidden" }
  | { status: "lifecycleLocked"; flowStatus: Objective["flowStatus"] };

type ResultExecutionCompletionActor = Pick<OrfUser, "id" | "role">;
type ResultExecutionCompletionMutationTxOutcome =
  | Exclude<ResultExecutionCompletionMutationOutcome, { status: "updated" }>
  | { status: "updated"; teamId: string };

export async function setResultExecutionCompleted(
  resultId: string,
  executionCompleted: boolean,
  actor: ResultExecutionCompletionActor,
  scope: RuntimeScope,
): Promise<ResultExecutionCompletionMutationOutcome> {
  const storageScopeId = runtimeScopeStorageId(scope);
  const outcome = await db.transaction(async (tx): Promise<ResultExecutionCompletionMutationTxOutcome> => {
    const [target] = await tx
      .select({
        challengerUserIds: objectives.challengerUserIds,
        flowStatus: objectives.flowStatus,
        teamId: results.teamId,
      })
      .from(results)
      .innerJoin(objectives, eq(objectives.id, results.objectiveId))
      .where(eq(results.id, resultId))
      .limit(1)
      .for("update");
    if (!target || target.teamId !== storageScopeId) {
      return { status: "notFound" };
    }

    const access = objectiveMetricExecutionCompletionAccess(target, actor);
    if (access.status !== "allowed") {
      if (access.reason === "lifecycleLocked") {
        return { status: "lifecycleLocked", flowStatus: target.flowStatus };
      }
      if (access.reason === "notFound") {
        return { status: "notFound" };
      }
      return { status: "forbidden" };
    }

    const updated = await tx
      .update(results)
      .set({ executionCompleted, updatedAt: today(), updatedBy: actor.id })
      .where(eq(results.id, resultId))
      .returning({ id: results.id });
    return updated.length > 0 ? { status: "updated", teamId: target.teamId } : { status: "notFound" };
  });

  if (outcome.status !== "updated") {
    return outcome;
  }

  publishOrfDataInvalidation({
    actorUserId: actor.id,
    models: ["taskManagement", "bountyHall"],
    reason: "result.changed",
    target: { id: resultId, type: "result" },
    teamId: outcome.teamId,
  });
  return { status: "updated" };
}

export async function proposeResultUpdate(
  input: { resultId: string; title: string; reason: string },
  actor: { id: string; name: string },
): Promise<boolean> {
  const nextTitle = input.title.trim();
  const reason = input.reason.trim();
  if (!nextTitle || !reason) {
    return false;
  }

  const updatedResult = await db.transaction(async (tx) => {
    const [target] = await tx
      .select({
        id: results.id,
        teamId: results.teamId,
        flowStatus: objectives.flowStatus,
      })
      .from(results)
      .innerJoin(objectives, eq(objectives.id, results.objectiveId))
      .where(eq(results.id, input.resultId))
      .limit(1)
      .for("update");
    if (!target || !canMutateObjectiveResultsByFlow(target)) {
      return false;
    }

    const updated = await tx
      .update(results)
      .set({ title: nextTitle, updatedAt: today(), updatedBy: actor.id })
      .where(eq(results.id, input.resultId))
      .returning({ id: results.id });
    if (updated.length === 0) {
      return null;
    }

    await tx
      .update(commentThreads)
      .set({ targetTitle: nextTitle, updatedAt: nowIso() })
      .where(and(eq(commentThreads.targetType, "result"), eq(commentThreads.targetId, input.resultId)));

    const threadId = makeId("cthread");
    const messageId = makeId("cmsg");
    const now = nowIso();
    await tx.insert(commentThreads).values({
      id: threadId,
      teamId: target.teamId,
      targetType: "result",
      targetId: target.id,
      targetTitle: nextTitle,
      status: "open",
      createdBy: actor.id,
      createdAt: now,
      updatedAt: now,
    });
    await tx.insert(commentMessages).values({
      id: messageId,
      threadId,
      authorUserId: actor.id,
      author: actor.name,
      body: `指标更新：${nextTitle}\n原因：${reason}`,
      createdAt: now,
      parentMessageId: null,
      replyToMessageId: null,
      replyToAuthor: null,
      sortOrder: 0,
    });

    return { teamId: target.teamId };
  });

  if (!updatedResult) {
    return false;
  }

  publishOrfDataInvalidation({
    actorUserId: actor.id,
    models: ["taskManagement", "bountyHall"],
    reason: "result.changed",
    target: { id: input.resultId, type: "result" },
    teamId: updatedResult.teamId,
  });
  return true;
}

export async function updateResultTitle(resultId: string, title: string, actorId?: string | null): Promise<boolean> {
  const nextTitle = title.trim();
  if (!nextTitle) {
    return false;
  }

  const updatedResult = await db.transaction(async (tx) => {
    const [target] = await tx
      .select({ flowStatus: objectives.flowStatus, teamId: results.teamId })
      .from(results)
      .innerJoin(objectives, eq(objectives.id, results.objectiveId))
      .where(eq(results.id, resultId))
      .limit(1)
      .for("update");
    if (!target || !canMutateObjectiveResultsByFlow(target)) {
      return null;
    }

    const updated = await tx
      .update(results)
      .set({ title: nextTitle, updatedAt: today(), updatedBy: actorId ?? null })
      .where(eq(results.id, resultId))
      .returning({ id: results.id });
    if (updated.length === 0) {
      return null;
    }

    await tx
      .update(commentThreads)
      .set({ targetTitle: nextTitle, updatedAt: nowIso() })
      .where(and(eq(commentThreads.targetType, "result"), eq(commentThreads.targetId, resultId)));
    return { teamId: target.teamId };
  });

  if (!updatedResult) {
    return false;
  }

  publishOrfDataInvalidation({
    models: ["taskManagement", "bountyHall"],
    reason: "result.changed",
    target: { id: resultId, type: "result" },
    teamId: updatedResult.teamId,
  });
  return true;
}

export async function updateResultDetails(
  resultId: string,
  detail: string | null | undefined,
  actorId?: string | null,
): Promise<boolean> {
  const nextDetail = detail?.trim() ?? "";
  const updatedResult = await db.transaction(async (tx) => {
    const [target] = await tx
      .select({ flowStatus: objectives.flowStatus, teamId: results.teamId })
      .from(results)
      .innerJoin(objectives, eq(objectives.id, results.objectiveId))
      .where(eq(results.id, resultId))
      .limit(1)
      .for("update");
    if (!target || !canMutateObjectiveResultsByFlow(target)) {
      return null;
    }

    const updated = await tx
      .update(results)
      .set({ detail: nextDetail, updatedAt: today(), updatedBy: actorId ?? null })
      .where(eq(results.id, resultId))
      .returning({ id: results.id });
    return updated.length > 0 ? { teamId: target.teamId } : null;
  });

  if (!updatedResult) {
    return false;
  }

  publishOrfDataInvalidation({
    actorUserId: actorId ?? undefined,
    models: ["taskManagement", "bountyHall"],
    reason: "result.changed",
    target: { id: resultId, type: "result" },
    teamId: updatedResult.teamId,
  });
  return true;
}

export async function deleteResult(resultId: string): Promise<boolean> {
  const deletedResult = await db.transaction(async (tx) => {
    const [result] = await tx
      .select({ flowStatus: objectives.flowStatus, id: results.id, objectiveId: results.objectiveId, teamId: results.teamId })
      .from(results)
      .innerJoin(objectives, eq(objectives.id, results.objectiveId))
      .where(eq(results.id, resultId))
      .limit(1)
      .for("update");
    if (!result) {
      return null;
    }
    if (!canMutateObjectiveResultsByFlow(result)) {
      return null;
    }

    await tx.delete(commentThreads).where(and(eq(commentThreads.targetType, "result"), eq(commentThreads.targetId, resultId)));

    const deleted = await tx.delete(results).where(eq(results.id, resultId)).returning({ id: results.id });
    return deleted.length > 0 ? { objectiveId: result.objectiveId, teamId: result.teamId } : null;
  });

  if (!deletedResult) {
    return false;
  }

  publishOrfDataInvalidation({
    models: ["taskManagement", "bountyHall"],
    reason: "result.changed",
    target: { id: resultId, type: "result" },
    teamId: deletedResult.teamId,
  });
  return true;
}

export async function moveResult(resultId: string, referenceResultId: string, placement: "before" | "after"): Promise<boolean> {
  const movedResult = await db.transaction(async (tx) => {
    const [moving] = await tx.select().from(results).where(eq(results.id, resultId)).limit(1);
    const [reference] = await tx.select().from(results).where(eq(results.id, referenceResultId)).limit(1);
    if (!moving || !reference || moving.objectiveId !== reference.objectiveId || moving.id === reference.id) {
      return null;
    }
    const [objective] = await tx
      .select({ flowStatus: objectives.flowStatus, id: objectives.id })
      .from(objectives)
      .where(eq(objectives.id, moving.objectiveId))
      .limit(1)
      .for("update");
    if (!objective) {
      return null;
    }
    if (!canMutateObjectiveResultsByFlow(objective)) {
      return null;
    }

    const rows = await tx
      .select({ id: results.id })
      .from(results)
      .where(eq(results.objectiveId, moving.objectiveId))
      .orderBy(results.sortOrder);
    const orderedIds = reorderIds(rows.map((row) => row.id), resultId, referenceResultId, placement);
    for (const [index, id] of orderedIds.entries()) {
      await tx.update(results).set({ sortOrder: index }).where(eq(results.id, id));
    }
    await tx.update(objectives).set({ updatedAt: today() }).where(eq(objectives.id, moving.objectiveId));
    return { teamId: moving.teamId };
  });

  if (!movedResult) {
    return false;
  }

  publishOrfDataInvalidation({
    models: ["taskManagement", "bountyHall"],
    reason: "result.changed",
    target: { id: resultId, type: "result" },
    teamId: movedResult.teamId,
  });
  return true;
}
