import { useSyncExternalStore } from "react";
import type { FeedbackEditReceipt, FeedbackWebIssue } from "../../contracts";
import { invalidateCachedIssue, patchCachedIssueAtVersion } from "./issueDetailCache";

type WriteReceipt = Pick<FeedbackEditReceipt, "changed" | "version"> & Partial<Pick<FeedbackEditReceipt, "startDate" | "closedAt">>;

type OptimisticOp = {
  readonly id: number;
  patch: (issue: FeedbackWebIssue) => FeedbackWebIssue;
  fromVersion?: number;
  untilVersion?: number;
  cleanupTimer?: ReturnType<typeof setTimeout>;
};

type SelfPropertySpan = {
  baseVersion: number;
  latestVersion: number;
};

type IssueQueueEntry = {
  tail: Promise<void>;
  ops: OptimisticOp[];
  pendingCount: number;
  latestVersion?: number;
  selfPropertySpan?: SelfPropertySpan;
};

const MAX_IDLE_CONFIRMED_VERSIONS = 250;
const SETTLED_OP_TTL_MS = 5000;
const MAX_SETTLED_OPS_PER_ISSUE = 16;

let nextOpId = 1;
let revision = 0;
const entries = new Map<string, IssueQueueEntry>();
const confirmedVersions = new Map<string, number>();
const selfPropertySpans = new Map<string, SelfPropertySpan>();
const rawByOptimistic = new WeakMap<FeedbackWebIssue, FeedbackWebIssue>();
const listeners = new Set<() => void>();

function scopeKey(userId: string | undefined, issueId: string): string {
  return `${userId?.trim() || "anon"}:${issueId}`;
}

