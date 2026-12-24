import { and, eq, inArray, isNotNull, lte } from "drizzle-orm";
import {
  objectiveAlignmentNeedsWorkFeedback,
  objectiveAlignmentReviewStatusText,
} from "@orf/contracts/domain/orfAlignment";
import { objectiveChallengeEntryClosed as objectiveClosedForChallengeEntry } from "@orf/contracts/domain/orfChallengeEntry";
import { validateObjectiveDeadlineChange } from "@orf/contracts/domain/orfDeadline";
import {
  canAcceptObjectiveChallengeByFlow,
  canApplyForObjectiveChallenge,
  canDeleteObjectiveByFlow,
  canRecruitObjectiveChallengersByFlow,
  canReinforceObjectiveChallengersByFlow,
  canReviewObjectiveChallengeApplications,
  objectiveFlowStatusAfterChallengeApplication,
  objectiveFlowStatusAfterChallengeApplicationReview,
  objectiveFlowStatusAfterRecruitment,
  objectiveFreezeReadinessAfterReestimate,
  objectiveLifecycleInitialState,
  objectiveLifecycleTransitions,
} from "@orf/contracts/domain/orfLifecycle";
import {
  isObjectiveAssignedChallenger,
  isObjectiveChallenger,
  objectiveAssignedChallengerUserIds,
  objectiveChallengerUserIds,
  objectiveHasChallengers,
  uniqueParticipantUserIds,
} from "@orf/contracts/domain/orfObjectiveParticipants";
import {
  calculateObjectiveReestimateDueAt,
  isObjectiveReestimateDueAtElapsed,
  resolveObjectiveReestimateWindowSync,
  validateFrozenReestimateReopenDueAt,
} from "@orf/contracts/domain/orfReestimateWindow";
import {
  canEditObjectiveBasePointsByFlow,
  isValidObjectiveBasePoints,
} from "@orf/contracts/domain/orfSettlement";
import type {
  ChallengeApplication,
  Objective,
  ObjectiveAlignmentRequest,
  ObjectiveAlignmentRequestKind,
  ObjectiveAlignmentRequestStatus,
} from "@orf/contracts/types/orf";
import { db } from "../../db/client";
import {
  commentThreads,
  objectiveAlignmentRequests,
  objectives,
  projects,
  results,
  taskChecklistItems,
  tasks,
} from "../../db/schema";
import { publishNotificationEvent } from "../../messageSystem/notificationPublisher";
import { getOrfStateSnapshot } from "../../readModels/orfTaskManagementReadModel";
import { publishObjectiveInvalidation, publishOrfDataInvalidation } from "../../realtime/orfReadModelInvalidations";
import { publishRealtimeSystemBroadcastToUsers } from "../../realtime/realtimeEventBus";
import {
  getActiveAdminNotificationRecipients,
  getActiveMemberNotificationRecipientsByIds,
  getActiveTeamNotificationRecipients,
  getUserNameById,
} from "../../repositories/notificationRepository";
import { runtimeScope, runtimeScopeStorageId, type RuntimeScope } from "../../repositories/runtimeScope";
import {
  addDays,
  challengeObjectiveHref,
  getActiveChallengerRowsByIdsInScope,
  makeId,
  nowIso,
  nullableTrimmedText,
  objectiveOutcome,
  participantNamesForUserIdsInScope,
  requiredStorageScope,
  today,
  type ObjectiveActor,
  type ObjectiveFlowMutationOutcome,
  type ObjectiveMutationInvalidReason,
  type ScopedMemberIdentity,
} from "./shared";

export interface CreateObjectiveInput {
  title: string;
  whyItMatters: string;
  projectId?: string | null;
  cycle: string;
  boundary: string;
  finalDueAt?: string;
}

export type AcceptObjectiveChallengeOutcome =
  | { status: "accepted"; objective: Objective }
  | { status: "alreadyAccepted"; challengers: string[] }
  | { status: "forbidden" }
  | { status: "invalidDueDate" }
  | { status: "closed" }
  | { status: "notFound" };

export type ApplyObjectiveChallengeOutcome =
  | { status: "applied"; objective: Objective }
  | { status: "alreadyApplied" }
  | { status: "alreadyAccepted"; challengers: string[] }
  | { status: "alreadyRecruited" }
  | { status: "forbidden" }
  | { status: "invalidReason" }
  | { status: "closed" }
  | { status: "notFound" };

export type ObjectiveAlignmentMutationOutcome =
  | { status: "ok"; request: ObjectiveAlignmentRequest }
  | { status: "invalid"; reason?: ObjectiveMutationInvalidReason }
  | { status: "notFound" }
  | { status: "forbidden" }
  | { status: "duplicate" }
  | { status: "closed" };

export type ReinforceObjectiveChallengersOutcome =
  | { status: "ok"; objective: Objective }
  | { status: "notFound" }
  | { status: "closed" }
  | { status: "invalid" }
  | { status: "duplicate" };

export type OverdueReestimateFreezeSweepResult = {
  attempted: number;
  frozen: number;
  blocked: Partial<Record<ObjectiveMutationInvalidReason | "unknown", number>>;
};

export interface CreateObjectiveAlignmentRequestInput {
  kind: ObjectiveAlignmentRequestKind;
  scheduledAt?: string | null;
  meetingRoom?: string | null;
  note?: string | null;
}

export interface ReviewObjectiveAlignmentRequestInput {
  status: Extract<ObjectiveAlignmentRequestStatus, "scheduled" | "completed" | "needsWork" | "cancelled">;
  scheduledAt?: string | null;
  meetingRoom?: string | null;
  confirmationDueAt?: string | null;
  commanderFeedback?: string | null;
}

export type ObjectiveDetailsMutationOutcome =
  | { status: "ok"; objective: Objective }
  | { status: "notFound" }
  | { status: "invalid" }
  | { status: "locked" };

async function notifyAdminsOfChallengeApplication(input: {
  actorUserId?: string | null;
  applicant: string;
  objectiveId: string;
  objectiveTitle: string;
  reason: string;
  teamId: string;
}) {
  await publishNotificationEvent({
    actorName: input.applicant,
    actorUserId: input.actorUserId,
    body: `${input.applicant} 申请挑战「${input.objectiveTitle}」：${input.reason}`,
    kind: "challenge.application.created",
    metadata: { applicant: input.applicant, objectiveTitle: input.objectiveTitle, reason: input.reason },
    recipientUserIds: await getActiveAdminNotificationRecipients(input.teamId),
    targetHref: challengeObjectiveHref("/tasks", input.objectiveId),
    targetId: input.objectiveId,
    targetType: "objective",
    teamId: input.teamId,
    title: "新的挑战申请",
  });
}

async function notifyTeamOfObjectivePublication(input: {
  actorUserId: string;
  objectiveId: string;
  objectivePublishedAt: string;
  objectiveTitle: string;
  teamId: string;
}) {
  const actorName = await getUserNameById(input.actorUserId);
  const actorDisplayName = actorName || "指挥官";
  const targetHref = challengeObjectiveHref("/bounties", input.objectiveId);
  const body = `新的悬赏目标「${input.objectiveTitle}」已发布到悬赏大厅。`;
  const notifications = await publishNotificationEvent({
    actorName: actorDisplayName,
    actorUserId: input.actorUserId,
    body,
    kind: "objective.published",
    metadata: { objectivePublishedAt: input.objectivePublishedAt, objectiveTitle: input.objectiveTitle },
    recipientUserIds: await getActiveTeamNotificationRecipients(input.teamId),
    targetHref,
    targetId: input.objectiveId,
    targetType: "objective",
    teamId: input.teamId,
    title: "新悬赏发布",
  });
  publishRealtimeSystemBroadcastToUsers(input.teamId, notifications.map((notification) => notification.recipientUserId), {
    id: `objective-published:${input.objectiveId}`,
    body,
    createdAt: nowIso(),
    notificationKind: "objective.published",
    targetHref,
    title: "新悬赏发布",
    tone: "bounty",
  });
}

