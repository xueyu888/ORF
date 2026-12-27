import { bulkLimit } from "../contracts";
import type {
  FeedbackBulkInput, FeedbackBulkResult, FeedbackEditReceipt, FeedbackParentInput,
  FeedbackCreateInput,
  FeedbackFollowUpInput,
  FeedbackUpdateMetadataInput,
  FeedbackRelationType,
  FeedbackSubscriptionMutationMode,
} from "../contracts";
import type {
  FeedbackIssueReadModelData,
  FeedbackReferenceSummary,
  FeedbackSubscription,
  FeedbackWebProject,
  FeedbackWebProjectChatChannel,
  FeedbackWebUserPreferences,
  FeedbackWebUserSummary,
} from "./types";

export class FeedbackWebApiError extends Error {
  readonly status: number;
  readonly url: string;

  constructor(status: number, url: string, message: string) {
    super(message);
    this.name = "FeedbackWebApiError";
    this.status = status;
    this.url = url;
  }
}

export type CreateFeedbackInput = FeedbackCreateInput & {
  attachments?: Array<{ file: File; id: string }>;
};

export type UpdateFeedbackMetadataInput = FeedbackUpdateMetadataInput;

export type UpdateFeedbackReportInput = {
  attachments?: CreateFeedbackInput["attachments"];
  description: string;
  expectedVersion: number;
};

export type AddFeedbackRelationInput = {
  expectedVersion: number;
  targetFeedbackId: string;
  type: FeedbackRelationType;
};

export type FeedbackImportPreflight = {
  batchId: string;
  commitAvailable: boolean;
  commitBlockedReason?: string;
  errors: Array<{ field?: string; message: string; row?: number }>;
  fieldMappings?: Array<{ field: string; label: string; required: boolean; sourceColumn: string | null }>;
  fileName: string;
  referenceIssues?: Array<{
    canClear: boolean;
    field: "assignee_user_id" | "project_id";
    kind: "assignee" | "project";
    rows: number[];
    sourceValue: string;
  }>;
  sourceKind: "csv";
  summary: {
    attachmentBytes: number;
    errors: number;
    newRecords: number;
    skippedRecords: number;
    totalRecords: number;
    updateRecords: number;
  };
  updateDiffs?: Array<{
    externalId: string;
    feedbackId: string;
    fields: Array<{ currentValue: string; field: string; incomingValue: string; label: string }>;
    row?: number;
  }>;
  warnings: Array<{ field?: string; message: string; row?: number }>;
};

export type FeedbackImportCommitResult = {
  batchId: string;
  createdFeedbackIds: string[];
  report: { content: string; fileName: string; mimeType: string };
  skippedRecords: number;
};

export type FeedbackImportReferenceMappings = {
  assigneeUserIds?: Record<string, string | null>;
  projectIds?: Record<string, string | null>;
};

export type FeedbackImportReferenceOptions = {
  assignees: FeedbackWebUserSummary[];
  projects: FeedbackWebProject[];
};

export type FeedbackAttachmentSettings = {
  attachmentMaxBytes: number;
  infrastructureMaxBytes: number;
};

export async function getFeedbackIssueReadModel(query = "") {
  const normalizedQuery = query.trim().replace(/^\?/, "");
  const suffix = normalizedQuery ? `?${normalizedQuery}` : "";
  return apiJson<FeedbackIssueReadModelData>(`/api/feedback${suffix}`);
}

export async function getFeedbackIssueDetailReadModel(feedbackId: string) {
  return apiJson<FeedbackIssueReadModelData>(`/api/feedback/${encodeURIComponent(feedbackId)}`);
}

export async function getFeedbackReferences(input: {
  ids?: readonly string[];
  limit?: number;
  query?: string;
  signal?: AbortSignal;
} = {}) {
  const query = new URLSearchParams();
  for (const id of input.ids ?? []) {
    const normalizedId = id.trim();
    if (normalizedId) query.append("id", normalizedId);
  }
  const searchText = input.query?.trim();
  if (searchText) query.set("q", searchText);
  if (input.limit !== undefined) query.set("limit", String(input.limit));
  const suffix = query.toString() ? `?${query.toString()}` : "";
  const response = await apiJson<{ feedback: FeedbackReferenceSummary[] }>(`/api/feedback/references${suffix}`, {
    signal: input.signal,
  });
  return response.feedback;
}

export async function getFeedbackAssignees() {
  return apiJson<{ users: FeedbackWebUserSummary[] }>("/api/feedback/assignees");
}

export async function getFeedbackAttachmentSettings() {
  const response = await apiJson<{ data: FeedbackAttachmentSettings }>("/api/settings/feedback");
  return response.data;
}

