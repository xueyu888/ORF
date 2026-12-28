import { z } from "zod";
import {
  feedbackActivityTypeValues,
  feedbackActorRoleValues,
  feedbackActorStatusValues,
  feedbackCommandResolutionValues,
  feedbackCreateIntentValues,
  feedbackImpactValues,
  feedbackItemKindValues,
  feedbackPriorityValues,
  feedbackRelationTypeValues,
  feedbackResolutionValues,
  feedbackStageValues,
  feedbackSubscriptionModeValues,
  feedbackSubscriptionMutationModeValues,
  feedbackTransitionTypeValues,
} from "./values";

export * from "./links";
export * from "./capabilities";
export * from "./categories";
export * from "./commandResult";
export * from "./labels";
export * from "./membership";
export * from "./dashboardSummary";
export * from "./issueList";
export * from "./issueViews";
export * from "./notifications";
export * from "./readModel";
export * from "./gitlabSync";
export * from "./reportAttachments";
export * from "./values";

export const feedbackItemKindSchema = z.enum(feedbackItemKindValues);
export type FeedbackItemKind = z.infer<typeof feedbackItemKindSchema>;
// Also accept timestamps returned by older PostgreSQL-backed read models.
export const feedbackClosedAtSchema = z.string()
  .transform(value => value.replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d(?:\.\d+)?)([+-]\d\d)(:\d\d)?$/,
    (_, date, time, zone, minutes) => date + "T" + time + zone + (minutes ?? ":00")))
  .pipe(z.union([z.iso.date(), z.iso.datetime({ offset: true })]))
  .refine(value => Number.isFinite(Date.parse(value)));
export const feedbackStageSchema = z.enum(feedbackStageValues);
export const feedbackResolutionSchema = z.enum(feedbackResolutionValues);
export const feedbackCommandResolutionSchema = z.enum(feedbackCommandResolutionValues);
export const feedbackImpactSchema = z.enum(feedbackImpactValues);
export const feedbackPrioritySchema = z.enum(feedbackPriorityValues);
export const feedbackActorRoleSchema = z.enum(feedbackActorRoleValues);
export const feedbackActorStatusSchema = z.enum(feedbackActorStatusValues);
export const feedbackRelationTypeSchema = z.enum(feedbackRelationTypeValues);
export const feedbackSubscriptionModeSchema = z.enum(feedbackSubscriptionModeValues);
export const feedbackSubscriptionMutationModeSchema = z.enum(feedbackSubscriptionMutationModeValues);
export const feedbackCreateIntentSchema = z.enum(feedbackCreateIntentValues);
export type FeedbackCreateIntent = z.infer<typeof feedbackCreateIntentSchema>;
export const feedbackTransitionTypeSchema = z.enum(feedbackTransitionTypeValues);
export const feedbackActivityTypeSchema = z.enum(feedbackActivityTypeValues);

export const feedbackIdSchema = z.string().trim().min(1);
export const feedbackUserIdSchema = z.string().trim().min(1);
export const feedbackTeamIdSchema = z.string().trim().min(1);
export const feedbackProjectIdSchema = z.string().trim().min(1);
export const feedbackVersionSchema = z.number().int().nonnegative();

export const feedbackChatSourceRefSchema = z.object({
  kind: z.literal("chat_message"),
  channelId: z.string().trim().min(1),
  messageId: z.string().trim().min(1),
}).strict();

export type FeedbackChatSourceRef = Readonly<z.infer<typeof feedbackChatSourceRefSchema>>;

const labelSchema = z.string().trim().min(1);
const labelsSchema = z.array(labelSchema).readonly();

