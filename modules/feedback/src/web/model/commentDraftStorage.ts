import { effectiveOrfAttachmentIds, replaceEffectiveOrfAttachmentReferences } from "@orf/rich-text";

export type IssueCommentDraftChannel = "internal" | "gitlab";

export type IssueCommentDraftScope = {
  teamId?: string | null;
  userId?: string | null;
  feedbackId: string;
  channel: IssueCommentDraftChannel;
};

type PendingCommentRequest = {
  body: string;
  requestId: string;
};

const STORAGE_PREFIX = "orf:issue-comment-draft:";
const MAX_MEMORY_ENTRIES = 100;
const memoryDrafts = new Map<string, string>();
const memoryPendingRequests = new Map<string, PendingCommentRequest>();
const inFlightRequests = new Map<string, string>();
const draftListeners = new Map<string, Set<() => void>>();

function getSessionStorage(): Storage | null {
  try {
    return typeof sessionStorage !== "undefined" ? sessionStorage : null;
  } catch {
    return null;
  }
}

export function issueCommentDraftKey(scope: IssueCommentDraftScope): string | null {
  const userId = scope.userId?.trim();
  const feedbackId = scope.feedbackId.trim();
  if (!userId || !feedbackId) return null;
  const teamId = scope.teamId?.trim() || "default";
  return `${STORAGE_PREFIX}${encodeURIComponent(teamId)}:${encodeURIComponent(userId)}:${encodeURIComponent(feedbackId)}:${scope.channel}`;
}

function pendingRequestKey(draftKey: string): string {
  return `${draftKey}:pending-request`;
}

function notifyDraftListeners(draftKey: string) {
  const listeners = draftListeners.get(draftKey);
  if (!listeners) return;
  for (const listener of listeners) listener();
}

export function subscribeIssueCommentDraft(
  scope: IssueCommentDraftScope,
  listener: () => void,
): () => void {
  const key = issueCommentDraftKey(scope);
  if (!key) return () => {};
  let listeners = draftListeners.get(key);
  if (!listeners) {
    listeners = new Set();
    draftListeners.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners?.delete(listener);
    if (listeners && listeners.size === 0) draftListeners.delete(key);
  };
}