export async function createFeedback(input: CreateFeedbackInput, signal?: AbortSignal) {
  const formData = new FormData();
  formData.set("title", input.title);
  if (input.parentId) formData.set("parentId", input.parentId);
  if (input.requestId) formData.set("requestId", input.requestId);
  if (input.sourceRef) formData.set("sourceRef", JSON.stringify(input.sourceRef));
  if (input.postBackToChannel) formData.set("postBackToChannel", "true");
  formData.set("causeCategories", JSON.stringify(input.causeCategories));
  if (input.stage) formData.set("stage", input.stage);
  if (input.createIntent) formData.set("createIntent", input.createIntent);
  if (input.dueDate) formData.set("dueDate", input.dueDate);
  if (input.impact) formData.set("impact", input.impact);
  formData.set("description", input.description);
  formData.set("priority", input.priority ?? "");
  formData.set("assigneeUserId", input.assigneeUserId ?? "");
  if (input.milestoneId !== undefined) formData.set("milestoneId", input.milestoneId ?? "");
  if (input.projectId !== undefined) formData.set("projectId", input.projectId ?? "");
  for (const attachment of input.attachments ?? []) {
    formData.set(`attachment:${attachment.id}`, attachment.file);
  }

  return apiJson<{ feedbackId: string; issueKey: string; postBackWarning?: string; replayed?: true }>("/api/feedback", {
    method: "POST",
    body: formData,
    signal,
  });
}