async function challengeApplicationRecipientUserIds(input: {
  applicant: string;
  applicantUserId: string;
  teamId: string;
}) {
  return getActiveMemberNotificationRecipientsByIds(input.teamId, [input.applicantUserId]);
}

async function notifyMemberOfChallengeApplicationApproval(input: {
  actorUserId: string;
  applicant: string;
  applicantUserId: string;
  objectiveId: string;
  objectiveTitle: string;
  teamId: string;
}) {
  const actorName = await getUserNameById(input.actorUserId);
  await publishNotificationEvent({
    actorName: actorName || "指挥官",
    actorUserId: input.actorUserId,
    body: `你申请挑战「${input.objectiveTitle}」已通过，头像已挂到悬赏大厅目标上。`,
    kind: "challenge.application.approved",
    metadata: { applicant: input.applicant, objectiveTitle: input.objectiveTitle },
    recipientUserIds: await challengeApplicationRecipientUserIds(input),
    targetHref: challengeObjectiveHref("/bounties", input.objectiveId),
    targetId: input.objectiveId,
    targetType: "objective",
    teamId: input.teamId,
    title: "挑战申请已通过",
  });
}

async function notifyMemberOfChallengeApplicationRejection(input: {
  actorUserId: string;
  applicant: string;
  applicantUserId: string;
  objectiveId: string;
  objectiveTitle: string;
  teamId: string;
}) {
  const actorName = await getUserNameById(input.actorUserId);
  await publishNotificationEvent({
    actorName: actorName || "指挥官",
    actorUserId: input.actorUserId,
    body: `你申请挑战「${input.objectiveTitle}」未通过。`,
    kind: "challenge.application.rejected",
    metadata: { applicant: input.applicant, objectiveTitle: input.objectiveTitle },
    recipientUserIds: await challengeApplicationRecipientUserIds(input),
    targetHref: challengeObjectiveHref("/bounties", input.objectiveId),
    targetId: input.objectiveId,
    targetType: "objective",
    teamId: input.teamId,
    title: "挑战申请未通过",
  });
}

async function notifyMembersOfRecruitment(input: {
  actorUserId: string;
  memberUserIds: string[];
  objectiveId: string;
  objectiveTitle: string;
  teamId: string;
}) {
  const actorName = await getUserNameById(input.actorUserId);
  await publishNotificationEvent({
    actorName: actorName || "指挥官",
    actorUserId: input.actorUserId,
    body: `你被征召挑战「${input.objectiveTitle}」，请在悬赏大厅接受或拒绝。`,
    kind: "objective.recruitment.created",
    metadata: { objectiveTitle: input.objectiveTitle },
    recipientUserIds: await getActiveMemberNotificationRecipientsByIds(input.teamId, input.memberUserIds),
    targetHref: challengeObjectiveHref("/bounties", input.objectiveId),
    targetId: input.objectiveId,
    targetType: "objective",
    teamId: input.teamId,
    title: "新的征召",
  });
}

async function notifyMembersOfReinforcement(input: {
  actorUserId: string;
  memberUserIds: string[];
  objectiveId: string;
  objectiveTitle: string;
  teamId: string;
}) {
  const actorName = await getUserNameById(input.actorUserId);
  await publishNotificationEvent({
    actorName: actorName || "指挥官",
    actorUserId: input.actorUserId,
    body: `你被加派到目标「${input.objectiveTitle}」，可以在我的挑战中处理执行事项。`,
    kind: "objective.reinforcement.added",
    metadata: { objectiveTitle: input.objectiveTitle },
    recipientUserIds: await getActiveMemberNotificationRecipientsByIds(input.teamId, input.memberUserIds),
    targetHref: challengeObjectiveHref("/tasks", input.objectiveId),
    targetId: input.objectiveId,
    targetType: "objective",
    teamId: input.teamId,
    title: "目标加派",
  });
}

async function notifyAdminsOfChallengeAcceptance(input: {
  actorUserId?: string | null;
  challenger: string;
  objectiveId: string;
  objectiveTitle: string;
  teamId: string;
}) {
  await publishNotificationEvent({
    actorName: input.challenger,
    actorUserId: input.actorUserId,
    body: `${input.challenger} 已接受「${input.objectiveTitle}」的挑战，目标已进入重估。`,
    kind: "objective.challenge.accepted",
    metadata: { challenger: input.challenger, objectiveTitle: input.objectiveTitle },
    recipientUserIds: await getActiveAdminNotificationRecipients(input.teamId),
    targetHref: challengeObjectiveHref("/tasks", input.objectiveId),
    targetId: input.objectiveId,
    targetType: "objective",
    teamId: input.teamId,
    title: "挑战已接受",
  });
}

function objectiveAlignmentKindLabel(kind: ObjectiveAlignmentRequestKind) {
  if (kind === "reestimateCompletion") return "重估完成";
  if (kind === "frozenReestimate") return "重新重估";
  return "验收";
}

function objectiveAlignmentTargetHref(kind: ObjectiveAlignmentRequestKind, objectiveId: string) {
  return kind === "acceptance" ? `/tasks/objectives/${encodeURIComponent(objectiveId)}/loot` : challengeObjectiveHref("/tasks", objectiveId);
}

async function notifyAdminsOfObjectiveAlignmentRequest(input: {
  actorName: string;
  actorUserId: string;
  kind: ObjectiveAlignmentRequestKind;
  meetingRoom?: string | null;
  objectiveId: string;
  objectiveTitle: string;
  requestId: string;
  scheduledAt?: string | null;
  teamId: string;
}) {
  const label = objectiveAlignmentKindLabel(input.kind);
  const scheduleText = input.scheduledAt ? `，建议时间 ${input.scheduledAt}` : "";
  const roomText = input.meetingRoom ? `，会议室 ${input.meetingRoom}` : "，请约时间并定好会议室";
  await publishNotificationEvent({
    actorName: input.actorName,
    actorUserId: input.actorUserId,
    body: `${input.actorName} 申请「${input.objectiveTitle}」${label}对齐${scheduleText}${roomText}。`,
    kind: "objective.alignment.requested",
    metadata: { kind: input.kind, objectiveTitle: input.objectiveTitle, requestedBy: input.actorName },
    recipientUserIds: await getActiveAdminNotificationRecipients(input.teamId),
    targetHref: objectiveAlignmentTargetHref(input.kind, input.objectiveId),
    targetId: input.objectiveId,
    targetType: "objective",
    teamId: input.teamId,
    title: `${label}待对齐`,
  });
}

