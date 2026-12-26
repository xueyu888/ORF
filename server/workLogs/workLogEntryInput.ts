import type { WorkLogClassificationSuggestion, WorkLogEntry } from "@orf/contracts/types/orf";
import type { FeedbackReferenceSummary } from "@orf/feedback-module/contracts";
import {
  canSaveUnscopedWorkLog,
  canUseWorkLogCategoryInput,
} from "@orf/contracts/domain/orfWorkLogs";
import type { AuthenticatedOrfUser } from "../auth/accessPolicy";

export type WorkLogDayEntryInput = {
  bodyMarkdown: string;
  categoryId?: string | null;
  categoryName?: string | null;
  classificationSuggestion?: WorkLogClassificationSuggestion | null;
  durationMinutes?: number | null;
  issueId?: string | null;
  objectiveId?: string | null;
  preserveExistingClassification?: boolean;
  remainingEstimatePercent?: number | null;
  workDate?: string | null;
};

type WorkLogEntryPatch = Pick<WorkLogEntry,
  | "bodyMarkdown"
  | "issueId" | "issueKeySnapshot" | "issueTitleSnapshot"
  | "categoryId" | "categoryIdSnapshot" | "categoryNameSnapshot"
  | "durationMinutes"
>;

export function workLogIssueSnapshot(issue: FeedbackReferenceSummary | null) {
  return {
    issueId: issue?.id ?? null,
    issueKeySnapshot: issue?.issueKey ?? null,
    issueTitleSnapshot: issue?.title ?? null,
  };
}

export function normalizeWorkLogCategoryDisplayName(value: string) {
  return value.replace(/\s+/g, " ").trim().slice(0, 48);
}

export function normalizeWorkLogEntryInput(
  user: Pick<AuthenticatedOrfUser, "name" | "role" | "status">,
  input: WorkLogDayEntryInput,
  existing?: Pick<WorkLogEntry, "objectiveIdSnapshot" | "remainingEstimatePercent" | "categoryIdSnapshot" | "issueId">,
) {
  const objectiveId = input.objectiveId?.trim() || null;
  const categoryId = input.categoryId?.trim() || null;
  const categoryName = normalizeWorkLogCategoryDisplayName(input.categoryName ?? "");
  const bodyMarkdown = input.bodyMarkdown.trim();
  const { remainingEstimatePercent, durationMinutes } = input;
  const preserve = existing && input.preserveExistingClassification;
  if (!bodyMarkdown) {
    return { status: "invalid" as const, reason: "emptyBody" as const };
  }
  // Older forms can echo snapshots or null placeholders. Never include them in the write set.
  if ((objectiveId && objectiveId !== existing?.objectiveIdSnapshot) ||
      (remainingEstimatePercent != null && remainingEstimatePercent !== existing?.remainingEstimatePercent)) {
    return { status: "invalid" as const, reason: "archivedClassification" as const };
  }
  if ((preserve && (categoryId || categoryName)) || (categoryId && categoryName)) {
    return { status: "invalid" as const, reason: "classificationConflict" as const };
  }
  if (!categoryId && !categoryName && !canSaveUnscopedWorkLog(user)) {
    return { status: "invalid" as const, reason: "notWritable" as const };
  }
  if ((categoryId || categoryName) && !canUseWorkLogCategoryInput(user, { categoryId, categoryName })) {
    return { status: "invalid" as const, reason: "categoryForbidden" as const };
  }
  if (
    durationMinutes != null &&
    (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 1440)
  ) {
    return { status: "invalid" as const, reason: "invalidDuration" as const };
  }

  // Omit untouched columns from SQL, so a stale editor cannot roll back a concurrent update.
  const patch: WorkLogEntryPatch = { bodyMarkdown };
  if (durationMinutes !== undefined) patch.durationMinutes = durationMinutes;
  if (input.issueId === null) Object.assign(patch, workLogIssueSnapshot(null));
  const preserveCategory = preserve
    || (input.categoryId === undefined && input.categoryName === undefined)
    || (categoryId !== null && categoryId === existing?.categoryIdSnapshot);
  return {
    status: "ok" as const,
    patch,
    newIssueId: input.issueId && input.issueId !== existing?.issueId ? input.issueId : null,
    categoryInput: preserveCategory ? null : { categoryId, categoryName },
  };
}
