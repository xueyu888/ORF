import { and, eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { isAchievementPeriod, type AchievementPeriod } from "@orf/contracts/domain/achievementPeriod";
import {
  canReviewObjectiveLootByFlow,
  canSettleObjectiveLootByFlow,
  canSubmitObjectiveLootByFlow,
  objectiveLifecycleTransitions,
} from "@orf/contracts/domain/orfLifecycle";
import {
  isObjectiveChallenger,
  objectiveChallengerTargets,
  objectiveChallengerUserIds,
} from "@orf/contracts/domain/orfObjectiveParticipants";
import {
  allocateSettlementPoints,
  canUseFullCompletionSettlementMultiplier,
  hasPositiveObjectiveBasePoints,
  planObjectiveAcceptance,
  planObjectiveSettlement,
  planObjectiveSettlementEvent,
  type SettlementMultiplierMode,
} from "@orf/contracts/domain/orfSettlement";
import type {
  ContributionAllocation,
  LootResultClaim,
  Objective,
  ObjectiveAcceptedResult,
  ObjectiveLoot,
  ObjectiveSettlementEventKind,
  ObjectiveTrialReview,
  ObjectiveTrialReviewStatus,
  ResultAcceptedResult,
} from "@orf/contracts/types/orf";
import { db, pool } from "../../db/client";
import {
  objectiveAcceptanceReviews,
  objectiveAlignmentRequests,
  objectiveLoot,
  objectives,
  objectiveSettlementEvents,
  objectiveTrialReviews,
  pointLedger,
  results,
  settlementPeriodCorrections,
} from "../../db/schema";
import { deliverCommittedNotification, enqueueNotification, publishNotificationEvent } from "../../messageSystem/notificationPublisher";
import { getOrfStateSnapshot } from "../../readModels/orfTaskManagementReadModel";
import { publishObjectiveInvalidation } from "../../realtime/orfReadModelInvalidations";
import {
  getActiveAdminNotificationRecipients,
  getActiveMemberNotificationRecipientsByIds,
  getUserNameById,
} from "../../repositories/notificationRepository";
import { runtimeScope } from "../../repositories/runtimeScope";
import {
  getMemberRowsByIdsInScope,
  makeId,
  nowIso,
  objectiveOutcome,
  today,
  type ObjectiveActor,
  type ObjectiveFlowMutationOutcome,
} from "./shared";

export interface SubmitObjectiveLootInput {
  body: string;
  resultClaims: LootResultClaim[];
  selfTestReportUrl?: string | null;
  selfTestReportBody?: string | null;
}

export type ObjectiveLootMutationOutcome =
  | { status: "ok"; loot: ObjectiveLoot }
  | { status: "notFound" }
  | { status: "forbidden" }
  | { status: "invalid" }
  | { status: "closed" };

export type ObjectiveTrialReviewMutationOutcome =
  | { status: "ok"; trialReview: ObjectiveTrialReview }
  | { status: "notFound" }
  | { status: "forbidden" }
  | { status: "invalid" }
  | { status: "closed" }
  | { status: "duplicate" };

export interface ReviewObjectiveLootInput {
  lootId?: string;
  acceptedResult?: ObjectiveAcceptedResult;
  resultReviews?: Array<{ resultId: string; acceptedResult: ResultAcceptedResult }>;
  reason?: string;
}

export interface SettleObjectiveLootInput {
  achievementPeriod: AchievementPeriod;
  lootId?: string;
  contributionResolution?: { ratios: ContributionAllocation[]; reason: string };
  contributionRatios?: ContributionAllocation[];
  reason?: string;
  settlementMultiplierMode?: SettlementMultiplierMode;
}

type ObjectiveResultClaimsValidation =
  | { status: "ok"; resultClaims: LootResultClaim[] }
  | { status: "invalid" };

function reportsSettlementTargetHref(input: {
  objectiveId: string;
  achievementPeriod: AchievementPeriod;
}) {
  const query = new URLSearchParams();
  query.set("start", input.achievementPeriod.start);
  query.set("end", input.achievementPeriod.end);
  query.set("objective", input.objectiveId);
  return `/reports?${query.toString()}`;
}

async function notifyObjectiveChallengersOfRevisionRequired(input: {
  actorUserId: string;
  objectiveId: string;
  objectiveTitle: string;
  recipientUserIds: string[];
  reviewedAt: string;
  teamId: string;
}) {
  const recipients = await getActiveMemberNotificationRecipientsByIds(input.teamId, input.recipientUserIds);
  if (recipients.length === 0) {
    return;
  }

  const actorName = await getUserNameById(input.actorUserId);
  await publishNotificationEvent({
    actorName: actorName || "指挥官",
    actorUserId: input.actorUserId,
    body: `「${input.objectiveTitle}」验收未通过，目标已进入待返工，需要继续完成后重新提交。`,
    kind: "objective.revision.required",
    metadata: {
      objectiveTitle: input.objectiveTitle,
      reviewedAt: input.reviewedAt,
      targetTitle: input.objectiveTitle,
    },
    recipientUserIds: recipients,
    targetHref: `/tasks/objectives/${encodeURIComponent(input.objectiveId)}/loot`,
    targetId: input.objectiveId,
    targetType: "objective",
    teamId: input.teamId,
    title: "目标待返工",
  });
}

async function notifyObjectiveChallengersOfPeerReviewRequested(input: {
  actorUserId: string;
  objectiveId: string;
  objectiveTitle: string;
  recipientUserIds: string[];
  reviewedAt: string;
  teamId: string;
}) {
  const recipients = await getActiveMemberNotificationRecipientsByIds(input.teamId, input.recipientUserIds);
  if (recipients.length === 0) {
    return;
  }

  const actorName = await getUserNameById(input.actorUserId);
  await publishNotificationEvent({
    actorName: actorName || "指挥官",
    actorUserId: input.actorUserId,
    body: `「${input.objectiveTitle}」已最终验收通过。目标返工后可能有新的贡献变化，可以重新检查匿名互评是否需要调整。`,
    kind: "objective.peerReview.requested",
    metadata: {
      objectiveTitle: input.objectiveTitle,
      reviewedAt: input.reviewedAt,
      targetTitle: input.objectiveTitle,
    },
    recipientUserIds: recipients,
    targetHref: `/tasks/objectives/${encodeURIComponent(input.objectiveId)}/loot`,
    targetId: input.objectiveId,
    targetType: "objective",
    teamId: input.teamId,
    title: "请检查匿名互评",
  });
}

async function notifyObjectiveChallengersOfSettlement(input: {
  actorUserId: string;
  kind: ObjectiveSettlementEventKind;
  objectiveId: string;
  objectiveTitle: string;
  recipientUserIds: string[];
  settlementPoints: number;
  settledAt: string;
  achievementPeriod: AchievementPeriod;
  teamId: string;
}) {
  const recipients = await getActiveMemberNotificationRecipientsByIds(input.teamId, input.recipientUserIds);
  if (recipients.length === 0) {
    return;
  }

  const actorName = await getUserNameById(input.actorUserId);
  const isFinalCompletion = input.kind === "finalCompletion";
  await publishNotificationEvent({
    actorName: actorName || "指挥官",
    actorUserId: input.actorUserId,
    body: isFinalCompletion
      ? `「${input.objectiveTitle}」已完成最终结算，可以在统计页面查看最终结果。`
      : `「${input.objectiveTitle}」已完成逾期惩罚结算，本次按 ${input.settlementPoints} 分写入统计；目标仍需继续返工直到验收通过。`,
    kind: isFinalCompletion ? "objective.settled" : "objective.settlement.updated",
    metadata: {
      objectiveTitle: input.objectiveTitle,
      settlementKind: input.kind,
      settlementPoints: String(input.settlementPoints),
      settledAt: input.settledAt,
      targetTitle: input.objectiveTitle,
    },
    recipientUserIds: recipients,
    targetHref: reportsSettlementTargetHref({ objectiveId: input.objectiveId, achievementPeriod: input.achievementPeriod }),
    targetId: input.objectiveId,
    targetType: "objective",
    teamId: input.teamId,
    title: isFinalCompletion ? "目标已结算" : "目标惩罚结算",
  });
}

async function validateObjectiveResultClaims(
  objectiveId: string,
  resultClaims: LootResultClaim[],
  client: Pick<typeof db, "select"> = db,
): Promise<ObjectiveResultClaimsValidation> {
  const objectiveResults = await client.select({ id: results.id }).from(results).where(eq(results.objectiveId, objectiveId));
  const resultIds = new Set(objectiveResults.map((result) => result.id));
  const claimsByResult = new Map<string, LootResultClaim>();

  for (const claim of resultClaims) {
    if (!resultIds.has(claim.resultId)) continue;
    const evidenceText = claim.evidenceText.trim();
    if (claim.claim !== "notClaimed" && !evidenceText) {
      return { status: "invalid" };
    }

    claimsByResult.set(claim.resultId, {
      resultId: claim.resultId,
      claim: claim.claim,
      evidenceText,
    });
  }

  if (claimsByResult.size !== resultIds.size) {
    return { status: "invalid" };
  }

  return { status: "ok", resultClaims: Array.from(claimsByResult.values()) };
}

export async function submitObjectiveLoot(
  objectiveId: string,
  input: SubmitObjectiveLootInput,
  actor: ObjectiveActor,
): Promise<ObjectiveLootMutationOutcome> {
  const body = input.body.trim();
  if (!body) {
    return { status: "invalid" };
  }

  const client = await pool.connect();
  const submitted = await drizzle(client).transaction(async (tx) => {
    const [objective] = await tx.select().from(objectives).where(eq(objectives.id, objectiveId)).for("update");
    if (!objective) return { status: "notFound" } as const;
    if (!canSubmitObjectiveLootByFlow(objective)) return { status: "closed" } as const;
    if (actor.role !== "member" || !isObjectiveChallenger(objective, actor.id)) {
      return { status: "forbidden" } as const;
    }

    const claims = await validateObjectiveResultClaims(objectiveId, input.resultClaims, tx);
    if (claims.status === "invalid") return { status: "invalid" } as const;

    const submittedAt = nowIso();
    const resubmitting = objective.flowStatus === objectiveLifecycleTransitions.resubmitLoot.from;
    const transition = resubmitting ? objectiveLifecycleTransitions.resubmitLoot : objectiveLifecycleTransitions.submitLoot;
    await tx.update(objectives)
      .set({
        lootSubmittedAt: submittedAt,
        flowStatus: transition.to,
        acceptedResult: null,
        completionMultiplier: null,
        updatedAt: today(),
        updatedBy: actor.id,
      })
      .where(eq(objectives.id, objectiveId));

    const [saved] = await tx.insert(objectiveLoot).values({
      id: makeId("loot"),
      teamId: objective.teamId,
      objectiveId,
      submittedBy: actor.name,
      submittedByUserId: actor.id,
      body,
      resultClaims: claims.resultClaims,
      selfTestReportUrl: input.selfTestReportUrl?.trim() || null,
      selfTestReportBody: input.selfTestReportBody?.trim() || null,
      submittedAt,
    }).returning();

    if (resubmitting) {
      await tx.update(results)
        .set({ acceptedResult: "unreviewed", updatedBy: actor.id })
        .where(eq(results.objectiveId, objectiveId));
    }

    const { teamId, ...loot } = saved;
    const eventId = await enqueueNotification(client, {
      actorName: actor.name,
      actorUserId: actor.id,
      body: `${actor.name} 已提交「${objective.title}」的目标战利品，需要指挥官验收。`,
      kind: "objective.loot.submitted",
      metadata: { objectiveTitle: objective.title, targetId: objectiveId, targetType: "objective" },
      recipientUserIds: await getActiveAdminNotificationRecipients(teamId, client),
      targetHref: `/tasks/objectives/${encodeURIComponent(objectiveId)}/loot`,
      targetId: loot.id,
      targetType: "objectiveLoot",
      teamId,
      title: "战利品待验收",
    });
    return { status: "ok", loot, teamId, eventId } as const;
  }).finally(() => client.release());

  if (submitted.status !== "ok") return submitted;
  publishObjectiveInvalidation({
    actorUserId: actor.id,
    reason: "objective.loot.changed",
    objectiveId,
    teamId: submitted.teamId,
  });
  await deliverCommittedNotification(submitted.teamId, submitted.eventId);
  return { status: "ok", loot: submitted.loot };
}

export async function submitObjectiveTrialReview(
  objectiveId: string,
  input: SubmitObjectiveLootInput,
  actor: ObjectiveActor,
): Promise<ObjectiveTrialReviewMutationOutcome> {
  const body = input.body.trim();
  if (!body) {
    return { status: "invalid" };
  }

  const [objective] = await db.select().from(objectives).where(eq(objectives.id, objectiveId)).limit(1);
  if (!objective) {
    return { status: "notFound" };
  }

  if (!canSubmitObjectiveLootByFlow(objective)) {
    return { status: "closed" };
  }

  if (actor.role !== "member" || !isObjectiveChallenger(objective, actor.id)) {
    return { status: "forbidden" };
  }

  const resultClaims = await validateObjectiveResultClaims(objectiveId, input.resultClaims);
  if (resultClaims.status === "invalid") {
    return { status: "invalid" };
  }

  const requestedAt = nowIso();
  const trialReviewId = makeId("trial-review");
  const created = await db.transaction(async (tx) => {
    const [lockedObjective] = await tx.select().from(objectives).where(eq(objectives.id, objectiveId)).limit(1).for("update");
    if (!lockedObjective) return { status: "notFound" as const };
    if (!canSubmitObjectiveLootByFlow(lockedObjective)) return { status: "closed" as const };

    const existing = await tx
      .select({ id: objectiveTrialReviews.id })
      .from(objectiveTrialReviews)
      .where(eq(objectiveTrialReviews.objectiveId, objectiveId))
      .limit(1);
    if (existing.length > 0) return { status: "duplicate" as const };

    await tx.insert(objectiveTrialReviews).values({
      id: trialReviewId,
      teamId: lockedObjective.teamId,
      objectiveId: lockedObjective.id,
      requestedBy: actor.name,
      requestedByUserId: actor.id,
      body,
      resultClaims: resultClaims.resultClaims,
      selfTestReportBody: input.selfTestReportBody?.trim() || null,
      status: "requested",
      commanderFeedback: null,
      reviewedBy: null,
      reviewedByUserId: null,
      reviewedAt: null,
      requestedAt,
    });

    await tx
      .update(objectives)
      .set({ updatedAt: today(), updatedBy: actor.id })
      .where(eq(objectives.id, objectiveId));

    return { status: "created" as const, teamId: lockedObjective.teamId };
  });

  if (created.status === "notFound") return { status: "notFound" };
  if (created.status === "closed") return { status: "closed" };
  if (created.status === "duplicate") return { status: "duplicate" };

  publishObjectiveInvalidation({
    actorUserId: actor.id,
    reason: "objective.trialReview.changed",
    objectiveId: objective.id,
    teamId: created.teamId,
  });

  const data = await getOrfStateSnapshot({ scope: runtimeScope(created.teamId) });
  const trialReview = data.objectiveTrialReviews.find((item) => item.id === trialReviewId);
  return trialReview ? { status: "ok", trialReview } : { status: "notFound" };
}

export async function reviewObjectiveTrialReview(
  objectiveId: string,
  trialReviewId: string,
  input: { status: Exclude<ObjectiveTrialReviewStatus, "requested">; commanderFeedback: string },
  actorId: string,
): Promise<ObjectiveTrialReviewMutationOutcome> {
  const commanderFeedback = input.commanderFeedback.trim();
  if (!commanderFeedback) {
    return { status: "invalid" };
  }

  const reviewedAt = nowIso();
  const reviewed = await db.transaction(async (tx) => {
    const [objective] = await tx.select().from(objectives).where(eq(objectives.id, objectiveId)).limit(1).for("update");
    if (!objective) return { status: "notFound" as const };
    if (!canSubmitObjectiveLootByFlow(objective)) return { status: "closed" as const };

    const [trialReview] = await tx
      .select()
      .from(objectiveTrialReviews)
      .where(and(eq(objectiveTrialReviews.id, trialReviewId), eq(objectiveTrialReviews.objectiveId, objectiveId)))
      .limit(1);
    if (!trialReview) return { status: "notFound" as const };
    if (trialReview.status !== "requested") return { status: "closed" as const };

    await tx
      .update(objectiveTrialReviews)
      .set({
        status: input.status,
        commanderFeedback,
        reviewedBy: actorId,
        reviewedByUserId: actorId,
        reviewedAt,
      })
      .where(eq(objectiveTrialReviews.id, trialReviewId));

    await tx
      .update(objectives)
      .set({ updatedAt: today(), updatedBy: actorId })
      .where(eq(objectives.id, objectiveId));

    return { status: "reviewed" as const, teamId: objective.teamId };
  });

  if (reviewed.status === "notFound") return { status: "notFound" };
  if (reviewed.status === "closed") return { status: "closed" };

  publishObjectiveInvalidation({
    actorUserId: actorId,
    reason: "objective.trialReview.changed",
    objectiveId,
    teamId: reviewed.teamId,
  });

  const data = await getOrfStateSnapshot({ scope: runtimeScope(reviewed.teamId) });
  const trialReview = data.objectiveTrialReviews.find((item) => item.id === trialReviewId);
  return trialReview ? { status: "ok", trialReview } : { status: "notFound" };
}

export async function reviewObjectiveLoot(
  objectiveId: string,
  input: ReviewObjectiveLootInput,
  actorId: string,
): Promise<ObjectiveFlowMutationOutcome> {
  const [objective] = await db.select().from(objectives).where(eq(objectives.id, objectiveId)).limit(1);
  if (!objective) return { status: "notFound" };
  if (!canReviewObjectiveLootByFlow(objective) || !objective.lootSubmittedAt) return { status: "invalid" };
  if (!hasPositiveObjectiveBasePoints(objective)) {
    return { status: "invalid", reason: "missingObjectiveBasePoints" };
  }

  const lootRows = await db
    .select()
    .from(objectiveLoot)
    .where(eq(objectiveLoot.objectiveId, objectiveId));
  const sortedLootRows = [...lootRows].sort((left, right) => right.submittedAt.localeCompare(left.submittedAt));
  const loot = input.lootId ? sortedLootRows.find((item) => item.id === input.lootId) : sortedLootRows[0];
  if (!loot) return { status: "notFound" };

  const resultRows = await db.select().from(results).where(eq(results.objectiveId, objectiveId));
  const acceptancePlan = planObjectiveAcceptance({
    objective,
    results: resultRows.map((result) => ({ id: result.id })),
    loot,
    resultReviews: input.resultReviews,
    acceptedResult: input.acceptedResult,
  });

  const acceptedAt = nowIso();
  const normalizedResultReviews = resultRows.map((result) => ({
    resultId: result.id,
    acceptedResult: acceptancePlan.acceptedResultByResultId.get(result.id) ?? "failed",
  }));
  const requiresRevision = acceptancePlan.objectiveAcceptedResult === "abandoned";
  const reviewed = await db.transaction(async (tx) => {
    const updated = await tx
      .update(objectives)
      .set(
        requiresRevision
          ? {
              flowStatus: objectiveLifecycleTransitions.requireRevision.to,
              acceptedResult: acceptancePlan.objectiveAcceptedResult,
              completionMultiplier: acceptancePlan.completionMultiplier,
              objectiveBasePoints: acceptancePlan.basePoints,
              updatedAt: today(),
              updatedBy: actorId,
            }
          : {
              flowStatus: objectiveLifecycleTransitions.acceptLoot.to,
              acceptedAt,
              acceptedResult: acceptancePlan.objectiveAcceptedResult,
              completionMultiplier: acceptancePlan.completionMultiplier,
              objectiveBasePoints: acceptancePlan.basePoints,
              updatedAt: today(),
              updatedBy: actorId,
            },
      )
      .where(and(eq(objectives.id, objectiveId), eq(objectives.flowStatus, objectiveLifecycleTransitions.acceptLoot.from)))
      .returning({ id: objectives.id });
    if (updated.length === 0) {
      return false;
    }

    await tx.insert(objectiveAcceptanceReviews).values({
      id: makeId("acceptance-review"),
      teamId: objective.teamId,
      objectiveId: objective.id,
      lootId: loot.id,
      reviewerUserId: actorId,
      acceptedResult: acceptancePlan.objectiveAcceptedResult,
      resultReviews: normalizedResultReviews,
      reason: input.reason?.trim() || null,
      reviewedAt: acceptedAt,
    });

    for (const result of resultRows) {
      await tx
        .update(results)
        .set({ acceptedResult: acceptancePlan.acceptedResultByResultId.get(result.id) ?? "failed", updatedBy: actorId })
        .where(eq(results.id, result.id));
    }

    if (requiresRevision) {
      await tx
        .update(objectiveAlignmentRequests)
        .set({
          status: "needsWork",
          commanderFeedback: "验收未通过，目标进入待返工。",
          reviewedBy: actorId,
          reviewedByUserId: actorId,
          reviewedAt: acceptedAt,
        })
        .where(
          and(
            eq(objectiveAlignmentRequests.objectiveId, objectiveId),
            eq(objectiveAlignmentRequests.kind, "acceptance"),
            inArray(objectiveAlignmentRequests.status, ["requested", "scheduled"]),
          ),
        );
    } else {
      await tx
        .update(objectiveAlignmentRequests)
        .set({
          status: "completed",
          commanderFeedback: "验收对齐完成，目标已验收。",
          reviewedBy: actorId,
          reviewedByUserId: actorId,
          reviewedAt: acceptedAt,
        })
        .where(
          and(
            eq(objectiveAlignmentRequests.objectiveId, objectiveId),
            eq(objectiveAlignmentRequests.kind, "acceptance"),
            inArray(objectiveAlignmentRequests.status, ["requested", "scheduled"]),
          ),
        );
    }
    return true;
  });
  if (!reviewed) return { status: "invalid" };

  if (requiresRevision) {
    await notifyObjectiveChallengersOfRevisionRequired({
      actorUserId: actorId,
      objectiveId,
      objectiveTitle: objective.title,
      recipientUserIds: objectiveChallengerUserIds(objective),
      reviewedAt: acceptedAt,
      teamId: objective.teamId,
    });
  } else {
    await notifyObjectiveChallengersOfPeerReviewRequested({
      actorUserId: actorId,
      objectiveId,
      objectiveTitle: objective.title,
      recipientUserIds: objectiveChallengerUserIds(objective),
      reviewedAt: acceptedAt,
      teamId: objective.teamId,
    });
  }

  publishObjectiveInvalidation({
    actorUserId: actorId,
    reason: "objective.lifecycle.changed",
    objectiveId,
    teamId: objective.teamId,
  });

  return objectiveOutcome(objectiveId, runtimeScope(objective.teamId));
}

export async function settleObjectiveLoot(
  objectiveId: string,
  input: SettleObjectiveLootInput,
  actorId: string,
): Promise<ObjectiveFlowMutationOutcome> {
  if (!isAchievementPeriod(input.achievementPeriod)) return { status: "invalid" };
  const [objective] = await db.select().from(objectives).where(eq(objectives.id, objectiveId)).limit(1);
  if (!objective) return { status: "notFound" };
  const settlementEventKind = objectiveSettlementEventKindFor(objective);
  if (!canSettleObjectiveLootByFlow(objective) || !settlementEventKind || !objective.lootSubmittedAt) return { status: "invalid" };
  if (settlementEventKind === "deadlinePenalty" && !isObjectiveDeadlineReached(objective)) return { status: "invalid" };
  if (settlementEventKind === "finalCompletion" && !objective.acceptedResult) return { status: "invalid" };
  if (!hasPositiveObjectiveBasePoints(objective)) {
    return { status: "invalid", reason: "missingObjectiveBasePoints" };
  }

  const lootRows = await db
    .select()
    .from(objectiveLoot)
    .where(eq(objectiveLoot.objectiveId, objectiveId));
  const sortedLootRows = [...lootRows].sort((left, right) => right.submittedAt.localeCompare(left.submittedAt));
  const loot = input.lootId ? sortedLootRows.find((item) => item.id === input.lootId) : sortedLootRows[0];
  if (!loot) return { status: "notFound" };

  const existingSettlementEvents = await db
    .select()
    .from(objectiveSettlementEvents)
    .where(eq(objectiveSettlementEvents.objectiveId, objectiveId));
  if (existingSettlementEvents.some((event) => event.kind === settlementEventKind)) return { status: "invalid" };

  const resultRows = await db.select().from(results).where(eq(results.objectiveId, objectiveId));
  const challengerRows = await getMemberRowsByIdsInScope(db, objective.teamId, objective.challengerUserIds ?? []);
  const challengerNameById = new Map(challengerRows.map((member) => [member.id, member.name]));
  const challengerUserIds = objectiveChallengerUserIds(objective);
  const challengerUserIdSet = new Set(challengerUserIds);
  const allChallengerTargets = objectiveChallengerTargets(objective, challengerNameById);
  const participantTargets = input.contributionResolution
    ? settlementParticipantTargetsForResolution(input.contributionResolution.ratios, allChallengerTargets)
    : allChallengerTargets;
  if (!participantTargets) return { status: "invalid" };
  const participantUserIds = participantTargets.map((target) => target.memberUserId);
  const challengers = participantTargets.map((target) => target.member);
  const settlementPlan = planObjectiveSettlement({
    objective: { ...objective, challengers, challengerUserIds: participantUserIds },
    results: resultRows.map((result) => ({ id: result.id })),
    loot,
    resultReviews: resultRows.map((result) => ({
      resultId: result.id,
      acceptedResult: result.acceptedResult,
    })),
    acceptedResult: objective.acceptedResult ?? undefined,
    contributionResolution: input.contributionResolution,
    contributionRatios: input.contributionRatios,
  });
  if (!settlementPlan) return { status: "invalid" };
  const hasDeadlinePenaltyEvent = existingSettlementEvents.some((event) => event.kind === "deadlinePenalty");
  const eventMultiplierInput = {
    acceptedResult: settlementPlan.objectiveAcceptedResult,
    finalDueAt: objective.finalDueAt,
    hasDeadlinePenaltyEvent,
    kind: settlementEventKind,
    lootSubmittedAt: loot.submittedAt,
  };
  const settlementMultiplierMode = input.settlementMultiplierMode ?? "default";
  if (
    settlementMultiplierMode === "fullCompletion" &&
    !canUseFullCompletionSettlementMultiplier(eventMultiplierInput)
  ) {
    return { status: "invalid" };
  }
  const eventPlan = planObjectiveSettlementEvent({
    ...eventMultiplierInput,
    basePoints: settlementPlan.basePoints,
    settlementMultiplierMode,
  });
  const contributionRatios = settlementPlan.contributionRatios.map((item) => {
    const userId = item.memberUserId?.trim() || "";
    return {
      ...item,
      memberName: userId ? challengerNameById.get(userId) ?? item.member : item.member,
      userId,
    };
  });
  if (contributionRatios.some((item) => !item.userId || !challengerUserIdSet.has(item.userId))) {
    return { status: "invalid" };
  }
  const pointAllocations = allocateSettlementPoints({
    contributionRatios,
    settlementPoints: eventPlan.settlementPoints,
  });
  const createdAt = nowIso();
  const reason = input.reason?.trim() || input.contributionResolution?.reason.trim() || objectiveSettlementEventDefaultReason(settlementEventKind, objective.title);
  const settlementEventId = makeId("settlement-event");
  const existingPointRows = await db
    .select({ points: pointLedger.points })
    .from(pointLedger)
    .where(eq(pointLedger.objectiveId, objectiveId));
  const objectiveSettlementPoints = Number(
    (
      existingPointRows.reduce((sum, row) => sum + row.points, 0) +
      pointAllocations.reduce((sum, row) => sum + row.points, 0)
    ).toFixed(2),
  );

  const settled = await db.transaction(async (tx) => {
    const updated = await tx
      .update(objectives)
      .set(
        settlementEventKind === "finalCompletion"
          ? {
              flowStatus: objectiveLifecycleTransitions.settleLoot.to,
              acceptedResult: settlementPlan.objectiveAcceptedResult,
              completionMultiplier: eventPlan.basePoints > 0 ? Number((objectiveSettlementPoints / eventPlan.basePoints).toFixed(4)) : eventPlan.multiplier,
              objectiveBasePoints: settlementPlan.basePoints,
              objectiveSettlementPoints,
              assignedChallengerUserIds: [],
              updatedAt: today(),
              updatedBy: actorId,
            }
          : {
              flowStatus: "revisionRequired",
              acceptedResult: settlementPlan.objectiveAcceptedResult,
              objectiveBasePoints: settlementPlan.basePoints,
              objectiveSettlementPoints,
              updatedAt: today(),
              updatedBy: actorId,
            },
      )
      .where(and(eq(objectives.id, objectiveId), eq(objectives.flowStatus, objective.flowStatus)))
      .returning({ id: objectives.id });
    if (updated.length === 0) {
      return false;
    }

    await tx.insert(objectiveSettlementEvents).values({
      id: settlementEventId,
      teamId: objective.teamId,
      objectiveId: objective.id,
      kind: settlementEventKind,
      lootId: loot.id,
      basePoints: eventPlan.basePoints,
      multiplier: eventPlan.multiplier,
      settlementPoints: eventPlan.settlementPoints,
      reason,
      createdByUserId: actorId,
      achievementStart: input.achievementPeriod.start,
      achievementEnd: input.achievementPeriod.end,
      createdAt,
    });

    if (settlementEventKind === "finalCompletion") {
      for (const result of resultRows) {
        await tx
          .update(results)
          .set({ acceptedResult: settlementPlan.acceptedResultByResultId.get(result.id) ?? "failed", updatedBy: actorId })
          .where(eq(results.id, result.id));
      }
    }

    if (contributionRatios.length > 0) {
      await tx.insert(pointLedger).values(
        pointAllocations.map((item) => ({
          id: makeId("points"),
          teamId: objective.teamId,
          objectiveId: objective.id,
          settlementEventId,
          userId: item.userId,
          memberName: item.memberName,
          points: item.points,
          reason,
          createdAt,
        })),
      );
    }
    await tx
      .update(objectiveAlignmentRequests)
      .set({
        status: settlementEventKind === "finalCompletion" ? "completed" : "needsWork",
        commanderFeedback: settlementEventKind === "finalCompletion"
          ? "验收对齐完成，目标已结算。"
          : "验收未通过，已完成逾期惩罚结算，目标仍需返工。",
        reviewedBy: actorId,
        reviewedByUserId: actorId,
        reviewedAt: createdAt,
      })
      .where(
        and(
          eq(objectiveAlignmentRequests.objectiveId, objectiveId),
          eq(objectiveAlignmentRequests.kind, "acceptance"),
          inArray(objectiveAlignmentRequests.status, ["requested", "scheduled"]),
        ),
      );
    return true;
  });
  if (!settled) return { status: "invalid" };

  await notifyObjectiveChallengersOfSettlement({
    actorUserId: actorId,
    kind: settlementEventKind,
    objectiveId,
    objectiveTitle: objective.title,
    recipientUserIds: objectiveChallengerUserIds(objective),
    settlementPoints: eventPlan.settlementPoints,
    settledAt: createdAt,
    achievementPeriod: input.achievementPeriod,
    teamId: objective.teamId,
  });

  publishObjectiveInvalidation({
    actorUserId: actorId,
    reason: "objective.lifecycle.changed",
    objectiveId,
    teamId: objective.teamId,
  });

  return objectiveOutcome(objectiveId, runtimeScope(objective.teamId));
}

export async function correctSettlementAchievementPeriod(objectiveId: string, eventId: string, input: {
  achievementPeriod: AchievementPeriod;
  expectedPeriod: AchievementPeriod | null;
  reason: string;
}, actorId: string): Promise<ObjectiveFlowMutationOutcome> {
  if (!isAchievementPeriod(input.achievementPeriod) || !input.reason.trim()) return { status: "invalid" };
  const changed = await db.transaction(async tx => {
    const [event] = await tx.select().from(objectiveSettlementEvents)
      .where(and(eq(objectiveSettlementEvents.id, eventId), eq(objectiveSettlementEvents.objectiveId, objectiveId))).for("update");
    if (!event) return null;
    if ((event.achievementStart ?? null) !== (input.expectedPeriod?.start ?? null) || (event.achievementEnd ?? null) !== (input.expectedPeriod?.end ?? null)) return null;
    if (event.achievementStart === input.achievementPeriod.start && event.achievementEnd === input.achievementPeriod.end) return event.teamId;
    await tx.insert(settlementPeriodCorrections).values({
      id: makeId("settlement-period-correction"), settlementEventId: event.id,
      oldStart: event.achievementStart, oldEnd: event.achievementEnd,
      newStart: input.achievementPeriod.start, newEnd: input.achievementPeriod.end,
      reason: input.reason.trim(), actorUserId: actorId, createdAt: nowIso(),
    });
    await tx.update(objectiveSettlementEvents).set({achievementStart:input.achievementPeriod.start, achievementEnd:input.achievementPeriod.end}).where(eq(objectiveSettlementEvents.id,event.id));
    return event.teamId;
  });
  if (!changed) return {status:"invalid"};
  publishObjectiveInvalidation({actorUserId:actorId,reason:"objective.lifecycle.changed",objectiveId,teamId:changed});
  return objectiveOutcome(objectiveId,runtimeScope(changed));
}

function objectiveSettlementEventKindFor(
  objective: Pick<Objective, "flowStatus">,
): ObjectiveSettlementEventKind | null {
  if (objective.flowStatus === "revisionRequired") return "deadlinePenalty";
  if (objective.flowStatus === "accepted") return "finalCompletion";
  return null;
}

function isObjectiveDeadlineReached(
  objective: Pick<Objective, "finalDueAt">,
  currentDate = today(),
) {
  return currentDate >= objective.finalDueAt;
}

function objectiveSettlementEventDefaultReason(
  kind: ObjectiveSettlementEventKind,
  objectiveTitle: string,
) {
  return kind === "deadlinePenalty"
    ? `目标逾期未通过验收惩罚结算：${objectiveTitle}`
    : `目标最终结算：${objectiveTitle}`;
}

function settlementParticipantTargetsForResolution(
  ratios: ContributionAllocation[],
  targets: Array<{ member: string; memberUserId: string }>,
) {
  const targetByUserId = new Map(targets.map((target) => [target.memberUserId, target]));
  const selected = new Map<string, { member: string; memberUserId: string }>();

  for (const ratio of ratios) {
    const target = ratio.memberUserId ? targetByUserId.get(ratio.memberUserId) : undefined;
    if (!target || selected.has(target.memberUserId)) return null;
    selected.set(target.memberUserId, target);
  }

  return selected.size > 0 ? Array.from(selected.values()) : null;
}