async function notifyMemberOfObjectiveAlignmentReview(input: {
  actorUserId: string;
  commanderFeedback?: string | null;
  kind: ObjectiveAlignmentRequestKind;
  objectiveId: string;
  objectiveTitle: string;
  requestedBy: string;
  requestedByUserId: string;
  status: ObjectiveAlignmentRequestStatus;
  teamId: string;
}) {
  const actorName = await getUserNameById(input.actorUserId);
  const label = objectiveAlignmentKindLabel(input.kind);
  const statusText = objectiveAlignmentReviewStatusText(input.kind, input.status);
  const feedback = input.commanderFeedback?.trim();
  await publishNotificationEvent({
    actorName: actorName || "指挥官",
    actorUserId: input.actorUserId,
    body: feedback
      ? `「${input.objectiveTitle}」${label}对齐${statusText}：${feedback}`
      : `「${input.objectiveTitle}」${label}对齐${statusText}。`,
    kind: "objective.alignment.reviewed",
    metadata: { kind: input.kind, objectiveTitle: input.objectiveTitle, status: input.status },
    recipientUserIds: await getActiveMemberNotificationRecipientsByIds(input.teamId, [input.requestedByUserId]),
    targetHref: objectiveAlignmentTargetHref(input.kind, input.objectiveId),
    targetId: input.objectiveId,
    targetType: "objective",
    teamId: input.teamId,
    title: `${label}对齐更新`,
  });
}

async function objectiveAlignmentOutcome(requestId: string, scope: RuntimeScope): Promise<ObjectiveAlignmentMutationOutcome> {
  const data = await getOrfStateSnapshot({ scope });
  const request = data.objectiveAlignmentRequests.find((item) => item.id === requestId);
  return request ? { status: "ok", request } : { status: "notFound" };
}

export async function createObjective(input: CreateObjectiveInput, context: { scope: RuntimeScope; userId: string }): Promise<Objective | null> {
  const id = makeId("obj");
  const now = today();
  const storageScopeId = runtimeScopeStorageId(context.scope);
  const projectId = nullableTrimmedText(input.projectId);
  if (projectId) {
    const [project] = await db.select({ id: projects.id }).from(projects).where(and(eq(projects.id, projectId), eq(projects.teamId, storageScopeId))).limit(1);
    if (!project) return null;
  }

  await db.insert(objectives).values({
    id,
    teamId: storageScopeId,
    title: input.title,
    description: input.whyItMatters,
    whyItMatters: input.whyItMatters,
    projectId,
    cycle: input.cycle,
    flowStatus: objectiveLifecycleInitialState.flowStatus,
    status: "Draft",
    confidence: 50,
    progress: 0,
    boundary: input.boundary,
    successDefinition: "Success definition will be refined during result planning.",
    finalDueAt: input.finalDueAt ?? addDays(now, 14),
    challengers: [],
    challengerUserIds: [],
    assignedChallengers: [],
    assignedChallengerUserIds: [],
    challengeApplications: [],
    acceptedAt: null,
    confirmationDueAt: null,
    confirmedAt: null,
    lootSubmittedAt: null,
    acceptedResult: null,
    completionMultiplier: null,
    objectiveBasePoints: 0,
    objectiveSettlementPoints: null,
    publishedAt: null,
    createdAt: now,
    updatedAt: now,
    createdBy: context.userId,
    updatedBy: context.userId,
  });

  publishOrfDataInvalidation({
    actorUserId: context.userId,
    models: ["taskManagement"],
    reason: "objective.created",
    target: { id, type: "objective" },
    teamId: storageScopeId,
  });

  const data = await getOrfStateSnapshot({ scope: context.scope });
  return data.objectives.find((objective) => objective.id === id) ?? null;
}

export async function acceptObjectiveChallenge(objectiveId: string, actorId: string): Promise<AcceptObjectiveChallengeOutcome> {
  if (!actorId.trim()) {
    return { status: "notFound" };
  }

  const acceptedResult = await db.transaction(async (tx) => {
    const [objective] = await tx.select().from(objectives).where(eq(objectives.id, objectiveId)).limit(1).for("update");
    if (!objective) {
      return { status: "notFound" as const };
    }

    const actor = (await getActiveChallengerRowsByIdsInScope(tx, objective.teamId, [actorId]))[0] ?? null;
    if (!actor) {
      return { status: "forbidden" as const };
    }

    const currentChallengerUserIds = objectiveChallengerUserIds(objective);
    if (isObjectiveChallenger(objective, actor.id)) {
      return {
        status: "alreadyAccepted" as const,
        challengers: await participantNamesForUserIdsInScope(tx, objective.teamId, currentChallengerUserIds),
      };
    }
    if (objectiveClosedForChallengeEntry(objective) || !canAcceptObjectiveChallengeByFlow(objective)) {
      return { status: "closed" as const };
    }

    const assignedChallengerUserIds = objectiveAssignedChallengerUserIds(objective);
    const applications = objective.challengeApplications ?? [];
    const hasApprovedApplication = applications.some((application) => (application.applicantUserId ?? null) === actor.id && application.status === "approved");
    if (!isObjectiveAssignedChallenger({ assignedChallengerUserIds, challengerUserIds: currentChallengerUserIds }, actor.id) && !hasApprovedApplication) {
      return { status: "forbidden" as const };
    }

    const acceptedAt = nowIso();
    const nextConfirmationDueAt = calculateObjectiveReestimateDueAt(objective.finalDueAt, acceptedAt);
    if (!nextConfirmationDueAt) {
      return { status: "invalidDueDate" as const };
    }

    const nextAssignedChallengerUserIds = assignedChallengerUserIds.filter((userId) => userId !== actor.id);
    await tx
      .update(objectives)
      .set({
        challengerUserIds: [...currentChallengerUserIds, actor.id],
        assignedChallengerUserIds: nextAssignedChallengerUserIds,
        flowStatus: objectiveLifecycleTransitions.acceptChallenge.to,
        acceptedAt: objective.acceptedAt ?? acceptedAt,
        confirmationDueAt: objective.confirmationDueAt ?? nextConfirmationDueAt,
        challengeApplications: applications.map((application) =>
          (application.applicantUserId ?? null) === actor.id && application.status === "approved" ? { ...application, applicant: actor.name, applicantUserId: actor.id, decidedAt: application.decidedAt ?? acceptedAt } : application,
        ),
        status: objective.status === "Draft" ? "On Track" : objective.status,
        updatedAt: today(),
        updatedBy: actorId,
      })
      .where(eq(objectives.id, objectiveId));

    return {
      status: "accepted" as const,
      scope: runtimeScope(objective.teamId),
      notification: {
        actorUserId: actorId,
        challenger: actor.name,
        objectiveId,
        objectiveTitle: objective.title,
        teamId: objective.teamId,
      },
    };
  });

  if (acceptedResult.status !== "accepted") {
    return acceptedResult;
  }

  await notifyAdminsOfChallengeAcceptance(acceptedResult.notification);
  publishObjectiveInvalidation({
    actorUserId: actorId,
    reason: "objective.lifecycle.changed",
    objectiveId,
    teamId: runtimeScopeStorageId(acceptedResult.scope),
  });

  const data = await getOrfStateSnapshot({ scope: acceptedResult.scope });
  const accepted = data.objectives.find((item) => item.id === objectiveId);
  return accepted ? { status: "accepted", objective: accepted } : { status: "notFound" };
}

