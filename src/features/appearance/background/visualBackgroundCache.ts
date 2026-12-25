import {
  normalizeVisualBackgroundCrop,
  normalizeVisualMaterialPreferences,
  visualBackgroundScenes,
  type VisualBackgroundScene,
} from "../../../domain/settings/visualBackgrounds";
import type { VisualBackgroundImage } from "../../../state/apiClient";
import {
  isClientStorageAvailable,
  listStorageEntries,
  readStorage,
  removeStorage,
  removeStorageByPrefix,
  resolveClientStorageKey,
  writeJsonStorage,
  writeStorage,
} from "../../../utils/clientStorage";
import type { VisualBackgroundSelection } from "../../../utils/visualBackgrounds";

const cacheName = "orf-visual-background-images-v1";
const cacheRoutePrefix = "/__orf-local-background-cache__/v1";
const cacheInvalidationChannelName = "orf-visual-background-cache-invalidation-v1";
const sharedEpochStoragePrefix = resolveClientStorageKey("visualBackgroundCacheInvalidationEpoch");
const pendingCacheMutations = new Map<string, Promise<boolean>>();
const pendingUserLockChains = new Map<string, Promise<unknown>>();
const pendingUserClearPhase1 = new Map<string, Promise<PendingClearPhase1Result>>();
const pendingSceneClearPhase1 = new Map<string, Promise<PendingClearPhase1Result>>();
const pendingWriteGuardInits = new Map<string, PendingWriteGuardInitEntry>();
const userCacheGenerations = new Map<string, number>();
const sceneCacheGenerations = new Map<string, number>();
const activeWriteAbortControllers = new Map<string, Set<ActiveWriteControllerEntry>>();
const observedUserEpochByUser = new Map<string, ObservedSharedEpoch>();
const observedSceneEpochByKey = new Map<string, ObservedSharedEpoch>();
const highestSeenUserEpochByUser = new Map<string, number>();
const highestSeenSceneEpochByKey = new Map<string, number>();
let boundStorageWindow: Window | null = null;
let boundBroadcastChannel: BroadcastChannel | null = null;
let boundBroadcastChannelCtor: typeof BroadcastChannel | null = null;
let cacheWriteVersionSequence = 0;

type WebLocksRequest = <T>(
  name: string,
  options: { mode?: "exclusive" | "shared" },
  callback: () => Promise<T> | T,
) => Promise<T>;

type SceneCacheGuard = {
  localSceneGeneration: number;
  localUserGeneration: number;
  requireVerifiableEpochs: boolean;
  sharedSceneEpoch: string;
  sharedUserEpoch: string;
};

type PendingClearPhase1Result =
  | { ok: true; persisted: boolean; token: string }
  | { ok: false; persisted: false; token: null };

type PendingWriteGuardInitEntry = {
  initialLocalSceneGen: number;
  initialLocalUserGen: number;
  initialSceneEpoch: string | null;
  initialUserEpoch: string | null;
  pendingScenePhase1: Promise<PendingClearPhase1Result> | undefined;
  pendingUserPhase1: Promise<PendingClearPhase1Result> | undefined;
  promise: Promise<SceneCacheGuard | null>;
};

type ActiveWriteControllerEntry = {
  controller: AbortController;
  sceneChainId: string | null;
  sceneEpoch: number;
  sceneToken: string;
  userChainId: string | null;
  userEpoch: number;
  userToken: string;
};

type ObservedSharedEpoch = {
  chainId: string | null;
  sequence: number;
  token: string;
};

type CacheInvalidationBroadcastMessage = {
  epoch?: unknown;
  scene?: unknown;
  type?: unknown;
  userId?: unknown;
};

type ParsedSharedEpochToken = {
  chainId: string | null;
  sequence: number;
};

type ParsedCacheEntryEpochs = {
  sceneChainId: string | null;
  sceneEpoch: number | null;
  userChainId: string | null;
  userEpoch: number | null;
};

type CachedVisualBackgroundManifest = {
  cachedAt: string;
  cacheUrl: string;
  crop: VisualBackgroundSelection["crop"];
  image: VisualBackgroundImage;
  material: VisualBackgroundSelection["material"];
  scene: VisualBackgroundScene;
  sourceUrl: string;
  userId: string;
  version: 1;
};

export type CachedVisualBackgroundSelection = VisualBackgroundSelection & {
  cachedAt: string;
  sourceUrl: string;
};

function cacheOrigin() {
  return typeof window !== "undefined" && window.location?.origin
    ? window.location.origin
    : "http://localhost";
}

function canAccessBackgroundCacheStorage() {
  try {
    return typeof window !== "undefined"
      && typeof window.caches !== "undefined"
      && typeof window.caches.open === "function";
  } catch {
    return false;
  }
}

function canUsePersistentBackgroundCache() {
  try {
    return canAccessBackgroundCacheStorage()
      && isClientStorageAvailable("local")
      && typeof window.URL?.createObjectURL === "function";
  } catch {
    return false;
  }
}

function isVisualBackgroundScene(value: unknown): value is VisualBackgroundScene {
  return typeof value === "string" && (visualBackgroundScenes as readonly string[]).includes(value);
}

function sceneCacheKey(userId: string, scene: VisualBackgroundScene) {
  return `${encodeURIComponent(userId)}:${scene}`;
}

function currentUserCacheGeneration(userId: string) {
  return userCacheGenerations.get(userId) ?? 0;
}

function currentSceneCacheGeneration(userId: string, scene: VisualBackgroundScene) {
  return sceneCacheGenerations.get(sceneCacheKey(userId, scene)) ?? 0;
}

function sharedUserEpochStorageSuffix(userId: string) {
  return encodeURIComponent(userId);
}

function sharedSceneEpochStorageSuffix(userId: string, scene: VisualBackgroundScene) {
  return `${encodeURIComponent(userId)}:${scene}`;
}

function randomBase36Segment(length: number): string {
  let out = "";
  while (out.length < length) {
    out += Math.random().toString(36).slice(2);
  }
  return out.slice(0, length);
}

function createEpochChainId(): string {
  const timeTail = Date.now().toString(36).slice(-2);
  return `${timeTail}${randomBase36Segment(6)}`.replace(/[^a-z0-9]/gi, "").toLowerCase();
}

function parseSharedEpochToken(epochToken: string): ParsedSharedEpochToken {
  const [leading = "", rawChain = ""] = epochToken.split(":");
  if (!/^\d+$/.test(leading)) {
    return { chainId: null, sequence: 0 };
  }
  const parsed = Number.parseInt(leading, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return { chainId: null, sequence: 0 };
  }
  const chainId = /^[a-z0-9]+$/i.test(rawChain) && rawChain !== "0" ? rawChain.toLowerCase() : null;
  return { chainId, sequence: parsed };
}

function isVerifiableSharedEpochToken(raw: string | null): raw is string {
  if (raw === null) return false;
  const parsed = parseSharedEpochToken(raw);
  return parsed.sequence > 0 && parsed.chainId !== null;
}

function isEpochInitToken(epochToken: string | null): boolean {
  if (epochToken === null) return false;
  const segments = epochToken.split(":");
  return segments.length >= 3 && segments[2].startsWith("i");
}

function isExpectedSharedEpochCompatible(
  expectedInitialEpoch: string | null,
  currentRawEpoch: string | null,
): boolean {
  if (expectedInitialEpoch !== null) {
    return currentRawEpoch === expectedInitialEpoch;
  }
  // When the epoch key was absent/unverifiable at request start (e.g. cold start),
  // allow it to remain unset/unverifiable or be initialized by a concurrent write (`i...`),
  // but never accept a clear invalidation token (`c...` / any non-init verifiable token).
  return !isVerifiableSharedEpochToken(currentRawEpoch) || isEpochInitToken(currentRawEpoch);
}

function parseSharedEpochSequence(epochToken: string): number {
  return parseSharedEpochToken(epochToken).sequence;
}

function missingEpochFallbackFloor(): number {
  return Math.max(1_000_000, Math.floor(Date.now() / 1000) - 1_700_000_000);
}

function resolveWebLocksRequest(): WebLocksRequest | null {
  const globalLocks = (globalThis as { navigator?: { locks?: { request?: WebLocksRequest } } }).navigator?.locks;
  if (globalLocks && typeof globalLocks.request === "function") {
    return globalLocks.request.bind(globalLocks);
  }
  if (typeof window !== "undefined") {
    const windowLocks = (window as { navigator?: { locks?: { request?: WebLocksRequest } } }).navigator?.locks;
    if (windowLocks && typeof windowLocks.request === "function") {
      return windowLocks.request.bind(windowLocks);
    }
  }
  return null;
}

function enqueueLocalUserLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const previous = pendingUserLockChains.get(userId) ?? Promise.resolve();
  const current = previous
    .catch(() => undefined)
    .then(fn);
  const tail = current.then(
    () => undefined,
    () => undefined,
  );
  pendingUserLockChains.set(userId, tail);
  void tail.finally(() => {
    if (pendingUserLockChains.get(userId) === tail) {
      pendingUserLockChains.delete(userId);
    }
  });
  return current;
}

// True cross-OS-thread / cross-window localStorage + Cache Storage commit atomicity requires
// the Web Locks API (`navigator.locks`). When `navigator.locks` is unavailable (e.g. non-browser
// test harnesses or restricted origins), fall back cleanly to in-process per-user serialization
// alongside `pendingCacheMutations`.
async function withVisualBackgroundUserLock<T>(
  userId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const normalizedUserId = userId.trim();
  if (!normalizedUserId) {
    return fn();
  }
  const requestLock = resolveWebLocksRequest();
  if (!requestLock) {
    return enqueueLocalUserLock(normalizedUserId, fn);
  }
  const lockName = `orf.visual-bg.user:${encodeURIComponent(normalizedUserId)}`;
  let invoked = false;
  try {
    return await requestLock(lockName, { mode: "exclusive" }, async () => {
      invoked = true;
      return fn();
    });
  } catch (error) {
    if (!invoked && error instanceof DOMException && error.name === "SecurityError") {
      return enqueueLocalUserLock(normalizedUserId, fn);
    }
    throw error;
  }
}

