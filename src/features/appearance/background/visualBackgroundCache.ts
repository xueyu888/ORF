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
const pendingUserClears = new Map<string, Promise<boolean>>();
const pendingSceneClears = new Map<string, Promise<boolean>>();
const userCacheGenerations = new Map<string, number>();
const sceneCacheGenerations = new Map<string, number>();
const activeWriteAbortControllers = new Map<string, Set<AbortController>>();
const lastHandledUserEpochByUser = new Map<string, string>();
const lastHandledSceneEpochByKey = new Map<string, string>();
const highestSeenUserEpochByUser = new Map<string, number>();
const highestSeenSceneEpochByKey = new Map<string, number>();
let boundStorageWindow: Window | null = null;
let boundBroadcastChannel: BroadcastChannel | null = null;
let boundBroadcastChannelCtor: typeof BroadcastChannel | null = null;
let cacheWriteVersionSequence = 0;

type SceneCacheGuard = {
  localSceneGeneration: number;
  localUserGeneration: number;
  sharedSceneEpoch: string;
  sharedUserEpoch: string;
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

function createEpochChainId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`.replace(/[^a-z0-9]/gi, "").toLowerCase();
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
  const chainId = /^[a-z0-9]+$/i.test(rawChain) ? rawChain.toLowerCase() : null;
  return { chainId, sequence: parsed };
}

function parseSharedEpochSequence(epochToken: string): number {
  return parseSharedEpochToken(epochToken).sequence;
}

function missingEpochFallbackFloor(): number {
  return Math.min(Number.MAX_SAFE_INTEGER - 1_000_000, Date.now() * 1000 + 1000);
}

function recordSeenUserEpoch(userId: string, epochToken: string) {
  const parsed = parseSharedEpochSequence(epochToken);
  if (parsed > (highestSeenUserEpochByUser.get(userId) ?? 0)) {
    highestSeenUserEpochByUser.set(userId, parsed);
  }
}

function recordSeenSceneEpoch(userId: string, scene: VisualBackgroundScene, epochToken: string) {
  const key = sceneCacheKey(userId, scene);
  const parsed = parseSharedEpochSequence(epochToken);
  if (parsed > (highestSeenSceneEpochByKey.get(key) ?? 0)) {
    highestSeenSceneEpochByKey.set(key, parsed);
  }
}

function readSharedUserCacheEpoch(userId: string): string {
  const token = readStorage("visualBackgroundCacheInvalidationEpoch", {
    suffix: sharedUserEpochStorageSuffix(userId),
  }) ?? "0";
  recordSeenUserEpoch(userId, token);
  return token;
}

function readSharedSceneCacheEpoch(userId: string, scene: VisualBackgroundScene): string {
  const token = readStorage("visualBackgroundCacheInvalidationEpoch", {
    suffix: sharedSceneEpochStorageSuffix(userId, scene),
  }) ?? "0";
  recordSeenSceneEpoch(userId, scene, token);
  return token;
}

function abortControllersForKey(key: string) {
  const controllers = activeWriteAbortControllers.get(key);
  if (!controllers) return;
  for (const controller of controllers) {
    controller.abort();
  }
  controllers.clear();
  activeWriteAbortControllers.delete(key);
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

function advanceSharedUserCacheEpoch(userId: string): {
  chainId: string;
  cutoffEpoch: number;
  recoveredFromMissingKey: boolean;
  token: string;
} {
  const rawStored = readStorage("visualBackgroundCacheInvalidationEpoch", {
    suffix: sharedUserEpochStorageSuffix(userId),
  });
  const parsedStored = rawStored !== null ? parseSharedEpochToken(rawStored) : { chainId: null, sequence: 0 };
  const storedKeyWasMissing = rawStored === null || parsedStored.sequence <= 0;
  const manifestMaxEpoch = readMaxManifestUserEpoch(userId);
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
  const changeNonce = Math.random().toString(36).slice(2, 8);
  const nextToken = `${nextSequence}:${chainId}:${changeNonce}`;
  highestSeenUserEpochByUser.set(userId, nextSequence);
  lastHandledUserEpochByUser.set(userId, nextToken);
  writeStorage("visualBackgroundCacheInvalidationEpoch", nextToken, {
    suffix: sharedUserEpochStorageSuffix(userId),
  });
  return {
    chainId,
    cutoffEpoch: nextSequence,
    recoveredFromMissingKey: storedKeyWasMissing,
    token: nextToken,
  };
}

function advanceSharedSceneCacheEpoch(
  userId: string,
  scene: VisualBackgroundScene,
): {
  chainId: string;
  cutoffEpoch: number;
  recoveredFromMissingKey: boolean;
  token: string;
} {
  const key = sceneCacheKey(userId, scene);
  const rawStored = readStorage("visualBackgroundCacheInvalidationEpoch", {
    suffix: sharedSceneEpochStorageSuffix(userId, scene),
  });
  const parsedStored = rawStored !== null ? parseSharedEpochToken(rawStored) : { chainId: null, sequence: 0 };
  const storedKeyWasMissing = rawStored === null || parsedStored.sequence <= 0;
  const manifestEpochs = readManifestEntryEpochs(userId, scene);
  const manifestSceneEpoch = manifestEpochs.sceneEpoch ?? 0;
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
  const changeNonce = Math.random().toString(36).slice(2, 8);
  const nextToken = `${nextSequence}:${chainId}:${changeNonce}`;
  highestSeenSceneEpochByKey.set(key, nextSequence);
  lastHandledSceneEpochByKey.set(key, nextToken);
  writeStorage("visualBackgroundCacheInvalidationEpoch", nextToken, {
    suffix: sharedSceneEpochStorageSuffix(userId, scene),
  });
  return {
    chainId,
    cutoffEpoch: nextSequence,
    recoveredFromMissingKey: storedKeyWasMissing,
    token: nextToken,
  };
}

function handleCrossWindowUserCacheInvalidation(userId: string, incomingEpoch: string | null) {
  const normalizedUserId = userId.trim();
  if (!normalizedUserId) return;
  if (incomingEpoch !== null && lastHandledUserEpochByUser.get(normalizedUserId) === incomingEpoch) {
    return;
  }
  if (incomingEpoch !== null) {
    lastHandledUserEpochByUser.set(normalizedUserId, incomingEpoch);
    recordSeenUserEpoch(normalizedUserId, incomingEpoch);
  }
  invalidateLocalUserCache(normalizedUserId);
}

function handleCrossWindowSceneCacheInvalidation(
  userId: string,
  scene: VisualBackgroundScene,
  incomingEpoch: string | null,
) {
  const normalizedUserId = userId.trim();
  if (!normalizedUserId) return;
  const key = sceneCacheKey(normalizedUserId, scene);
  if (incomingEpoch !== null && lastHandledSceneEpochByKey.get(key) === incomingEpoch) {
    return;
  }
  if (incomingEpoch !== null) {
    lastHandledSceneEpochByKey.set(key, incomingEpoch);
    recordSeenSceneEpoch(normalizedUserId, scene, incomingEpoch);
  }
  invalidateLocalSceneCache(normalizedUserId, scene);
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

function captureSceneCacheGuard(userId: string, scene: VisualBackgroundScene): SceneCacheGuard {
  ensureCrossWindowInvalidationListeners();
  return {
    localSceneGeneration: currentSceneCacheGeneration(userId, scene),
    localUserGeneration: currentUserCacheGeneration(userId),
    sharedSceneEpoch: readSharedSceneCacheEpoch(userId, scene),
    sharedUserEpoch: readSharedUserCacheEpoch(userId),
  };
}

function isSceneCacheGuardStale(
  userId: string,
  scene: VisualBackgroundScene,
  expected: SceneCacheGuard,
): boolean {
  return (
    currentUserCacheGeneration(userId) !== expected.localUserGeneration
    || currentSceneCacheGeneration(userId, scene) !== expected.localSceneGeneration
    || readSharedUserCacheEpoch(userId) !== expected.sharedUserEpoch
    || readSharedSceneCacheEpoch(userId, scene) !== expected.sharedSceneEpoch
  );
}

function trackWriteAbortController(
  userId: string,
  scene: VisualBackgroundScene,
  controller: AbortController,
) {
  const key = sceneCacheKey(userId, scene);
  let controllers = activeWriteAbortControllers.get(key);
  if (!controllers) {
    controllers = new Set();
    activeWriteAbortControllers.set(key, controllers);
  }
  controllers.add(controller);
  return () => {
    const current = activeWriteAbortControllers.get(key);
    if (!current) return;
    current.delete(controller);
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
  const randomPart = Math.random().toString(36).slice(2, 8);
  return `u${parsedUser.sequence}-s${parsedScene.sequence}-uc${userChain}-sc${sceneChain}-${guard.localUserGeneration}-${guard.localSceneGeneration}-${cacheWriteVersionSequence}-${Date.now().toString(36)}-${randomPart}`;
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

async function removeSceneCacheEntriesBeforeCutoff(
  cache: Cache,
  userId: string,
  scene: VisualBackgroundScene,
  cutoff: {
    capturedUserEpoch: number;
    cutoffSceneChainId: string;
    cutoffSceneEpoch: number;
    recoveredSceneFromMissingKey: boolean;
  },
) {
  const prefix = new URL(cacheSceneUrlPrefix(userId, scene), cacheOrigin()).href;
  const requests = await cache.keys();
  await Promise.all(requests
    .filter((request) => {
      if (!request.url.startsWith(prefix)) return false;
      const { sceneChainId, sceneEpoch, userEpoch } = parseCacheEntryEpochs(request.url);
      const matchesUserCutoff = userEpoch === null || userEpoch <= cutoff.capturedUserEpoch;
      const matchesSceneCutoff = cutoff.recoveredSceneFromMissingKey
        ? sceneEpoch === null
          || sceneChainId !== cutoff.cutoffSceneChainId
          || sceneEpoch < cutoff.cutoffSceneEpoch
        : sceneEpoch === null
          || sceneEpoch < cutoff.cutoffSceneEpoch;
      return matchesUserCutoff && matchesSceneCutoff;
    })
    .map((request) => cache.delete(request)));
}

async function removeUserCacheEntries(
  cache: Cache,
  userId: string,
  cutoff: {
    cutoffChainId: string;
    cutoffEpoch: number;
    recoveredFromMissingKey: boolean;
  },
) {
  const prefix = new URL(cacheUserUrlPrefix(userId), cacheOrigin()).href;
  const requests = await cache.keys();
  await Promise.all(requests
    .filter((request) => {
      if (!request.url.startsWith(prefix)) return false;
      const { userChainId, userEpoch } = parseCacheEntryEpochs(request.url);
      if (userEpoch === null) return true;
      if (cutoff.recoveredFromMissingKey) {
        return userChainId !== cutoff.cutoffChainId || userEpoch < cutoff.cutoffEpoch;
      }
      return userEpoch < cutoff.cutoffEpoch;
    })
    .map((request) => cache.delete(request)));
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

function readManifest(userId: string, scene: VisualBackgroundScene): CachedVisualBackgroundManifest | null {
  if (!canUsePersistentBackgroundCache()) return null;
  const suffix = manifestStorageSuffix(userId, scene);
  try {
    const raw = readStorage("visualBackgroundImageCache", { suffix });
    if (!raw) return null;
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
      removeStorage("visualBackgroundImageCache", { suffix });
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
    removeStorage("visualBackgroundImageCache", { suffix });
    return null;
  }
}

function removeManifestIfOwned(
  userId: string,
  scene: VisualBackgroundScene,
  expectedCacheUrl: string,
) {
  const current = readManifest(userId, scene);
  if (current && current.cacheUrl === expectedCacheUrl) {
    removeStorage("visualBackgroundImageCache", { suffix: manifestStorageSuffix(userId, scene) });
  }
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
  const expectedGuard = captureSceneCacheGuard(input.userId, input.scene);
  const isStale = () => isSceneCacheGuardStale(input.userId, input.scene, expectedGuard);
  const pendingClear = pendingUserClears.get(input.userId);
  if (pendingClear) {
    await pendingClear.catch(() => false);
    if (isStale()) return null;
  }
  const manifest = readManifest(input.userId, input.scene);
  if (!manifest || isStale()) return null;
  try {
    const cache = await window.caches.open(cacheName);
    if (isStale()) return null;
    const response = await cache.match(manifest.cacheUrl);
    if (isStale()) return null;
    if (!response?.ok) {
      if (!isStale()) {
        removeManifestIfOwned(input.userId, input.scene, manifest.cacheUrl);
      }
      return null;
    }
    const blob = await response.blob();
    if (isStale()) return null;
    if (blob.size === 0) {
      if (!isStale()) {
        removeManifestIfOwned(input.userId, input.scene, manifest.cacheUrl);
        await cache.delete(manifest.cacheUrl).catch(() => undefined);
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
  const pendingClear = pendingUserClears.get(input.userId);
  if (pendingClear) {
    await pendingClear.catch(() => false);
    if (isStale()) return false;
  }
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
    let targetUrl: string | null = null;
    let reusingExistingEntry = false;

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
        const confirmedResponse = await cache.match(reusableUrl);
        if (isStale()) return false;
        const latestAfterConfirm = readManifest(input.userId, input.scene);
        if (!latestAfterConfirm || latestAfterConfirm.cacheUrl !== reusableUrl) {
          return false;
        }
        if (confirmedResponse?.ok) {
          targetUrl = reusableUrl;
          reusingExistingEntry = true;
        }
      }
    }
    if (isStale()) return false;

    if (!targetUrl) {
      const writeUrl = cacheUrl(
        input.userId,
        input.scene,
        input.selection.image.id,
        createCacheEntryVersionToken(expectedGuard),
      );
      const controller = new AbortController();
      const untrackController = trackWriteAbortController(input.userId, input.scene, controller);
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
      targetUrl = writeUrl;
      await cache.put(writeUrl, new Response(blob, {
        headers: { "Content-Type": blob.type || input.selection.image.mimeType || "application/octet-stream" },
        status: 200,
      }));
      if (isStale()) {
        await cleanupOwnedEntry();
        return false;
      }
    }
    if (isStale()) {
      await cleanupOwnedEntry();
      return false;
    }

    // Synchronous manifest commit: read latest entry right before overwriting so we reclaim the exact replaced version.
    const latestBeforeCommit = readManifest(input.userId, input.scene);
    if (reusingExistingEntry) {
      if (
        !latestBeforeCommit
        || latestBeforeCommit.cacheUrl !== targetUrl
        || latestBeforeCommit.image.id !== input.selection.image.id
        || latestBeforeCommit.sourceUrl !== input.selection.image.url
      ) {
        return false;
      }
    }
    const manifest: CachedVisualBackgroundManifest = {
      version: 1,
      userId: input.userId,
      scene: input.scene,
      image: input.selection.image,
      crop: normalizeVisualBackgroundCrop(input.selection.crop),
      material: normalizeVisualMaterialPreferences(input.selection.material),
      sourceUrl: input.selection.image.url,
      cacheUrl: targetUrl,
      cachedAt: new Date().toISOString(),
    };
    const suffix = manifestStorageSuffix(input.userId, input.scene);
    if (!writeJsonStorage("visualBackgroundImageCache", manifest, { suffix })) {
      await cleanupOwnedEntry();
      return false;
    }
    if (ownedCacheUrl) {
      committedOwnedUrl = true;
    }
    if (isStale()) {
      removeManifestIfOwned(input.userId, input.scene, targetUrl);
      if (ownedCacheUrl) {
        committedOwnedUrl = false;
        await cleanupOwnedEntry();
      }
      return false;
    }

    const replacedCacheUrl = latestBeforeCommit?.cacheUrl ?? null;
    if (replacedCacheUrl && replacedCacheUrl !== targetUrl && !isStale()) {
      const currentManifest = readManifest(input.userId, input.scene);
      if (currentManifest?.cacheUrl !== replacedCacheUrl && !isStale()) {
        await cache.delete(replacedCacheUrl).catch(() => undefined);
      }
    }
    return true;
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
  const expectedGuard = captureSceneCacheGuard(input.userId, input.scene);
  return enqueueCacheMutation(
    input.userId,
    input.scene,
    () => persistVisualBackgroundSelection(input, expectedGuard),
  );
}

export function clearCachedVisualBackgroundSelection(input: {
  scene: VisualBackgroundScene;
  userId: string;
}): Promise<boolean> {
  const targetUserId = input.userId.trim();
  if (!targetUserId) return Promise.resolve(false);

  ensureCrossWindowInvalidationListeners();
  invalidateLocalSceneCache(targetUserId, input.scene);
  const rawStoredUserEpoch = readStorage("visualBackgroundCacheInvalidationEpoch", {
    suffix: sharedUserEpochStorageSuffix(targetUserId),
  });
  const storedUserEpoch = rawStoredUserEpoch !== null ? parseSharedEpochSequence(rawStoredUserEpoch) : 0;
  const manifestEpochs = readManifestEntryEpochs(targetUserId, input.scene);
  const manifestUserEpoch = manifestEpochs.userEpoch ?? 0;
  const capturedUserEpoch = rawStoredUserEpoch === null || storedUserEpoch <= 0
    ? Math.max(manifestUserEpoch, missingEpochFallbackFloor() - 1)
    : Math.max(storedUserEpoch, manifestUserEpoch);
  const {
    chainId: cutoffSceneChainId,
    cutoffEpoch: cutoffSceneEpoch,
    recoveredFromMissingKey: recoveredSceneFromMissingKey,
    token: nextSceneEpoch,
  } = advanceSharedSceneCacheEpoch(targetUserId, input.scene);
  broadcastSceneCacheInvalidation(targetUserId, input.scene, nextSceneEpoch);
  removeStorage("visualBackgroundImageCache", {
    suffix: manifestStorageSuffix(targetUserId, input.scene),
  });

  const key = sceneCacheKey(targetUserId, input.scene);
  const previousClear = pendingSceneClears.get(key) ?? Promise.resolve(true);
  const nextClear = previousClear
    .catch(() => false)
    .then(async () => {
      if (!canAccessBackgroundCacheStorage()) return false;
      try {
        const cache = await window.caches.open(cacheName);
        await removeSceneCacheEntriesBeforeCutoff(
          cache,
          targetUserId,
          input.scene,
          {
            capturedUserEpoch,
            cutoffSceneChainId,
            cutoffSceneEpoch,
            recoveredSceneFromMissingKey,
          },
        );
        return true;
      } catch {
        return false;
      }
    });

  pendingSceneClears.set(key, nextClear);
  void nextClear.finally(() => {
    if (pendingSceneClears.get(key) === nextClear) {
      pendingSceneClears.delete(key);
    }
  });
  return nextClear;
}

export function clearUserVisualBackgroundCache(userId: string | null | undefined): Promise<boolean> {
  const targetUserId = userId?.trim();
  if (!targetUserId) return Promise.resolve(false);

  ensureCrossWindowInvalidationListeners();
  invalidateLocalUserCache(targetUserId);
  const {
    chainId: cutoffChainId,
    cutoffEpoch,
    recoveredFromMissingKey,
    token: nextEpoch,
  } = advanceSharedUserCacheEpoch(targetUserId);
  broadcastUserCacheInvalidation(targetUserId, nextEpoch);
  removeStorageByPrefix("visualBackgroundImageCache", {
    suffixPrefix: `${encodeURIComponent(targetUserId)}.`,
  });

  const previousClear = pendingUserClears.get(targetUserId) ?? Promise.resolve(true);
  const nextClear = previousClear
    .catch(() => false)
    .then(async () => {
      if (!canAccessBackgroundCacheStorage()) return true;
      try {
        const cache = await window.caches.open(cacheName);
        await removeUserCacheEntries(cache, targetUserId, {
          cutoffChainId,
          cutoffEpoch,
          recoveredFromMissingKey,
        });
        return true;
      } catch {
        return false;
      }
    });

  pendingUserClears.set(targetUserId, nextClear);
  void nextClear.finally(() => {
    if (pendingUserClears.get(targetUserId) === nextClear) {
      pendingUserClears.delete(targetUserId);
    }
  });
  return nextClear;
}

export function releaseCachedVisualBackgroundSelection(selection: CachedVisualBackgroundSelection | null) {
  if (typeof window !== "undefined" && selection?.url.startsWith("blob:")) {
    window.URL.revokeObjectURL(selection.url);
  }
}