export async function applyForObjectiveChallenge(objectiveId: string, actorUserId: string, reason: string): Promise<ApplyObjectiveChallengeOutcome> {
  if (!actorUserId.trim()) {
    return { status: "notFound" };
  }
  const applicationReason = reason.trim();
  if (!applicationReason) {
    return { status: "invalidReason" };
  }

  const appliedResult = await db.transaction(async (tx) => {
    const [objective] = await tx.select().from(objectives).where(eq(objectives.id, objectiveId)).limit(1).for("update");
    if (!objective) {
      return { status: "notFound" as const };
    }

    const actor = (await getActiveChallengerRowsByIdsInScope(tx, objective.teamId, [actorUserId]))[0] ?? null;
    if (!actor) {
      return { status: "forbidden" as const };
    }

    const challengerUserIds = objectiveChallengerUserIds(objective);
    if (isObjectiveChallenger({ challengerUserIds }, actor.id)) {
      return {
        status: "alreadyAccepted" as const,
        challengers: await participantNamesForUserIdsInScope(tx, objective.teamId, challengerUserIds),
      };
    }
    const assignedChallengerUserIds = objectiveAssignedChallengerUserIds(objective);
    if (isObjectiveAssignedChallenger({ assignedChallengerUserIds, challengerUserIds }, actor.id)) {
      return { status: "alreadyRecruited" as const };
    }
    if (objectiveClosedForChallengeEntry(objective) || !canApplyForObjectiveChallenge(objective)) {
      return { status: "closed" as const };
    }

    const applications = objective.challengeApplications ?? [];
    if (applications.some((application) => (application.applicantUserId ?? null) === actor.id && application.status === "pending")) {
      return { status: "alreadyApplied" as const };
    }

    const application: ChallengeApplication = {
      id: makeId("challenge-application"),
      applicant: actor.name,
      applicantUserId: actor.id,
      reason: applicationReason,
      status: "pending",
      createdAt: nowIso(),
      decidedAt: null,
    };

    await tx
      .update(objectives)
      .set({
        challengeApplications: [application, ...applications],
        flowStatus: objectiveFlowStatusAfterChallengeApplication(objective.flowStatus),
        updatedAt: today(),
      })
      .where(eq(objectives.id, objectiveId));

    return {
      status: "applied" as const,
      scope: runtimeScope(objective.teamId),
      notification: {
        actorUserId,
        applicant: actor.name,
        objectiveId,
        objectiveTitle: objective.title,
        reason: applicationReason,
        teamId: objective.teamId,
      },
    };
  });

  if (appliedResult.status !== "applied") {
    return appliedResult;
  }

  await notifyAdminsOfChallengeApplication(appliedResult.notification);
  publishObjectiveInvalidation({
    actorUserId,
    reason: "objective.challenge.application.changed",
    objectiveId,
    teamId: runtimeScopeStorageId(appliedResult.scope),
  });

  const data = await getOrfStateSnapshot({ scope: appliedResult.scope });
  const applied = data.objectives.find((item) => item.id === objectiveId);
  return applied ? { status: "applied", objective: applied } : { status: "notFound" };
}

export async function publishObjective(objectiveId: string, actorId: string): Promise<ObjectiveFlowMutationOutcome> {
  const transition = objectiveLifecycleTransitions.publishCandidate;
  const publishedAt = today();
  const updated = await db
    .update(objectives)
    .set({ flowStatus: transition.to, status: "Draft", publishedAt, updatedAt: publishedAt, updatedBy: actorId })
    .where(and(eq(objectives.id, objectiveId), eq(objectives.flowStatus, transition.from)))
    .returning({ id: objectives.id, teamId: objectives.teamId, title: objectives.title });
  if (updated.length === 0) {
    const [existing] = await db.select({ id: objectives.id }).from(objectives).where(eq(objectives.id, objectiveId)).limit(1);
    return existing ? { status: "invalid" } : { status: "notFound" };
  }
  const published = updated[0]!;
  await notifyTeamOfObjectivePublication({
    actorUserId: actorId,
    objectiveId: published.id,
    objectivePublishedAt: publishedAt,
    objectiveTitle: published.title,
    teamId: published.teamId,
  });
  publishObjectiveInvalidation({
    actorUserId: actorId,
    reason: "objective.lifecycle.changed",
    objectiveId,
    teamId: published.teamId,
  });
  return objectiveOutcome(objectiveId, requiredStorageScope(published.teamId));
}

export async function approveObjectiveChallengeApplication(
  objectiveId: string,
  applicationId: string,
  actorId: string,
): Promise<ObjectiveFlowMutationOutcome> {
  const approvedResult = await db.transaction(async (tx) => {
    const [objective] = await tx.select().from(objectives).where(eq(objectives.id, objectiveId)).limit(1).for("update");
    if (!objective) return { status: "notFound" as const };
    if (objectiveClosedForChallengeEntry(objective) || !canReviewObjectiveChallengeApplications(objective)) return { status: "invalid" as const };

    const applications = objective.challengeApplications ?? [];
    const application = applications.find((item) => item.id === applicationId && item.status === "pending");
    if (!application) return { status: "notFound" as const };

    const acceptedAt = nowIso();
    const nextConfirmationDueAt = calculateObjectiveReestimateDueAt(objective.finalDueAt, acceptedAt);
    if (!nextConfirmationDueAt) return { status: "invalid" as const };
    const applicantUserId = application.applicantUserId?.trim();
    if (!applicantUserId) return { status: "invalid" as const };
    const applicant = (await getActiveChallengerRowsByIdsInScope(tx, objective.teamId, [applicantUserId]))[0] ?? null;
    if (!applicant) return { status: "invalid" as const };

    const challengerUserIds = objectiveChallengerUserIds(objective);
    await tx
      .update(objectives)
      .set({
        challengerUserIds: uniqueParticipantUserIds([...challengerUserIds, applicant.id]),
        flowStatus: objectiveLifecycleTransitions.acceptChallenge.to,
        acceptedAt: objective.acceptedAt ?? acceptedAt,
        confirmationDueAt: objective.confirmationDueAt ?? nextConfirmationDueAt,
        challengeApplications: applications.map((item) =>
          item.id === applicationId ? { ...item, applicant: applicant.name, applicantUserId: applicant.id, status: "approved", decidedAt: acceptedAt, decidedBy: actorId } : item,
        ),
        status: objective.status === "Draft" ? "On Track" : objective.status,
        updatedAt: today(),
        updatedBy: actorId,
      })
      .where(eq(objectives.id, objectiveId));

    return {
      status: "ok" as const,
      scope: runtimeScope(objective.teamId),
      notification: {
        actorUserId: actorId,
        applicant: applicant.name,
        applicantUserId: applicant.id,
        objectiveId,
        objectiveTitle: objective.title,
        teamId: objective.teamId,
      },
    };
  });

  if (approvedResult.status !== "ok") return approvedResult;
  await notifyMemberOfChallengeApplicationApproval(approvedResult.notification);
  publishObjectiveInvalidation({
    actorUserId: actorId,
    reason: "objective.challenge.application.changed",
    objectiveId,
    teamId: runtimeScopeStorageId(approvedResult.scope),
  });
  return objectiveOutcome(objectiveId, approvedResult.scope);
}