function emitChange() {
  revision += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function evictIdleConfirmedVersions() {
  let idleCount = 0;
  for (const key of confirmedVersions.keys()) {
    if (!entries.has(key)) idleCount += 1;
  }
  if (idleCount <= MAX_IDLE_CONFIRMED_VERSIONS) return;
  for (const key of confirmedVersions.keys()) {
    if (idleCount <= MAX_IDLE_CONFIRMED_VERSIONS) break;
    if (entries.has(key)) continue;
    confirmedVersions.delete(key);
    selfPropertySpans.delete(key);
    idleCount -= 1;
  }
}

function recordConfirmedVersion(key: string, version: number) {
  const active = entries.get(key);
  const previous = Math.max(active?.latestVersion ?? -1, confirmedVersions.get(key) ?? -1);
  const next = previous >= 0 ? Math.max(previous, version) : version;
  if (active) active.latestVersion = next;
  confirmedVersions.delete(key);
  confirmedVersions.set(key, next);
  evictIdleConfirmedVersions();
}

function recordSelfTransition(
  key: string,
  fromVersion: number,
  toVersion: number,
  isContentWrite: boolean,
) {
  recordConfirmedVersion(key, toVersion);
  const active = entries.get(key);
  const current = active?.selfPropertySpan ?? selfPropertySpans.get(key);
  let nextSpan: SelfPropertySpan;
  if (isContentWrite) {
    // A confirmed content write resets the safe non-content advance interval to start at toVersion:
    // drafts from before toVersion stay protected against overwrite, while new drafts from toVersion
    // can safely advance across subsequent local non-content property edits.
    nextSpan = { baseVersion: toVersion, latestVersion: toVersion };
  } else if (toVersion <= fromVersion) {
    return;
  } else if (current && current.latestVersion === fromVersion) {
    nextSpan = { baseVersion: current.baseVersion, latestVersion: toVersion };
  } else {
    nextSpan = { baseVersion: fromVersion, latestVersion: toVersion };
  }
  if (active) active.selfPropertySpan = nextSpan;
  selfPropertySpans.delete(key);
  selfPropertySpans.set(key, nextSpan);
  evictIdleConfirmedVersions();
}

function getKnownVersion(key: string): number | undefined {
  const active = entries.get(key)?.latestVersion;
  const cached = confirmedVersions.get(key);
  if (active === undefined) return cached;
  if (cached === undefined) return active;
  return Math.max(active, cached);
}

function getPropertySpan(key: string): SelfPropertySpan | undefined {
  return entries.get(key)?.selfPropertySpan ?? selfPropertySpans.get(key);
}

function resolveLatestVersion(key: string, baseVersion: number): number {
  const known = getKnownVersion(key);
  return known !== undefined ? Math.max(baseVersion, known) : baseVersion;
}

function resolveContentVersion(key: string, draftVersion: number): number {
  const span = getPropertySpan(key);
  if (span && draftVersion >= span.baseVersion && draftVersion <= span.latestVersion) {
    return span.latestVersion;
  }
  return draftVersion;
}

export function isIssueContentDraftCompatible(
  userId: string | undefined,
  issueId: string,
  draftVersion: number,
  currentVersion: number,
): boolean {
  if (draftVersion === currentVersion) return true;
  const key = scopeKey(userId, issueId);
  if (draftVersion > currentVersion) {
    // Detail view can briefly lag behind a locally confirmed write (e.g. saving title v7->v8
    // then immediately editing description at v8 before the detail read refreshes).
    const known = getKnownVersion(key);
    return known !== undefined && draftVersion <= known;
  }
  const span = getPropertySpan(key);
  return Boolean(span && draftVersion >= span.baseVersion && currentVersion <= span.latestVersion);
}

function getOrCreateEntry(key: string): IssueQueueEntry {
  let entry = entries.get(key);
  if (!entry) {
    entry = {
      tail: Promise.resolve(),
      ops: [],
      pendingCount: 0,
      latestVersion: confirmedVersions.get(key),
      selfPropertySpan: selfPropertySpans.get(key),
    };
    entries.set(key, entry);
  }
  return entry;
}

function pruneEntryIfIdle(key: string, entry: IssueQueueEntry) {
  if (entry.ops.length === 0 && entry.pendingCount === 0) {
    entries.delete(key);
    evictIdleConfirmedVersions();
  }
}

function removeOp(key: string, opId: number) {
  const entry = entries.get(key);
  if (!entry) return;
  const index = entry.ops.findIndex((op) => op.id === opId);
  if (index < 0) return;
  const [removed] = entry.ops.splice(index, 1);
  if (removed.cleanupTimer !== undefined) clearTimeout(removed.cleanupTimer);
  pruneEntryIfIdle(key, entry);
  emitChange();
}

function scheduleOpCleanup(key: string, op: OptimisticOp) {
  if (op.cleanupTimer !== undefined) clearTimeout(op.cleanupTimer);
  op.cleanupTimer = setTimeout(() => {
    const entry = entries.get(key);
    if (!entry) return;
    if (entry.pendingCount > 0) {
      scheduleOpCleanup(key, op);
      return;
    }
    removeOp(key, op.id);
  }, SETTLED_OP_TTL_MS);
}

function trimSettledOps(entry: IssueQueueEntry) {
  if (entry.pendingCount > 0) return;
  let settledCount = entry.ops.filter((op) => op.untilVersion !== undefined).length;
  while (settledCount > MAX_SETTLED_OPS_PER_ISSUE) {
    const idx = entry.ops.findIndex((op) => op.untilVersion !== undefined);
    if (idx < 0) break;
    const [removed] = entry.ops.splice(idx, 1);
    if (removed.cleanupTimer !== undefined) clearTimeout(removed.cleanupTimer);
    settledCount -= 1;
  }
}

type WriteConfirmation = {
  userId: string | undefined;
  issueId: string;
  entry: IssueQueueEntry;
  fromVersion: number;
  receipt: WriteReceipt;
  patch?: OptimisticOp["patch"];
  pending?: OptimisticOp;
  content?: boolean;
};

// Only pending edits use the browser clock. Cache, replay and Undo share this confirmed patch.
function settleWrite({ userId, issueId, entry, fromVersion, receipt, patch, pending, content = false }: WriteConfirmation) {
  const key = scopeKey(userId, issueId);
  const { version, changed, startDate, closedAt } = receipt;
  if (changed) recordSelfTransition(key, fromVersion, version, content);
  else recordConfirmedVersion(key, version);

  if (changed && !patch) {
    invalidateCachedIssue(userId, issueId);
    return;
  }
  const hasDates = startDate !== undefined && closedAt !== undefined;
  if (!changed && !hasDates) {
    if (pending) removeOp(key, pending.id);
    return;
  }
  const confirmed = (issue: FeedbackWebIssue) => {
    const next = changed && patch ? patch(issue) : issue;
    if (!hasDates || (next.startDate === startDate && next.closedAt === closedAt)) return next;
    return { ...next, startDate, closedAt };
  };
  const op: OptimisticOp = pending ?? { id: nextOpId++, patch: confirmed };
  op.patch = confirmed;
  op.fromVersion = fromVersion;
  op.untilVersion = version;
  if (!pending) {
    // A pending single edit can already be waiting behind this serialized write.
    const firstPending = entry.ops.findIndex(item => item.untilVersion === undefined);
    entry.ops.splice(firstPending < 0 ? entry.ops.length : firstPending, 0, op);
  }
  patchCachedIssueAtVersion(userId, issueId, fromVersion, version, confirmed);
  scheduleOpCleanup(key, op);
  emitChange();
}

// Reconstructs the exact confirmed issue snapshot at expectedVersion by walking contiguous
// settled transitions from serverBase.version. Returns null if any intermediate transition is
// missing or unmodeled, so callers never generate an Undo command from a stale snapshot.
function reconstructConfirmedSnapshot(
  entry: IssueQueueEntry,
  serverBase: FeedbackWebIssue,
  expectedVersion: number,
): FeedbackWebIssue | null {
  if (serverBase.version > expectedVersion) return null;
  let cursorVersion = serverBase.version;
  let current = serverBase;
  for (const op of entry.ops) {
    if (op.fromVersion === undefined || op.untilVersion === undefined) continue;
    if (op.fromVersion < cursorVersion) continue;
    if (op.fromVersion !== cursorVersion) return null;
    if (op.untilVersion > expectedVersion) return null;
    current = op.patch(current);
    cursorVersion = op.untilVersion;
  }
  return cursorVersion === expectedVersion ? current : null;
}

export function enqueueIssueWrite<T extends WriteReceipt>(input: {
  userId: string | undefined;
  issue: FeedbackWebIssue;
  patch: (issue: FeedbackWebIssue) => FeedbackWebIssue;
  execute: (expectedVersion: number, confirmedBefore: FeedbackWebIssue | null) => Promise<T>;
}): Promise<T> {
  const { userId, issue, patch, execute } = input;
  const serverBase = rawByOptimistic.get(issue) ?? issue;
  const key = scopeKey(userId, serverBase.id);
  const entry = getOrCreateEntry(key);
  const op: OptimisticOp = {
    id: nextOpId++,
    patch,
  };
  entry.ops.push(op);
  entry.pendingCount += 1;
  emitChange();

  const run = async (): Promise<T> => {
    const expectedVersion = resolveLatestVersion(key, serverBase.version);
    const confirmedBefore = reconstructConfirmedSnapshot(entry, serverBase, expectedVersion);
    try {
      const receipt = await execute(expectedVersion, confirmedBefore);
      settleWrite({ userId, issueId: serverBase.id, entry, fromVersion: expectedVersion, receipt, patch, pending: op });
      return receipt;
    } catch (error) {
      removeOp(key, op.id);
      invalidateCachedIssue(userId, serverBase.id);
      invalidateCachedIssue(userId, serverBase.issueKey);
      throw error;
    } finally {
      entry.pendingCount = Math.max(0, entry.pendingCount - 1);
      trimSettledOps(entry);
      pruneEntryIfIdle(key, entry);
    }
  };

  const resultPromise = entry.tail.then(run, run);
  entry.tail = resultPromise.then(
    () => undefined,
    () => undefined,
  );
  return resultPromise;
}

export function runSerializedIssueWrite<T extends WriteReceipt>(input: {
  userId: string | undefined;
  issueId: string;
  issueKey?: string;
  baseVersion: number;
  kind: "content" | "latest" | "exact";
  patch?: (issue: FeedbackWebIssue) => FeedbackWebIssue;
  execute: (expectedVersion: number) => Promise<T>;
}): Promise<T> {
  const { userId, issueId, issueKey, baseVersion, kind, patch, execute } = input;
  const key = scopeKey(userId, issueId);
  const entry = getOrCreateEntry(key);
  entry.pendingCount += 1;

  const run = async (): Promise<T> => {
    const expectedVersion = kind === "exact"
      ? baseVersion
      : kind === "content"
        ? resolveContentVersion(key, baseVersion)
        : resolveLatestVersion(key, baseVersion);
    try {
      const receipt = await execute(expectedVersion);
      settleWrite({ userId, issueId, entry, fromVersion: expectedVersion, receipt, patch, content: kind === "content" });
      if (receipt.changed && !patch && issueKey) invalidateCachedIssue(userId, issueKey);
      return receipt;
    } catch (error) {
      invalidateCachedIssue(userId, issueId);
      if (issueKey) invalidateCachedIssue(userId, issueKey);
      throw error;
    } finally {
      entry.pendingCount = Math.max(0, entry.pendingCount - 1);
      trimSettledOps(entry);
      pruneEntryIfIdle(key, entry);
    }
  };

  const resultPromise = entry.tail.then(run, run);
  entry.tail = resultPromise.then(
    () => undefined,
    () => undefined,
  );
  return resultPromise;
}

export function runSerializedBulkWrite<
  T extends { succeeded: ReadonlyArray<WriteReceipt & { id: string }> },
>(input: {
  userId: string | undefined;
  items: ReadonlyArray<{ id: string; version: number }>;
  patch?: (issue: FeedbackWebIssue) => FeedbackWebIssue;
  execute: (items: Array<{ id: string; expectedVersion: number }>) => Promise<T>;
}): Promise<T> {
  const { userId, items, patch, execute } = input;
  const uniqueIds = [...new Set(items.map((item) => item.id))].sort();
  if (uniqueIds.length === 0) return execute([]);

  const locks = uniqueIds.map((id) => {
    const key = scopeKey(userId, id);
    const entry = getOrCreateEntry(key);
    entry.pendingCount += 1;
    const prevTail = entry.tail;
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    entry.tail = prevTail.then(() => barrier, () => barrier);
    return { id, key, entry, prevTail, release };
  });
  const lockById = new Map(locks.map((lock) => [lock.id, lock]));

  return (async () => {
    try {
      await Promise.all(locks.map((lock) => lock.prevTail));
      const resolved = items.map((item) => {
        const key = scopeKey(userId, item.id);
        return { id: item.id, expectedVersion: resolveLatestVersion(key, item.version) };
      });
      const expectedById = new Map(resolved.map((item) => [item.id, item.expectedVersion]));
      const result = await execute(resolved);
      for (const receipt of result.succeeded) {
        const lock = lockById.get(receipt.id);
        const fromVersion = expectedById.get(receipt.id);
        if (lock && fromVersion !== undefined) settleWrite({ userId, issueId: receipt.id, entry: lock.entry, fromVersion, receipt, patch });
      }
      return result;
    } finally {
      for (const lock of locks) {
        lock.release();
        lock.entry.pendingCount = Math.max(0, lock.entry.pendingCount - 1);
        trimSettledOps(lock.entry);
        pruneEntryIfIdle(lock.key, lock.entry);
      }
    }
  })();
}

export function applyIssueOptimisticWrites(
  userId: string | undefined,
  issue: FeedbackWebIssue,
): FeedbackWebIssue {
  const serverBase = rawByOptimistic.get(issue) ?? issue;
  const entry = entries.get(scopeKey(userId, serverBase.id));
  if (!entry || entry.ops.length === 0) return serverBase;
  let current = serverBase;
  for (const op of entry.ops) {
    if (op.untilVersion === undefined || serverBase.version < op.untilVersion
      || (op.fromVersion === op.untilVersion && serverBase.version === op.untilVersion)) {
      current = op.patch(current);
    }
  }
  if (current !== serverBase) {
    rawByOptimistic.set(current, serverBase);
  }
  return current;
}

export function useIssueWriteRevision(): number {
  return useSyncExternalStore(
    subscribe,
    () => revision,
    () => 0,
  );
}

export function useOptimisticIssue(
  userId: string | undefined,
  issue: FeedbackWebIssue,
): FeedbackWebIssue {
  useIssueWriteRevision();
  return applyIssueOptimisticWrites(userId, issue);
}

export function clearIssueWriteQueue(userId?: string): void {
  const prefix = userId !== undefined ? `${userId.trim() || "anon"}:` : null;
  for (const [key, entry] of entries) {
    if (prefix && !key.startsWith(prefix)) continue;
    for (const op of entry.ops) {
      if (op.cleanupTimer !== undefined) clearTimeout(op.cleanupTimer);
    }
    entries.delete(key);
  }
  for (const key of confirmedVersions.keys()) {
    if (prefix && !key.startsWith(prefix)) continue;
    confirmedVersions.delete(key);
    selfPropertySpans.delete(key);
  }
  emitChange();
}
