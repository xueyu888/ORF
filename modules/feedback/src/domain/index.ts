import { isActiveFeedbackHuman } from "../contracts";
import { feedbackVerificationRecipients, feedbackVerificationRole } from "./verification";
import type {
  FeedbackActivityType,
  FeedbackActorSnapshot,
  FeedbackCapabilities,
  FeedbackCreateIntent,
  FeedbackTransitionType,
  FeedbackEntitySnapshot,
  FeedbackRelationDraft,
  FeedbackRelationType,
  FeedbackResolution,
  FeedbackTransitionInput,
} from "../contracts/index";

export type FeedbackDomainErrorCode =
  | "actor_inactive"
  | "actor_out_of_scope"
  | "administrative_takeover_reason_required"
  | "duplicate_relation_required"
  | "expected_version_mismatch"
  | "forbidden"
  | "no_independent_verifier"
  | "invalid_relation"
  | "invalid_transition_source"
  | "lifecycle_invariant_violation";

export interface FeedbackDomainError {
  readonly code: FeedbackDomainErrorCode;
  readonly message: string;
}

export interface FeedbackDomainSuccess<T> {
  readonly ok: true;
  readonly value: T;
}

export interface FeedbackDomainFailure {
  readonly ok: false;
  readonly error: FeedbackDomainError;
}

export type FeedbackDomainResult<T> = FeedbackDomainSuccess<T> | FeedbackDomainFailure;

export interface FeedbackDuplicateRelationFacts {
  readonly duplicateTargetFeedbackIds?: readonly string[];
}

export interface FeedbackTransitionContext {
  readonly feedback: FeedbackEntitySnapshot;
  readonly actor: FeedbackActorSnapshot;
  readonly command: FeedbackTransitionInput;
  readonly verificationMembers?: readonly FeedbackActorSnapshot[];
  readonly occurredAt: string;
  readonly lastClosedFromTriage?: boolean;
  readonly duplicateRelations?: FeedbackDuplicateRelationFacts;
}

export interface FeedbackTransitionOutcome {
  readonly verificationUserIds?: readonly string[];
  readonly feedback: FeedbackEntitySnapshot;
  readonly activityType: FeedbackActivityType;
}

export interface FeedbackRelationCanonicalForm {
  readonly sourceFeedbackId: string;
  readonly targetFeedbackId: string;
  readonly type: FeedbackRelationType;
}

export interface FeedbackLifecycleInvariantContext {
  readonly feedback: Pick<
    FeedbackEntitySnapshot,
    "stage" | "resolution" | "closedAt" | "closedByUserId"
  >;
  readonly duplicateRelations?: FeedbackDuplicateRelationFacts;
}

const terminalResolutions = new Set<FeedbackResolution>([
  "resolved",
  "not_needed",
  "cannot_resolve",
  "duplicate",
  "unspecified",
]);

const pendingOrClosedStages = new Set(["pending_verification", "closed"]);

export function validateFeedbackLifecycle(
  context: FeedbackLifecycleInvariantContext,
): readonly FeedbackDomainError[] {
  const { feedback, duplicateRelations } = context;
  const errors: FeedbackDomainError[] = [];

  if (feedback.stage === "triage" || feedback.stage === "open" || feedback.stage === "in_progress") {
    if (feedback.resolution !== null) {
      errors.push(error("lifecycle_invariant_violation", "Active feedback cannot carry a resolution."));
    }
    if (feedback.closedAt || feedback.closedByUserId) {
      errors.push(error("lifecycle_invariant_violation", "Active feedback cannot carry close facts."));
    }
  }

  if (pendingOrClosedStages.has(feedback.stage)) {
    if (feedback.resolution === null) {
      errors.push(error("lifecycle_invariant_violation", "Verification or closed feedback needs a resolution."));
    }
    if (feedback.resolution !== null && !terminalResolutions.has(feedback.resolution)) {
      errors.push(error("lifecycle_invariant_violation", "Unknown feedback resolution."));
    }
  }

  if (feedback.stage === "closed" && (!feedback.closedAt || !feedback.closedByUserId)) {
    errors.push(error("lifecycle_invariant_violation", "closed stage requires close facts."));
  }

  if (feedback.stage !== "closed" && (feedback.closedAt || feedback.closedByUserId)) {
    errors.push(error("lifecycle_invariant_violation", "Only closed feedback can carry close facts."));
  }

  if (feedback.resolution === "duplicate" && !hasDuplicateRelation(duplicateRelations)) {
    errors.push(error("duplicate_relation_required", "Duplicate resolution requires a duplicate relation."));
  }

  return errors;
}