export async function rejectObjectiveChallengeApplication(
  objectiveId: string,
  applicationId: string,
  actorId: string,
): Promise<ObjectiveFlowMutationOutcome> {
  const rejectedResult = await db.transaction(async (tx) => {
    const [objective] = await tx.select().from(objectives).where(eq(objectives.id, objectiveId)).limit(1).for("update");
    if (!objective) return { status: "notFound" as const };
    if (objectiveClosedForChallengeEntry(objective) || !canReviewObjectiveChallengeApplications(objective)) return { status: "invalid" as const };
    const applications = objective.challengeApplications ?? [];
    const application = applications.find((item) => item.id === applicationId && item.status === "pending");
    if (!application) return { status: "notFound" as const };
    const applicantUserId = application.applicantUserId?.trim();
    if (!applicantUserId) return { status: "invalid" as const };
    const decidedAt = nowIso();
    const nextApplications = applications.map((item) =>
      item.id === applicationId ? { ...item, status: "declined" as const, decidedAt, decidedBy: actorId } : item,
    );
    const hasPending = nextApplications.some((item) => item.status === "pending");
    const challengerUserIds = objectiveChallengerUserIds(objective);
    const assignedChallengerUserIds = objectiveAssignedChallengerUserIds(objective);
    await tx
      .update(objectives)
      .set({
        challengeApplications: nextApplications,
        flowStatus: objectiveFlowStatusAfterChallengeApplicationReview({
          hasAcceptedChallengers: objectiveHasChallengers({ challengerUserIds }),
          hasAssignedChallengers: assignedChallengerUserIds.length > 0,
          hasPendingApplications: hasPending,
        }),
        updatedAt: today(),
        updatedBy: actorId,
      })
      .where(eq(objectives.id, objectiveId));
    return {
      status: "ok" as const,
      scope: runtimeScope(objective.teamId),
      notification: {
        actorUserId: actorId,
        applicant: application.applicant,
        applicantUserId,
        objectiveId,
        objectiveTitle: objective.title,
        teamId: objective.teamId,
      },
    };
  });

  if (rejectedResult.status === "ok") {
    await notifyMemberOfChallengeApplicationRejection(rejectedResult.notification);
    publishObjectiveInvalidation({
      actorUserId: actorId,
      reason: "objective.challenge.application.changed",
      objectiveId,
      teamId: runtimeScopeStorageId(rejectedResult.scope),
    });
    return objectiveOutcome(objectiveId, rejectedResult.scope);
  }

  return rejectedResult;
}

export async function recruitObjectiveChallengers(
  objectiveId: string,
  memberUserIds: string[],
  actorId: string,
): Promise<ObjectiveFlowMutationOutcome> {
  const recruitedResult = await db.transaction(async (tx) => {
    const [objective] = await tx.select().from(objectives).where(eq(objectives.id, objectiveId)).limit(1).for("update");
    if (!objective) return { status: "notFound" as const };
    if (objectiveClosedForChallengeEntry(objective) || !canRecruitObjectiveChallengersByFlow(objective)) return { status: "invalid" as const };
    const currentChallengerUserIds = objectiveChallengerUserIds(objective);
    const recruitUserIds = uniqueParticipantUserIds(memberUserIds);
    if (recruitUserIds.length === 0) return { status: "invalid" as const };
    const recruitMemberRows = await getActiveChallengerRowsByIdsInScope(tx, objective.teamId, recruitUserIds);
    if (recruitUserIds.some((userId) => !recruitMemberRows.some((row) => row.id === userId))) return { status: "invalid" as const };
    const recruitCandidates = recruitUserIds
      .map((userId) => recruitMemberRows.find((row) => row.id === userId))
      .filter((member): member is ScopedMemberIdentity => Boolean(member))
      .filter((member) => !currentChallengerUserIds.includes(member.id));
    if (recruitCandidates.length === 0) return { status: "invalid" as const };
    const currentAssignedUserIds = objectiveAssignedChallengerUserIds(objective);
    const assignedChallengerUserIds = uniqueParticipantUserIds([...currentAssignedUserIds, ...recruitCandidates.map((member) => member.id)]).filter((userId) => !currentChallengerUserIds.includes(userId));
    if (assignedChallengerUserIds.length === 0) return { status: "invalid" as const };
    await tx
      .update(objectives)
      .set({
        assignedChallengerUserIds,
        flowStatus: objectiveFlowStatusAfterRecruitment({
          currentFlowStatus: objective.flowStatus,
          hasAcceptedChallengers: currentChallengerUserIds.length > 0,
        }),
        updatedAt: today(),
        updatedBy: actorId,
      })
      .where(eq(objectives.id, objectiveId));
    return {
      status: "ok" as const,
      scope: runtimeScope(objective.teamId),
      notification: {
        actorUserId: actorId,
        memberUserIds: recruitCandidates.map((member) => member.id),
        objectiveId,
        objectiveTitle: objective.title,
        teamId: objective.teamId,
      },
    };
  });

  if (recruitedResult.status === "ok") {
    await notifyMembersOfRecruitment(recruitedResult.notification);
    publishObjectiveInvalidation({
      actorUserId: actorId,
      reason: "objective.challenge.recruitment.changed",
      objectiveId,
      teamId: runtimeScopeStorageId(recruitedResult.scope),
    });
  }

  return recruitedResult.status === "ok" ? objectiveOutcome(objectiveId, recruitedResult.scope) : recruitedResult;
}

export async function reinforceObjectiveChallengers(
  objectiveId: string,
  memberUserIds: string[],
  actorId: string,
): Promise<ReinforceObjectiveChallengersOutcome> {
  const reinforcedResult = await db.transaction(async (tx) => {
    const [objective] = await tx.select().from(objectives).where(eq(objectives.id, objectiveId)).limit(1).for("update");
    if (!objective) return { status: "notFound" as const };
    if (objectiveClosedForChallengeEntry(objective) || !canReinforceObjectiveChallengersByFlow(objective)) {
      return { status: "closed" as const };
    }

    const currentChallengerUserIds = objectiveChallengerUserIds(objective);
    const reinforcementUserIds = uniqueParticipantUserIds(memberUserIds);
    if (reinforcementUserIds.length === 0) return { status: "invalid" as const };

    const reinforcementRows = await getActiveChallengerRowsByIdsInScope(tx, objective.teamId, reinforcementUserIds);
    if (reinforcementUserIds.some((userId) => !reinforcementRows.some((row) => row.id === userId))) {
      return { status: "invalid" as const };
    }

    const reinforcementCandidates = reinforcementUserIds
      .map((userId) => reinforcementRows.find((row) => row.id === userId))
      .filter((member): member is ScopedMemberIdentity => Boolean(member))
      .filter((member) => !currentChallengerUserIds.includes(member.id));
    if (reinforcementCandidates.length === 0) return { status: "duplicate" as const };

    const nextChallengerUserIds = uniqueParticipantUserIds([
      ...currentChallengerUserIds,
      ...reinforcementCandidates.map((member) => member.id),
    ]);
    const nextAssignedChallengerUserIds = objectiveAssignedChallengerUserIds({
      assignedChallengerUserIds: objective.assignedChallengerUserIds,
      challengerUserIds: nextChallengerUserIds,
    });

    await tx
      .update(objectives)
      .set({
        challengerUserIds: nextChallengerUserIds,
        assignedChallengerUserIds: nextAssignedChallengerUserIds,
        updatedAt: today(),
        updatedBy: actorId,
      })
      .where(eq(objectives.id, objectiveId));

    return {
      status: "ok" as const,
      scope: runtimeScope(objective.teamId),
      notification: {
        actorUserId: actorId,
        memberUserIds: reinforcementCandidates.map((member) => member.id),
        objectiveId,
        objectiveTitle: objective.title,
        teamId: objective.teamId,
      },
    };
  });

  if (reinforcedResult.status !== "ok") return reinforcedResult;

  await notifyMembersOfReinforcement(reinforcedResult.notification);
  publishObjectiveInvalidation({
    actorUserId: actorId,
    reason: "objective.challenge.reinforcement.changed",
    objectiveId,
    teamId: runtimeScopeStorageId(reinforcedResult.scope),
  });

  const outcome = await objectiveOutcome(objectiveId, reinforcedResult.scope);
  return outcome.status === "ok" ? { status: "ok", objective: outcome.objective } : { status: "notFound" };
}

const SYSTEM_REESTIMATE_FREEZE_REVIEWER = "ORF 系统";

type FreezeObjectiveAfterReestimateInput = {
  actorId?: string | null;
  alignmentFeedback: string;
  automatic: boolean;
  objectiveId: string;
};

