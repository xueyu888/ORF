import { z } from "zod";
import { replaceEffectiveOrfAttachmentReferences } from "@orf/rich-text";
import {
  createFeedbackBodySchema,
  feedbackCreateIntentSchema,
  feedbackPrioritySchema,
  feedbackStageSchema,
} from "../../contracts";
import type { IssueComposerInput } from "../compose";

const storedDraft = z.object({
  schemaVersion: z.literal(1),
  requestId: createFeedbackBodySchema.shape.requestId.catch(undefined),
  title: z.string(),
  body: z.string(),
  stage: feedbackStageSchema.optional().catch(undefined),
  assigneeUserId: z.string(),
  projectId: z.string(),
  milestoneId: z.string().nullable().optional().catch(undefined),
  causes: z.array(z.string()).optional(),
  cause: z.string().optional(),
  priority: feedbackPrioritySchema.nullable().default(null),
  startDate: z.preprocess(value => value === "" ? undefined : value, createFeedbackBodySchema.shape.startDate),
  dueDate: z.string().default(""),
  createIntent: feedbackCreateIntentSchema.optional().catch(undefined),
  droppedAttachmentCount: z.number().default(0),
});

type StoredFeedbackCreateDraft = Omit<z.output<typeof storedDraft>, "schemaVersion">;

export function newRequestId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function feedbackCreateDraftStorageKey(userId: string, input: IssueComposerInput) {
  const context = input.parent ? `parent:${input.parent.id}` : input.chatMessageId ? `chat:${input.chatMessageId}` : input.projectId || "default";
  return `orf.feedback.createDraft.v1.${encodeURIComponent(userId)}.${encodeURIComponent(context)}`;
}

export function readStoredFeedbackCreateDraft(key: string) {
  try {
    return storedDraft.parse(JSON.parse(window.localStorage.getItem(key) ?? "null"));
  } catch {
    return null;
  }
}

export function writeStoredFeedbackCreateDraft(key: string, input: StoredFeedbackCreateDraft) {
  // Only the user's own text is saved. Source previews, consent and chat files never enter local storage.
  const body = replaceEffectiveOrfAttachmentReferences(input.body, (ref, token) => ref.kind === "pending" ? "" : token);
  const draft = { ...input, schemaVersion: 1, body };
  try {
    if (!draft.title.trim() && !body.trim() && !draft.droppedAttachmentCount) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify(draft));
    return true;
  } catch {
    return false;
  }
}

export function clearStoredFeedbackCreateDraft(key: string, requestId: string) {
  if (readStoredFeedbackCreateDraft(key)?.requestId !== requestId) return;
  try {
    window.localStorage.removeItem(key);
  } catch {
    // A failed cleanup cannot duplicate the issue because the stored request id is stable.
  }
}

// Explicit group values (including null) take precedence over a draft. Route defaults only seed new drafts.
export function composerFields(input: IssueComposerInput, base: IssueComposerInput) {
  const projectId = input.projectId === undefined ? base.projectId : input.projectId;
  return {
    source: input,
    ...input,
    stage: input.stage ?? base.stage ?? "open",
    priority: input.priority === undefined ? base.priority ?? null : input.priority,
    assigneeUserId: input.assigneeUserId === undefined ? base.assigneeUserId : input.assigneeUserId,
    projectId,
    milestoneId: input.milestoneId === undefined
      ? (projectId === base.projectId ? base.milestoneId : null) : input.milestoneId,
  };
}