export const createFeedbackBodySchema = z.object({
  milestoneId: feedbackIdSchema.nullable().optional(),
  parentId: feedbackIdSchema.nullable().optional(),
  requestId: z.string().regex(/^[0-9a-f]{32}$/).optional(),
  title: z.string().trim().min(1),
  causeCategories: labelsSchema.default([]),
  stage: feedbackStageSchema.optional(),
  createIntent: feedbackCreateIntentSchema.optional(),
  itemKind: feedbackItemKindSchema.optional(),
  startDate: z.iso.date().nullable().optional(),
  dueDate: z.iso.date().nullable().optional(),
  sourceRef: feedbackChatSourceRefSchema.optional(),
  postBackToChannel: z.boolean().optional(),
  impact: feedbackImpactSchema.nullable().optional(),
  priority: feedbackPrioritySchema.nullable().optional(),
  description: z.string().trim().default(""),
  assigneeUserId: feedbackUserIdSchema.nullable().optional(),
  projectId: z.string().nullable().optional(),
});

export type FeedbackCreateInput = Readonly<z.infer<typeof createFeedbackBodySchema>>;

export const updateFeedbackMetadataBodySchema = createFeedbackBodySchema
  .pick({ milestoneId: true, title: true, itemKind: true, startDate: true, dueDate: true, priority: true })
  .partial()
  .extend({
    closedAt: feedbackClosedAtSchema.optional(),
    causeCategories: labelsSchema.optional(),
    expectedVersion: feedbackVersionSchema,
    projectId: feedbackProjectIdSchema.nullable().optional(),
    clearMilestoneOnProjectChange: z.boolean().optional(),
  }).strict();

export type FeedbackUpdateMetadataInput = Readonly<z.infer<typeof updateFeedbackMetadataBodySchema>>;

export const feedbackParentInputSchema = z.object({
  parentId: feedbackIdSchema.nullable(),
  expectedVersion: feedbackVersionSchema,
}).strict();
export type FeedbackParentInput = Readonly<z.infer<typeof feedbackParentInputSchema>>;

export const feedbackTemplateInputSchema = z.strictObject({
  name: z.string().trim().min(1),
  descriptionTemplate: z.string(),
  defaultTitlePrefix: z.string(),
  defaultPriority: feedbackPrioritySchema.nullable(),
  defaultLabels: z.array(labelSchema),
  defaultProjectId: feedbackProjectIdSchema.nullable(),
  sortOrder: z.int32(),
});
export type FeedbackTemplateInput = z.infer<typeof feedbackTemplateInputSchema>;
export type FeedbackTemplate = FeedbackTemplateInput & { id: string };

export const feedbackOrderInputSchema = z.strictObject({
  expectedVersion: feedbackVersionSchema,
  beforeIssueId: feedbackIdSchema.nullable().optional(),
  afterIssueId: feedbackIdSchema.nullable().optional(),
  filtered: z.boolean().optional(),
  anchorMode: z.enum(["after_before", "before_after"]).optional(),
  expectedAnchorSortOrder: z.string().regex(/^-?\d+$/).nullable().optional(),
});
export type FeedbackOrderInput = z.infer<typeof feedbackOrderInputSchema>;

const statusFields = {
  stage: feedbackStageSchema,
  resolution: feedbackResolutionSchema.nullable().optional(),
};

export const bulkLimit = 50;
export const feedbackBulkInputSchema = z.object({
  items: z.array(z.object({ id: feedbackIdSchema, expectedVersion: feedbackVersionSchema }).strict())
    .min(1).max(bulkLimit).refine((items) => new Set(items.map(({ id }) => id)).size === items.length, "问题 ID 重复"),
  action: z.discriminatedUnion("type", [
    z.object({ type: z.literal("setStatus"), ...statusFields }).strict(),
    z.object({ type: z.literal("setPriority"), priority: feedbackPrioritySchema.nullable() }).strict(),
    z.object({ type: z.literal("setAssignee"), assigneeUserId: feedbackUserIdSchema.nullable() }).strict(),
    z.object({ type: z.literal("setProject"), clearMismatchedMilestone: z.boolean().optional(), projectId: feedbackProjectIdSchema.nullable() }).strict(),
    z.object({ type: z.literal("addLabel"), label: labelSchema }).strict(),
    z.object({ type: z.literal("removeLabel"), label: labelSchema }).strict(),
    z.object({ type: z.literal("setStartDate"), startDate: createFeedbackBodySchema.shape.startDate.unwrap() }).strict(),
    z.object({ type: z.literal("setDueDate"), dueDate: createFeedbackBodySchema.shape.dueDate.unwrap() }).strict(),
    z.object({ type: z.literal("setClosedAt"), closedAt: feedbackClosedAtSchema }).strict(),
  ]),
}).strict();
export type FeedbackBulkInput = z.infer<typeof feedbackBulkInputSchema>;
export type FeedbackLabelChange = Extract<FeedbackBulkInput["action"], { label: string }>;