function recordObservedEpoch(
  observedMap: Map<string, ObservedSharedEpoch>,
  highestSeenMap: Map<string, number>,
  key: string,
  epochToken: string,
) {
  const parsed = parseSharedEpochToken(epochToken);
  if (parsed.sequence > (highestSeenMap.get(key) ?? 0)) {
    highestSeenMap.set(key, parsed.sequence);
  }
  if (parsed.sequence <= 0) {
    return;
  }
  const current = observedMap.get(key);
  if (
    !current
    || (parsed.chainId !== null && current.chainId !== parsed.chainId)
    || parsed.sequence > current.sequence
  ) {
    observedMap.set(key, {
      chainId: parsed.chainId,
      sequence: parsed.sequence,
      token: epochToken,
    });
  }
}

function hasObservedEpoch(
  observed: ObservedSharedEpoch | undefined,
  incomingToken: string,
  incoming: ParsedSharedEpochToken,
): boolean {
  if (!observed) return false;
  if (observed.token === incomingToken) return true;
  if (incoming.sequence <= 0) return true;
  if (incoming.chainId !== null && observed.chainId === incoming.chainId) {
    return observed.sequence >= incoming.sequence;
  }
  if (incoming.chainId === null && observed.chainId === null) {
    return observed.sequence >= incoming.sequence;
  }
  return false;
}

function isIncomingEpochStaleAgainstLive(
  incoming: ParsedSharedEpochToken,
  live: ParsedSharedEpochToken,
): boolean {
  if (live.sequence <= 0) return false;
  if (live.chainId !== null && incoming.chainId !== null && live.chainId !== incoming.chainId) {
    return true;
  }
  if (live.chainId === incoming.chainId && live.sequence > incoming.sequence) {
    return true;
  }
  return false;
}

function isCapturedEpochSuperseded(
  captured: { chainId: string | null; epoch: number; token: string },
  incomingToken: string | null,
  incoming: ParsedSharedEpochToken | null,
  live: ParsedSharedEpochToken,
): boolean {
  if (incomingToken === null || incoming === null) {
    if (
      live.sequence > 0
      && live.chainId !== null
      && captured.chainId === live.chainId
      && captured.epoch >= live.sequence
    ) {
      return false;
    }
    return true;
  }
  if (captured.token === incomingToken) {
    return false;
  }
  if (incoming.sequence <= 0) {
    return false;
  }
  if (incoming.chainId !== null && captured.chainId === incoming.chainId) {
    return captured.epoch < incoming.sequence;
  }
  if (incoming.chainId === null && captured.chainId === null) {
    return captured.epoch < incoming.sequence;
  }
  if (
    live.sequence > 0
    && live.chainId !== null
    && captured.chainId === live.chainId
    && captured.epoch >= live.sequence
    && live.chainId !== incoming.chainId
  ) {
    return false;
  }
  return true;
}

function recordSeenUserEpoch(userId: string, epochToken: string) {
  recordObservedEpoch(observedUserEpochByUser, highestSeenUserEpochByUser, userId, epochToken);
}

function recordSeenSceneEpoch(userId: string, scene: VisualBackgroundScene, epochToken: string) {
  const key = sceneCacheKey(userId, scene);
  recordObservedEpoch(observedSceneEpochByKey, highestSeenSceneEpochByKey, key, epochToken);
}

function recordSeenUserEpochIfValid(userId: string, rawToken: string | null) {
  if (rawToken !== null && parseSharedEpochSequence(rawToken) > 0) {
    recordSeenUserEpoch(userId, rawToken);
  }
}

function recordSeenSceneEpochIfValid(
  userId: string,
  scene: VisualBackgroundScene,
  rawToken: string | null,
) {
  if (rawToken !== null && parseSharedEpochSequence(rawToken) > 0) {
    recordSeenSceneEpoch(userId, scene, rawToken);
  }
}

function readRawSharedUserCacheEpoch(userId: string): string | null {
  return readStorage("visualBackgroundCacheInvalidationEpoch", {
    suffix: sharedUserEpochStorageSuffix(userId),
  });
}

function readRawSharedSceneCacheEpoch(userId: string, scene: VisualBackgroundScene): string | null {
  return readStorage("visualBackgroundCacheInvalidationEpoch", {
    suffix: sharedSceneEpochStorageSuffix(userId, scene),
  });
}

function readSharedUserCacheEpoch(userId: string): string {
  const token = readRawSharedUserCacheEpoch(userId) ?? "0";
  recordSeenUserEpoch(userId, token);
  return token;
}

function readSharedSceneCacheEpoch(userId: string, scene: VisualBackgroundScene): string {
  const token = readRawSharedSceneCacheEpoch(userId, scene) ?? "0";
  recordSeenSceneEpoch(userId, scene, token);
  return token;
}

function abortMatchingControllersForKey(
  key: string,
  shouldAbort: (entry: ActiveWriteControllerEntry) => boolean,
) {
  const entries = activeWriteAbortControllers.get(key);
  if (!entries) return;
  for (const entry of Array.from(entries)) {
    if (!shouldAbort(entry)) continue;
    entries.delete(entry);
    entry.controller.abort();
  }
  if (entries.size === 0) {
    activeWriteAbortControllers.delete(key);
  }
}

function abortControllersForKey(key: string) {
  abortMatchingControllersForKey(key, () => true);
}

function invalidateLocalSceneCache(userId: string, scene: VisualBackgroundScene) {
  const key = sceneCacheKey(userId, scene);
  const nextGeneration = currentSceneCacheGeneration(userId, scene) + 1;
  sceneCacheGenerations.set(key, nextGeneration);
  abortControllersForKey(key);
  return nextGeneration;
}

function invalidateLocalUserCache(userId: string) {
  const nextGeneration = currentUserCacheGeneration(userId) + 1;
  userCacheGenerations.set(userId, nextGeneration);
  const keyPrefix = `${encodeURIComponent(userId)}:`;
  for (const key of Array.from(activeWriteAbortControllers.keys())) {
    if (key.startsWith(keyPrefix)) {
      abortControllersForKey(key);
    }
  }
  return nextGeneration;
}

function readMaxManifestUserEpoch(userId: string): number {
  const entries = listStorageEntries("visualBackgroundImageCache", {
    suffixPrefix: `${encodeURIComponent(userId)}.`,
  });
  let maxEpoch = 0;
  for (const entry of entries) {
    if (!entry.value) continue;
    try {
      const parsed = recordValue(JSON.parse(entry.value));
      if (typeof parsed.cacheUrl !== "string") continue;
      const epochs = parseCacheEntryEpochs(parsed.cacheUrl);
      if (epochs.userEpoch !== null && epochs.userEpoch > maxEpoch) {
        maxEpoch = epochs.userEpoch;
      }
    } catch {
      // Ignore malformed manifest entries.
    }
  }
  return maxEpoch;
}

function readManifestEntryEpochs(userId: string, scene: VisualBackgroundScene): ParsedCacheEntryEpochs {
  const raw = readStorage("visualBackgroundImageCache", {
    suffix: manifestStorageSuffix(userId, scene),
  });
  if (!raw) {
    return { sceneChainId: null, sceneEpoch: null, userChainId: null, userEpoch: null };
  }
  try {
    const parsed = recordValue(JSON.parse(raw));
    if (typeof parsed.cacheUrl !== "string") {
      return { sceneChainId: null, sceneEpoch: null, userChainId: null, userEpoch: null };
    }
    return parseCacheEntryEpochs(parsed.cacheUrl);
  } catch {
    return { sceneChainId: null, sceneEpoch: null, userChainId: null, userEpoch: null };
  }
}

// Must ONLY be called while holding `withVisualBackgroundUserLock(userId)`.
function ensureSharedUserCacheEpochInitializedLocked(userId: string): string | null {
  const suffix = sharedUserEpochStorageSuffix(userId);
  const rawStored = readStorage("visualBackgroundCacheInvalidationEpoch", { suffix });
  if (isVerifiableSharedEpochToken(rawStored)) {
    recordSeenUserEpoch(userId, rawStored);
    return rawStored;
  }
  const parsedStored = rawStored !== null ? parseSharedEpochToken(rawStored) : { chainId: null, sequence: 0 };
  const manifestMaxEpoch = readMaxManifestUserEpoch(userId);
  const highestSeen = highestSeenUserEpochByUser.get(userId) ?? 0;
  const nextSequence = Math.max(
    1,
    parsedStored.sequence + 1,
    manifestMaxEpoch + 1,
    highestSeen + 1,
    currentUserCacheGeneration(userId) + 1,
  );
  const chainId = createEpochChainId();
  const changeNonce = `i${randomBase36Segment(3)}`;
  const nextToken = `${nextSequence}:${chainId}:${changeNonce}`;
  let persisted = writeStorage("visualBackgroundCacheInvalidationEpoch", nextToken, { suffix });
  if (!persisted && rawStored !== null) {
    removeStorage("visualBackgroundCacheInvalidationEpoch", { suffix });
    persisted = writeStorage("visualBackgroundCacheInvalidationEpoch", nextToken, { suffix });
  }
  if (!persisted) {
    return null;
  }
  recordSeenUserEpoch(userId, nextToken);
  return nextToken;
}

// Must ONLY be called while holding `withVisualBackgroundUserLock(userId)`.
function ensureSharedSceneCacheEpochInitializedLocked(
  userId: string,
  scene: VisualBackgroundScene,
): string | null {
  const key = sceneCacheKey(userId, scene);
  const suffix = sharedSceneEpochStorageSuffix(userId, scene);
  const rawStored = readStorage("visualBackgroundCacheInvalidationEpoch", { suffix });
  if (isVerifiableSharedEpochToken(rawStored)) {
    recordSeenSceneEpoch(userId, scene, rawStored);
    return rawStored;
  }
  const parsedStored = rawStored !== null ? parseSharedEpochToken(rawStored) : { chainId: null, sequence: 0 };
  const manifestEpochs = readManifestEntryEpochs(userId, scene);
  const manifestSceneEpoch = manifestEpochs.sceneEpoch ?? 0;
  const highestSeen = highestSeenSceneEpochByKey.get(key) ?? 0;
  const nextSequence = Math.max(
    1,
    parsedStored.sequence + 1,
    manifestSceneEpoch + 1,
    highestSeen + 1,
    currentSceneCacheGeneration(userId, scene) + 1,
  );
  const chainId = createEpochChainId();
  const changeNonce = `i${randomBase36Segment(3)}`;
  const nextToken = `${nextSequence}:${chainId}:${changeNonce}`;
  let persisted = writeStorage("visualBackgroundCacheInvalidationEpoch", nextToken, { suffix });
  if (!persisted && rawStored !== null) {
    removeStorage("visualBackgroundCacheInvalidationEpoch", { suffix });
    persisted = writeStorage("visualBackgroundCacheInvalidationEpoch", nextToken, { suffix });
  }
  if (!persisted) {
    return null;
  }
  recordSeenSceneEpoch(userId, scene, nextToken);
  return nextToken;
}