export function initialIssueState(
  actor: FeedbackActorSnapshot,
  intent: FeedbackCreateIntent,
  assigneeUserId: string | null,
) {
  if (intent === "triage_direct" && actor.role !== "admin") return null;
  if (intent === "personal" && assigneeUserId && assigneeUserId !== actor.id) return null;
  return {
    stage: intent === "team" ? "triage" as const : "open" as const,
    teamAdopted: intent === "triage_direct",
    selfCloseEligible: !assigneeUserId || assigneeUserId === actor.id,
    assigneeUserId: intent === "personal" ? actor.id : assigneeUserId,
  };
}

export function retainSelfCloseEligibility(
  feedback: FeedbackEntitySnapshot,
  actor: FeedbackActorSnapshot,
  assigneeUserId: string | null,
  action?: FeedbackTransitionType,
): boolean {
  if (!feedback.selfCloseEligible || action === "submit_verification") return false;
  if (assigneeUserId && assigneeUserId !== feedback.createdByUserId) return false;
  const processing = action === "start" || action === "pause" || action === "complete_self";
  return !processing || actor.id === feedback.createdByUserId;
}

export function deriveFeedbackCapabilities(input: {
  readonly feedback: FeedbackEntitySnapshot;
  readonly actor: FeedbackActorSnapshot;
}): FeedbackCapabilities {
  const { feedback, actor } = input;
  const canView = actorCanViewFeedback(actor, feedback);
  const verificationRole = canView ? feedbackVerificationRole(feedback, actor) : null;
  const admin = canView && actor.role === "admin";
  const creator = canView && actor.id === feedback.createdByUserId;
  const assignee = canView && actor.id === feedback.assigneeUserId;
  const active = feedback.stage === "open" || feedback.stage === "in_progress";
  const triage = feedback.stage === "triage";
  return {
    canView,
    verificationRole,
    canAcceptTriage: admin && triage,
    canRejectTriage: admin && triage,
    canStart: assignee && feedback.stage === "open",
    canPause: (assignee || admin) && feedback.stage === "in_progress",
    canCompleteSelf: active && creator && assignee && feedback.selfCloseEligible,
    canSubmitVerification: assignee && active,
    canAcceptVerification: verificationRole !== null && Boolean(feedback.verificationSubmittedBy),
    canRejectVerification: verificationRole !== null,
    canWithdraw: triage ? creator : (creator || admin) && active,
    canReopen: (creator || admin) && feedback.stage === "closed",
    canEditReport: canView,
    canSetPriority: canView,
    canChangeAssignee: active && (assignee || admin || (canView && feedback.stage === "open" && !feedback.assigneeUserId)),
    canImportExport: canView,
  };
}

// Both direct and compound assignment use the locked, pre-command owner for authorization.
export function applyFeedbackAssignment(
  feedback: FeedbackEntitySnapshot,
  actor: FeedbackActorSnapshot,
  assigneeUserId: string | null,
): FeedbackDomainResult<FeedbackEntitySnapshot> {
  const capabilities = deriveFeedbackCapabilities({ feedback, actor });
  if (!capabilities.canChangeAssignee) {
    if (!capabilities.canView) return transitionForbidden("无权操作此问题。");
    if (feedback.stage === "pending_verification") return invalidTransitionSource("待验证期间负责人已冻结。");
    if (feedback.stage === "triage") return invalidTransitionSource("请先采纳待分诊问题。");
    if (feedback.stage === "closed") return invalidTransitionSource("已关闭的问题不能改派。");
    return transitionForbidden("仅负责人或管理员可以转交工作。");
  }
  if (!feedback.assigneeUserId && actor.role !== "admin" && assigneeUserId !== actor.id) {
    return transitionForbidden("无人负责的问题仅可认领给自己。");
  }
  if (feedback.assigneeUserId === assigneeUserId) return success(feedback);

  // Clearing an owner and letting a third party claim the item is also a handoff.
  const handoff = !feedback.teamAdopted && assigneeUserId !== null &&
    (assigneeUserId !== feedback.createdByUserId || assigneeUserId !== actor.id);
  const needsTriage = handoff && actor.role !== "admin";
  return success({
    ...feedback,
    assigneeUserId,
    stage: needsTriage ? "triage" : "open",
    teamAdopted: feedback.teamAdopted || (handoff && !needsTriage),
    selfCloseEligible: retainSelfCloseEligibility(feedback, actor, assigneeUserId),
  });
}