export const feedbackLifecycleSnapshotSchema = z.object({
  stage: feedbackStageSchema,
  resolution: feedbackResolutionSchema.nullable(),
  version: feedbackVersionSchema,
  closedAt: z.string().trim().min(1).nullable().optional(),
  closedByUserId: feedbackUserIdSchema.nullable().optional(),
});

export const feedbackActorSnapshotSchema = z.object({
  authLinked: z.boolean(),
  id: feedbackUserIdSchema,
  teamId: feedbackTeamIdSchema,
  role: feedbackActorRoleSchema,
  status: feedbackActorStatusSchema,
});

export const feedbackEntitySnapshotSchema = feedbackLifecycleSnapshotSchema.extend({
  id: feedbackIdSchema,
  teamId: feedbackTeamIdSchema,
  projectId: feedbackProjectIdSchema.nullable().optional(),
  createdByUserId: feedbackUserIdSchema,
  selfCloseEligible: z.boolean(),
  teamAdopted: z.boolean(),
  verificationSubmittedBy: feedbackUserIdSchema.nullable(),
  assigneeUserId: feedbackUserIdSchema.nullable(),
  priority: feedbackPrioritySchema.nullable(),
  impact: feedbackImpactSchema.nullable(),
  visibleUserIds: z.array(feedbackUserIdSchema).readonly().optional(),
});

export const administrativeTakeoverSchema = z.object({
  reason: z.string().trim().min(1),
});

const feedbackTransitionBaseSchema = z.object({
  expectedVersion: feedbackVersionSchema,
  assigneeUserId: feedbackUserIdSchema.nullable().optional(),
});

const feedbackTransitionNoteSchema = z.string().trim().min(1);

export const feedbackFollowUpTransitionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("set_status"),
    ...statusFields,
    duplicateTargetFeedbackId: feedbackIdSchema.optional(),
    note: feedbackTransitionNoteSchema.optional(),
  }),
  z.object({
    type: z.literal("accept_triage"),
    startImmediately: z.boolean().optional(),
    assigneeUserId: feedbackUserIdSchema.nullable().optional(),
  }),
  z.object({
    type: z.literal("reject_triage"),
    resolution: z.enum(["not_needed", "duplicate"]),
    duplicateTargetFeedbackId: feedbackIdSchema.optional(),
    note: feedbackTransitionNoteSchema.optional(),
  }),
  z.object({ type: z.literal("complete_self"), resolution: z.literal("resolved") }),
  z.object({ type: z.literal("pause") }),
  z.object({ type: z.literal("start") }),
  z.object({
    type: z.literal("submit_verification"),
    resolution: feedbackCommandResolutionSchema,
    note: feedbackTransitionNoteSchema.optional(),
    duplicateTargetFeedbackId: feedbackIdSchema.optional(),
  }),
  z.object({
    type: z.literal("accept_verification"),
    administrativeTakeover: administrativeTakeoverSchema.optional(),
  }),
  z.object({
    type: z.literal("reject_verification"),
    note: feedbackTransitionNoteSchema.optional(),
    administrativeTakeover: administrativeTakeoverSchema.optional(),
  }),
  z.object({
    type: z.literal("withdraw"),
    note: feedbackTransitionNoteSchema.optional(),
    administrativeTakeover: administrativeTakeoverSchema.optional(),
  }),
  z.object({
    type: z.literal("reopen"),
    note: feedbackTransitionNoteSchema.optional(),
    administrativeTakeover: administrativeTakeoverSchema.optional(),
  }),
]);

