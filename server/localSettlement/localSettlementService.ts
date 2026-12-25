import { eq } from "drizzle-orm";
import { canSubmitObjectiveContributionReviewByFlow } from "@orf/contracts/domain/orfLifecycle";
import { isObjectiveChallenger, objectiveChallengerTargets, objectiveChallengerUserIds } from "@orf/contracts/domain/orfObjectiveParticipants";
import { objectiveSettlementReviewWindow } from "@orf/contracts/domain/orfSettlement";
import type { ContributionReviewDraftPercentAllocation, ContributionReviewPercentAllocation } from "@orf/contracts/types/orf";
import { localDateString } from "@orf/contracts/utils/date";
import { db } from "../db/client";
import { objectiveSettlementEvents, objectives } from "../db/schema";
import { getUserMapsForStorageScope } from "../readModels/orfReadModelMappers";
import { runtimeScopeStorageId, type RuntimeScope } from "../repositories/runtimeScope";
import {
  fetchLocalSettlementService,
  LocalSettlementServiceUnavailableError,
  type LocalSettlementServiceResponse,
} from "./localSettlementProxy";

export type LocalSettlementReviewActor = {
  id: string;
  name: string;
  role: string;
};

export type LocalSettlementDraftInput =
  | {
      allocations: Array<{ input: string; member: string; memberUserId: string }>;
      kind: "score";
    }
  | {
      abstentionReason: string;
      kind: "abstain";
    };

export type LocalSettlementSubmitInput =
  | {
      allocations: Array<{ member: string; memberUserId: string; percent: number }>;
      kind: "score";
    }
  | {
      abstentionReason: string;
      kind: "abstain";
    };

export type LocalSettlementServiceOutcome =
  | { status: "proxy"; response: LocalSettlementServiceResponse }
  | { status: "notFound"; error: "Objective not found" }
  | { status: "forbidden"; error: "Forbidden" }
  | { status: "invalidParticipants"; error: "Invalid settlement participants" }
  | { status: "invalidAllocations"; error: "Invalid contribution review allocations" }
  | { status: "notReadyForSummary"; error: "Objective is not ready for settlement summary" }
  | { status: "unavailable"; error: "Local settlement service unavailable" };

type SettlementObjective = Pick<
  typeof objectives.$inferSelect,
  "challengerUserIds" | "finalDueAt" | "flowStatus" | "id" | "teamId" | "title"
>;

type ContributionTarget = {
  member: string;
  memberUserId: string;
};

type ReviewContext = {
  challengers: string[];
  objective: SettlementObjective;
  targets: ContributionTarget[];
};

type ReviewContextOutcome =
  | { status: "ok"; context: ReviewContext }
  | Extract<LocalSettlementServiceOutcome, { status: "notFound" | "forbidden" | "invalidParticipants" }>;

async function settlementObjectiveInScope(objectiveId: string, scope: RuntimeScope): Promise<SettlementObjective | null> {
  const [objective] = await db
    .select({
      challengerUserIds: objectives.challengerUserIds,
      finalDueAt: objectives.finalDueAt,
      flowStatus: objectives.flowStatus,
      id: objectives.id,
      teamId: objectives.teamId,
      title: objectives.title,
    })
    .from(objectives)
    .where(eq(objectives.id, objectiveId))
    .limit(1);

  if (!objective || objective.teamId !== runtimeScopeStorageId(scope)) return null;
  return objective;
}

async function contributionChallengerTargets(
  objective: SettlementObjective,
  participantUserIds?: string[],
): Promise<ContributionTarget[] | null> {
  const { userNameById } = await getUserMapsForStorageScope(objective.teamId);
  const targets = objectiveChallengerTargets(objective, userNameById);

  if (!participantUserIds) return targets;

  const requestedIds = Array.from(new Set(participantUserIds.map((value) => value.trim()).filter(Boolean)));
  const objectiveUserIdSet = new Set(objectiveChallengerUserIds(objective));
  if (requestedIds.length === 0 || requestedIds.some((userId) => !objectiveUserIdSet.has(userId))) {
    return null;
  }

  const targetByUserId = new Map(targets.map((target) => [target.memberUserId, target]));
  return requestedIds
    .map((userId) => targetByUserId.get(userId))
    .filter((target): target is ContributionTarget => Boolean(target));
}

async function objectiveSettlementEventsForObjective(objectiveId: string) {
  return db
    .select({ kind: objectiveSettlementEvents.kind })
    .from(objectiveSettlementEvents)
    .where(eq(objectiveSettlementEvents.objectiveId, objectiveId));
}