export function triageAssignee(
  command: Extract<FeedbackTransitionInput, { type: "accept_triage" }>,
  actorId: string,
  currentOwner: string | null,
) {
  if (command.startImmediately) return actorId;
  return command.assigneeUserId === undefined ? currentOwner : command.assigneeUserId;
}

export function applyFeedbackTransition(
  context: FeedbackTransitionContext,
): FeedbackDomainResult<FeedbackTransitionOutcome> {
  const { feedback, actor, command, occurredAt, duplicateRelations } = context;
  const invariantErrors = validateFeedbackLifecycle({ feedback, duplicateRelations });
  if (invariantErrors.length > 0) {
    return failure(invariantErrors[0]);
  }
  if (command.expectedVersion !== feedback.version) {
    return failure(error("expected_version_mismatch", "Feedback version does not match command version."));
  }
  if (!isActiveFeedbackHuman(actor)) {
    return failure(error("actor_inactive", "Only active actors can change feedback."));
  }
  if (!actorCanViewFeedback(actor, feedback)) {
    return failure(error("actor_out_of_scope", "Actor cannot access this feedback."));
  }

  const capabilities = deriveFeedbackCapabilities({ feedback, actor });

  function changed(
    changes: Pick<FeedbackEntitySnapshot, "stage" | "resolution"> &
      Partial<Pick<FeedbackEntitySnapshot, "teamAdopted" | "assigneeUserId">>,
  ): FeedbackDomainResult<FeedbackTransitionOutcome> {
    const next = { ...feedback, ...changes };
    const result: FeedbackEntitySnapshot = {
      ...next,
      selfCloseEligible: retainSelfCloseEligibility(feedback, actor, next.assigneeUserId, command.type),
      verificationSubmittedBy: next.stage === "pending_verification" ? actor.id : null,
      closedAt: next.stage === "closed" ? occurredAt : null,
      closedByUserId: next.stage === "closed" ? actor.id : null,
      version: feedback.version + 1,
    };
    const errors = validateFeedbackLifecycle({ feedback: result, duplicateRelations });
    if (errors.length > 0) return failure(errors[0]);
    const verificationUserIds = result.stage === "pending_verification"
      ? feedbackVerificationRecipients(result, context.verificationMembers ?? [])
      : undefined;
    if (verificationUserIds?.length === 0) {
      return failure(error("no_independent_verifier", "没有合格的独立验收人。请先确认团队中有负责人以外的有效提报人或管理员。"));
    }
    return success({ feedback: result, verificationUserIds, activityType: "feedback.lifecycle.changed" });
  }

  switch (command.type) {
    case "accept_triage": {
      if (!capabilities.canAcceptTriage) return transitionForbidden("仅管理员可以采纳待分诊问题。");
      if (command.startImmediately && command.assigneeUserId !== undefined && command.assigneeUserId !== actor.id) {
        return transitionForbidden("立即开始处理时，必须由本人接手。");
      }
      return changed({
        stage: command.startImmediately ? "in_progress" : "open",
        resolution: null,
        teamAdopted: true,
        assigneeUserId: triageAssignee(command, actor.id, feedback.assigneeUserId),
      });
    }
    case "reject_triage": {
      if (!capabilities.canRejectTriage) return transitionForbidden("仅管理员可以拒绝待分诊问题。");
      if (command.resolution === "duplicate" &&
          (!command.duplicateTargetFeedbackId || !hasDuplicateRelation(duplicateRelations, command.duplicateTargetFeedbackId))) {
        return failure(error("duplicate_relation_required", "标记重复需要已有重复关系。"));
      }
      return changed({ stage: "closed", resolution: command.resolution });
    }
    case "complete_self":
      if (!capabilities.canCompleteSelf || command.resolution !== "resolved") {
        return transitionForbidden("仅自建自办且保留直关资格的问题可以直接完成。");
      }
      return changed({ stage: "closed", resolution: "resolved" });
    case "pause":
      if (!capabilities.canPause) return transitionForbidden("仅当前负责人或管理员可以暂停处理。");
      return changed({ stage: "open", resolution: null });
    case "start": {
      if (feedback.stage !== "open") {
        return invalidTransitionSource("Start requires open feedback.");
      }
      if (!capabilities.canStart) {
        return transitionForbidden("Only the assignee can start this feedback.");
      }
      return changed({ stage: "in_progress", resolution: null });
    }

    case "submit_verification": {
      if (feedback.stage !== "open" && feedback.stage !== "in_progress") {
        return invalidTransitionSource("Verification submission requires active feedback.");
      }
      if (!capabilities.canSubmitVerification) {
        return transitionForbidden("仅当前负责人本人可以提交验证，管理员请先接手。");
      }
      if (
        command.resolution === "duplicate" &&
        (!command.duplicateTargetFeedbackId ||
          !hasDuplicateRelation(duplicateRelations, command.duplicateTargetFeedbackId))
      ) {
        return failure(
          error("duplicate_relation_required", "Duplicate verification needs an existing duplicate relation."),
        );
      }
      return changed({ stage: "pending_verification", resolution: command.resolution });
    }
    case "accept_verification":
    case "reject_verification":
    case "withdraw":
    case "reopen": {
      const allowed = {
        accept_verification: capabilities.canAcceptVerification,
        reject_verification: capabilities.canRejectVerification,
        withdraw: capabilities.canWithdraw,
        reopen: capabilities.canReopen,
      };
      if (!allowed[command.type]) return transitionForbidden("当前用户无权执行此操作。");
      const authorityError = creatorAuthorityError(feedback, actor, command);
      if (authorityError) return failure(authorityError);
      if (command.type === "accept_verification") return changed({ stage: "closed", resolution: feedback.resolution });
      if (command.type === "reject_verification") return changed({ stage: "in_progress", resolution: null });
      if (command.type === "withdraw") return changed({ stage: "closed", resolution: "not_needed" });
      const triage = context.lastClosedFromTriage || !feedback.teamAdopted;
      return changed({ stage: triage ? "triage" : "open", resolution: null, teamAdopted: !triage });
    }
  }
}