async function freezeObjectiveAfterReestimateCore(input: FreezeObjectiveAfterReestimateInput): Promise<ObjectiveFlowMutationOutcome> {
  const frozen = await db.transaction(async (tx) => {
    const [objective] = await tx.select().from(objectives).where(eq(objectives.id, input.objectiveId)).limit(1).for("update");
    if (!objective) return { status: "notFound" as const };

    if (input.automatic && !isObjectiveReestimateDueAtElapsed(objective)) {
      return { status: "invalid" as const, reason: "lifecycleLocked" as const };
    }

    const objectiveResults = await tx
      .select({ objectiveId: results.objectiveId })
      .from(results)
      .where(eq(results.objectiveId, input.objectiveId));
    const freezeReadiness = objectiveFreezeReadinessAfterReestimate(objective, objectiveResults);
    if (freezeReadiness.status === "blocked") {
      return { status: "invalid" as const, reason: freezeReadiness.reason };
    }

    const decidedAt = nowIso();
    const challengeApplications = (objective.challengeApplications ?? []).map((application) =>
      application.status === "pending"
        ? { ...application, status: "declined" as const, decidedAt, decidedBy: input.actorId ?? null }
        : application,
    );
    const reviewedBy = input.actorId ?? SYSTEM_REESTIMATE_FREEZE_REVIEWER;

    await tx
      .update(objectives)
      .set({
        assignedChallengerUserIds: [],
        challengeApplications,
        flowStatus: objectiveLifecycleTransitions.freezeAfterReestimate.to,
        confirmedAt: decidedAt,
        updatedAt: today(),
        updatedBy: input.actorId ?? objective.updatedBy,
      })
      .where(eq(objectives.id, input.objectiveId));

    await tx
      .update(objectiveAlignmentRequests)
      .set({
        status: "completed",
        commanderFeedback: input.alignmentFeedback,
        reviewedBy,
        reviewedByUserId: input.actorId ?? null,
        reviewedAt: decidedAt,
      })
      .where(
        and(
          eq(objectiveAlignmentRequests.objectiveId, input.objectiveId),
          eq(objectiveAlignmentRequests.kind, "reestimateCompletion"),
          inArray(objectiveAlignmentRequests.status, ["requested", "scheduled"]),
        ),
      );

    return { status: "ok" as const, scope: runtimeScope(objective.teamId) };
  });

  if (frozen.status === "ok") {
    publishObjectiveInvalidation({
      actorUserId: input.actorId ?? null,
      reason: "objective.lifecycle.changed",
      objectiveId: input.objectiveId,
      teamId: runtimeScopeStorageId(frozen.scope),
    });
    return objectiveOutcome(input.objectiveId, frozen.scope);
  }

  return frozen;
}

export async function freezeObjectiveAfterReestimate(objectiveId: string, actorId: string): Promise<ObjectiveFlowMutationOutcome> {
  return freezeObjectiveAfterReestimateCore({
    actorId,
    alignmentFeedback: "重估对齐完成，目标已冻结。",
    automatic: false,
    objectiveId,
  });
}

export async function freezeOverdueReestimatingObjectives(now = new Date()): Promise<OverdueReestimateFreezeSweepResult> {
  const dueAt = now.toISOString();
  const candidates = await db
    .select({ id: objectives.id })
    .from(objectives)
    .where(
      and(
        eq(objectives.flowStatus, "reestimating"),
        isNotNull(objectives.confirmationDueAt),
        lte(objectives.confirmationDueAt, dueAt),
      ),
    );
  const result: OverdueReestimateFreezeSweepResult = { attempted: candidates.length, frozen: 0, blocked: {} };

  for (const candidate of candidates) {
    const outcome = await freezeObjectiveAfterReestimateCore({
      actorId: null,
      alignmentFeedback: "重估完成期限已到，系统自动冻结目标。",
      automatic: true,
      objectiveId: candidate.id,
    });
    if (outcome.status === "ok") {
      result.frozen += 1;
      continue;
    }

    const reason = outcome.status === "invalid" ? outcome.reason ?? "unknown" : "unknown";
    result.blocked[reason] = (result.blocked[reason] ?? 0) + 1;
  }

  return result;
}

function objectiveAcceptsAlignmentRequest(objective: Pick<Objective, "flowStatus">, kind: ObjectiveAlignmentRequestKind) {
  if (kind === "reestimateCompletion") return objective.flowStatus === "reestimating";
  if (kind === "frozenReestimate") return objective.flowStatus === "frozen";
  return objective.flowStatus === "submitted";
}

export async function createObjectiveAlignmentRequest(
  objectiveId: string,
  input: CreateObjectiveAlignmentRequestInput,
  actor: ObjectiveActor,
): Promise<ObjectiveAlignmentMutationOutcome> {
  const note = input.note?.trim() || null;
  if (input.kind === "frozenReestimate" && !note) return { status: "invalid", reason: "missingReestimateReason" };

  const requestId = makeId("alignment");
  const proposedAt = nowIso();
  const requested = await db.transaction(async (tx) => {
    const [objective] = await tx.select().from(objectives).where(eq(objectives.id, objectiveId)).limit(1).for("update");
    if (!objective) return { status: "notFound" as const };
    if (!objectiveAcceptsAlignmentRequest(objective, input.kind)) return { status: "closed" as const };
    const challengerUserIds = objectiveChallengerUserIds(objective);
    if (actor.role !== "member" || !isObjectiveChallenger({ challengerUserIds }, actor.id)) {
      return { status: "forbidden" as const };
    }

    const openRequests = await tx
      .select({ id: objectiveAlignmentRequests.id })
      .from(objectiveAlignmentRequests)
      .where(
        and(
          eq(objectiveAlignmentRequests.objectiveId, objectiveId),
          eq(objectiveAlignmentRequests.kind, input.kind),
          inArray(objectiveAlignmentRequests.status, ["requested", "scheduled"]),
        ),
      )
      .limit(1);
    if (openRequests.length > 0) return { status: "duplicate" as const };

    await tx.insert(objectiveAlignmentRequests).values({
      id: requestId,
      teamId: objective.teamId,
      objectiveId: objective.id,
      kind: input.kind,
      requestedBy: actor.name,
      requestedByUserId: actor.id,
      status: input.scheduledAt || input.meetingRoom ? "scheduled" : "requested",
      proposedAt,
      scheduledAt: input.scheduledAt?.trim() || null,
      meetingRoom: input.meetingRoom?.trim() || null,
      note,
      confirmationDueAt: null,
      commanderFeedback: null,
      reviewedBy: null,
      reviewedByUserId: null,
      reviewedAt: null,
    });

    await tx.update(objectives).set({ updatedAt: today(), updatedBy: actor.id }).where(eq(objectives.id, objectiveId));

    return {
      status: "created" as const,
      notification: {
        kind: input.kind,
        meetingRoom: input.meetingRoom?.trim() || null,
        objectiveId: objective.id,
        objectiveTitle: objective.title,
        requestId,
        scheduledAt: input.scheduledAt?.trim() || null,
        teamId: objective.teamId,
      },
      scope: runtimeScope(objective.teamId),
    };
  });

  if (requested.status === "notFound") return { status: "notFound" };
  if (requested.status === "closed") return { status: "closed" };
  if (requested.status === "forbidden") return { status: "forbidden" };
  if (requested.status === "duplicate") return { status: "duplicate" };

  await notifyAdminsOfObjectiveAlignmentRequest({
    actorName: actor.name,
    actorUserId: actor.id,
    ...requested.notification,
  });
  publishObjectiveInvalidation({
    actorUserId: actor.id,
    reason: "objective.alignment.changed",
    objectiveId,
    teamId: runtimeScopeStorageId(requested.scope),
  });

  return objectiveAlignmentOutcome(requestId, requested.scope);
}

