import { z } from "zod";
import {
  feedbackImpactSchema,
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

export const createFeedbackBodySchema = z.object({
  title: z.string().trim().min(1),
  causeCategories: z.array(z.string().trim().min(1)).min(1),
  impact: feedbackImpactSchema,
  priority: feedbackPrioritySchema.nullable().optional(),
  description: z.string().trim().min(1),
  assigneeUserId: z.string().trim().min(1).nullable().optional(),
  projectId: z.string().nullable().optional(),
});

export const createFeedbackMultipartFieldsSchema = z.object({
  title: z.string().trim().min(1),
  causeCategories: z.string().trim().min(1),
  impact: feedbackImpactSchema,
  priority: z.string().optional(),
  description: z.string().trim().min(1),
  assigneeUserId: z.string().optional(),
  projectId: z.string().optional(),
});

export const updateFeedbackMetadataBodySchema = z.object({
  expectedVersion: z.number().int().nonnegative(),
  title: z.string().trim().min(1).optional(),
  causeCategories: z.array(z.string().trim().min(1)).min(1).optional(),
  impact: feedbackImpactSchema.optional(),
  priority: feedbackPrioritySchema.nullable().optional(),
  projectId: z.string().trim().min(1).nullable().optional(),
}).strict();

export const updateFeedbackReportBodySchema = z.object({
  expectedVersion: z.number().int().nonnegative(),
  description: z.string().trim().min(1),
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

export function parseCauseCategories(value: string) {
  try {
    const parsed = JSON.parse(value) as unknown;
    return z.array(z.string().trim().min(1)).min(1).parse(parsed);
  } catch {
    return z.array(z.string().trim().min(1)).min(1).parse([]);
  }
}

export function parsePriority(value: string | null | undefined) {
  const normalized = value?.trim();
  return normalized ? feedbackPrioritySchema.parse(normalized) : null;
}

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
