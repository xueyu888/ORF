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
} from "../../../utils/clientStorage";
import type { VisualBackgroundSelection } from "../../../utils/visualBackgrounds";

const cacheName = "orf-visual-background-images-v1";
const cacheRoutePrefix = "/__orf-local-background-cache__/v1";
const pendingCacheMutations = new Map<string, Promise<boolean>>();
const pendingUserClears = new Map<string, Promise<boolean>>();
const userCacheGenerations = new Map<string, number>();
const activeWriteAbortControllers = new Map<string, Set<AbortController>>();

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

function bumpUserCacheGeneration(userId: string) {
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

function cacheUrl(userId: string, scene: VisualBackgroundScene, imageId: string) {
  return new URL(
    `${cacheSceneUrlPrefix(userId, scene)}${encodeURIComponent(imageId)}`,
    cacheOrigin(),
  ).href;
}

function cacheSceneUrlPrefix(userId: string, scene: VisualBackgroundScene) {
  return `${cacheUserUrlPrefix(userId)}${encodeURIComponent(scene)}/`;
}

async function removeSceneCacheEntries(
  cache: Cache,
  userId: string,
  scene: VisualBackgroundScene,
  exceptUrl?: string,
) {
  const prefix = new URL(cacheSceneUrlPrefix(userId, scene), cacheOrigin()).href;
  const requests = await cache.keys();
  await Promise.all(requests
    .filter((request) => request.url.startsWith(prefix) && request.url !== exceptUrl)
    .map((request) => cache.delete(request)));
}

async function removeUserCacheEntries(cache: Cache, userId: string) {
  const prefix = new URL(cacheUserUrlPrefix(userId), cacheOrigin()).href;
  const requests = await cache.keys();
  await Promise.all(requests
    .filter((request) => request.url.startsWith(prefix))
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
      || parsed.cacheUrl !== cacheUrl(userId, scene, image.id)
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
  const expectedGeneration = currentUserCacheGeneration(input.userId);
  const pendingClear = pendingUserClears.get(input.userId);
  if (pendingClear) {
    await pendingClear.catch(() => false);
    if (currentUserCacheGeneration(input.userId) !== expectedGeneration) return null;
  }
  const manifest = readManifest(input.userId, input.scene);
  if (!manifest) return null;
  try {
    const cache = await window.caches.open(cacheName);
    if (currentUserCacheGeneration(input.userId) !== expectedGeneration) return null;
    const response = await cache.match(manifest.cacheUrl);
    if (currentUserCacheGeneration(input.userId) !== expectedGeneration) return null;
    if (!response?.ok) {
      await clearCachedVisualBackgroundSelection(input);
      return null;
    }
    const blob = await response.blob();
    if (currentUserCacheGeneration(input.userId) !== expectedGeneration) return null;
    if (blob.size === 0) {
      await clearCachedVisualBackgroundSelection(input);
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
  expectedGeneration: number,
) {
  const isStale = () => currentUserCacheGeneration(input.userId) !== expectedGeneration;
  if (isStale() || !canUsePersistentBackgroundCache()) return false;
  const pendingClear = pendingUserClears.get(input.userId);
  if (pendingClear) {
    await pendingClear.catch(() => false);
    if (isStale()) return false;
  }
  try {
    const previousManifest = readManifest(input.userId, input.scene);
    const targetUrl = cacheUrl(input.userId, input.scene, input.selection.image.id);
    const cache = await window.caches.open(cacheName);
    if (isStale()) return false;
    const cachedResponse = await cache.match(targetUrl);
    if (isStale()) return false;
    let hasUsableCachedImage = false;
    if (cachedResponse?.ok) {
      try {
        hasUsableCachedImage = (await cachedResponse.clone().blob()).size > 0;
      } catch {
        if (!isStale()) {
          await cache.delete(targetUrl);
        }
      }
    }
    if (isStale()) return false;
    if (!hasUsableCachedImage) {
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
      await cache.put(targetUrl, new Response(blob, {
        headers: { "Content-Type": blob.type || input.selection.image.mimeType || "application/octet-stream" },
        status: 200,
      }));
      if (isStale()) {
        await cache.delete(targetUrl).catch(() => undefined);
        return false;
      }
    }
    if (isStale()) return false;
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
      return false;
    }
    if (isStale()) {
      removeStorage("visualBackgroundImageCache", { suffix });
      await cache.delete(targetUrl).catch(() => undefined);
      return false;
    }
    if (!previousManifest || previousManifest.cacheUrl !== targetUrl) {
      await removeSceneCacheEntries(cache, input.userId, input.scene, targetUrl);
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
  const expectedGeneration = currentUserCacheGeneration(input.userId);
  return enqueueCacheMutation(
    input.userId,
    input.scene,
    () => persistVisualBackgroundSelection(input, expectedGeneration),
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

  bumpUserCacheGeneration(targetUserId);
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
        await removeUserCacheEntries(cache, targetUserId);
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