// Must ONLY be called while holding `withVisualBackgroundUserLock(userId)` AFTER target manifests are removed.
function advanceSharedUserCacheEpochLocked(
  userId: string,
  manifestMaxEpoch: number,
): {
  chainId: string;
  cutoffEpoch: number;
  persisted: boolean;
  recoveredFromMissingKey: boolean;
  token: string;
} {
  const suffix = sharedUserEpochStorageSuffix(userId);
  const rawStored = readStorage("visualBackgroundCacheInvalidationEpoch", { suffix });
  const parsedStored = rawStored !== null ? parseSharedEpochToken(rawStored) : { chainId: null, sequence: 0 };
  const storedKeyWasMissing = !isVerifiableSharedEpochToken(rawStored);
  const highestSeen = highestSeenUserEpochByUser.get(userId) ?? 0;
  const nextSequence = Math.max(
    parsedStored.sequence + 1,
    manifestMaxEpoch + 1,
    highestSeen + 1,
    currentUserCacheGeneration(userId) + 1,
    storedKeyWasMissing ? missingEpochFallbackFloor() : 0,
  );
  const chainId = storedKeyWasMissing
    ? createEpochChainId()
    : parsedStored.chainId ?? createEpochChainId();
  const changeNonce = `c${randomBase36Segment(3)}`;
  const nextToken = `${nextSequence}:${chainId}:${changeNonce}`;
  highestSeenUserEpochByUser.set(userId, nextSequence);
  observedUserEpochByUser.set(userId, {
    chainId,
    sequence: nextSequence,
    token: nextToken,
  });
  let persisted = writeStorage("visualBackgroundCacheInvalidationEpoch", nextToken, { suffix });
  if (!persisted && rawStored !== null) {
    removeStorage("visualBackgroundCacheInvalidationEpoch", { suffix });
    persisted = writeStorage("visualBackgroundCacheInvalidationEpoch", nextToken, { suffix });
  }
  if (!persisted) {
    // Ensure no stale pre-clear epoch token remains readable if advancing fails (e.g. persistent quota error).
    removeStorage("visualBackgroundCacheInvalidationEpoch", { suffix });
  }
  return {
    chainId,
    cutoffEpoch: nextSequence,
    persisted,
    recoveredFromMissingKey: storedKeyWasMissing,
    token: nextToken,
  };
}

// Must ONLY be called while holding `withVisualBackgroundUserLock(userId)` AFTER target manifest is removed.
function advanceSharedSceneCacheEpochLocked(
  userId: string,
  scene: VisualBackgroundScene,
  manifestSceneEpoch: number,
): {
  chainId: string;
  cutoffEpoch: number;
  persisted: boolean;
  recoveredFromMissingKey: boolean;
  token: string;
} {
  const key = sceneCacheKey(userId, scene);
  const suffix = sharedSceneEpochStorageSuffix(userId, scene);
  const rawStored = readStorage("visualBackgroundCacheInvalidationEpoch", { suffix });
  const parsedStored = rawStored !== null ? parseSharedEpochToken(rawStored) : { chainId: null, sequence: 0 };
  const storedKeyWasMissing = !isVerifiableSharedEpochToken(rawStored);
  const highestSeen = highestSeenSceneEpochByKey.get(key) ?? 0;
  const nextSequence = Math.max(
    parsedStored.sequence + 1,
    manifestSceneEpoch + 1,
    highestSeen + 1,
    currentSceneCacheGeneration(userId, scene) + 1,
    storedKeyWasMissing ? missingEpochFallbackFloor() : 0,
  );
  const chainId = storedKeyWasMissing
    ? createEpochChainId()
    : parsedStored.chainId ?? createEpochChainId();
  const changeNonce = `c${randomBase36Segment(3)}`;
  const nextToken = `${nextSequence}:${chainId}:${changeNonce}`;
  highestSeenSceneEpochByKey.set(key, nextSequence);
  observedSceneEpochByKey.set(key, {
    chainId,
    sequence: nextSequence,
    token: nextToken,
  });
  let persisted = writeStorage("visualBackgroundCacheInvalidationEpoch", nextToken, { suffix });
  if (!persisted && rawStored !== null) {
    removeStorage("visualBackgroundCacheInvalidationEpoch", { suffix });
    persisted = writeStorage("visualBackgroundCacheInvalidationEpoch", nextToken, { suffix });
  }
  if (!persisted) {
    // Ensure no stale pre-clear epoch token remains readable if advancing fails (e.g. persistent quota error).
    removeStorage("visualBackgroundCacheInvalidationEpoch", { suffix });
  }
  return {
    chainId,
    cutoffEpoch: nextSequence,
    persisted,
    recoveredFromMissingKey: storedKeyWasMissing,
    token: nextToken,
  };
}

function handleCrossWindowUserCacheInvalidation(userId: string, incomingEpoch: string | null) {
  const normalizedUserId = userId.trim();
  if (!normalizedUserId) return;
  const liveToken = readRawSharedUserCacheEpoch(normalizedUserId);
  const live = liveToken !== null ? parseSharedEpochToken(liveToken) : { chainId: null, sequence: 0 };
  const observed = observedUserEpochByUser.get(normalizedUserId);
  const incoming = incomingEpoch !== null ? parseSharedEpochToken(incomingEpoch) : null;

  const keyPrefix = `${encodeURIComponent(normalizedUserId)}:`;
  for (const key of Array.from(activeWriteAbortControllers.keys())) {
    if (!key.startsWith(keyPrefix)) continue;
    abortMatchingControllersForKey(key, (entry) => isCapturedEpochSuperseded(
      { chainId: entry.userChainId, epoch: entry.userEpoch, token: entry.userToken },
      incomingEpoch,
      incoming,
      live,
    ));
  }

  if (incomingEpoch === null || incoming === null) {
    const liveAlreadyObserved =
      liveToken !== null
      && live.sequence > 0
      && hasObservedEpoch(observed, liveToken, live);
    if (!liveAlreadyObserved) {
      userCacheGenerations.set(normalizedUserId, currentUserCacheGeneration(normalizedUserId) + 1);
    }
    return;
  }

  const staleAgainstLive =
    liveToken !== null
    && live.sequence > 0
    && isIncomingEpochStaleAgainstLive(incoming, live);
  const alreadyObserved =
    hasObservedEpoch(observed, incomingEpoch, incoming)
    || (staleAgainstLive && liveToken !== null && hasObservedEpoch(observed, liveToken, live));

  if (incoming.sequence > (highestSeenUserEpochByUser.get(normalizedUserId) ?? 0)) {
    highestSeenUserEpochByUser.set(normalizedUserId, incoming.sequence);
  }
  if (!alreadyObserved) {
    if (staleAgainstLive && liveToken !== null) {
      recordSeenUserEpoch(normalizedUserId, liveToken);
    } else {
      recordSeenUserEpoch(normalizedUserId, incomingEpoch);
    }
    if (!isEpochInitToken(incomingEpoch)) {
      userCacheGenerations.set(normalizedUserId, currentUserCacheGeneration(normalizedUserId) + 1);
    }
  }
}

function handleCrossWindowSceneCacheInvalidation(
  userId: string,
  scene: VisualBackgroundScene,
  incomingEpoch: string | null,
) {
  const normalizedUserId = userId.trim();
  if (!normalizedUserId) return;
  const key = sceneCacheKey(normalizedUserId, scene);
  const liveToken = readRawSharedSceneCacheEpoch(normalizedUserId, scene);
  const live = liveToken !== null ? parseSharedEpochToken(liveToken) : { chainId: null, sequence: 0 };
  const observed = observedSceneEpochByKey.get(key);
  const incoming = incomingEpoch !== null ? parseSharedEpochToken(incomingEpoch) : null;

  abortMatchingControllersForKey(key, (entry) => isCapturedEpochSuperseded(
    { chainId: entry.sceneChainId, epoch: entry.sceneEpoch, token: entry.sceneToken },
    incomingEpoch,
    incoming,
    live,
  ));

  if (incomingEpoch === null || incoming === null) {
    const liveAlreadyObserved =
      liveToken !== null
      && live.sequence > 0
      && hasObservedEpoch(observed, liveToken, live);
    if (!liveAlreadyObserved) {
      sceneCacheGenerations.set(key, currentSceneCacheGeneration(normalizedUserId, scene) + 1);
    }
    return;
  }

  const staleAgainstLive =
    liveToken !== null
    && live.sequence > 0
    && isIncomingEpochStaleAgainstLive(incoming, live);
  const alreadyObserved =
    hasObservedEpoch(observed, incomingEpoch, incoming)
    || (staleAgainstLive && liveToken !== null && hasObservedEpoch(observed, liveToken, live));

  if (incoming.sequence > (highestSeenSceneEpochByKey.get(key) ?? 0)) {
    highestSeenSceneEpochByKey.set(key, incoming.sequence);
  }
  if (!alreadyObserved) {
    if (staleAgainstLive && liveToken !== null) {
      recordSeenSceneEpoch(normalizedUserId, scene, liveToken);
    } else {
      recordSeenSceneEpoch(normalizedUserId, scene, incomingEpoch);
    }
    if (!isEpochInitToken(incomingEpoch)) {
      sceneCacheGenerations.set(key, currentSceneCacheGeneration(normalizedUserId, scene) + 1);
    }
  }
}

