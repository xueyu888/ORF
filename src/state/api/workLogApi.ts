import { workLogCommentBatchSize } from "../../domain/orfWorkLogs";
import type { FeedbackReferenceSummary } from "@orf/feedback-module/contracts";
import type {
  CommentThread,
  WorkLogActivityItem,
  WorkLogCategoryOption,
  WorkLogClassificationSuggestion,
  WorkLogEntry,
  WorkLogReminderState,
  WorkLogReport,
  WorkLogReportScope,
} from "../../types/orf";
import { apiJson } from "./httpClient";

export type WorkLogOptionsResponse = {
  categories: WorkLogCategoryOption[];
  classificationSuggestionEnabled: boolean;
};
export type WorkLogDayResponse = { entries: WorkLogEntry[] };
export type WorkLogActivityResponse = { entries: WorkLogActivityItem[] };
export type WorkLogReportResponse = { report: WorkLogReport };
export type WorkLogReminderStateResponse = { reminder: WorkLogReminderState };
export type WorkLogClassificationSuggestionResponse = {
  suggestion: WorkLogClassificationSuggestion | null;
};
export type WorkLogEntrySaveInput = {
  bodyMarkdown: string;
  issueId?: string | null;
  categoryId?: string | null;
  categoryName?: string | null;
  classificationSuggestion?: WorkLogClassificationSuggestion | null;
  preserveExistingClassification?: boolean;
  workDate?: string;
};

export async function getWorkLogOptions() {
  return apiJson<WorkLogOptionsResponse>("/api/work-logs/options");
}

export async function getWorkLogParticipatedIssues(date: string, signal: AbortSignal) {
  const query = new URLSearchParams({ date });
  return apiJson<{ issues: FeedbackReferenceSummary[] }>(`/api/work-logs/participated-issues?${query}`, { signal });
}

export async function getWorkLogComments(entryIds: readonly string[], signal: AbortSignal) {
  const requests: Promise<{ comments: CommentThread[] }>[] = [];
  for (let offset = 0; offset < entryIds.length; offset += workLogCommentBatchSize) {
    const query = new URLSearchParams();
    for (const id of entryIds.slice(offset, offset + workLogCommentBatchSize)) query.append("entryId", id);
    requests.push(apiJson(`/api/work-logs/comments?${query}`, { signal }));
  }
  return (await Promise.all(requests)).flatMap(({ comments }) => comments);
}

export async function getWorkLogReminderState() {
  return apiJson<WorkLogReminderStateResponse>("/api/work-logs/reminder-state");
}

export async function snoozeWorkLogReminder() {
  return apiJson<WorkLogReminderStateResponse>("/api/work-logs/reminder-state/snooze", {
    method: "POST",
  });
}

export async function suggestWorkLogClassification(input: { bodyMarkdown: string }) {
  return apiJson<WorkLogClassificationSuggestionResponse>("/api/work-logs/classification-suggestion", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function getMyWorkLogDay(date: string) {
  const query = new URLSearchParams({ date });
  return apiJson<WorkLogDayResponse>(`/api/work-logs/my-day?${query.toString()}`);
}

export async function createMyWorkLogEntry(date: string, input: WorkLogEntrySaveInput) {
  return apiJson<WorkLogDayResponse>(`/api/work-logs/my-day/${encodeURIComponent(date)}`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function updateMyWorkLogEntry(entryId: string, input: WorkLogEntrySaveInput) {
  return apiJson<WorkLogDayResponse>(`/api/work-logs/entries/${encodeURIComponent(entryId)}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export async function deleteMyWorkLogEntry(entryId: string) {
  return apiJson<WorkLogDayResponse>(`/api/work-logs/entries/${encodeURIComponent(entryId)}`, {
    method: "DELETE",
  });
}

export async function getWorkLogActivity(input: {
  entryId?: string;
  from?: string;
  limit?: number;
  objectiveId?: string;
  signal?: AbortSignal;
  to?: string;
  userId?: string;
} = {}) {
  const query = new URLSearchParams();
  if (input.entryId) query.set("entryId", input.entryId);
  if (input.from) query.set("from", input.from);
  if (input.to) query.set("to", input.to);
  if (input.userId) query.set("userId", input.userId);
  if (input.objectiveId) query.set("objectiveId", input.objectiveId);
  if (input.limit) query.set("limit", String(input.limit));
  const suffix = query.toString() ? `?${query.toString()}` : "";
  return apiJson<WorkLogActivityResponse>(`/api/work-logs/activity${suffix}`, { signal: input.signal });
}

export async function getWorkLogReport(input: {
  from: string;
  scope: WorkLogReportScope;
  to: string;
}) {
  const query = new URLSearchParams({
    from: input.from,
    scope: input.scope,
    to: input.to,
  });
  return apiJson<WorkLogReportResponse>(`/api/work-logs/report?${query.toString()}`);
}