function createCommentRequestId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function setBoundedEntry<T>(map: Map<string, T>, key: string, value: T) {
  map.delete(key);
  map.set(key, value);
  while (map.size > MAX_MEMORY_ENTRIES) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

function readPendingRequest(requestKey: string): PendingCommentRequest | null {
  const storage = getSessionStorage();
  if (storage) {
    try {
      const raw = storage.getItem(requestKey);
      if (raw !== null) {
        const parsed: unknown = JSON.parse(raw);
        if (
          parsed
          && typeof parsed === "object"
          && typeof (parsed as PendingCommentRequest).body === "string"
          && typeof (parsed as PendingCommentRequest).requestId === "string"
          && (parsed as PendingCommentRequest).requestId.trim().length > 0
        ) {
          return {
            body: (parsed as PendingCommentRequest).body,
            requestId: (parsed as PendingCommentRequest).requestId,
          };
        }
        return null;
      }
    } catch {
      // Fall through to bounded in-memory fallback.
    }
  }

  const cached = memoryPendingRequests.get(requestKey);
  if (cached !== undefined) {
    setBoundedEntry(memoryPendingRequests, requestKey, cached);
    return cached;
  }
  return null;
}

function writePendingRequest(requestKey: string, entry: PendingCommentRequest): void {
  const storage = getSessionStorage();
  if (storage) {
    try {
      storage.setItem(requestKey, JSON.stringify(entry));
      memoryPendingRequests.delete(requestKey);
      return;
    } catch {
      try {
        storage.removeItem(requestKey);
      } catch {
        // Ignore secondary storage errors.
      }
    }
  }

  setBoundedEntry(memoryPendingRequests, requestKey, entry);
}

function removePendingRequest(requestKey: string): void {
  memoryPendingRequests.delete(requestKey);
  const storage = getSessionStorage();
  if (storage) {
    try {
      storage.removeItem(requestKey);
    } catch {
      // Ignore storage errors on cleanup.
    }
  }
}

function removeDraftBody(draftKey: string): void {
  memoryDrafts.delete(draftKey);
  const storage = getSessionStorage();
  if (storage) {
    try {
      storage.removeItem(draftKey);
    } catch {
      // Ignore storage errors on cleanup.
    }
  }
}

export function getOrCreateIssueCommentRequestId(
  scope: IssueCommentDraftScope,
  trimmedBody: string,
): string {
  const normalized = trimmedBody.trim();
  const draftKey = issueCommentDraftKey(scope);
  if (!draftKey) return createCommentRequestId();

  const requestKey = pendingRequestKey(draftKey);
  const existing = readPendingRequest(requestKey);
  if (existing && existing.body === normalized && existing.requestId.trim().length > 0) {
    return existing.requestId;
  }

  const requestId = createCommentRequestId();
  writePendingRequest(requestKey, { body: normalized, requestId });
  return requestId;
}

export function isIssueCommentRequestInFlight(scope: IssueCommentDraftScope): boolean {
  const draftKey = issueCommentDraftKey(scope);
  return draftKey ? inFlightRequests.has(draftKey) : false;
}

export function beginIssueCommentRequest(
  scope: IssueCommentDraftScope,
  trimmedBody: string,
): string | null {
  const normalized = trimmedBody.trim();
  if (!normalized) return null;
  const draftKey = issueCommentDraftKey(scope);
  if (draftKey && inFlightRequests.has(draftKey)) return null;
  const requestId = getOrCreateIssueCommentRequestId(scope, normalized);
  if (draftKey) {
    inFlightRequests.set(draftKey, requestId);
    notifyDraftListeners(draftKey);
  }
  return requestId;
}

export function finishIssueCommentRequest(
  scope: IssueCommentDraftScope,
  requestId: string,
): void {
  const draftKey = issueCommentDraftKey(scope);
  if (!draftKey) return;
  if (inFlightRequests.get(draftKey) === requestId) {
    inFlightRequests.delete(draftKey);
    notifyDraftListeners(draftKey);
  }
}

export function clearIssueCommentRequestId(
  scope: IssueCommentDraftScope,
  requestId?: string,
): void {
  const draftKey = issueCommentDraftKey(scope);
  if (!draftKey) return;

  const requestKey = pendingRequestKey(draftKey);
  if (requestId !== undefined) {
    const existing = readPendingRequest(requestKey);
    if (!existing || existing.requestId !== requestId) return;
  }
  removePendingRequest(requestKey);
}

export function completeIssueCommentRequest(
  scope: IssueCommentDraftScope,
  requestId: string,
  submittedBody: string,
): boolean {
  const draftKey = issueCommentDraftKey(scope);
  const normalized = submittedBody.trim();
  if (!draftKey) return true;

  if (inFlightRequests.get(draftKey) !== requestId) return false;

  const requestKey = pendingRequestKey(draftKey);
  const existingRequest = readPendingRequest(requestKey);
  const matchesRequest = Boolean(
    existingRequest
    && existingRequest.requestId === requestId
    && existingRequest.body === normalized,
  );

  if (matchesRequest) removePendingRequest(requestKey);
  const clearedDraft = matchesRequest && clearIssueCommentDraftIfMatches(scope, submittedBody);
  if (!clearedDraft) {
    // The author may have navigated away before the receipt. The session draft
    // must also relinquish consumed uploads, independently of the editor view.
    const sent = effectiveOrfAttachmentIds(submittedBody);
    if (sent.size) {
      const stored = readIssueCommentDraft(scope);
      const remaining = replaceEffectiveOrfAttachmentReferences(stored, (ref, token) =>
        ref.kind === "attached" && sent.has(ref.attachmentId) ? "" : token);
      if (remaining !== stored) writeIssueCommentDraft(scope, remaining);
    }
  }

  finishIssueCommentRequest(scope, requestId);
  return clearedDraft;
}

export function readIssueCommentDraft(scope: IssueCommentDraftScope): string {
  const key = issueCommentDraftKey(scope);
  if (!key) return "";

  const storage = getSessionStorage();
  if (storage) {
    try {
      const stored = storage.getItem(key);
      if (stored !== null) return stored.trim() ? stored : "";
    } catch {
      // Fall through to bounded in-memory fallback.
    }
  }

  const cached = memoryDrafts.get(key);
  if (cached !== undefined) {
    setBoundedEntry(memoryDrafts, key, cached);
    return cached.trim() ? cached : "";
  }
  return "";
}

export function writeIssueCommentDraft(scope: IssueCommentDraftScope, body: string): void {
  const key = issueCommentDraftKey(scope);
  if (!key) return;
  const normalized = body.trim();
  if (!normalized) {
    clearIssueCommentDraft(scope);
    return;
  }

  const requestKey = pendingRequestKey(key);
  const existingRequest = readPendingRequest(requestKey);
  if (existingRequest && existingRequest.body !== normalized) {
    removePendingRequest(requestKey);
  }

  const storage = getSessionStorage();
  if (storage) {
    try {
      storage.setItem(key, body);
      memoryDrafts.delete(key);
      return;
    } catch {
      // Remove any older sessionStorage value so fallback reads see the latest draft.
      try {
        storage.removeItem(key);
      } catch {
        // Ignore secondary storage errors.
      }
    }
  }

  setBoundedEntry(memoryDrafts, key, body);
}

function clearIssueCommentDraft(scope: IssueCommentDraftScope): void {
  const key = issueCommentDraftKey(scope);
  if (!key) return;

  removeDraftBody(key);
  removePendingRequest(pendingRequestKey(key));
}

export function clearIssueCommentDraftIfMatches(
  scope: IssueCommentDraftScope,
  submittedBody: string,
): boolean {
  const stored = readIssueCommentDraft(scope);
  if (!stored) {
    const key = issueCommentDraftKey(scope);
    if (key && readPendingRequest(pendingRequestKey(key))?.body === submittedBody.trim()) {
      removePendingRequest(pendingRequestKey(key));
    }
    return true;
  }
  if (stored.trim() !== submittedBody.trim()) return false;
  clearIssueCommentDraft(scope);
  return true;
}