function handleWindowStorageEvent(event: StorageEvent) {
  if (!event.key || !event.key.startsWith(sharedEpochStoragePrefix)) {
    return;
  }
  const suffix = event.key.slice(sharedEpochStoragePrefix.length);
  if (!suffix) return;
  const separatorIndex = suffix.indexOf(":");
  if (separatorIndex >= 0) {
    const encodedUserId = suffix.slice(0, separatorIndex);
    const scene = suffix.slice(separatorIndex + 1);
    if (!encodedUserId || !isVisualBackgroundScene(scene)) {
      return;
    }
    try {
      const userId = decodeURIComponent(encodedUserId);
      handleCrossWindowSceneCacheInvalidation(
        userId,
        scene,
        typeof event.newValue === "string" ? event.newValue : null,
      );
    } catch {
      // Ignore malformed storage keys.
    }
    return;
  }
  try {
    const userId = decodeURIComponent(suffix);
    handleCrossWindowUserCacheInvalidation(
      userId,
      typeof event.newValue === "string" ? event.newValue : null,
    );
  } catch {
    // Ignore malformed storage keys.
  }
}

function handleBroadcastChannelMessage(event: MessageEvent) {
  const payload = recordValue(event.data) as CacheInvalidationBroadcastMessage;
  if (typeof payload.userId !== "string") {
    return;
  }
  if (payload.type === "invalidate-user-background-cache") {
    handleCrossWindowUserCacheInvalidation(
      payload.userId,
      typeof payload.epoch === "string" ? payload.epoch : null,
    );
    return;
  }
  if (payload.type === "invalidate-scene-background-cache" && isVisualBackgroundScene(payload.scene)) {
    handleCrossWindowSceneCacheInvalidation(
      payload.userId,
      payload.scene,
      typeof payload.epoch === "string" ? payload.epoch : null,
    );
  }
}

function resolveBroadcastChannelCtor(): typeof BroadcastChannel | null {
  if (typeof window !== "undefined" && typeof window.BroadcastChannel === "function") {
    return window.BroadcastChannel;
  }
  if (typeof globalThis.BroadcastChannel === "function") {
    return globalThis.BroadcastChannel;
  }
  return null;
}

function ensureCrossWindowInvalidationListeners() {
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    if (boundStorageWindow !== window) {
      if (boundStorageWindow && typeof boundStorageWindow.removeEventListener === "function") {
        boundStorageWindow.removeEventListener("storage", handleWindowStorageEvent);
      }
      window.addEventListener("storage", handleWindowStorageEvent);
      boundStorageWindow = window;
    }
  }

  const ChannelCtor = resolveBroadcastChannelCtor();
  if (!ChannelCtor) {
    if (boundBroadcastChannel) {
      try {
        boundBroadcastChannel.close();
      } catch {
        // Ignore close errors.
      }
      boundBroadcastChannel = null;
      boundBroadcastChannelCtor = null;
    }
    return;
  }

  if (boundBroadcastChannel && boundBroadcastChannelCtor === ChannelCtor) {
    return;
  }

  if (boundBroadcastChannel) {
    try {
      boundBroadcastChannel.close();
    } catch {
      // Ignore close errors.
    }
    boundBroadcastChannel = null;
    boundBroadcastChannelCtor = null;
  }

  try {
    const channel = new ChannelCtor(cacheInvalidationChannelName);
    (channel as { unref?: () => void }).unref?.();
    if (typeof channel.addEventListener === "function") {
      channel.addEventListener("message", handleBroadcastChannelMessage);
    } else {
      channel.onmessage = handleBroadcastChannelMessage;
    }
    boundBroadcastChannel = channel;
    boundBroadcastChannelCtor = ChannelCtor;
  } catch {
    // Restricted environments (e.g. opaque origins) fall back to localStorage + storage events.
  }
}

function broadcastUserCacheInvalidation(userId: string, epoch: string) {
  ensureCrossWindowInvalidationListeners();
  if (!boundBroadcastChannel) return;
  try {
    boundBroadcastChannel.postMessage({
      epoch,
      type: "invalidate-user-background-cache",
      userId,
    });
  } catch {
    // Cross-window shared epoch in localStorage remains authoritative even if broadcast fails.
  }
}

function broadcastSceneCacheInvalidation(userId: string, scene: VisualBackgroundScene, epoch: string) {
  ensureCrossWindowInvalidationListeners();
  if (!boundBroadcastChannel) return;
  try {
    boundBroadcastChannel.postMessage({
      epoch,
      scene,
      type: "invalidate-scene-background-cache",
      userId,
    });
  } catch {
    // Cross-window shared epoch in localStorage remains authoritative even if broadcast fails.
  }
}

function captureReadSceneCacheGuard(userId: string, scene: VisualBackgroundScene): SceneCacheGuard {
  ensureCrossWindowInvalidationListeners();
  return {
    localSceneGeneration: currentSceneCacheGeneration(userId, scene),
    localUserGeneration: currentUserCacheGeneration(userId),
    requireVerifiableEpochs: false,
    sharedSceneEpoch: readSharedSceneCacheEpoch(userId, scene),
    sharedUserEpoch: readSharedUserCacheEpoch(userId),
  };
}

function captureInitialWriteEpochSnapshot(
  userId: string,
  scene: VisualBackgroundScene,
  options: {
    includeScene: boolean;
    includeUser: boolean;
    localSceneGeneration: number;
    localUserGeneration: number;
  },
): {
  immediateGuard: SceneCacheGuard | null;
  initialSceneEpoch: string | null;
  initialUserEpoch: string | null;
} {
  const rawUserEpoch = options.includeUser ? readRawSharedUserCacheEpoch(userId) : null;
  const rawSceneEpoch = options.includeScene ? readRawSharedSceneCacheEpoch(userId, scene) : null;
  recordSeenUserEpochIfValid(userId, rawUserEpoch);
  recordSeenSceneEpochIfValid(userId, scene, rawSceneEpoch);
  const initialUserEpoch = isVerifiableSharedEpochToken(rawUserEpoch) ? rawUserEpoch : null;
  const initialSceneEpoch = isVerifiableSharedEpochToken(rawSceneEpoch) ? rawSceneEpoch : null;
  const immediateGuard =
    options.includeUser
    && options.includeScene
    && initialUserEpoch !== null
    && initialSceneEpoch !== null
      ? {
        localSceneGeneration: options.localSceneGeneration,
        localUserGeneration: options.localUserGeneration,
        requireVerifiableEpochs: true,
        sharedSceneEpoch: initialSceneEpoch,
        sharedUserEpoch: initialUserEpoch,
      }
      : null;
  return {
    immediateGuard,
    initialSceneEpoch,
    initialUserEpoch,
  };
}

async function ensureWriteSceneCacheGuard(
  userId: string,
  scene: VisualBackgroundScene,
  expected: {
    initialLocalSceneGen: number;
    initialLocalUserGen: number;
    initialSceneEpoch: string | null;
    initialUserEpoch: string | null;
  },
): Promise<SceneCacheGuard | null> {
  if (!canUsePersistentBackgroundCache()) {
    return null;
  }
  const checkExpectedState = (
    rawUser = readRawSharedUserCacheEpoch(userId),
    rawScene = readRawSharedSceneCacheEpoch(userId, scene),
  ) => (
    currentUserCacheGeneration(userId) === expected.initialLocalUserGen
    && currentSceneCacheGeneration(userId, scene) === expected.initialLocalSceneGen
    && isExpectedSharedEpochCompatible(expected.initialUserEpoch, rawUser)
    && isExpectedSharedEpochCompatible(expected.initialSceneEpoch, rawScene)
  );
  const immediateUser = readRawSharedUserCacheEpoch(userId);
  const immediateScene = readRawSharedSceneCacheEpoch(userId, scene);
  if (!checkExpectedState(immediateUser, immediateScene)) {
    return null;
  }
  recordSeenUserEpochIfValid(userId, immediateUser);
  recordSeenSceneEpochIfValid(userId, scene, immediateScene);
  if (isVerifiableSharedEpochToken(immediateUser) && isVerifiableSharedEpochToken(immediateScene)) {
    if (
      currentUserCacheGeneration(userId) !== expected.initialLocalUserGen
      || currentSceneCacheGeneration(userId, scene) !== expected.initialLocalSceneGen
      || readRawSharedUserCacheEpoch(userId) !== immediateUser
      || readRawSharedSceneCacheEpoch(userId, scene) !== immediateScene
    ) {
      return null;
    }
    return {
      localSceneGeneration: expected.initialLocalSceneGen,
      localUserGeneration: expected.initialLocalUserGen,
      requireVerifiableEpochs: true,
      sharedSceneEpoch: immediateScene,
      sharedUserEpoch: immediateUser,
    };
  }

  return await withVisualBackgroundUserLock(userId, async () => {
    if (!checkExpectedState()) {
      return null;
    }
    const sharedUserEpoch = ensureSharedUserCacheEpochInitializedLocked(userId);
    if (sharedUserEpoch === null) {
      return null;
    }
    const sharedSceneEpoch = ensureSharedSceneCacheEpochInitializedLocked(userId, scene);
    if (sharedSceneEpoch === null) {
      return null;
    }
    if (
      !checkExpectedState(sharedUserEpoch, sharedSceneEpoch)
      || readRawSharedUserCacheEpoch(userId) !== sharedUserEpoch
      || readRawSharedSceneCacheEpoch(userId, scene) !== sharedSceneEpoch
    ) {
      return null;
    }
    return {
      localSceneGeneration: expected.initialLocalSceneGen,
      localUserGeneration: expected.initialLocalUserGen,
      requireVerifiableEpochs: true,
      sharedSceneEpoch,
      sharedUserEpoch,
    };
  });
}

async function resolveWriteSceneCacheGuard(
  userId: string,
  scene: VisualBackgroundScene,
  input: {
    initialLocalSceneGen: number;
    initialLocalUserGen: number;
    initialSceneEpoch: string | null;
    initialUserEpoch: string | null;
    pendingScenePhase1: Promise<PendingClearPhase1Result> | undefined;
    pendingUserPhase1: Promise<PendingClearPhase1Result> | undefined;
  },
): Promise<SceneCacheGuard | null> {
  try {
    if (!canUsePersistentBackgroundCache()) {
      return null;
    }
    let expectedUserEpoch = input.initialUserEpoch;
    let expectedSceneEpoch = input.initialSceneEpoch;
    if (input.pendingUserPhase1 || input.pendingScenePhase1) {
      const [userPhase1Result, scenePhase1Result] = await Promise.all([
        input.pendingUserPhase1,
        input.pendingScenePhase1,
      ]);
      if (userPhase1Result) {
        if (!userPhase1Result.ok) return null;
        expectedUserEpoch = userPhase1Result.persisted ? userPhase1Result.token : null;
        recordSeenUserEpochIfValid(userId, expectedUserEpoch);
      }
      if (scenePhase1Result) {
        if (!scenePhase1Result.ok) return null;
        expectedSceneEpoch = scenePhase1Result.persisted ? scenePhase1Result.token : null;
        recordSeenSceneEpochIfValid(userId, scene, expectedSceneEpoch);
      }
    }
    return await ensureWriteSceneCacheGuard(userId, scene, {
      initialLocalSceneGen: input.initialLocalSceneGen,
      initialLocalUserGen: input.initialLocalUserGen,
      initialSceneEpoch: expectedSceneEpoch,
      initialUserEpoch: expectedUserEpoch,
    });
  } catch {
    return null;
  }
}

