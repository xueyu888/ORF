import { bulkLimit, createFeedbackBodySchema, feedbackClosedAtSchema, feedbackStageSchema, feedbackVersionSchema } from "../contracts";
import type {
  FeedbackBulkInput, FeedbackBulkResult, FeedbackEditReceipt, FeedbackParentInput,
  FeedbackCreateInput,
  FeedbackFollowUpInput,
  FeedbackUpdateMetadataInput,
  FeedbackRelationType,
  FeedbackSubscriptionMutationMode,
  FeedbackGitLabNoteRecord,
  FeedbackGitLabSyncField,
  FeedbackIssueReadModelData,
  FeedbackSubscription,
  FeedbackWebProject,
  FeedbackWebUserSummary,
} from "../contracts";

export class FeedbackWebApiError extends Error {
  readonly status: number;
  readonly url: string;

  constructor(status: number, url: string, message: string, readonly body?: unknown) {
    super(message);
    this.name = "FeedbackWebApiError";
    this.status = status;
    this.url = url;
  }
}

export type CreateFeedbackInput = FeedbackCreateInput & {
  attachments?: Array<{ file: File; id: string }>;
};

type UpdateFeedbackReportInput = {
  attachments?: CreateFeedbackInput["attachments"];
  description: string;
  expectedVersion: number;
};

type AddFeedbackRelationInput = {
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

type FeedbackImportCommitResult = {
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

type FeedbackAttachmentSettings = {
  attachmentMaxBytes: number;
  infrastructureMaxBytes: number;
};

export async function getFeedbackIssueReadModel(query = "") {
  const normalizedQuery = query.trim().replace(/^\?/, "");
  const suffix = normalizedQuery ? `?${normalizedQuery}` : "";
  return apiJson<FeedbackIssueReadModelData>(`/api/feedback${suffix}`);
}

export async function getFeedbackIssueDetailReadModel(feedbackId: string, signal?: AbortSignal) {
  return apiJson<FeedbackIssueReadModelData>(`/api/feedback/${encodeURIComponent(feedbackId)}`, { signal });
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
  if (input.itemKind) formData.set("itemKind", input.itemKind);
  if (input.startDate !== undefined) formData.set("startDate", input.startDate ?? "");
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

function isBulkReceipt(body: unknown, items: FeedbackBulkInput["items"]): body is Pick<FeedbackBulkResult, "results"> {
  if (!body || typeof body !== "object" || !("results" in body) || !Array.isArray(body.results)) return false;
  const pending = new Set(items.map(item => item.id));
  return body.results.length === items.length && body.results.every(item => {
    if (!item || !pending.delete(item.id)) return false;
    if (item.ok === false) return typeof item.code === "string" && typeof item.message === "string";
    return item.ok === true && typeof item.changed === "boolean" && feedbackVersionSchema.safeParse(item.version).success
      && feedbackStageSchema.safeParse(item.stage).success && createFeedbackBodySchema.shape.startDate.unwrap().safeParse(item.startDate).success
      && (item.closedAt === null || feedbackClosedAtSchema.safeParse(item.closedAt).success);
  });
}

export async function bulkEditIssues(input: FeedbackBulkInput) {
  async function request(items: FeedbackBulkInput["items"]): Promise<FeedbackBulkResult> {
    try {
      return await apiJson<FeedbackBulkResult>("/api/issues/bulk", { method: "POST", body: JSON.stringify({ items, action: input.action }) });
    } catch (error) {
      // A rejected completion date can coexist with committed edits in the same batch.
      if (!(error instanceof FeedbackWebApiError) || error.status !== 400 || !isBulkReceipt(error.body, items)) throw error;
      const { results } = error.body;
      return { results, succeeded: results.filter(item => item.ok), failed: results.filter(item => !item.ok) };
    }
  }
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

export function updateFeedbackMetadata(feedbackId: string, input: FeedbackUpdateMetadataInput) {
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

export async function removeFeedbackExternalLink(feedbackId: string, linkId: string): Promise<void> {
  await apiRequest(`/api/issues/${encodeURIComponent(feedbackId)}/external-links/${encodeURIComponent(linkId)}`, {
    method: "DELETE",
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

export async function postIssueGitLabNote(feedbackId: string, body: string, clientRequestId?: string) {
  return apiJson<{ data: { note: FeedbackGitLabNoteRecord } }>(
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
  field: FeedbackGitLabSyncField,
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
    const body = await response.json().catch(() => undefined);
    const message = typeof body?.error === "string" ? body.error : typeof body?.message === "string" ? body.message : "";
    throw new FeedbackWebApiError(response.status, url, message || `HTTP ${response.status}`, body);
  }
  return response;
}

export function feedbackMutationFailureMessage(error: unknown, fallback: string) {
  if (error instanceof FeedbackWebApiError) {
    if (error.status === 403) return "当前账号无权修改此问题";
    if (error.status === 404) return "问题不存在或当前账号不可见";
    if (error.status === 409) return "问题已被其他人更新，请刷新后重试";
    if (error.status === 413) return "附件总大小超过系统配置上限";
    return error.message || fallback;
  }
  return fallback;
}
