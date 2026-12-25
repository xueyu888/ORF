import {
  normalizeVisualBackgroundCrop,
  normalizeVisualMaterialPreferences,
  visualBackgroundScenes,
  type VisualBackgroundScene,
} from "../../../domain/settings/visualBackgrounds";
import type { VisualBackgroundImage } from "../../../state/apiClient";
import {
  isClientStorageAvailable,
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
const userCacheGenerations = new Map<string, number>();
const activeWriteAbortControllers = new Map<string, Set<AbortController>>();
const lastHandledEpochByUser = new Map<string, string>();
let boundStorageWindow: Window | null = null;
let boundBroadcastChannel: BroadcastChannel | null = null;
let boundBroadcastChannelCtor: typeof BroadcastChannel | null = null;
let cacheWriteVersionSequence = 0;

type UserCacheGuard = {
  localGeneration: number;
  sharedEpoch: string;
};

type CacheInvalidationBroadcastMessage = {
  epoch?: unknown;
  type?: unknown;
  userId?: unknown;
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

function currentUserCacheGeneration(userId: string) {
  return userCacheGenerations.get(userId) ?? 0;
}

function sharedEpochStorageSuffix(userId: string) {
  return encodeURIComponent(userId);
}

function readSharedUserCacheEpoch(userId: string): string {
  return readStorage("visualBackgroundCacheInvalidationEpoch", {
    suffix: sharedEpochStorageSuffix(userId),
  }) ?? "0";
}

function parseSharedEpochSequence(epochToken: string): number {
  const leading = epochToken.split(":", 1)[0] ?? "";
  const parsed = Number.parseInt(leading, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function invalidateLocalUserCache(userId: string) {
  const nextGeneration = currentUserCacheGeneration(userId) + 1;
  userCacheGenerations.set(userId, nextGeneration);
  const controllers = activeWriteAbortControllers.get(userId);
  if (controllers) {
    for (const controller of controllers) {
      controller.abort();
    }
    controllers.clear();
    activeWriteAbortControllers.delete(userId);
  }
  return nextGeneration;
}

function advanceSharedUserCacheEpoch(userId: string): string {
  const previousToken = readSharedUserCacheEpoch(userId);
  const nextSequence = Math.max(
    parseSharedEpochSequence(previousToken),
    currentUserCacheGeneration(userId),
  ) + 1;
  const nextToken = `${nextSequence}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`;
  lastHandledEpochByUser.set(userId, nextToken);
  writeStorage("visualBackgroundCacheInvalidationEpoch", nextToken, {
    suffix: sharedEpochStorageSuffix(userId),
  });
  return nextToken;
}

function handleCrossWindowUserCacheInvalidation(userId: string, incomingEpoch: string | null) {
  const normalizedUserId = userId.trim();
  if (!normalizedUserId) return;
  if (incomingEpoch !== null && lastHandledEpochByUser.get(normalizedUserId) === incomingEpoch) {
    return;
  }
  if (incomingEpoch !== null) {
    lastHandledEpochByUser.set(normalizedUserId, incomingEpoch);
  }
  invalidateLocalUserCache(normalizedUserId);
}

function handleWindowStorageEvent(event: StorageEvent) {
  if (!event.key || !event.key.startsWith(sharedEpochStoragePrefix)) {
    return;
  }
  const encodedUserId = event.key.slice(sharedEpochStoragePrefix.length);
  if (!encodedUserId) return;
  try {
    const userId = decodeURIComponent(encodedUserId);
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
  if (payload.type !== "invalidate-user-background-cache" || typeof payload.userId !== "string") {
    return;
  }
  handleCrossWindowUserCacheInvalidation(
    payload.userId,
    typeof payload.epoch === "string" ? payload.epoch : null,
  );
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

function captureUserCacheGuard(userId: string): UserCacheGuard {
  ensureCrossWindowInvalidationListeners();
  return {
    localGeneration: currentUserCacheGeneration(userId),
    sharedEpoch: readSharedUserCacheEpoch(userId),
  };
}

function isUserCacheGuardStale(userId: string, expected: UserCacheGuard): boolean {
  return (
    currentUserCacheGeneration(userId) !== expected.localGeneration
    || readSharedUserCacheEpoch(userId) !== expected.sharedEpoch
  );
}

function trackWriteAbortController(userId: string, controller: AbortController) {
  let controllers = activeWriteAbortControllers.get(userId);
  if (!controllers) {
    controllers = new Set();
    activeWriteAbortControllers.set(userId, controllers);
  }
  controllers.add(controller);
  return () => {
    const current = activeWriteAbortControllers.get(userId);
    if (!current) return;
    current.delete(controller);
    if (current.size === 0) {
      activeWriteAbortControllers.delete(userId);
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

function createCacheEntryVersionToken(guard: UserCacheGuard): string {
  cacheWriteVersionSequence += 1;
  const epochSeq = parseSharedEpochSequence(guard.sharedEpoch);
  const randomPart = Math.random().toString(36).slice(2, 8);
  return `${epochSeq}-${guard.localGeneration}-${cacheWriteVersionSequence}-${Date.now().toString(36)}-${randomPart}`;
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

async function removeSceneCacheEntries(
  cache: Cache,
  userId: string,
  scene: VisualBackgroundScene,
  exceptUrl?: string,
  isStale?: () => boolean,
) {
  if (isStale?.()) return;
  const prefix = new URL(cacheSceneUrlPrefix(userId, scene), cacheOrigin()).href;
  const requests = await cache.keys();
  if (isStale?.()) return;
  await Promise.all(requests
    .filter((request) => request.url.startsWith(prefix) && request.url !== exceptUrl)
    .map((request) => (isStale?.() ? Promise.resolve(false) : cache.delete(request))));
}

function parseCacheEntryVersionEpoch(rawUrl: string): number | null {
  try {
    const parsed = new URL(rawUrl, cacheOrigin());
    const versionToken = parsed.searchParams.get("v");
    if (!versionToken) return null;
    const match = /^(\d+)-/.exec(versionToken);
    if (!match) return null;
    const epoch = Number.parseInt(match[1], 10);
    return Number.isSafeInteger(epoch) && epoch >= 0 ? epoch : null;
  } catch {
    return null;
  }
}

async function removeUserCacheEntries(
  cache: Cache,
  userId: string,
  cutoffEpoch: number,
) {
  const prefix = new URL(cacheUserUrlPrefix(userId), cacheOrigin()).href;
  const requests = await cache.keys();
  await Promise.all(requests
    .filter((request) => {
      if (!request.url.startsWith(prefix)) return false;
      const entryEpoch = parseCacheEntryVersionEpoch(request.url);
      return entryEpoch === null || entryEpoch < cutoffEpoch;
    })
    .map((request) => cache.delete(request)));
}

function recordValue(input: unknown): Record<string, unknown> {
  return typeof input === "object" && input !== null ? input as Record<string, unknown> : {};
}

function normalizedCachedImage(input: unknown, fallbackScene: VisualBackgroundScene): VisualBackgroundImage | null {
  const image = recordValue(input);
  if (typeof image.id !== "string" || typeof image.url !== "string" || typeof image.fileName !== "string") return null;
  const scene = typeof image.scene === "string" && (visualBackgroundScenes as readonly string[]).includes(image.scene)
    ? image.scene as VisualBackgroundScene
    : fallbackScene;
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

async function clearPersistedVisualBackgroundSelection(userId: string, scene: VisualBackgroundScene) {
  removeStorage("visualBackgroundImageCache", { suffix: manifestStorageSuffix(userId, scene) });
  if (!canAccessBackgroundCacheStorage()) return false;
  try {
    const cache = await window.caches.open(cacheName);
    await removeSceneCacheEntries(cache, userId, scene);
    return true;
  } catch {
    return false;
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
  const expectedGuard = captureUserCacheGuard(input.userId);
  const isStale = () => isUserCacheGuardStale(input.userId, expectedGuard);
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
  expectedGuard: UserCacheGuard,
) {
  const isStale = () => isUserCacheGuardStale(input.userId, expectedGuard);
  if (isStale() || !canUsePersistentBackgroundCache()) return false;
  const pendingClear = pendingUserClears.get(input.userId);
  if (pendingClear) {
    await pendingClear.catch(() => false);
    if (isStale()) return false;
  }
  try {
    const previousManifest = readManifest(input.userId, input.scene);
    const cache = await window.caches.open(cacheName);
    if (isStale()) return false;
    const reusableUrl =
      previousManifest
      && previousManifest.image.id === input.selection.image.id
      && previousManifest.sourceUrl === input.selection.image.url
        ? previousManifest.cacheUrl
        : null;
    let targetUrl: string | null = null;
    let ownedCacheUrl: string | null = null;

    if (reusableUrl) {
      const cachedResponse = await cache.match(reusableUrl);
      if (isStale()) return false;
      if (cachedResponse?.ok) {
        try {
          if ((await cachedResponse.clone().blob()).size > 0) {
            targetUrl = reusableUrl;
          }
        } catch {
          // Ignore unreadable previous entry; a fresh versioned entry will replace it.
        }
      }
    }
    if (isStale()) return false;

    const cleanupOwnedEntry = async () => {
      if (!ownedCacheUrl) return;
      await cache.delete(ownedCacheUrl).catch(() => undefined);
    };

    if (!targetUrl) {
      const writeUrl = cacheUrl(
        input.userId,
        input.scene,
        input.selection.image.id,
        createCacheEntryVersionToken(expectedGuard),
      );
      const controller = new AbortController();
      const untrackController = trackWriteAbortController(input.userId, controller);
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
    if (isStale()) {
      await cleanupOwnedEntry();
      return false;
    }
    if (!writeJsonStorage("visualBackgroundImageCache", manifest, { suffix })) {
      await cleanupOwnedEntry();
      return false;
    }
    if (isStale()) {
      removeManifestIfOwned(input.userId, input.scene, targetUrl);
      await cleanupOwnedEntry();
      return false;
    }
    const previousCacheUrl = previousManifest?.cacheUrl ?? null;
    if (previousCacheUrl && previousCacheUrl !== targetUrl && !isStale()) {
      const latestManifest = readManifest(input.userId, input.scene);
      if (latestManifest?.cacheUrl !== previousCacheUrl && !isStale()) {
        await cache.delete(previousCacheUrl).catch(() => undefined);
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function cacheVisualBackgroundSelection(input: {
  scene: VisualBackgroundScene;
  selection: VisualBackgroundSelection;
  userId: string;
}) {
  const expectedGuard = captureUserCacheGuard(input.userId);
  return enqueueCacheMutation(
    input.userId,
    input.scene,
    () => persistVisualBackgroundSelection(input, expectedGuard),
  );
}

export function clearCachedVisualBackgroundSelection(input: {
  scene: VisualBackgroundScene;
  userId: string;
}) {
  return enqueueCacheMutation(
    input.userId,
    input.scene,
    () => clearPersistedVisualBackgroundSelection(input.userId, input.scene),
  );
}

export function clearUserVisualBackgroundCache(userId: string | null | undefined): Promise<boolean> {
  const targetUserId = userId?.trim();
  if (!targetUserId) return Promise.resolve(false);

  ensureCrossWindowInvalidationListeners();
  invalidateLocalUserCache(targetUserId);
  const nextEpoch = advanceSharedUserCacheEpoch(targetUserId);
  const cutoffEpoch = parseSharedEpochSequence(nextEpoch);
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
        await removeUserCacheEntries(cache, targetUserId, cutoffEpoch);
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