export const feedbackTransitionInputSchema = feedbackTransitionBaseSchema.and(feedbackFollowUpTransitionSchema);

export const feedbackFollowUpInputSchema = z.object({
  expectedVersion: feedbackVersionSchema,
  comment: z.object({
    body: z.string().trim().min(1),
    parentMessageId: z.string().trim().min(1).optional(),
    replyToMessageId: z.string().trim().min(1).optional(),
  }).strict().optional(),
  assigneeUserId: feedbackUserIdSchema.nullable().optional(),
  transition: feedbackFollowUpTransitionSchema.optional(),
}).strict().refine(
  (input) => input.comment !== undefined || input.assigneeUserId !== undefined || input.transition !== undefined,
  { message: "Feedback follow-up must contain a comment, assignee change, or lifecycle transition" },
);

export const feedbackRelationDraftSchema = z.object({
  sourceFeedbackId: feedbackIdSchema,
  targetFeedbackId: feedbackIdSchema,
  type: feedbackRelationTypeSchema,
});

export const feedbackCapabilitiesSchema = z.object({
  canView: z.boolean(),
  verificationRole: z.enum(["reporter", "admin_takeover"]).nullable(),
  canAcceptTriage: z.boolean(),
  canRejectTriage: z.boolean(),
  canPause: z.boolean(),
  canCompleteSelf: z.boolean(),
  canStart: z.boolean(),
  canSubmitVerification: z.boolean(),
  canAcceptVerification: z.boolean(),
  canRejectVerification: z.boolean(),
  canWithdraw: z.boolean(),
  canReopen: z.boolean(),
  canEditReport: z.boolean(),
  canSetPriority: z.boolean(),
  canChangeAssignee: z.boolean(),
  canImportExport: z.boolean(),
});

export type FeedbackStage = z.infer<typeof feedbackStageSchema>;
export type FeedbackResolution = z.infer<typeof feedbackResolutionSchema>;
export type FeedbackCommandResolution = z.infer<typeof feedbackCommandResolutionSchema>;
export type FeedbackImpact = z.infer<typeof feedbackImpactSchema>;
export type FeedbackPriority = z.infer<typeof feedbackPrioritySchema>;
export type FeedbackActorRole = z.infer<typeof feedbackActorRoleSchema>;
export type FeedbackActorStatus = z.infer<typeof feedbackActorStatusSchema>;
export type FeedbackRelationType = z.infer<typeof feedbackRelationTypeSchema>;
export type FeedbackSubscriptionMode = z.infer<typeof feedbackSubscriptionModeSchema>;
export type FeedbackSubscriptionMutationMode = z.infer<typeof feedbackSubscriptionMutationModeSchema>;
export type FeedbackTransitionType = z.infer<typeof feedbackTransitionTypeSchema>;
export type FeedbackActivityType = z.infer<typeof feedbackActivityTypeSchema>;
export type FeedbackLifecycleSnapshot = z.infer<typeof feedbackLifecycleSnapshotSchema>;
export type FeedbackActorSnapshot = z.infer<typeof feedbackActorSnapshotSchema>;
export type FeedbackImportActor = FeedbackActorSnapshot;
export type FeedbackEntitySnapshot = z.infer<typeof feedbackEntitySnapshotSchema>;
export type FeedbackTransitionInput = z.infer<typeof feedbackTransitionInputSchema>;
export type FeedbackFollowUpInput = z.infer<typeof feedbackFollowUpInputSchema>;
export type FeedbackFollowUpTransition = z.infer<typeof feedbackFollowUpTransitionSchema>;
export type FeedbackRelationDraft = z.infer<typeof feedbackRelationDraftSchema>;
export type FeedbackCapabilities = z.infer<typeof feedbackCapabilitiesSchema>;