function isSceneCacheGuardStale(
  userId: string,
  scene: VisualBackgroundScene,
  expected: SceneCacheGuard,
): boolean {
  if (
    currentUserCacheGeneration(userId) !== expected.localUserGeneration
    || currentSceneCacheGeneration(userId, scene) !== expected.localSceneGeneration
  ) {
    return true;
  }
  if (expected.requireVerifiableEpochs) {
    const rawUserEpoch = readRawSharedUserCacheEpoch(userId);
    const rawSceneEpoch = readRawSharedSceneCacheEpoch(userId, scene);
    if (
      !isVerifiableSharedEpochToken(expected.sharedUserEpoch)
      || !isVerifiableSharedEpochToken(expected.sharedSceneEpoch)
      || rawUserEpoch !== expected.sharedUserEpoch
      || rawSceneEpoch !== expected.sharedSceneEpoch
    ) {
      return true;
    }
    recordSeenUserEpoch(userId, rawUserEpoch);
    recordSeenSceneEpoch(userId, scene, rawSceneEpoch);
    return false;
  }
  return (
    readSharedUserCacheEpoch(userId) !== expected.sharedUserEpoch
    || readSharedSceneCacheEpoch(userId, scene) !== expected.sharedSceneEpoch
  );
}

function trackWriteAbortController(
  userId: string,
  scene: VisualBackgroundScene,
  controller: AbortController,
  guard: SceneCacheGuard,
) {
  const key = sceneCacheKey(userId, scene);
  const parsedUser = parseSharedEpochToken(guard.sharedUserEpoch);
  const parsedScene = parseSharedEpochToken(guard.sharedSceneEpoch);
  const entry: ActiveWriteControllerEntry = {
    controller,
    sceneChainId: parsedScene.chainId,
    sceneEpoch: parsedScene.sequence,
    sceneToken: guard.sharedSceneEpoch,
    userChainId: parsedUser.chainId,
    userEpoch: parsedUser.sequence,
    userToken: guard.sharedUserEpoch,
  };
  let entries = activeWriteAbortControllers.get(key);
  if (!entries) {
    entries = new Set();
    activeWriteAbortControllers.set(key, entries);
  }
  entries.add(entry);
  return () => {
    const current = activeWriteAbortControllers.get(key);
    if (!current) return;
    current.delete(entry);
    if (current.size === 0) {
      activeWriteAbortControllers.delete(key);
    }
  };
}

function manifestStorageSuffix(userId: string, scene: VisualBackgroundScene) {
  return `${encodeURIComponent(userId)}.${scene}`;
}

function manifestStorageKey(userId: string, scene: VisualBackgroundScene) {
  return resolveClientStorageKey("visualBackgroundImageCache", manifestStorageSuffix(userId, scene));
}

function cacheUserUrlPrefix(userId: string) {
  return `${cacheRoutePrefix}/${encodeURIComponent(userId)}/`;
}

function createCacheEntryVersionToken(guard: SceneCacheGuard): string {
  cacheWriteVersionSequence += 1;
  const parsedUser = parseSharedEpochToken(guard.sharedUserEpoch);
  const parsedScene = parseSharedEpochToken(guard.sharedSceneEpoch);
  const userChain = parsedUser.chainId ?? "0";
  const sceneChain = parsedScene.chainId ?? "0";
  const randomPart = randomBase36Segment(5);
  return `u${parsedUser.sequence}-s${parsedScene.sequence}-uc${userChain}-sc${sceneChain}-${cacheWriteVersionSequence}-${randomPart}`;
}

function cacheUrl(
  userId: string,
  scene: VisualBackgroundScene,
  imageId: string,
  versionToken?: string,
) {
  const url = new URL(
    `${cacheSceneUrlPrefix(userId, scene)}${encodeURIComponent(imageId)}`,
    cacheOrigin(),
  );
  if (versionToken) {
    url.searchParams.set("v", versionToken);
  }
  return url.href;
}

function isValidManifestCacheUrl(
  rawCacheUrl: string,
  userId: string,
  scene: VisualBackgroundScene,
  imageId: string,
): boolean {
  try {
    const expectedBase = new URL(cacheUrl(userId, scene, imageId));
    const parsed = new URL(rawCacheUrl);
    if (
      parsed.origin !== expectedBase.origin
      || parsed.pathname !== expectedBase.pathname
      || parsed.hash.length > 0
    ) {
      return false;
    }
    const params = Array.from(parsed.searchParams.entries());
    if (params.length === 0) return true;
    return params.length === 1 && params[0][0] === "v" && params[0][1].length > 0;
  } catch {
    return false;
  }
}

function cacheSceneUrlPrefix(userId: string, scene: VisualBackgroundScene) {
  return `${cacheUserUrlPrefix(userId)}${encodeURIComponent(scene)}/`;
}

function parseCacheEntryEpochs(rawUrl: string): ParsedCacheEntryEpochs {
  try {
    const parsed = new URL(rawUrl, cacheOrigin());
    const versionToken = parsed.searchParams.get("v");
    if (!versionToken) {
      return { sceneChainId: null, sceneEpoch: null, userChainId: null, userEpoch: null };
    }
    const dualWithChainMatch = /^u(\d+)-s(\d+)-uc([a-z0-9]+)-sc([a-z0-9]+)(?:-|$)/i.exec(versionToken);
    if (dualWithChainMatch) {
      const userEpoch = Number.parseInt(dualWithChainMatch[1], 10);
      const sceneEpoch = Number.parseInt(dualWithChainMatch[2], 10);
      if (
        Number.isSafeInteger(userEpoch)
        && userEpoch >= 0
        && Number.isSafeInteger(sceneEpoch)
        && sceneEpoch >= 0
      ) {
        return {
          sceneChainId: dualWithChainMatch[4].toLowerCase(),
          sceneEpoch,
          userChainId: dualWithChainMatch[3].toLowerCase(),
          userEpoch,
        };
      }
      return { sceneChainId: null, sceneEpoch: null, userChainId: null, userEpoch: null };
    }
    const dualMatch = /^u(\d+)-s(\d+)(?:-|$)/.exec(versionToken);
    if (dualMatch) {
      const userEpoch = Number.parseInt(dualMatch[1], 10);
      const sceneEpoch = Number.parseInt(dualMatch[2], 10);
      if (
        Number.isSafeInteger(userEpoch)
        && userEpoch >= 0
        && Number.isSafeInteger(sceneEpoch)
        && sceneEpoch >= 0
      ) {
        return { sceneChainId: null, sceneEpoch, userChainId: null, userEpoch };
      }
      return { sceneChainId: null, sceneEpoch: null, userChainId: null, userEpoch: null };
    }
    const legacyEpochMatch = /^(\d+)(?:-|$)/.exec(versionToken);
    if (legacyEpochMatch) {
      const userEpoch = Number.parseInt(legacyEpochMatch[1], 10);
      if (Number.isSafeInteger(userEpoch) && userEpoch >= 0) {
        return { sceneChainId: null, sceneEpoch: null, userChainId: null, userEpoch };
      }
    }
    return { sceneChainId: null, sceneEpoch: null, userChainId: null, userEpoch: null };
  } catch {
    return { sceneChainId: null, sceneEpoch: null, userChainId: null, userEpoch: null };
  }
}

type CleanupOwnershipState =
  | { kind: "owned" }
  | { currentChainId: string; kind: "superseded_by_newer_chain" }
  | { kind: "unknown_or_unpersisted"; shouldRestoreEpoch: boolean };

function resolveCleanupOwnershipState(
  rawEpoch: string | null,
  cutoff: {
    cutoffChainId: string;
    cutoffEpoch: number;
    persisted: boolean;
  },
): CleanupOwnershipState {
  const current = rawEpoch !== null ? parseSharedEpochToken(rawEpoch) : { chainId: null, sequence: 0 };
  const hasVerifiableChain = isVerifiableSharedEpochToken(rawEpoch) && current.chainId !== null;

  // State 2: A verifiable newer chain took over (different valid chainId).
  // Protect the newer chain's epoch token and entries (committed and in-flight),
  // while still allowing Phase 2 to reclaim pre-cutoff entries from dead chains.
  if (hasVerifiableChain && current.chainId !== null && current.chainId !== cutoff.cutoffChainId) {
    return {
      currentChainId: current.chainId,
      kind: "superseded_by_newer_chain",
    };
  }

  // State 1: Current chain still matches our persisted cutoff (or advanced monotonically on the same chain).
  if (
    cutoff.persisted
    && hasVerifiableChain
    && current.chainId === cutoff.cutoffChainId
    && current.sequence >= cutoff.cutoffEpoch
  ) {
    return { kind: "owned" };
  }

  // State 3: Missing/corrupted epoch key, unpersisted epoch write (e.g. QuotaExceededError),
  // or same-chain sequence below our cutoff. Never misclassify as a verifiable newer chain.
  const shouldRestoreEpoch =
    !hasVerifiableChain
    || (current.chainId === cutoff.cutoffChainId && current.sequence < cutoff.cutoffEpoch);
  return {
    kind: "unknown_or_unpersisted",
    shouldRestoreEpoch,
  };
}

function collectLiveManifestUrlsForScene(
  userId: string,
  scene: VisualBackgroundScene,
): Set<string> {
  const urls = new Set<string>();
  const manifest = readManifestSnapshot(userId, scene).manifest;
  if (manifest) {
    urls.add(manifest.cacheUrl);
  }
  return urls;
}