type ReopenFrozenReestimateOutcome =
  | { status: "ok"; scope: RuntimeScope }
  | { status: "invalid"; reason?: ObjectiveMutationInvalidReason }
  | { status: "notFound" }
  | { status: "closed" };

async function reopenFrozenObjectiveForReestimate(input: {
  actorId: string;
  commanderFeedback?: string | null;
  confirmationDueAt?: string | null;
  objectiveId: string;
  requestId: string;
}): Promise<ReopenFrozenReestimateOutcome> {
  const reopened = await db.transaction(async (tx) => {
    const [objective] = await tx.select().from(objectives).where(eq(objectives.id, input.objectiveId)).limit(1).for("update");
    if (!objective) return { status: "notFound" as const };

    const dueAtValidation = validateFrozenReestimateReopenDueAt(objective, input.confirmationDueAt);
    if (dueAtValidation.status === "blocked") {
      return { status: "invalid" as const, reason: dueAtValidation.reason };
    }

    const reviewedAt = nowIso();
    const feedback = input.commanderFeedback?.trim() || "重新重估申请已通过，目标已重新进入重估。";
    const reviewed = await tx
      .update(objectiveAlignmentRequests)
      .set({
        status: "completed",
        confirmationDueAt: dueAtValidation.confirmationDueAt,
        commanderFeedback: feedback,
        reviewedBy: input.actorId,
        reviewedByUserId: input.actorId,
        reviewedAt,
      })
      .where(
        and(
          eq(objectiveAlignmentRequests.id, input.requestId),
          eq(objectiveAlignmentRequests.objectiveId, input.objectiveId),
          eq(objectiveAlignmentRequests.kind, "frozenReestimate"),
          inArray(objectiveAlignmentRequests.status, ["requested", "scheduled"]),
        ),
      )
      .returning({ id: objectiveAlignmentRequests.id });
    if (reviewed.length === 0) return { status: "closed" as const };

    const transition = objectiveLifecycleTransitions.reopenFrozenReestimate;
    await tx
      .update(objectives)
      .set({
        flowStatus: transition.to,
        confirmationDueAt: dueAtValidation.confirmationDueAt,
        confirmedAt: null,
        updatedAt: today(),
        updatedBy: input.actorId,
      })
      .where(and(eq(objectives.id, input.objectiveId), eq(objectives.flowStatus, transition.from)));

    return { status: "ok" as const, scope: runtimeScope(objective.teamId) };
  });

  if (reopened.status === "ok") {
    publishObjectiveInvalidation({
      actorUserId: input.actorId,
      reason: "objective.lifecycle.changed",
      objectiveId: input.objectiveId,
      teamId: runtimeScopeStorageId(reopened.scope),
    });
  }

  return reopened;
}

export async function reviewObjectiveAlignmentRequest(
  objectiveId: string,
  requestId: string,
  input: ReviewObjectiveAlignmentRequestInput,
  actorId: string,
): Promise<ObjectiveAlignmentMutationOutcome> {
  const existing = await db
    .select({
      id: objectiveAlignmentRequests.id,
      kind: objectiveAlignmentRequests.kind,
      objectiveId: objectiveAlignmentRequests.objectiveId,
      requestedBy: objectiveAlignmentRequests.requestedBy,
      requestedByUserId: objectiveAlignmentRequests.requestedByUserId,
      status: objectiveAlignmentRequests.status,
      teamId: objectiveAlignmentRequests.teamId,
      objectiveTitle: objectives.title,
    })
    .from(objectiveAlignmentRequests)
    .innerJoin(objectives, eq(objectiveAlignmentRequests.objectiveId, objectives.id))
    .where(and(eq(objectiveAlignmentRequests.id, requestId), eq(objectiveAlignmentRequests.objectiveId, objectiveId)))
    .limit(1);
  const request = existing[0];
  if (!request) return { status: "notFound" };
  if (!["requested", "scheduled"].includes(request.status)) return { status: "closed" };

  if (input.status === "completed") {
    if (request.kind === "reestimateCompletion") {
      const frozen = await freezeObjectiveAfterReestimate(objectiveId, actorId);
      if (frozen.status !== "ok") return frozen.status === "notFound" ? { status: "notFound" } : { status: "invalid", reason: frozen.reason };
    } else if (request.kind === "frozenReestimate") {
      const reopened = await reopenFrozenObjectiveForReestimate({
        actorId,
        commanderFeedback: input.commanderFeedback,
        confirmationDueAt: input.confirmationDueAt,
        objectiveId,
        requestId,
      });
      if (reopened.status !== "ok") return reopened;
    } else {
      return { status: "invalid" };
    }

    const completed = await objectiveAlignmentOutcome(requestId, runtimeScope(request.teamId));
    if (completed.status === "ok") {
      await notifyMemberOfObjectiveAlignmentReview({
        actorUserId: actorId,
        commanderFeedback: completed.request.commanderFeedback,
        kind: completed.request.kind,
        objectiveId,
        objectiveTitle: request.objectiveTitle,
        requestedBy: completed.request.requestedBy,
        requestedByUserId: completed.request.requestedByUserId,
        status: completed.request.status,
        teamId: request.teamId,
      });
    }
    return completed;
  }

  const reviewedAt = nowIso();
  const feedback = input.commanderFeedback?.trim() || (input.status === "needsWork" ? objectiveAlignmentNeedsWorkFeedback(request.kind) : null);
  const updated = await db.transaction(async (tx) => {
    const rows = await tx
      .update(objectiveAlignmentRequests)
      .set({
        status: input.status,
        scheduledAt: input.scheduledAt?.trim() || null,
        meetingRoom: input.meetingRoom?.trim() || null,
        commanderFeedback: feedback,
        reviewedBy: actorId,
        reviewedByUserId: actorId,
        reviewedAt,
      })
      .where(
        and(
          eq(objectiveAlignmentRequests.id, requestId),
          eq(objectiveAlignmentRequests.objectiveId, objectiveId),
          inArray(objectiveAlignmentRequests.status, ["requested", "scheduled"]),
        ),
      )
      .returning({ id: objectiveAlignmentRequests.id });
    if (rows.length === 0) return false;
    await tx.update(objectives).set({ updatedAt: today(), updatedBy: actorId }).where(eq(objectives.id, objectiveId));
    return true;
  });
  if (!updated) return { status: "closed" };

  publishObjectiveInvalidation({
    actorUserId: actorId,
    reason: "objective.alignment.changed",
    objectiveId,
    teamId: request.teamId,
  });

  const outcome = await objectiveAlignmentOutcome(requestId, runtimeScope(request.teamId));
  if (outcome.status === "ok") {
    await notifyMemberOfObjectiveAlignmentReview({
      actorUserId: actorId,
      commanderFeedback: outcome.request.commanderFeedback,
      kind: outcome.request.kind,
      objectiveId,
      objectiveTitle: request.objectiveTitle,
      requestedBy: outcome.request.requestedBy,
      requestedByUserId: outcome.request.requestedByUserId,
      status: outcome.request.status,
      teamId: request.teamId,
    });
  }
  return outcome;
}