export async function submitFeedbackFollowUp(feedbackId: string, input: FeedbackFollowUpInput): Promise<FeedbackEditReceipt> {
  return apiJson<FeedbackEditReceipt>(`/api/feedback/${encodeURIComponent(feedbackId)}/follow-ups`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateIssueParent(feedbackId: string, input: FeedbackParentInput) {
  return apiJson<FeedbackEditReceipt>(`/api/issues/${encodeURIComponent(feedbackId)}/parent`, {
    method: "PATCH", body: JSON.stringify(input),
  });
}

export async function bulkEditIssues(input: FeedbackBulkInput) {
  const request = (items: FeedbackBulkInput["items"]) =>
    apiJson<FeedbackBulkResult>("/api/issues/bulk", { method: "POST", body: JSON.stringify({ items, action: input.action }) });
  if (input.items.length <= bulkLimit) return request(input.items);
  const combined: FeedbackBulkResult = { results: [], succeeded: [], failed: [] };
  for (let offset = 0; offset < input.items.length; offset += bulkLimit) {
    const items = input.items.slice(offset, offset + bulkLimit);
    try {
      const batch = await request(items);
      combined.results.push(...batch.results);
      combined.succeeded.push(...batch.succeeded);
      combined.failed.push(...batch.failed);
    } catch (error) {
      // Earlier batches may already have committed. Keep their receipts and avoid blind retries.
      const message = error instanceof Error ? error.message : "批量请求未确认，请刷新后重试";
      const failed = items.map(({ id }) => ({ id, ok: false, code: "internalError", message } as const));
      combined.failed.push(...failed);
      combined.results.push(...failed);
    }
  }
  return combined;
}

export function updateFeedbackMetadata(feedbackId: string, input: UpdateFeedbackMetadataInput) {
  return apiJson<FeedbackEditReceipt>(`/api/feedback/${encodeURIComponent(feedbackId)}/metadata`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export async function updateFeedbackReport(feedbackId: string, input: UpdateFeedbackReportInput): Promise<FeedbackEditReceipt> {
  const url = `/api/feedback/${encodeURIComponent(feedbackId)}/report`;
  const { attachments, ...report } = input;
  if (!attachments?.length) {
    return apiJson<FeedbackEditReceipt>(url, { method: "PATCH", body: JSON.stringify(report) });
  }
  const body = new FormData();
  body.set("expectedVersion", String(input.expectedVersion));
  body.set("description", input.description);
  for (const { file, id } of attachments) body.set(`attachment:${id}`, file);
  return apiJson<FeedbackEditReceipt>(url, { method: "PATCH", body });
}

export async function addFeedbackRelation(feedbackId: string, input: AddFeedbackRelationInput): Promise<void> {
  await apiRequest(`/api/feedback/${encodeURIComponent(feedbackId)}/relations`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function removeFeedbackRelation(feedbackId: string, relationId: string, expectedVersion: number): Promise<void> {
  await apiRequest(`/api/feedback/${encodeURIComponent(feedbackId)}/relations/${encodeURIComponent(relationId)}`, {
    method: "DELETE",
    body: JSON.stringify({ expectedVersion }),
  });
}

export async function markFeedbackViewed(feedbackId: string, seenThroughSequence: number): Promise<void> {
  await apiRequest(`/api/feedback/${encodeURIComponent(feedbackId)}/view`, {
    method: "PUT",
    body: JSON.stringify({ seenThroughSequence }),
  });
}

export async function getFeedbackSubscription(feedbackId: string) {
  return apiJson<{ subscription: FeedbackSubscription }>(`/api/feedback/${encodeURIComponent(feedbackId)}/subscription`);
}

export async function updateFeedbackSubscription(feedbackId: string, mode: FeedbackSubscriptionMutationMode) {
  return apiJson<{ subscription: FeedbackSubscription }>(`/api/feedback/${encodeURIComponent(feedbackId)}/subscription`, {
    method: "PUT",
    body: JSON.stringify({ mode }),
  });
}

export async function getProjectChatChannels(projectId: string) {
  const query = new URLSearchParams({ projectId });
  return apiJson<{ channels: FeedbackWebProjectChatChannel[] }>(`/api/chat/project-channels?${query.toString()}`);
}

export async function getUserPreferences(options: { userId?: string | null } = {}) {
  const response = await apiJson<{ data: FeedbackWebUserPreferences }>("/api/settings/personal/preferences");
  if (options.userId && response.data.userId !== options.userId) {
    throw new FeedbackWebApiError(409, "/api/settings/personal/preferences", "个人设置用户不一致，请刷新后重试");
  }
  return response.data;
}

export async function saveUserPreferences(input: {
  filterPreferences: Record<string, unknown>;
}) {
  const response = await apiJson<{ data: FeedbackWebUserPreferences }>("/api/settings/personal/preferences", {
    method: "PUT",
    body: JSON.stringify(input),
  });
  return response.data;
}

export async function postIssueGitLabNote(feedbackId: string, body: string, clientRequestId?: string) {
  return apiJson<{ data: { note: import("../contracts").FeedbackGitLabNoteRecord } }>(
    `/api/issues/${encodeURIComponent(feedbackId)}/gitlab-notes`,
    { method: "POST", body: JSON.stringify({ body, ...(clientRequestId ? { clientRequestId } : {}) }) },
  );
}

export async function retryIssueGitLabNote(feedbackId: string, noteId: string) {
  return apiJson<{ data: { status: "ok" } }>(
    `/api/issues/${encodeURIComponent(feedbackId)}/gitlab-notes/${encodeURIComponent(noteId)}/retry`,
    { method: "POST" },
  );
}

export async function retryIssueGitLabSync(feedbackId: string) {
  return apiJson<{ data: { status: "ok" } }>(
    `/api/issues/${encodeURIComponent(feedbackId)}/gitlab-sync/retry`,
    { method: "POST" },
  );
}

export async function resolveIssueGitLabConflict(
  feedbackId: string,
  field: import("../contracts").FeedbackGitLabSyncField,
  resolution: "keep_orf" | "use_gitlab",
  expectedDetectedAt?: string,
) {
  return apiJson<{ data: { status: "ok" } }>(
    `/api/issues/${encodeURIComponent(feedbackId)}/gitlab-sync/resolve`,
    { method: "POST", body: JSON.stringify({ field, resolution, ...(expectedDetectedAt ? { expectedDetectedAt } : {}) }) },
  );
}

export async function preflightFeedbackImport(file: File, referenceMappings?: FeedbackImportReferenceMappings) {
  const formData = new FormData();
  formData.set("file", file);
  if (referenceMappings) {
    formData.set("referenceMappings", JSON.stringify(referenceMappings));
  }
  const { referenceOptions, ...preflight } = await apiJson<FeedbackImportPreflight & { referenceOptions: FeedbackImportReferenceOptions }>("/api/feedback/imports/preflight", {
    method: "POST",
    body: formData,
  });
  return { preflight, referenceOptions };
}

export async function commitFeedbackImport(batchId: string) {
  return apiJson<{ result: FeedbackImportCommitResult }>(`/api/feedback/imports/${encodeURIComponent(batchId)}/commit`, {
    method: "POST",
  });
}

export async function apiJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await apiRequest(url, init);
  return response.json() as Promise<T>;
}

export async function apiRequest(url: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (init.body && typeof init.body === "string" && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const response = await fetch(url, {
    credentials: "same-origin",
    ...init,
    headers,
  });

  if (!response.ok) {
    throw new FeedbackWebApiError(response.status, url, await apiErrorMessage(response));
  }
  return response;
}

export function feedbackMutationFailureMessage(error: unknown, fallback: string) {
  if (error instanceof FeedbackWebApiError) {
    if (error.status === 403) return "当前账号没有权限执行这个反馈操作";
    if (error.status === 404) return "反馈不存在或当前账号不可见";
    if (error.status === 409) return "反馈已被其他人更新，请刷新后重试";
    if (error.status === 413) return "附件总大小超过系统配置上限";
    return error.message || fallback;
  }
  return fallback;
}

async function apiErrorMessage(response: Response) {
  try {
    const body = await response.json() as { error?: unknown; message?: unknown };
    const message = typeof body.error === "string" ? body.error : typeof body.message === "string" ? body.message : "";
    return message || `HTTP ${response.status}`;
  } catch {
    return `HTTP ${response.status}`;
  }
}
