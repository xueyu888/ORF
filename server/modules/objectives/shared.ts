import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import type { ObjectiveFreezeBlockReason } from "@orf/contracts/domain/orfLifecycle";
import { uniqueParticipantUserIds } from "@orf/contracts/domain/orfObjectiveParticipants";
import type { FrozenReestimateReopenBlockReason } from "@orf/contracts/domain/orfReestimateWindow";
import type { Objective } from "@orf/contracts/types/orf";
import { addCalendarDays, localDateString } from "@orf/contracts/utils/date";
import type { db } from "../../db/client";
import { teamMembers, users } from "../../db/schema";
import { getOrfStateSnapshot } from "../../readModels/orfTaskManagementReadModel";
import { runtimeScope, type RuntimeScope } from "../../repositories/runtimeScope";

export type ObjectiveActor = {
  id: string;
  name: string;
  role: "admin" | "member";
};

export type ScopedMemberIdentity = {
  id: string;
  name: string;
};

export type ObjectiveMutationInvalidReason =
  | ObjectiveFreezeBlockReason
  | FrozenReestimateReopenBlockReason
  | "missingObjectiveBasePoints"
  | "missingReestimateReason";

export type ObjectiveFlowMutationOutcome =
  | { status: "ok"; objective: Objective }
  | { status: "invalid"; reason?: ObjectiveMutationInvalidReason }
  | { status: "notFound" };

export const today = () => localDateString(new Date());

let lastNowMs = 0;
export const nowIso = () => {
  const nextNowMs = Math.max(Date.now(), lastNowMs + 1);
  lastNowMs = nextNowMs;
  return new Date(nextNowMs).toISOString();
};

let idCounter = 0;
const nextIdCounter = () => {
  idCounter = (idCounter + 1) % Number.MAX_SAFE_INTEGER;
  return idCounter.toString(36);
};

export const makeId = (prefix: string) => `${prefix}-${Date.now()}-${nextIdCounter()}-${randomUUID()}`;

export function nullableTrimmedText(value: string | null | undefined) {
  const trimmed = value?.trim();
  return trimmed || null;
}

export function addDays(value: string, days: number) {
  return addCalendarDays(value, days, value);
}

export function requiredStorageScope(id: string | null | undefined): RuntimeScope {
  const storageId = id?.trim();
  if (!storageId) {
    throw new Error("Team scope is required");
  }
  return runtimeScope(storageId);
}

export function reorderIds(ids: string[], movingId: string, referenceId: string, placement: "before" | "after"): string[] {
  const withoutMoving = ids.filter((id) => id !== movingId);
  const referenceIndex = withoutMoving.indexOf(referenceId);
  if (referenceIndex < 0) {
    return [...withoutMoving, movingId];
  }

  const insertIndex = placement === "before" ? referenceIndex : referenceIndex + 1;
  return [...withoutMoving.slice(0, insertIndex), movingId, ...withoutMoving.slice(insertIndex)];
}

export async function getActiveChallengerRowsByIdsInScope(
  client: Pick<typeof db, "select">,
  storageScopeId: string,
  values: Array<string | undefined | null>,
) {
  const userIds = uniqueParticipantUserIds(values);
  if (userIds.length === 0) return [];

  return client
    .select({ id: users.id, name: users.name })
    .from(teamMembers)
    .innerJoin(users, eq(teamMembers.userId, users.id))
    .where(and(eq(teamMembers.teamId, storageScopeId), eq(teamMembers.role, "member"), eq(users.status, "active"), inArray(users.id, userIds)));
}

export async function getActiveMemberRowsByIdsInScope(
  client: Pick<typeof db, "select">,
  storageScopeId: string,
  values: Array<string | undefined | null>,
) {
  const userIds = uniqueParticipantUserIds(values);
  if (userIds.length === 0) return [];

  return client
    .select({ id: users.id, name: users.name })
    .from(teamMembers)
    .innerJoin(users, eq(teamMembers.userId, users.id))
    .where(and(eq(teamMembers.teamId, storageScopeId), eq(users.status, "active"), inArray(users.id, userIds)));
}

export async function getMemberRowsByIdsInScope(
  client: Pick<typeof db, "select">,
  storageScopeId: string,
  values: Array<string | undefined | null>,
) {
  const userIds = uniqueParticipantUserIds(values);
  if (userIds.length === 0) return [];

  return client
    .select({ id: users.id, name: users.name })
    .from(teamMembers)
    .innerJoin(users, eq(teamMembers.userId, users.id))
    .where(and(eq(teamMembers.teamId, storageScopeId), inArray(users.id, userIds)));
}

export async function participantNamesForUserIdsInScope(
  client: Pick<typeof db, "select">,
  storageScopeId: string,
  values: Array<string | undefined | null>,
) {
  const userIds = uniqueParticipantUserIds(values);
  const rows = await getMemberRowsByIdsInScope(client, storageScopeId, userIds);
  const nameByUserId = new Map(rows.map((row) => [row.id, row.name]));
  return userIds.map((userId) => nameByUserId.get(userId)).filter((name): name is string => Boolean(name));
}

export function challengeObjectiveHref(path: "/bounties" | "/tasks", objectiveId: string) {
  return `${path}#objective:${encodeURIComponent(objectiveId)}`;
}

export async function objectiveOutcome(objectiveId: string, scope: RuntimeScope): Promise<ObjectiveFlowMutationOutcome> {
  const data = await getOrfStateSnapshot({ scope });
  const objective = data.objectives.find((item) => item.id === objectiveId);
  return objective ? { status: "ok", objective } : { status: "notFound" };
}