async function resolveReviewContext(input: {
  objectiveId: string;
  scope: RuntimeScope;
  user: LocalSettlementReviewActor;
}): Promise<ReviewContextOutcome> {
  const objective = await settlementObjectiveInScope(input.objectiveId, input.scope);
  if (!objective) {
    return { status: "notFound", error: "Objective not found" };
  }

  if (
    input.user.role !== "member" ||
    !canSubmitObjectiveContributionReviewByFlow(objective) ||
    !objectiveSettlementReviewWindow({
      objective,
      settlementEvents: await objectiveSettlementEventsForObjective(objective.id),
      today: localDateString(new Date()),
    }).open ||
    !isObjectiveChallenger(objective, input.user.id)
  ) {
    return { status: "forbidden", error: "Forbidden" };
  }

  const targets = await contributionChallengerTargets(objective);
  if (!targets || targets.length === 0) {
    return { status: "invalidParticipants", error: "Invalid settlement participants" };
  }

  return {
    status: "ok",
    context: {
      challengers: targets.map((target) => target.member),
      objective,
      targets,
    },
  };
}

function contributionTargetKey(target: ContributionTarget) {
  return target.memberUserId.trim();
}

function inputAllocationByTarget<T extends { member: string; memberUserId: string }>(
  allocations: T[],
  targets: ContributionTarget[],
) {
  if (targets.length === 0 || allocations.length !== targets.length) {
    return null;
  }

  const targetKeys = new Set(targets.map(contributionTargetKey).filter(Boolean));
  if (targetKeys.size !== targets.length) {
    return null;
  }

  const byKey = new Map<string, T>();
  for (const allocation of allocations) {
    const key = allocation.memberUserId?.trim();
    if (!key || !targetKeys.has(key) || byKey.has(key)) return null;
    byKey.set(key, allocation);
  }
  if (byKey.size !== targetKeys.size) {
    return null;
  }

  const ordered = targets.map((target) => byKey.get(contributionTargetKey(target)) ?? null);
  return ordered.every((allocation): allocation is T => allocation !== null) ? ordered : null;
}

export function buildDraftAllocations(input: {
  allocations: Extract<LocalSettlementDraftInput, { kind: "score" }>["allocations"];
  targets: ContributionTarget[];
}): ContributionReviewDraftPercentAllocation[] | null {
  const allocations = inputAllocationByTarget(input.allocations, input.targets);
  if (!allocations) return null;
  return allocations.map((allocation, index) => ({
    input: allocation.input,
    member: input.targets[index]!.member,
    memberUserId: input.targets[index]!.memberUserId,
  }));
}

export function buildSubmitAllocations(input: {
  allocations: Extract<LocalSettlementSubmitInput, { kind: "score" }>["allocations"];
  targets: ContributionTarget[];
}): ContributionReviewPercentAllocation[] | null {
  if (
    input.allocations.some(
      (allocation) =>
        !Number.isInteger(allocation.percent) || allocation.percent < 0 || allocation.percent > 100,
    )
  ) {
    return null;
  }
  const rawTotalPercent = input.allocations.reduce((sum, allocation) => sum + allocation.percent, 0);
  if (rawTotalPercent !== 100) return null;

  const allocations = inputAllocationByTarget(input.allocations, input.targets);
  if (!allocations) return null;
  return allocations.map((allocation, index) => ({
    member: input.targets[index]!.member,
    memberUserId: input.targets[index]!.memberUserId,
    percent: allocation.percent,
  }));
}

async function callLocalSettlementProxy(
  request: Parameters<typeof fetchLocalSettlementService>[0],
): Promise<LocalSettlementServiceOutcome> {
  try {
    return {
      status: "proxy",
      response: await fetchLocalSettlementService(request),
    };
  } catch (error) {
    if (error instanceof LocalSettlementServiceUnavailableError) {
      return { status: "unavailable", error: "Local settlement service unavailable" };
    }
    throw error;
  }
}

export async function getLocalSettlementHealth(): Promise<LocalSettlementServiceOutcome> {
  return callLocalSettlementProxy({ method: "GET", path: "/health" });
}

export async function getMyLocalSettlementReview(input: {
  objectiveId: string;
  scope: RuntimeScope;
  user: LocalSettlementReviewActor;
}): Promise<LocalSettlementServiceOutcome> {
  const resolved = await resolveReviewContext(input);
  if (resolved.status !== "ok") return resolved;

  return callLocalSettlementProxy({
    body: {
      challengers: resolved.context.challengers,
      reviewer: input.user.name,
      reviewerUserId: input.user.id,
      targets: resolved.context.targets,
    },
    method: "POST",
    path: `/objectives/${encodeURIComponent(input.objectiveId)}/reviews/me`,
  });
}

