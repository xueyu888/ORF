import { z } from "zod";
import {
  createFeedbackBodySchema,
  feedbackPrioritySchema,
  feedbackRelationTypeSchema,
  feedbackSubscriptionMutationModeSchema,
} from "../../contracts";

export const feedbackParamsSchema = z.object({ feedbackId: z.string().min(1) });
export const feedbackRelationParamsSchema = z.object({ feedbackId: z.string().min(1), relationId: z.string().min(1) });
export const feedbackImportParamsSchema = z.object({ batchId: z.string().min(1) });
export const feedbackReportAttachmentParamsSchema = z.object({ attachmentId: z.string().min(1) });
export const feedbackReportAttachmentContentQuerySchema = z.object({
  disposition: z.enum(["attachment", "inline"]).optional(),
});

const optionalFeedbackReferenceQueryValueSchema = z.preprocess(
  (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
  z.string().trim().min(1).optional(),
).optional();

export const feedbackReferenceCardQuerySchema = z.object({
  activity: optionalFeedbackReferenceQueryValueSchema,
  comment: optionalFeedbackReferenceQueryValueSchema,
});

function jsonField(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return null; }
}

export const createFeedbackMultipartFieldsSchema = createFeedbackBodySchema.extend({
  startDate: z.preprocess(value => value === "" ? null : value, createFeedbackBodySchema.shape.startDate).optional(),
  causeCategories: z.preprocess(jsonField, createFeedbackBodySchema.shape.causeCategories).default([]),
  sourceRef: z.preprocess(jsonField, createFeedbackBodySchema.shape.sourceRef.unwrap()).optional(),
  postBackToChannel: z.enum(["true", "false"]).transform((value) => value === "true").optional(),
  priority: z.preprocess(normalizeOptionalId, feedbackPrioritySchema.nullable()).default(null),
  assigneeUserId: z.string().optional(),
  milestoneId: z.string().optional(),
  projectId: z.string().optional(),
});

export const updateFeedbackReportBodySchema = z.object({
  expectedVersion: z.number().int().nonnegative(),
  description: z.string().trim(),
}).strict();

export const updateFeedbackAssigneeBodySchema = z.object({
  expectedVersion: z.number().int().nonnegative(),
  assigneeUserId: z.string().trim().min(1).nullable(),
}).strict();

export const addFeedbackRelationBodySchema = z.object({
  expectedVersion: z.number().int().nonnegative(),
  targetFeedbackId: z.string().trim().min(1),
  type: feedbackRelationTypeSchema,
}).strict();

export const removeFeedbackRelationBodySchema = z.object({
  expectedVersion: z.number().int().nonnegative(),
}).strict();

export const markFeedbackViewedBodySchema = z.object({
  seenThroughSequence: z.number().int().nonnegative(),
}).strict();

export const updateFeedbackSubscriptionBodySchema = z.object({
  mode: feedbackSubscriptionMutationModeSchema,
});

const feedbackReferencesQuerySchema = z.object({
  id: z.union([z.string(), z.array(z.string())]).optional(),
  ids: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(120).optional(),
  q: z.string().trim().optional(),
});

export function parseFeedbackReferenceQuery(query: unknown) {
  const parsed = feedbackReferencesQuerySchema.parse(query);
  const repeatedIds = Array.isArray(parsed.id) ? parsed.id : parsed.id ? [parsed.id] : [];
  const commaSeparatedIds = parsed.ids?.split(",") ?? [];
  return {
    ids: [...repeatedIds, ...commaSeparatedIds].map((value) => value.trim()).filter(Boolean).slice(0, 100),
    limit: parsed.limit ?? 20,
    q: parsed.q?.trim() ?? "",
  };
}

export function normalizeOptionalId(value: string | null | undefined) {
  return value?.trim() || null;
}

export function parseFeedbackImportReferenceMappings(value: string | undefined) {
  if (!value) return undefined;
  const parsed = JSON.parse(value) as {
    assigneeUserIds?: Record<string, string | null>;
    projectIds?: Record<string, string | null>;
  };
  return {
    assigneeUserIds: importReferenceMappingRecord(parsed.assigneeUserIds),
    projectIds: importReferenceMappingRecord(parsed.projectIds),
  };
}

function importReferenceMappingRecord(value: unknown) {
  if (!value || typeof value !== "object") return undefined;
  const result: Record<string, string | null> = {};
  for (const [source, target] of Object.entries(value as Record<string, unknown>)) {
    if (!source.trim()) continue;
    if (target === null || target === "") {
      result[source] = null;
    } else if (typeof target === "string") {
      result[source] = target;
    }
  }
  return result;
}

export function isUnsupportedFeedbackImportArchive(file: { body: Buffer; fileName: string; mimeType: string }) {
  const fileName = file.fileName.toLowerCase();
  const mimeType = file.mimeType.toLowerCase();
  return (file.body.length >= 4 && file.body.readUInt32LE(0) === 0x04034b50) ||
    fileName.endsWith(".zip") ||
    mimeType.includes("zip");
}
