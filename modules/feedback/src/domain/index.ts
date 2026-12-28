import { isActiveFeedbackHuman, issueLocalDate } from "../contracts";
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
  FeedbackStage,
  FeedbackTransitionInput,
} from "../contracts/index";

export type FeedbackDomainErrorCode =
  | "actor_inactive"
  | "actor_out_of_scope"
  | "expected_version_mismatch"
  | "forbidden"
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

export interface FeedbackTransitionContext {
  readonly feedback: FeedbackEntitySnapshot;
  readonly actor: FeedbackActorSnapshot;
  readonly command: FeedbackTransitionInput;
  readonly verificationMembers?: readonly FeedbackActorSnapshot[];
  readonly occurredAt: string;
  readonly lastClosedFromTriage?: boolean;
}

export interface FeedbackTransitionOutcome {
  readonly verificationUserIds?: readonly string[];
  readonly feedback: FeedbackEntitySnapshot;
  readonly activityType: FeedbackActivityType;
  readonly changed?: boolean;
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
}

export function validateFeedbackLifecycle(
  { feedback }: FeedbackLifecycleInvariantContext,
): readonly FeedbackDomainError[] {
  if (feedback.stage === "closed") {
    if (!feedback.resolution || !feedback.closedAt || !feedback.closedByUserId) {
      return [error("lifecycle_invariant_violation", "Closed issues require a resolution and close facts.")];
    }
  } else if (feedback.closedAt || feedback.closedByUserId ||
      (feedback.stage !== "pending_verification" && feedback.resolution !== null)) {
    return [error("lifecycle_invariant_violation", "Invalid close facts or resolution for an active issue.")];
  }
  return [];
}

export function automaticStartDate(stage: FeedbackStage, occurredAt: string, previous?: {
  stage: FeedbackStage; startDate: string | null;
}) {
  if (stage === "in_progress" && previous?.stage !== stage && previous?.startDate == null) {
    return issueLocalDate(new Date(occurredAt));
  }
  return undefined;
}

