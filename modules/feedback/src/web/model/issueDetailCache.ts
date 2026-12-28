import { getFeedbackIssueDetailReadModel } from "../api";
import type { FeedbackIssueReadModelData, FeedbackWebIssue } from "../../contracts";

const MAX_CACHE_ENTRIES = 80;

type CacheEntry = {
  canonicalId: string;
  aliases: string[];
  data: FeedbackIssueReadModelData;
};

type InFlightEntry = {
  token: object;
  promise: Promise<FeedbackIssueReadModelData | null>;
};

let activeUserId: string | null = null;
let cacheGeneration = 0;
let invalidationSeq = 0;

const entriesById = new Map<string, CacheEntry>();
const aliasToCanonicalId = new Map<string, string>();
const inFlightByKey = new Map<string, InFlightEntry>();
const keyInvalidatedAt = new Map<string, number>();

function normalizeLookupKey(idOrKey: string): string {
  const trimmed = idOrKey.trim();
  if (!trimmed) return "";
  return /^orf-[1-9]\d*$/i.test(trimmed) ? trimmed.toUpperCase() : trimmed;
}

function clearAllState() {
  cacheGeneration += 1;
  entriesById.clear();
  aliasToCanonicalId.clear();
  inFlightByKey.clear();
  keyInvalidatedAt.clear();
}

function syncActiveUser(userId: string | null | undefined): string | null {
  const normalized = userId?.trim() ?? "";
  if (!normalized) {
    if (activeUserId !== null) {
      clearAllState();
      activeUserId = null;
    }
    return null;
  }
  if (activeUserId !== normalized) {
    clearAllState();
    activeUserId = normalized;
  }
  return normalized;
}

function removeEntry(canonicalId: string) {
  const existing = entriesById.get(canonicalId);
  if (!existing) return;
  entriesById.delete(canonicalId);
  for (const alias of existing.aliases) {
    if (aliasToCanonicalId.get(alias) === canonicalId) {
      aliasToCanonicalId.delete(alias);
    }
  }
}

function touchEntry(canonicalId: string, entry: CacheEntry) {
  entriesById.delete(canonicalId);
  entriesById.set(canonicalId, entry);
}

function dropInFlightAliases(aliases: readonly string[]) {
  for (const alias of aliases) {
    inFlightByKey.delete(alias);
  }
  if (inFlightByKey.size === 0) {
    keyInvalidatedAt.clear();
  }
}

export function getCachedIssueDetail(
  userId: string | null | undefined,
  idOrKey: string,
): FeedbackIssueReadModelData | undefined {
  if (!syncActiveUser(userId)) return undefined;
  const lookup = normalizeLookupKey(idOrKey);
  if (!lookup) return undefined;

  const canonicalId = aliasToCanonicalId.get(lookup) ?? lookup;
  const entry = entriesById.get(canonicalId);
  if (!entry) return undefined;

  touchEntry(canonicalId, entry);
  return entry.data;
}

export function setCachedIssueDetail(
  userId: string | null | undefined,
  idOrKey: string,
  data: FeedbackIssueReadModelData,
): void {
  if (!syncActiveUser(userId)) return;
  const primaryIssue = data.feedback[0];
  if (!primaryIssue) return;

  const normalizedInput = normalizeLookupKey(idOrKey);
  const canonicalId = normalizeLookupKey(primaryIssue.id) || normalizedInput;
  if (!canonicalId) return;

  const aliasSet = new Set<string>([canonicalId]);
  if (normalizedInput) aliasSet.add(normalizedInput);
  const normalizedIssueKey = normalizeLookupKey(primaryIssue.issueKey);
  if (normalizedIssueKey) aliasSet.add(normalizedIssueKey);
  const aliases = Array.from(aliasSet);

  removeEntry(canonicalId);
  for (const alias of aliases) {
    const prevOwner = aliasToCanonicalId.get(alias);
    if (prevOwner && prevOwner !== canonicalId) removeEntry(prevOwner);
  }

  const entry: CacheEntry = { canonicalId, aliases, data };
  entriesById.set(canonicalId, entry);
  for (const alias of aliases) {
    aliasToCanonicalId.set(alias, canonicalId);
  }
  dropInFlightAliases(aliases);

  while (entriesById.size > MAX_CACHE_ENTRIES) {
    const oldestId = entriesById.keys().next().value;
    if (oldestId === undefined) break;
    removeEntry(oldestId);
  }
}