export function canonicalizeFeedbackRelation(
  draft: FeedbackRelationDraft,
): FeedbackDomainResult<FeedbackRelationCanonicalForm> {
  if (draft.sourceFeedbackId === draft.targetFeedbackId) {
    return failure(error("invalid_relation", "Feedback cannot relate to itself."));
  }

  if (draft.type !== "related") {
    return success(draft);
  }

  const [sourceFeedbackId, targetFeedbackId] = [
    draft.sourceFeedbackId,
    draft.targetFeedbackId,
  ].sort();

  return success({
    type: draft.type,
    sourceFeedbackId,
    targetFeedbackId,
  });
}

function actorCanViewFeedback(actor: FeedbackActorSnapshot, feedback: FeedbackEntitySnapshot): boolean {
  if (!isActiveFeedbackHuman(actor) || actor.teamId !== feedback.teamId) {
    return false;
  }
  if (actor.role === "admin" || actor.id === feedback.createdByUserId || actor.id === feedback.assigneeUserId) {
    return true;
  }
  return feedback.visibleUserIds ? feedback.visibleUserIds.includes(actor.id) : true;
}

function creatorAuthorityError(
  feedback: FeedbackEntitySnapshot,
  actor: FeedbackActorSnapshot,
  command: Extract<
    FeedbackTransitionInput,
    { type: "accept_verification" | "reject_verification" | "withdraw" | "reopen" }
  >,
): FeedbackDomainError | null {
  if (actor.id === feedback.createdByUserId) {
    return null;
  }
  if (actor.role !== "admin") {
    return error("forbidden", "Only the feedback reporter can perform this transition.");
  }
  if (!command.administrativeTakeover?.reason.trim()) {
    return error(
      "administrative_takeover_reason_required",
      "Admin takeover of a reporter transition requires a reason.",
    );
  }
  return null;
}

function hasDuplicateRelation(
  facts: FeedbackDuplicateRelationFacts | undefined,
  targetFeedbackId?: string,
): boolean {
  if (!facts?.duplicateTargetFeedbackIds?.length) {
    return false;
  }
  if (!targetFeedbackId) {
    return facts.duplicateTargetFeedbackIds.length > 0;
  }
  return facts.duplicateTargetFeedbackIds.includes(targetFeedbackId);
}

function transitionForbidden(message: string): FeedbackDomainFailure {
  return failure(error("forbidden", message));
}

function invalidTransitionSource(message: string): FeedbackDomainFailure {
  return failure(error("invalid_transition_source", message));
}

function success<T>(value: T): FeedbackDomainSuccess<T> {
  return { ok: true, value };
}

function failure(errorValue: FeedbackDomainError): FeedbackDomainFailure {
  return { ok: false, error: errorValue };
}

function error(code: FeedbackDomainErrorCode, message: string): FeedbackDomainError {
  return { code, message };
}