export function initialIssueState(
  actor: FeedbackActorSnapshot,
  intent: FeedbackCreateIntent | undefined,
  assigneeUserId: string | null,
  stage: FeedbackStage = intent === "team" ? "triage" : "open",
) {
  const owner = assigneeUserId ?? (intent === "personal" ? actor.id : null);
  return {
    stage,
    teamAdopted: stage !== "triage",
    selfCloseEligible: stage !== "pending_verification" && (!owner || owner === actor.id),
    assigneeUserId: owner,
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
  const active = canView && (feedback.stage === "open" || feedback.stage === "in_progress");
  const triage = canView && feedback.stage === "triage";
  const pending = canView && feedback.stage === "pending_verification";
  return {
    canView,
    verificationRole,
    canAcceptTriage: triage,
    canRejectTriage: triage,
    canStart: canView && feedback.stage === "open",
    canPause: canView && feedback.stage === "in_progress",
    canCompleteSelf: active,
    canSubmitVerification: active,
    canAcceptVerification: pending,
    canRejectVerification: pending,
    canWithdraw: triage || active,
    canReopen: canView && feedback.stage === "closed",
    canEditReport: canView,
    canSetPriority: canView,
    canChangeAssignee: canView,
    canImportExport: canView,
  };
}

// Both direct and compound assignment use the locked, pre-command owner for authorization.
export function applyFeedbackAssignment(
  feedback: FeedbackEntitySnapshot,
  actor: FeedbackActorSnapshot,
  assigneeUserId: string | null,
): FeedbackDomainResult<FeedbackEntitySnapshot> {
  if (!actorCanViewFeedback(actor, feedback)) return failure(error("forbidden", "无权操作此问题。"));
  if (feedback.assigneeUserId === assigneeUserId) return success(feedback);
  return success({
    ...feedback,
    assigneeUserId,
    // Legacy personal issues must be adopted before handoff (feedback_issue_identity_guard).
    teamAdopted: feedback.stage !== "triage",
    selfCloseEligible: retainSelfCloseEligibility(feedback, actor, assigneeUserId),
  });
}

export function triageAssignee(
  command: Extract<FeedbackTransitionInput, { type: "accept_triage" }>,
  actorId: string,
  currentOwner: string | null,
) {
  if (command.assigneeUserId !== undefined) return command.assigneeUserId;
  return command.startImmediately ? actorId : currentOwner;
}

export function applyFeedbackTransition(
  context: FeedbackTransitionContext,
): FeedbackDomainResult<FeedbackTransitionOutcome> {
  const { feedback, actor, command, occurredAt } = context;
  const invariantErrors = validateFeedbackLifecycle({ feedback });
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
      Partial<Pick<FeedbackEntitySnapshot, "assigneeUserId">>,
  ): FeedbackDomainResult<FeedbackTransitionOutcome> {
    const next = { ...feedback, ...changes };
    const result: FeedbackEntitySnapshot = {
      ...next,
      teamAdopted: next.stage !== "triage",
      selfCloseEligible: next.stage !== "pending_verification" &&
        retainSelfCloseEligibility(feedback, actor, next.assigneeUserId, command.type),
      verificationSubmittedBy: next.stage === "pending_verification" ? actor.id : null,
      closedAt: next.stage === "closed" ? feedback.closedAt ?? occurredAt : null,
      closedByUserId: next.stage === "closed" ? feedback.closedByUserId ?? actor.id : null,
      version: feedback.version + 1,
    };
    const errors = validateFeedbackLifecycle({ feedback: result });
    if (errors.length > 0) return failure(errors[0]);
    const verificationUserIds = result.stage === "pending_verification"
      ? feedbackVerificationRecipients(result, context.verificationMembers ?? [])
      : undefined;
    return success({ feedback: result, verificationUserIds, activityType: "feedback.lifecycle.changed" });
  }

  if (command.type === "set_status") {
    if (command.stage === "closed" && command.resolution === "unspecified") {
      return invalidTransitionSource("关闭时请选择有效结论。");
    }
    if (command.stage === "closed") {
      const targetResolution = command.resolution ?? "resolved";
      if (feedback.stage === "closed" && feedback.resolution === targetResolution) {
        return success({ feedback, activityType: "feedback.lifecycle.changed", changed: false });
      }
      return changed({ stage: "closed", resolution: targetResolution });
    }
    if (feedback.stage === command.stage) {
      return success({ feedback, activityType: "feedback.lifecycle.changed", changed: false });
    }
    return changed({ stage: command.stage, resolution: null });
  }

  const allowed = {
    accept_triage: capabilities.canAcceptTriage,
    reject_triage: capabilities.canRejectTriage,
    complete_self: capabilities.canCompleteSelf,
    pause: capabilities.canPause,
    start: capabilities.canStart,
    submit_verification: capabilities.canSubmitVerification,
    accept_verification: capabilities.canAcceptVerification,
    reject_verification: capabilities.canRejectVerification,
    withdraw: capabilities.canWithdraw,
    reopen: capabilities.canReopen,
  };
  if (!allowed[command.type]) return invalidTransitionSource("当前阶段不能执行此操作。");
  switch (command.type) {
    case "accept_triage":
      return changed({
        stage: command.startImmediately ? "in_progress" : "open",
        resolution: null,
        assigneeUserId: triageAssignee(command, actor.id, feedback.assigneeUserId),
      });
    case "reject_triage":
    case "complete_self":
      return changed({ stage: "closed", resolution: command.resolution });
    case "pause":
      return changed({ stage: "open", resolution: null });
    case "start":
    case "reject_verification":
      return changed({ stage: "in_progress", resolution: null });
    case "submit_verification":
      return changed({ stage: "pending_verification", resolution: command.resolution });
    case "accept_verification":
      return changed({ stage: "closed", resolution: feedback.resolution ?? "resolved" });
    case "withdraw":
      return changed({ stage: "closed", resolution: "not_needed" });
    case "reopen":
      return changed({ stage: context.lastClosedFromTriage || !feedback.teamAdopted ? "triage" : "open", resolution: null });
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
