import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import { isObjectiveChallenger } from "@orf/contracts/domain/orfObjectiveParticipants";
import {
  canAttachObjectiveToWorkLog,
  canShowObjectiveInDefaultWorkLogList,
  canUseAllWorkLogObjectiveOptions,
  workLogObjectiveSelectionCandidateFlowStatuses,
  workLogObjectiveDefaultFlowStatuses,
} from "@orf/contracts/domain/orfWorkLogs";
import type { WorkLogObjectiveOption } from "@orf/contracts/types/orf";
import type { AuthenticatedOrfUser } from "../auth/accessPolicy";
import { db } from "../db/client";
import { objectives, workLogEntries } from "../db/schema";
import { runtimeScopeStorageId, type RuntimeScope } from "../repositories/runtimeScope";

type WorkLogObjectiveListScope = "attachment" | "default" | "search";

function normalizeWorkLogObjectiveSearchQuery(value: string | null | undefined) {
  return value?.replace(/\s+/g, " ").trim().slice(0, 80) ?? "";
}

function escapedWorkLogObjectiveSearchPattern(value: string) {
  return `%${value.replace(/[\\%_]/g, "\\$&")}%`;
}

async function listAuthorWorkLogObjectiveRows(input: {
  listScope: WorkLogObjectiveListScope;
  objectiveIds?: string[];
  searchQuery?: string | null;
  scope: RuntimeScope;
  user: AuthenticatedOrfUser;
}) {
  const storageScopeId = runtimeScopeStorageId(input.scope);
  const searchQuery = normalizeWorkLogObjectiveSearchQuery(input.searchQuery);
  const usesAllObjectiveOptions =
    input.listScope === "default" && canUseAllWorkLogObjectiveOptions(input.user);
  const flowStatuses =
    input.listScope === "default" && !usesAllObjectiveOptions
      ? workLogObjectiveDefaultFlowStatuses
      : workLogObjectiveSelectionCandidateFlowStatuses;
  const filters = [eq(objectives.teamId, storageScopeId)];
  filters.push(inArray(objectives.flowStatus, [...flowStatuses]));
  if (input.listScope === "default" && !usesAllObjectiveOptions) {
    filters.push(sql`${objectives.challengerUserIds} ? ${input.user.id}`);
  }
  if (input.objectiveIds) {
    filters.push(inArray(objectives.id, input.objectiveIds));
  }
  if (input.listScope === "search" && searchQuery) {
    const pattern = escapedWorkLogObjectiveSearchPattern(searchQuery);
    filters.push(or(
      sql`${objectives.title} ILIKE ${pattern} ESCAPE '\\'`,
      sql`${objectives.id} ILIKE ${pattern} ESCAPE '\\'`,
    )!);
  }

  const rows = await db
    .select({
      finalDueAt: objectives.finalDueAt,
      flowStatus: objectives.flowStatus,
      id: objectives.id,
      challengerUserIds: objectives.challengerUserIds,
      title: objectives.title,
    })
    .from(objectives)
    .where(and(...filters))
    .orderBy(asc(objectives.finalDueAt), asc(objectives.title), asc(objectives.id));
  if (input.listScope === "default") {
    return rows.filter(
      usesAllObjectiveOptions ? canAttachObjectiveToWorkLog : canShowObjectiveInDefaultWorkLogList,
    );
  }
  if (input.listScope === "search" && !searchQuery) return rows.filter(canShowObjectiveInDefaultWorkLogList);
  return rows.filter(canAttachObjectiveToWorkLog);
}

async function listLatestWorkLogObjectiveEstimateByObjectiveId(input: {
  objectiveIds: string[];
  scope: RuntimeScope;
  user: AuthenticatedOrfUser;
}) {
  const latestEstimateByObjectiveId = new Map<string, number>();
  if (input.objectiveIds.length === 0) return latestEstimateByObjectiveId;

  const rows = await db
    .select({
      objectiveId: workLogEntries.objectiveIdSnapshot,
      remainingEstimatePercent: workLogEntries.remainingEstimatePercent,
    })
    .from(workLogEntries)
    .where(and(
      eq(workLogEntries.teamId, runtimeScopeStorageId(input.scope)),
      eq(workLogEntries.authorUserId, input.user.id),
      inArray(workLogEntries.objectiveIdSnapshot, input.objectiveIds),
      sql`${workLogEntries.remainingEstimatePercent} IS NOT NULL`,
    ))
    .orderBy(desc(workLogEntries.updatedAt), desc(workLogEntries.createdAt), desc(workLogEntries.id));

  for (const row of rows) {
    if (!row.objectiveId || row.remainingEstimatePercent === null) continue;
    if (!latestEstimateByObjectiveId.has(row.objectiveId)) {
      latestEstimateByObjectiveId.set(row.objectiveId, row.remainingEstimatePercent);
    }
  }
  return latestEstimateByObjectiveId;
}

export async function listWorkLogObjectiveOptions(
  user: AuthenticatedOrfUser,
  scope: RuntimeScope,
  options: { mode?: "default" | "search"; searchQuery?: string | null } = {},
): Promise<WorkLogObjectiveOption[]> {
  const rows = await listAuthorWorkLogObjectiveRows({
    listScope: options.mode === "search" ? "search" : "default",
    scope,
    searchQuery: options.searchQuery,
    user,
  });
  const latestEstimateByObjectiveId = await listLatestWorkLogObjectiveEstimateByObjectiveId({
    objectiveIds: rows.map((row) => row.id),
    scope,
    user,
  });
  return rows.map((row) => {
    return {
      id: row.id,
      title: row.title,
      flowStatus: row.flowStatus,
      finalDueAt: row.finalDueAt,
      isUserChallenger: isObjectiveChallenger(row, user.id),
      latestRemainingEstimatePercent: latestEstimateByObjectiveId.get(row.id) ?? null,
    };
  });
}

export async function findLegacyWorkLogObjective(objectiveId: string, user: AuthenticatedOrfUser, scope: RuntimeScope) {
  const [objective] = await listAuthorWorkLogObjectiveRows({
    listScope: "attachment",
    objectiveIds: [objectiveId],
    scope,
    user,
  });
  return objective;
}

export async function legacySuggestionTarget(scope: RuntimeScope, objectiveId: string) {
  const [objective] = objectiveId
    ? await db
        .select({ title: objectives.title })
        .from(objectives)
        .where(and(eq(objectives.teamId, runtimeScopeStorageId(scope)), eq(objectives.id, objectiveId)))
        .limit(1)
    : [];
  return { targetId: objectiveId || null, targetName: objective?.title ?? (objectiveId || "未知目标") };
}