export async function updateObjectiveDetails(
  objectiveId: string,
  input: { finalDueAt?: string; title?: string },
  actorId?: string | null,
): Promise<ObjectiveDetailsMutationOutcome> {
  const nextTitle = input.title?.trim();
  if (input.title !== undefined && !nextTitle) {
    return { status: "invalid" };
  }

  const updatedObjective = await db.transaction(async (tx) => {
    const [objective] = await tx.select().from(objectives).where(eq(objectives.id, objectiveId)).limit(1).for("update");
    if (!objective) return { status: "notFound" as const };

    const update: Partial<typeof objectives.$inferInsert> = {
      updatedAt: today(),
      updatedBy: actorId ?? objective.updatedBy,
    };

    if (nextTitle !== undefined) {
      update.title = nextTitle;
    }

    if (input.finalDueAt !== undefined) {
      const deadlineChange = validateObjectiveDeadlineChange(objective, input.finalDueAt);
      if (deadlineChange.status === "invalidDate") return { status: "invalid" as const };
      if (deadlineChange.status === "locked" || deadlineChange.status === "frozenMustExtend") return { status: "locked" as const };
      update.finalDueAt = input.finalDueAt;

      const reestimateWindowSync = resolveObjectiveReestimateWindowSync(objective, input.finalDueAt);
      if (reestimateWindowSync.status === "invalid") return { status: "invalid" as const };
      if (reestimateWindowSync.status === "updated") {
        update.confirmationDueAt = reestimateWindowSync.confirmationDueAt;
      }
    }

    const updated = await tx
      .update(objectives)
      .set(update)
      .where(eq(objectives.id, objectiveId))
      .returning({ id: objectives.id, teamId: objectives.teamId });
    if (updated.length === 0) {
      return { status: "notFound" as const };
    }

    if (nextTitle !== undefined) {
      await tx
        .update(commentThreads)
        .set({ targetTitle: nextTitle, updatedAt: nowIso() })
        .where(and(eq(commentThreads.targetType, "objective"), eq(commentThreads.targetId, objectiveId)));
    }
    return { status: "updated" as const, teamId: updated[0]!.teamId };
  });

  if (updatedObjective.status === "notFound") return { status: "notFound" };
  if (updatedObjective.status === "locked") return { status: "locked" };
  if (!updatedObjective.teamId) return { status: "notFound" };

  publishObjectiveInvalidation({
    actorUserId: actorId,
    reason: "objective.changed",
    objectiveId,
    teamId: updatedObjective.teamId,
  });
  return objectiveOutcome(objectiveId, runtimeScope(updatedObjective.teamId));
}

export async function updateObjectiveBasePoints(
  objectiveId: string,
  basePoints: number,
  actorId: string,
): Promise<ObjectiveDetailsMutationOutcome> {
  if (!isValidObjectiveBasePoints(basePoints)) {
    return { status: "invalid" };
  }

  const updatedObjective = await db.transaction(async (tx) => {
    const [objective] = await tx.select().from(objectives).where(eq(objectives.id, objectiveId)).limit(1).for("update");
    if (!objective) return { status: "notFound" as const };
    if (!canEditObjectiveBasePointsByFlow(objective)) return { status: "locked" as const };

    const [updated] = await tx
      .update(objectives)
      .set({
        objectiveBasePoints: basePoints,
        updatedAt: today(),
        updatedBy: actorId,
      })
      .where(eq(objectives.id, objectiveId))
      .returning({ id: objectives.id, teamId: objectives.teamId });

    if (!updated) return { status: "notFound" as const };
    return { status: "updated" as const, teamId: updated.teamId };
  });

  if (updatedObjective.status === "notFound") return { status: "notFound" };
  if (updatedObjective.status === "locked") return { status: "locked" };
  if (!updatedObjective.teamId) return { status: "notFound" };

  publishObjectiveInvalidation({
    actorUserId: actorId,
    reason: "objective.changed",
    objectiveId,
    teamId: updatedObjective.teamId,
  });
  return objectiveOutcome(objectiveId, runtimeScope(updatedObjective.teamId));
}

export async function updateObjectiveProject(
  objectiveId: string,
  input: { projectId?: string | null },
  context: { scope: RuntimeScope; userId: string },
): Promise<ObjectiveDetailsMutationOutcome> {
  const storageScopeId = runtimeScopeStorageId(context.scope);
  const nextProjectId = nullableTrimmedText(input.projectId);

  const updatedObjective = await db.transaction(async (tx) => {
    const [objective] = await tx.select().from(objectives).where(eq(objectives.id, objectiveId)).limit(1).for("update");
    if (!objective || objective.teamId !== storageScopeId) return { status: "notFound" as const };

    if (nextProjectId) {
      const [project] = await tx.select({ id: projects.id }).from(projects).where(and(eq(projects.id, nextProjectId), eq(projects.teamId, storageScopeId))).limit(1);
      if (!project) return { status: "invalid" as const };
    }

    const [updated] = await tx
      .update(objectives)
      .set({
        projectId: nextProjectId,
        updatedAt: today(),
        updatedBy: context.userId,
      })
      .where(eq(objectives.id, objectiveId))
      .returning({ id: objectives.id, teamId: objectives.teamId });

    if (!updated) return { status: "notFound" as const };
    return { status: "updated" as const, teamId: updated.teamId };
  });

  if (updatedObjective.status === "notFound") return { status: "notFound" };
  if (updatedObjective.status === "invalid") return { status: "invalid" };

  publishObjectiveInvalidation({
    actorUserId: context.userId,
    reason: "objective.changed",
    objectiveId,
    teamId: updatedObjective.teamId,
  });
  return objectiveOutcome(objectiveId, runtimeScope(updatedObjective.teamId));
}

export async function updateObjectiveTitle(objectiveId: string, title: string): Promise<boolean> {
  return (await updateObjectiveDetails(objectiveId, { title })).status === "ok";
}

export async function deleteObjective(objectiveId: string): Promise<boolean> {
  const deletedObjective = await db.transaction(async (tx) => {
    const [objective] = await tx.select({ flowStatus: objectives.flowStatus, id: objectives.id, teamId: objectives.teamId }).from(objectives).where(eq(objectives.id, objectiveId)).limit(1);
    if (!objective) {
      return null;
    }
    if (!canDeleteObjectiveByFlow(objective)) {
      return null;
    }

    const resultRows = await tx.select({ id: results.id }).from(results).where(eq(results.objectiveId, objectiveId));
    const taskRows = await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.linkedObjectiveId, objectiveId));
    const resultIds = resultRows.map((result) => result.id);
    const taskIds = taskRows.map((task) => task.id);
    const checklistRows =
      taskIds.length > 0
        ? await tx.select({ id: taskChecklistItems.id }).from(taskChecklistItems).where(inArray(taskChecklistItems.taskId, taskIds))
        : [];
    const checklistIds = checklistRows.map((item) => item.id);

    if (checklistIds.length > 0) {
      await tx.delete(commentThreads).where(and(eq(commentThreads.targetType, "subtask"), inArray(commentThreads.targetId, checklistIds)));
    }
    if (taskIds.length > 0) {
      await tx.delete(commentThreads).where(and(eq(commentThreads.targetType, "task"), inArray(commentThreads.targetId, taskIds)));
    }
    if (resultIds.length > 0) {
      await tx.delete(commentThreads).where(and(eq(commentThreads.targetType, "result"), inArray(commentThreads.targetId, resultIds)));
    }
    await tx.delete(commentThreads).where(and(eq(commentThreads.targetType, "objective"), eq(commentThreads.targetId, objectiveId)));

    const deleted = await tx.delete(objectives).where(eq(objectives.id, objectiveId)).returning({ id: objectives.id });
    return deleted.length > 0 ? { teamId: objective.teamId } : null;
  });

  if (!deletedObjective) {
    return false;
  }

  publishObjectiveInvalidation({
    reason: "objective.changed",
    objectiveId,
    teamId: deletedObjective.teamId,
  });
  return true;
}