export function patchCachedIssueAtVersion(
  userId: string | null | undefined,
  issueId: string,
  expectedVersion: number,
  receiptVersion: number,
  updater: (issue: FeedbackWebIssue) => FeedbackWebIssue,
): void {
  if (!syncActiveUser(userId)) return;
  const lookup = normalizeLookupKey(issueId);
  if (!lookup) return;

  const canonicalId = aliasToCanonicalId.get(lookup) ?? lookup;
  const entry = entriesById.get(canonicalId);
  if (!entry) return;

  let stale = false;
  let changed = false;
  const nextFeedback = entry.data.feedback.map((item) => {
    const itemId = normalizeLookupKey(item.id);
    const itemKey = normalizeLookupKey(item.issueKey);
    if (itemId !== canonicalId && itemId !== lookup && itemKey !== lookup) {
      return item;
    }
    // A no-op receipt can still correct the dates at the same version.
    if (item.version >= receiptVersion && item.version !== expectedVersion) return item;
    if (item.version !== expectedVersion) {
      stale = true;
      return item;
    }
    const updated = { ...updater(item), version: receiptVersion };
    changed = true;
    return updated;
  });

  if (stale) {
    invalidateCachedIssue(userId, canonicalId);
    return;
  }
  if (!changed) return;

  const nextEntry: CacheEntry = {
    ...entry,
    data: { ...entry.data, feedback: nextFeedback },
  };
  touchEntry(canonicalId, nextEntry);
  dropInFlightAliases(nextEntry.aliases);
}

export function invalidateCachedIssue(
  userId: string | null | undefined,
  idOrKey?: string,
): void {
  if (!syncActiveUser(userId)) return;
  if (idOrKey === undefined) {
    clearAllState();
    return;
  }

  const lookup = normalizeLookupKey(idOrKey);
  if (!lookup) return;

  const canonicalId = aliasToCanonicalId.get(lookup) ?? lookup;
  const existing = entriesById.get(canonicalId);
  const aliases = existing ? [...existing.aliases, lookup] : [canonicalId, lookup];
  removeEntry(canonicalId);
  dropInFlightAliases(aliases);

  if (inFlightByKey.size > 0) {
    invalidationSeq += 1;
    for (const alias of aliases) {
      keyInvalidatedAt.set(alias, invalidationSeq);
    }
  }
}

export function prefetchIssueDetail(
  userId: string | null | undefined,
  idOrKey: string,
): Promise<FeedbackIssueReadModelData | null> {
  const normalizedUser = syncActiveUser(userId);
  const lookup = normalizeLookupKey(idOrKey);
  if (!normalizedUser || !lookup) return Promise.resolve(null);

  const cached = getCachedIssueDetail(normalizedUser, lookup);
  if (cached) return Promise.resolve(cached);

  const existingInFlight = inFlightByKey.get(lookup);
  if (existingInFlight) return existingInFlight.promise;

  const generation = cacheGeneration;
  const startedAt = invalidationSeq;
  const token = {};
  const promise = getFeedbackIssueDetailReadModel(lookup)
    .then((data) => {
      const primaryIssue = data.feedback[0];
      if (!primaryIssue) return null;

      const isCurrent = generation === cacheGeneration
        && activeUserId === normalizedUser
        && inFlightByKey.get(lookup)?.token === token;
      const primaryId = normalizeLookupKey(primaryIssue.id);
      const primaryKey = normalizeLookupKey(primaryIssue.issueKey);
      const wasInvalidated = (keyInvalidatedAt.get(lookup) ?? 0) > startedAt
        || (primaryId ? (keyInvalidatedAt.get(primaryId) ?? 0) > startedAt : false)
        || (primaryKey ? (keyInvalidatedAt.get(primaryKey) ?? 0) > startedAt : false);

      if (!isCurrent || wasInvalidated) return null;
      setCachedIssueDetail(normalizedUser, lookup, data);
      return data;
    })
    .catch(() => null)
    .finally(() => {
      if (inFlightByKey.get(lookup)?.token === token) {
        inFlightByKey.delete(lookup);
        if (inFlightByKey.size === 0) {
          keyInvalidatedAt.clear();
        }
      }
    });

  inFlightByKey.set(lookup, { token, promise });
  return promise;
}
