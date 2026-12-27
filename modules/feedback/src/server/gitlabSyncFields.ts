import type { FeedbackGitLabSyncField } from "../contracts";

export const gitLabSyncFields = ["title", "description", "state", "assignee"] as const satisfies readonly FeedbackGitLabSyncField[];

const validFields = new Set<string>(gitLabSyncFields);

export function normalizeSyncFields(values: unknown): FeedbackGitLabSyncField[] {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.filter((value): value is FeedbackGitLabSyncField => validFields.has(value)))];
}
