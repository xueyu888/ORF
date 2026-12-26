import type {
  FeedbackActorSnapshot,
  FeedbackEntitySnapshot,
} from "../contracts/index";
export {
  applyFeedbackAssignment,
  applyFeedbackTransition,
  initialIssueState,
  canonicalizeFeedbackRelation,
  deriveFeedbackCapabilities,
  validateFeedbackLifecycle,
} from "../domain/index";
export { createFeedbackReferenceProvider } from "../server/queries/references";
export { loadExternalLinks } from "../server/queries/externalLinks";
export { createDescriptionDraft, descriptionDraftKey } from "../web/model/descriptionDraft";
export { issueViewSummary } from "../web/model/issueViewSummary";
export { inboxSelection } from "../web/model/inboxSelection";
export { milestonesToClear, metadataPatch } from "../web/model/issueEdits";
export { assignRanks, insertionIndex } from "../server/commands/order";
export { rangeSelection } from "../web/model/rangeSelect";
export { manualOrderInput } from "../web/model/manualOrder";
export { invalidIssueParent } from "../domain/subIssues";
export { updateIssueParent } from "../server/commands/subIssues";
export { createFeedbackCommand } from "../server/commands/applicationCoreCommands";
export { createComposedIssue, getChatDraft } from "../web/compose";
export { feedbackVerificationRecipients } from "../domain/verification";
export { getFeedbackOrdinaryNotificationDispatchRecipients, getFeedbackTriageRecipients } from "../server/outbox/recipients";
export { feedbackNotificationPublisher } from "../server/outbox/dispatchCoordinator";
export { mapFeedbackIssueListRows } from "../server/queries/rowMappers";
export { feedbackFollowUpLifecycleOptions } from "../web/model/followUp";
export {
  feedbackDailyDigestListHref,
  feedbackDailyDigestTargetId,
  formatFeedbackDailyDigestBody,
  localFeedbackDailyDigestClock,
  shouldRunFeedbackDailyDigest,
  sortFeedbackDailyDigestItems,
} from "../server/outbox/dailyDigest";
export {
  commitFeedbackImportBatch,
  preflightFeedbackImport,
} from "../server/transfer";
export {
  commitFeedbackFollowUp,
} from "../server/commands/lifecycleAndFollowUp";
export {
  createFeedbackIssue,
  updateFeedbackIssueAssignee,
} from "../server/commands/createAndEdit";
export {
  feedbackServerMinimumPollIntervalMs,
  feedbackServerPollIntervalMs,
} from "../server/polling";
export {
  createFeedbackNotificationPresentationProvider,
} from "../server/outbox/presentation";
export {
  createFeedbackSchemaGuard,
  validateFeedbackDailyDigestRunSchema,
  validateFeedbackLifecycleEnums,
  validateFeedbackMetadataSubscriptionSchema,
  validateTeamFeedbackSchema,
} from "../server/schemaGuard";
export {
  submitFeedbackFollowUp as submitFeedbackFollowUpForTesting,
} from "../web/api";
export {
  emptyFeedbackFollowUpDraft,
  feedbackFollowUpDraftHasCommand,
} from "../web/model/followUp";

export function feedbackEntityFixture(
  overrides: Partial<FeedbackEntitySnapshot> = {},
): FeedbackEntitySnapshot {
  return {
    id: "feedback-1",
    teamId: "team-1",
    projectId: "project-1",
    createdByUserId: "reporter-1",
    selfCloseEligible: false,
    teamAdopted: true,
    verificationSubmittedBy: overrides.stage === "pending_verification" ? overrides.assigneeUserId ?? "assignee-1" : null,
    assigneeUserId: "assignee-1",
    priority: null,
    impact: "medium",
    stage: "open",
    resolution: null,
    version: 0,
    closedAt: null,
    closedByUserId: null,
    visibleUserIds: ["reporter-1", "assignee-1", "member-1", "admin-1"],
    ...overrides,
  };
}

export function feedbackActorFixture(
  overrides: Partial<FeedbackActorSnapshot> = {},
): FeedbackActorSnapshot {
  return {
    authLinked: true,
    id: "member-1",
    teamId: "team-1",
    role: "member",
    status: "active",
    ...overrides,
  };
}