function collectLiveManifestUrlsForUser(userId: string): Set<string> {
  const urls = new Set<string>();
  for (const scene of visualBackgroundScenes) {
    const manifest = readManifestSnapshot(userId, scene).manifest;
    if (manifest) {
      urls.add(manifest.cacheUrl);
    }
  }
  return urls;
}

async function deleteCacheRequests(cache: Cache, targets: readonly Request[]): Promise<boolean> {
  if (targets.length === 0) return true;
  let allDeleted = true;
  await Promise.all(targets.map(async (request) => {
    try {
      const deleted = await cache.delete(request);
      if (deleted === false) {
        const stillPresent = await cache.match(request.url).catch(() => undefined);
        if (stillPresent) {
          allDeleted = false;
        }
      }
    } catch {
      allDeleted = false;
    }
  }));
  return allDeleted;
}

async function removeSceneCacheEntriesBeforeCutoffLocked(
  cache: Cache,
  userId: string,
  scene: VisualBackgroundScene,
  cutoff: {
    capturedUserChainId: string | null;
    capturedUserEpoch: number;
    cutoffSceneChainId: string;
    cutoffSceneEpoch: number;
    hasVerifiableUserEpoch: boolean;
    persisted: boolean;
    recoveredSceneFromMissingKey: boolean;
    token: string;
  },
): Promise<boolean> {
  const prefix = new URL(cacheSceneUrlPrefix(userId, scene), cacheOrigin()).href;
  const requests = await cache.keys();
  const state = resolveCleanupOwnershipState(
    readRawSharedSceneCacheEpoch(userId, scene),
    {
      cutoffChainId: cutoff.cutoffSceneChainId,
      cutoffEpoch: cutoff.cutoffSceneEpoch,
      persisted: cutoff.persisted,
    },
  );

  if (state.kind === "unknown_or_unpersisted") {
    const liveManifestUrls = collectLiveManifestUrlsForScene(userId, scene);
    if (state.shouldRestoreEpoch) {
      writeStorage("visualBackgroundCacheInvalidationEpoch", cutoff.token, {
        suffix: sharedSceneEpochStorageSuffix(userId, scene),
      });
    }
    const targets = requests.filter((request) => (
      request.url.startsWith(prefix) && !liveManifestUrls.has(request.url)
    ));
    return deleteCacheRequests(cache, targets);
  }

  const liveManifestUrls = collectLiveManifestUrlsForScene(userId, scene);
  if (state.kind === "superseded_by_newer_chain") {
    const targets = requests.filter((request) => {
      if (!request.url.startsWith(prefix) || liveManifestUrls.has(request.url)) {
        return false;
      }
      const { sceneChainId } = parseCacheEntryEpochs(request.url);
      return sceneChainId !== state.currentChainId;
    });
    return deleteCacheRequests(cache, targets);
  }

  const rawCurrentUserEpoch = readRawSharedUserCacheEpoch(userId);
  const currentUserHasVerifiableChain = isVerifiableSharedEpochToken(rawCurrentUserEpoch);
  const currentUser = rawCurrentUserEpoch !== null
    ? parseSharedEpochToken(rawCurrentUserEpoch)
    : { chainId: null, sequence: 0 };
  const userChainSuperseded =
    currentUserHasVerifiableChain
    && currentUser.chainId !== null
    && currentUser.chainId !== cutoff.capturedUserChainId;
  const targets = requests.filter((request) => {
    if (!request.url.startsWith(prefix) || liveManifestUrls.has(request.url)) return false;
    const { sceneChainId, sceneEpoch, userChainId, userEpoch } = parseCacheEntryEpochs(request.url);
    const matchesUserCutoff =
      userEpoch === null
      || (
        userChainSuperseded
          ? userChainId !== currentUser.chainId
          : (
            !cutoff.hasVerifiableUserEpoch
            || userChainId !== cutoff.capturedUserChainId
            || userEpoch <= cutoff.capturedUserEpoch
          )
      );
    const matchesSceneCutoff =
      sceneEpoch === null
      || sceneChainId !== cutoff.cutoffSceneChainId
      || sceneEpoch < cutoff.cutoffSceneEpoch;
    return matchesUserCutoff && matchesSceneCutoff;
  });
  return deleteCacheRequests(cache, targets);
}

async function removeUserCacheEntriesLocked(
  cache: Cache,
  userId: string,
  cutoff: {
    cutoffChainId: string;
    cutoffEpoch: number;
    persisted: boolean;
    recoveredFromMissingKey: boolean;
    token: string;
  },
): Promise<boolean> {
  const prefix = new URL(cacheUserUrlPrefix(userId), cacheOrigin()).href;
  const requests = await cache.keys();
  const state = resolveCleanupOwnershipState(
    readRawSharedUserCacheEpoch(userId),
    cutoff,
  );

  if (state.kind === "unknown_or_unpersisted") {
    const liveManifestUrls = collectLiveManifestUrlsForUser(userId);
    if (state.shouldRestoreEpoch) {
      writeStorage("visualBackgroundCacheInvalidationEpoch", cutoff.token, {
        suffix: sharedUserEpochStorageSuffix(userId),
      });
    }
    const targets = requests.filter((request) => (
      request.url.startsWith(prefix) && !liveManifestUrls.has(request.url)
    ));
    return deleteCacheRequests(cache, targets);
  }

  const liveManifestUrls = collectLiveManifestUrlsForUser(userId);
  if (state.kind === "superseded_by_newer_chain") {
    const targets = requests.filter((request) => {
      if (!request.url.startsWith(prefix) || liveManifestUrls.has(request.url)) {
        return false;
      }
      const { userChainId } = parseCacheEntryEpochs(request.url);
      return userChainId !== state.currentChainId;
    });
    return deleteCacheRequests(cache, targets);
  }

  const targets = requests.filter((request) => {
    if (!request.url.startsWith(prefix) || liveManifestUrls.has(request.url)) return false;
    const { userChainId, userEpoch } = parseCacheEntryEpochs(request.url);
    return (
      userEpoch === null
      || userChainId !== cutoff.cutoffChainId
      || userEpoch < cutoff.cutoffEpoch
    );
  });
  return deleteCacheRequests(cache, targets);
}

function recordValue(input: unknown): Record<string, unknown> {
  return typeof input === "object" && input !== null ? input as Record<string, unknown> : {};
}

function normalizedCachedImage(input: unknown, fallbackScene: VisualBackgroundScene): VisualBackgroundImage | null {
  const image = recordValue(input);
  if (typeof image.id !== "string" || typeof image.url !== "string" || typeof image.fileName !== "string") return null;
  const scene = isVisualBackgroundScene(image.scene) ? image.scene : fallbackScene;
  return {
    id: image.id,
    scene,
    fileName: image.fileName,
    url: image.url,
    fileKey: typeof image.fileKey === "string" ? image.fileKey : image.id,
    mimeType: typeof image.mimeType === "string" ? image.mimeType : "image/*",
    fileSize: typeof image.fileSize === "number" && Number.isFinite(image.fileSize) ? image.fileSize : 0,
    isDefault: image.isDefault === true,
    ...(typeof image.createdAt === "string" ? { createdAt: image.createdAt } : {}),
  };
}

function parseManifestRaw(
  userId: string,
  scene: VisualBackgroundScene,
  raw: string,
): CachedVisualBackgroundManifest | null {
  try {
    const parsed = recordValue(JSON.parse(raw));
    const image = normalizedCachedImage(parsed.image, scene);
    if (
      parsed.version !== 1
      || parsed.userId !== userId
      || parsed.scene !== scene
      || typeof parsed.cacheUrl !== "string"
      || typeof parsed.sourceUrl !== "string"
      || typeof parsed.cachedAt !== "string"
      || !image
      || !isValidManifestCacheUrl(parsed.cacheUrl, userId, scene, image.id)
      || parsed.sourceUrl !== image.url
    ) {
      return null;
    }
    return {
      version: 1,
      userId,
      scene,
      image,
      cacheUrl: parsed.cacheUrl,
      sourceUrl: parsed.sourceUrl,
      cachedAt: parsed.cachedAt,
      crop: normalizeVisualBackgroundCrop(recordValue(parsed.crop)),
      material: normalizeVisualMaterialPreferences(recordValue(parsed.material)),
    };
  } catch {
    return null;
  }
}

function readManifestSnapshot(
  userId: string,
  scene: VisualBackgroundScene,
): { manifest: CachedVisualBackgroundManifest | null; raw: string | null } {
  if (!isClientStorageAvailable("local")) {
    return { manifest: null, raw: null };
  }
  const suffix = manifestStorageSuffix(userId, scene);
  const raw = readStorage("visualBackgroundImageCache", { suffix });
  if (raw === null) {
    return { manifest: null, raw: null };
  }
  return {
    manifest: parseManifestRaw(userId, scene, raw),
    raw,
  };
}

// Strictly read-only manifest lookup; corrupted manifest cleanup always runs inside the user lock.
function readManifest(userId: string, scene: VisualBackgroundScene): CachedVisualBackgroundManifest | null {
  if (!canUsePersistentBackgroundCache()) return null;
  return readManifestSnapshot(userId, scene).manifest;
}

async function cleanupCorruptedManifest(
  userId: string,
  scene: VisualBackgroundScene,
  corruptedRaw: string,
): Promise<void> {
  try {
    await withVisualBackgroundUserLock(userId, async () => {
      const suffix = manifestStorageSuffix(userId, scene);
      const currentRaw = readStorage("visualBackgroundImageCache", { suffix });
      if (
        currentRaw !== null
        && currentRaw === corruptedRaw
        && parseManifestRaw(userId, scene, currentRaw) === null
      ) {
        removeStorage("visualBackgroundImageCache", { suffix });
      }
    });
  } catch {
    // Ignore lock/storage cleanup failures on read path.
  }
}

// Must ONLY be called while holding `withVisualBackgroundUserLock(userId)`.
function removeManifestIfOwnedLocked(
  userId: string,
  scene: VisualBackgroundScene,
  expectedCacheUrl: string,
): boolean {
  const current = readManifestSnapshot(userId, scene).manifest;
  if (current && current.cacheUrl === expectedCacheUrl) {
    return removeStorage("visualBackgroundImageCache", { suffix: manifestStorageSuffix(userId, scene) });
  }
  return false;
}