export async function saveLocalSettlementReviewDraft(input: {
  objectiveId: string;
  parseDraft: () => LocalSettlementDraftInput;
  scope: RuntimeScope;
  user: LocalSettlementReviewActor;
}): Promise<LocalSettlementServiceOutcome> {
  const resolved = await resolveReviewContext(input);
  if (resolved.status !== "ok") return resolved;

  const body = input.parseDraft();
  const payload = body.kind === "abstain"
    ? {
        abstentionReason: body.abstentionReason,
        kind: "abstain" as const,
        objectiveId: input.objectiveId,
        objectiveTitle: resolved.context.objective.title,
        reviewer: input.user.name,
        reviewerUserId: input.user.id,
        version: 1 as const,
      }
    : {
        allocations: buildDraftAllocations({
          allocations: body.allocations,
          targets: resolved.context.targets,
        }),
        kind: "score" as const,
        objectiveId: input.objectiveId,
        objectiveTitle: resolved.context.objective.title,
        reviewer: input.user.name,
        reviewerUserId: input.user.id,
        version: 1 as const,
      };
  if (payload.kind === "score" && !payload.allocations) {
    return { status: "invalidAllocations", error: "Invalid contribution review allocations" };
  }

  return callLocalSettlementProxy({
    body: { challengers: resolved.context.challengers, payload, targets: resolved.context.targets },
    method: "PUT",
    path: `/objectives/${encodeURIComponent(input.objectiveId)}/reviews/draft`,
  });
}

export async function deleteLocalSettlementReviewDraft(input: {
  objectiveId: string;
  scope: RuntimeScope;
  user: LocalSettlementReviewActor;
}): Promise<LocalSettlementServiceOutcome> {
  const resolved = await resolveReviewContext(input);
  if (resolved.status !== "ok") return resolved;

  return callLocalSettlementProxy({
    body: { reviewer: input.user.name, reviewerUserId: input.user.id },
    method: "DELETE",
    path: `/objectives/${encodeURIComponent(input.objectiveId)}/reviews/draft`,
  });
}

export async function submitLocalSettlementReview(input: {
  objectiveId: string;
  parseSubmission: () => LocalSettlementSubmitInput;
  scope: RuntimeScope;
  user: LocalSettlementReviewActor;
}): Promise<LocalSettlementServiceOutcome> {
  const resolved = await resolveReviewContext(input);
  if (resolved.status !== "ok") return resolved;

  const body = input.parseSubmission();
  const payload = body.kind === "abstain"
    ? {
        abstentionReason: body.abstentionReason,
        kind: "abstain" as const,
        objectiveId: input.objectiveId,
        objectiveTitle: resolved.context.objective.title,
        reviewer: input.user.name,
        reviewerUserId: input.user.id,
        version: 1 as const,
      }
    : {
        allocations: buildSubmitAllocations({
          allocations: body.allocations,
          targets: resolved.context.targets,
        }),
        kind: "score" as const,
        objectiveId: input.objectiveId,
        objectiveTitle: resolved.context.objective.title,
        reviewer: input.user.name,
        reviewerUserId: input.user.id,
        version: 1 as const,
      };
  if (payload.kind === "score" && !payload.allocations) {
    return { status: "invalidAllocations", error: "Invalid contribution review allocations" };
  }

  return callLocalSettlementProxy({
    body: { challengers: resolved.context.challengers, payload, targets: resolved.context.targets },
    method: "POST",
    path: `/objectives/${encodeURIComponent(input.objectiveId)}/reviews/submit`,
  });
}

export async function getMyLocalSettlementReviewHistory(input: {
  objectiveId: string;
  scope: RuntimeScope;
  user: LocalSettlementReviewActor;
}): Promise<LocalSettlementServiceOutcome> {
  const resolved = await resolveReviewContext(input);
  if (resolved.status !== "ok") return resolved;

  return callLocalSettlementProxy({
    body: {
      challengers: resolved.context.challengers,
      reviewer: input.user.name,
      reviewerUserId: input.user.id,
      targets: resolved.context.targets,
    },
    method: "POST",
    path: `/objectives/${encodeURIComponent(input.objectiveId)}/reviews/history`,
  });
}

export async function getLocalSettlementSummary(input: {
  objectiveId: string;
  participantUserIds?: string[];
  scope: RuntimeScope;
}): Promise<LocalSettlementServiceOutcome> {
  const objective = await settlementObjectiveInScope(input.objectiveId, input.scope);
  if (!objective) {
    return { status: "notFound", error: "Objective not found" };
  }

  if (
    !objectiveSettlementReviewWindow({
      objective,
      settlementEvents: await objectiveSettlementEventsForObjective(objective.id),
      today: localDateString(new Date()),
    }).open
  ) {
    return { status: "notReadyForSummary", error: "Objective is not ready for settlement summary" };
  }

  const targets = await contributionChallengerTargets(objective, input.participantUserIds);
  if (!targets) {
    return { status: "invalidParticipants", error: "Invalid settlement participants" };
  }

  return callLocalSettlementProxy({
    body: {
      challengers: targets.map((target) => target.member),
      targets,
    },
    method: "POST",
    path: `/objectives/${encodeURIComponent(input.objectiveId)}/summary`,
  });
}
