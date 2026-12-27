import type { FeedbackWebHost } from "@orf/feedback-module/web";
import {
  type FeedbackReferenceCardData,
  type FeedbackReferenceCardQuery,
  type FeedbackReferenceSummary,
} from "@orf/feedback-module/contracts";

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

export type {
  FeedbackReferenceCardData,
  FeedbackReferenceSummary,
};

export async function getFeedbackReferenceCard(input: FeedbackReferenceCardQuery, options: { signal?: AbortSignal } = {}) {
  const feedbackId = input.feedbackId.trim();
  const query = new URLSearchParams();
  const activityId = input.activityId?.trim();
  const commentMessageId = input.commentMessageId?.trim();
  if (activityId) query.set("activity", activityId);
  if (commentMessageId) query.set("comment", commentMessageId);
  const suffix = query.toString() ? `?${query.toString()}` : "";
  return apiJson<{ reference: FeedbackReferenceCardData }>(
    `/api/feedback/${encodeURIComponent(feedbackId)}/reference${suffix}`,
    { signal: options.signal },
  );
}

export const getFeedbackReferences: FeedbackWebHost["getFeedbackReferences"] = async (input = {}) => {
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
};

async function apiJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await apiRequest(url, init);
  return response.json() as Promise<T>;
}

async function apiRequest(url: string, init: RequestInit = {}) {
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

async function apiErrorMessage(response: Response) {
  try {
    const body = await response.json() as { error?: unknown; message?: unknown };
    const message = typeof body.error === "string" ? body.error : typeof body.message === "string" ? body.message : "";
    return message || `HTTP ${response.status}`;
  } catch {
    return `HTTP ${response.status}`;
  }
}