function enqueueCacheMutation(
  userId: string,
  scene: VisualBackgroundScene,
  mutate: () => Promise<boolean>,
) {
  const key = manifestStorageKey(userId, scene);
  const previousMutation = pendingCacheMutations.get(key) ?? Promise.resolve(false);
  const nextMutation = previousMutation
    .catch(() => false)
    .then(mutate);
  pendingCacheMutations.set(key, nextMutation);
  void nextMutation.finally(() => {
    if (pendingCacheMutations.get(key) === nextMutation) pendingCacheMutations.delete(key);
  });
  return nextMutation;
}

export async function readCachedVisualBackgroundSelection(input: {
  scene: VisualBackgroundScene;
  userId: string;
}): Promise<CachedVisualBackgroundSelection | null> {
  ensureCrossWindowInvalidationListeners();
  const normalizedUserId = input.userId.trim();
  const initialLocalUserGen = currentUserCacheGeneration(input.userId);
  const initialLocalSceneGen = currentSceneCacheGeneration(input.userId, input.scene);
  const pendingUserPhase1 = normalizedUserId ? pendingUserClearPhase1.get(normalizedUserId) : undefined;
  const pendingScenePhase1 = normalizedUserId
    ? pendingSceneClearPhase1.get(sceneCacheKey(normalizedUserId, input.scene))
    : undefined;
  if (pendingUserPhase1 || pendingScenePhase1) {
    await Promise.all([
      pendingUserPhase1?.catch(() => undefined),
      pendingScenePhase1?.catch(() => undefined),
    ]);
    if (
      currentUserCacheGeneration(input.userId) !== initialLocalUserGen
      || currentSceneCacheGeneration(input.userId, input.scene) !== initialLocalSceneGen
    ) {
      return null;
    }
  }
  const expectedGuard = captureReadSceneCacheGuard(input.userId, input.scene);
  const isStale = () => isSceneCacheGuardStale(input.userId, input.scene, expectedGuard);
  if (!canUsePersistentBackgroundCache() || isStale()) return null;

  const manifestSnapshot = readManifestSnapshot(input.userId, input.scene);
  if (!manifestSnapshot.manifest) {
    if (manifestSnapshot.raw !== null && !isStale()) {
      await cleanupCorruptedManifest(input.userId, input.scene, manifestSnapshot.raw);
    }
    return null;
  }
  const manifest = manifestSnapshot.manifest;
  if (isStale()) return null;

  try {
    const cache = await window.caches.open(cacheName);
    if (isStale()) return null;
    const response = await cache.match(manifest.cacheUrl);
    if (isStale()) return null;
    if (!response?.ok) {
      if (!isStale()) {
        await withVisualBackgroundUserLock(input.userId, async () => {
          if (isStale()) return;
          removeManifestIfOwnedLocked(input.userId, input.scene, manifest.cacheUrl);
        });
      }
      return null;
    }
    const blob = await response.blob();
    if (isStale()) return null;
    if (blob.size === 0) {
      if (!isStale()) {
        await withVisualBackgroundUserLock(input.userId, async () => {
          if (isStale()) return;
          removeManifestIfOwnedLocked(input.userId, input.scene, manifest.cacheUrl);
          const current = readManifestSnapshot(input.userId, input.scene).manifest;
          if (current?.cacheUrl !== manifest.cacheUrl) {
            await cache.delete(manifest.cacheUrl).catch(() => undefined);
          }
        });
      }
      return null;
    }
    return {
      image: manifest.image,
      crop: manifest.crop,
      material: manifest.material,
      sourceUrl: manifest.sourceUrl,
      cachedAt: manifest.cachedAt,
      url: window.URL.createObjectURL(blob),
    };
  } catch {
    return null;
  }
}

async function persistVisualBackgroundSelection(
  input: {
    scene: VisualBackgroundScene;
    selection: VisualBackgroundSelection;
    userId: string;
  },
  expectedGuard: SceneCacheGuard,
) {
  const isStale = () => isSceneCacheGuardStale(input.userId, input.scene, expectedGuard);
  if (isStale() || !canUsePersistentBackgroundCache()) return false;
  let cache: Cache | null = null;
  let ownedCacheUrl: string | null = null;
  let committedOwnedUrl = false;
  const cleanupOwnedEntry = async () => {
    if (!ownedCacheUrl || committedOwnedUrl || !cache) return;
    const urlToDelete = ownedCacheUrl;
    ownedCacheUrl = null;
    await cache.delete(urlToDelete).catch(() => undefined);
  };

  try {
    const initialManifest = readManifest(input.userId, input.scene);
    cache = await window.caches.open(cacheName);
    if (isStale()) return false;
    const reusableUrl =
      initialManifest
      && initialManifest.image.id === input.selection.image.id
      && initialManifest.sourceUrl === input.selection.image.url
        ? initialManifest.cacheUrl
        : null;
    let shouldCommitReuse = false;

    if (reusableUrl) {
      const cachedResponse = await cache.match(reusableUrl);
      if (isStale()) return false;
      let reuseBlobValid = false;
      if (cachedResponse?.ok) {
        try {
          reuseBlobValid = (await cachedResponse.clone().blob()).size > 0;
        } catch {
          reuseBlobValid = false;
        }
      }
      if (isStale()) return false;
      const latestAfterMatch = readManifest(input.userId, input.scene);
      if (!latestAfterMatch || latestAfterMatch.cacheUrl !== reusableUrl) {
        return false;
      }
      if (reuseBlobValid) {
        shouldCommitReuse = true;
      }
    }
    if (isStale()) return false;

    if (shouldCommitReuse && reusableUrl) {
      const activeCache = cache;
      return await withVisualBackgroundUserLock(input.userId, async () => {
        if (isStale()) return false;
        const latestBeforeCommit = readManifest(input.userId, input.scene);
        if (
          !latestBeforeCommit
          || latestBeforeCommit.cacheUrl !== reusableUrl
          || latestBeforeCommit.image.id !== input.selection.image.id
          || latestBeforeCommit.sourceUrl !== input.selection.image.url
        ) {
          return false;
        }
        const confirmedResponse = await activeCache.match(reusableUrl);
        if (isStale() || !confirmedResponse?.ok) {
          return false;
        }
        const confirmedManifest = readManifest(input.userId, input.scene);
        if (
          !confirmedManifest
          || confirmedManifest.cacheUrl !== reusableUrl
          || confirmedManifest.image.id !== input.selection.image.id
          || confirmedManifest.sourceUrl !== input.selection.image.url
        ) {
          return false;
        }
        const manifest: CachedVisualBackgroundManifest = {
          version: 1,
          userId: input.userId,
          scene: input.scene,
          image: input.selection.image,
          crop: normalizeVisualBackgroundCrop(input.selection.crop),
          material: normalizeVisualMaterialPreferences(input.selection.material),
          sourceUrl: input.selection.image.url,
          cacheUrl: reusableUrl,
          cachedAt: new Date().toISOString(),
        };
        const suffix = manifestStorageSuffix(input.userId, input.scene);
        if (isStale() || !writeJsonStorage("visualBackgroundImageCache", manifest, { suffix })) {
          return false;
        }
        if (isStale()) {
          removeManifestIfOwnedLocked(input.userId, input.scene, reusableUrl);
          return false;
        }
        return true;
      });
    }

    const writeUrl = cacheUrl(
      input.userId,
      input.scene,
      input.selection.image.id,
      createCacheEntryVersionToken(expectedGuard),
    );
    const controller = new AbortController();
    const untrackController = trackWriteAbortController(input.userId, input.scene, controller, expectedGuard);
    let blob: Blob;
    try {
      const response = await window.fetch(input.selection.image.url, {
        cache: "force-cache",
        credentials: "include",
        signal: controller.signal,
      });
      if (isStale() || !response.ok) return false;
      blob = await response.blob();
    } finally {
      untrackController();
    }
    if (isStale() || blob.size === 0) return false;
    ownedCacheUrl = writeUrl;
    const responseHeaders = {
      "Content-Type": blob.type || input.selection.image.mimeType || "application/octet-stream",
    };
    await cache.put(writeUrl, new Response(blob, {
      headers: responseHeaders,
      status: 200,
    }));
    if (isStale()) {
      await cleanupOwnedEntry();
      return false;
    }

    const activeCache = cache;
    return await withVisualBackgroundUserLock(input.userId, async () => {
      if (isStale()) {
        await cleanupOwnedEntry();
        return false;
      }
      // Verify the uncommitted cache entry was not removed (e.g. by a State-3 unknown-epoch cleanup
      // or cache eviction) before entering the commit lock; restore from RAM blob if needed.
      const existingEntry = await activeCache.match(writeUrl);
      if (isStale()) {
        await cleanupOwnedEntry();
        return false;
      }
      if (!existingEntry?.ok) {
        await activeCache.put(writeUrl, new Response(blob, {
          headers: responseHeaders,
          status: 200,
        }));
        if (isStale()) {
          await cleanupOwnedEntry();
          return false;
        }
      }
      // Atomic cross-window manifest commit & replaced-entry reclaim inside the exclusive user lock.
      const latestBeforeCommit = readManifest(input.userId, input.scene);
      const manifest: CachedVisualBackgroundManifest = {
        version: 1,
        userId: input.userId,
        scene: input.scene,
        image: input.selection.image,
        crop: normalizeVisualBackgroundCrop(input.selection.crop),
        material: normalizeVisualMaterialPreferences(input.selection.material),
        sourceUrl: input.selection.image.url,
        cacheUrl: writeUrl,
        cachedAt: new Date().toISOString(),
      };
      const suffix = manifestStorageSuffix(input.userId, input.scene);
      if (isStale() || !writeJsonStorage("visualBackgroundImageCache", manifest, { suffix })) {
        await cleanupOwnedEntry();
        return false;
      }
      committedOwnedUrl = true;
      if (isStale()) {
        removeManifestIfOwnedLocked(input.userId, input.scene, writeUrl);
        committedOwnedUrl = false;
        await cleanupOwnedEntry();
        return false;
      }

      const replacedCacheUrl = latestBeforeCommit?.cacheUrl ?? null;
      if (replacedCacheUrl && replacedCacheUrl !== writeUrl) {
        const currentManifest = readManifest(input.userId, input.scene);
        if (currentManifest?.cacheUrl !== replacedCacheUrl) {
          await activeCache.delete(replacedCacheUrl).catch(() => undefined);
        }
      }
      return true;
    });
  } catch {
    await cleanupOwnedEntry();
    return false;
  }
}

export function cacheVisualBackgroundSelection(input: {
  scene: VisualBackgroundScene;
  selection: VisualBackgroundSelection;
  userId: string;
}) {
  ensureCrossWindowInvalidationListeners();
  const normalizedUserId = input.userId.trim();
  const initialLocalUserGen = currentUserCacheGeneration(input.userId);
  const initialLocalSceneGen = currentSceneCacheGeneration(input.userId, input.scene);
  const pendingUserPhase1 = normalizedUserId ? pendingUserClearPhase1.get(normalizedUserId) : undefined;
  const pendingScenePhase1 = normalizedUserId
    ? pendingSceneClearPhase1.get(sceneCacheKey(normalizedUserId, input.scene))
    : undefined;
  const {
    immediateGuard,
    initialSceneEpoch,
    initialUserEpoch,
  } = captureInitialWriteEpochSnapshot(input.userId, input.scene, {
    includeScene: !pendingScenePhase1,
    includeUser: !pendingUserPhase1,
    localSceneGeneration: initialLocalSceneGen,
    localUserGeneration: initialLocalUserGen,
  });
  // Establish (or share) epoch eligibility immediately — waiting only for any in-flight local
  // clear Phase 1 and the fast localStorage-only user lock — before chaining behind slow network
  // downloads in `pendingCacheMutations`.
  let guardPromise: Promise<SceneCacheGuard | null>;
  if (immediateGuard) {
    guardPromise = Promise.resolve(immediateGuard);
  } else {
    const guardInitKey = sceneCacheKey(input.userId, input.scene);
    const existingInit = pendingWriteGuardInits.get(guardInitKey);
    if (
      existingInit
      && existingInit.initialLocalUserGen === initialLocalUserGen
      && existingInit.initialLocalSceneGen === initialLocalSceneGen
      && existingInit.initialUserEpoch === initialUserEpoch
      && existingInit.initialSceneEpoch === initialSceneEpoch
      && existingInit.pendingUserPhase1 === pendingUserPhase1
      && existingInit.pendingScenePhase1 === pendingScenePhase1
    ) {
      guardPromise = existingInit.promise;
    } else {
      let settled = false;
      const entry: PendingWriteGuardInitEntry = {
        initialLocalSceneGen,
        initialLocalUserGen,
        initialSceneEpoch,
        initialUserEpoch,
        pendingScenePhase1,
        pendingUserPhase1,
        promise: Promise.resolve(null),
      };
      entry.promise = (async () => {
        try {
          return await resolveWriteSceneCacheGuard(input.userId, input.scene, {
            initialLocalSceneGen,
            initialLocalUserGen,
            initialSceneEpoch,
            initialUserEpoch,
            pendingScenePhase1,
            pendingUserPhase1,
          });
        } finally {
          settled = true;
          if (pendingWriteGuardInits.get(guardInitKey) === entry) {
            pendingWriteGuardInits.delete(guardInitKey);
          }
        }
      })();
      if (!settled) {
        pendingWriteGuardInits.set(guardInitKey, entry);
      }
      guardPromise = entry.promise;
    }
  }
  return enqueueCacheMutation(
    input.userId,
    input.scene,
    async () => {
      if (!canUsePersistentBackgroundCache()) return false;
      const expectedGuard = await guardPromise;
      if (!expectedGuard || isSceneCacheGuardStale(input.userId, input.scene, expectedGuard)) {
        return false;
      }
      return persistVisualBackgroundSelection(input, expectedGuard);
    },
  );
}

export function clearCachedVisualBackgroundSelection(input: {
  scene: VisualBackgroundScene;
  userId: string;
}): Promise<boolean> {
  const targetUserId = input.userId.trim();
  if (!targetUserId) return Promise.resolve(false);

  ensureCrossWindowInvalidationListeners();
  // Sync fast-path: bump local generation and abort local in-flight controllers immediately.
  invalidateLocalSceneCache(targetUserId, input.scene);

  const key = sceneCacheKey(targetUserId, input.scene);
  const previousPhase1 = pendingSceneClearPhase1.get(key) ?? Promise.resolve();
  // Lock Phase 1 (fast localStorage-only critical section): read manifest epochs first,
  // delete this scene's manifest to free quota immediately, advance/persist the new scene epoch
  // (removing any stale epoch token on persistent quota failure), and broadcast invalidation.
  const phase1 = previousPhase1
    .catch(() => undefined)
    .then(() => withVisualBackgroundUserLock(targetUserId, async () => {
      const rawStoredUserEpoch = readRawSharedUserCacheEpoch(targetUserId);
      const hasVerifiableUserEpoch = isVerifiableSharedEpochToken(rawStoredUserEpoch);
      const parsedStoredUserEpoch = rawStoredUserEpoch !== null
        ? parseSharedEpochToken(rawStoredUserEpoch)
        : { chainId: null, sequence: 0 };
      const storedUserEpoch = parsedStoredUserEpoch.sequence;
      const capturedUserChainId = hasVerifiableUserEpoch ? parsedStoredUserEpoch.chainId : null;
      const manifestEpochs = readManifestEntryEpochs(targetUserId, input.scene);
      const sameChainManifestUserEpoch =
        hasVerifiableUserEpoch && manifestEpochs.userChainId === capturedUserChainId
          ? (manifestEpochs.userEpoch ?? 0)
          : 0;
      const manifestSceneEpoch = manifestEpochs.sceneEpoch ?? 0;
      const capturedUserEpoch = hasVerifiableUserEpoch
        ? Math.max(storedUserEpoch, sameChainManifestUserEpoch)
        : 0;
      removeStorage("visualBackgroundImageCache", {
        suffix: manifestStorageSuffix(targetUserId, input.scene),
      });
      const {
        chainId: cutoffSceneChainId,
        cutoffEpoch: cutoffSceneEpoch,
        persisted,
        recoveredFromMissingKey: recoveredSceneFromMissingKey,
        token: nextSceneEpoch,
      } = advanceSharedSceneCacheEpochLocked(targetUserId, input.scene, manifestSceneEpoch);
      broadcastSceneCacheInvalidation(targetUserId, input.scene, nextSceneEpoch);
      return {
        capturedUserChainId,
        capturedUserEpoch,
        cutoffSceneChainId,
        cutoffSceneEpoch,
        hasVerifiableUserEpoch,
        persisted,
        recoveredSceneFromMissingKey,
        token: nextSceneEpoch,
      };
    }));

  const phase1Settled: Promise<PendingClearPhase1Result> = phase1.then(
    (cutoff) => ({ ok: true as const, persisted: cutoff.persisted, token: cutoff.token }),
    () => ({ ok: false as const, persisted: false, token: null }),
  );
  pendingSceneClearPhase1.set(key, phase1Settled);
  void phase1Settled.finally(() => {
    if (pendingSceneClearPhase1.get(key) === phase1Settled) {
      pendingSceneClearPhase1.delete(key);
    }
  });

  // Outside lock: open Cache Storage (never holding user lock across caches.open()).
  // Lock Phase 2: execute 3-state Cache Storage cleanup inside the user lock.
  return phase1
    .then(async (cutoff) => {
      if (!canAccessBackgroundCacheStorage()) return false;
      const cache = await window.caches.open(cacheName);
      return await withVisualBackgroundUserLock(targetUserId, async () => (
        removeSceneCacheEntriesBeforeCutoffLocked(
          cache,
          targetUserId,
          input.scene,
          cutoff,
        )
      ));
    })
    .catch(() => false);
}

export function clearUserVisualBackgroundCache(userId: string | null | undefined): Promise<boolean> {
  const targetUserId = userId?.trim();
  if (!targetUserId) return Promise.resolve(false);

  ensureCrossWindowInvalidationListeners();
  // Sync fast-path: bump local generation and abort local in-flight controllers immediately.
  invalidateLocalUserCache(targetUserId);

  const previousPhase1 = pendingUserClearPhase1.get(targetUserId) ?? Promise.resolve();
  // Lock Phase 1 (fast localStorage-only critical section): read manifest max epoch first,
  // remove all manifests for this user to free quota immediately, advance/persist the new user
  // epoch (removing any stale epoch token on persistent quota failure), and broadcast invalidation.
  const phase1 = previousPhase1
    .catch(() => undefined)
    .then(() => withVisualBackgroundUserLock(targetUserId, async () => {
      const manifestMaxEpoch = readMaxManifestUserEpoch(targetUserId);
      removeStorageByPrefix("visualBackgroundImageCache", {
        suffixPrefix: `${encodeURIComponent(targetUserId)}.`,
      });
      const {
        chainId: cutoffChainId,
        cutoffEpoch,
        persisted,
        recoveredFromMissingKey,
        token: nextEpoch,
      } = advanceSharedUserCacheEpochLocked(targetUserId, manifestMaxEpoch);
      broadcastUserCacheInvalidation(targetUserId, nextEpoch);
      return {
        cutoffChainId,
        cutoffEpoch,
        persisted,
        recoveredFromMissingKey,
        token: nextEpoch,
      };
    }));

  const phase1Settled: Promise<PendingClearPhase1Result> = phase1.then(
    (cutoff) => ({ ok: true as const, persisted: cutoff.persisted, token: cutoff.token }),
    () => ({ ok: false as const, persisted: false, token: null }),
  );
  pendingUserClearPhase1.set(targetUserId, phase1Settled);
  void phase1Settled.finally(() => {
    if (pendingUserClearPhase1.get(targetUserId) === phase1Settled) {
      pendingUserClearPhase1.delete(targetUserId);
    }
  });

  // Outside lock: open Cache Storage (never holding user lock across caches.open()).
  // Lock Phase 2: execute 3-state Cache Storage cleanup inside the user lock.
  return phase1
    .then(async (cutoff) => {
      if (!canAccessBackgroundCacheStorage()) return true;
      const cache = await window.caches.open(cacheName);
      return await withVisualBackgroundUserLock(targetUserId, async () => (
        removeUserCacheEntriesLocked(cache, targetUserId, cutoff)
      ));
    })
    .catch(() => false);
}

export function releaseCachedVisualBackgroundSelection(selection: CachedVisualBackgroundSelection | null) {
  if (typeof window !== "undefined" && selection?.url.startsWith("blob:")) {
    window.URL.revokeObjectURL(selection.url);
  }
}
