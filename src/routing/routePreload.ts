import { getConfirmedUserPreferences } from "../state/api/settingsApi";
import { readCachedDisplayPreferences } from "../features/display/displayCache";
import { effectiveBackgroundScene, pageVisualBackgroundSceneForPath } from "../config/visualSkinSlots";
import { workLogActivityCollapsedLimit } from "../features/work-logs/workLogReadModelConfig";
import {
  loadChatBootstrap,
  loadChatUsers,
  loadDriveBootstrap,
  loadPersonalBackground,
  preloadProductionReadModels,
  pointsReportQuery,
  workLogActivity,
  workLogDay,
  workLogOptions,
} from "../state/readModelQueries";
import { prepareVisualBackground } from "../utils/visualBackgrounds";
import { preloadProductionRouteModules, preloadRouteModule } from "./routeModules";

export type RoutePreloadOptions = {
  userId?: string | null;
};

const routeIntentCooldownMs = 1_500;
const maxDecodedImageCacheEntries = 64;

const lastIntentPreloadAt = new Map<string, number>();
const inFlightIntentPreloads = new Map<string, Promise<void>>();
const decodedImageUrls = new Set<string>();
const inFlightImageDecodes = new Map<string, Promise<void>>();

function normalizePathname(href: string) {
  const pathOnly = href.split(/[?#]/, 1)[0]?.trim() || "/";
  if (pathOnly.length > 1 && pathOnly.endsWith("/")) {
    return pathOnly.replace(/\/+$/, "");
  }
  return pathOnly;
}

function localToday() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function preloadRouteReadModels(pathname: string): Promise<unknown> {
  if (pathname === "/points") return pointsReportQuery.load();
  if (pathname === "/chat" || pathname.startsWith("/chat/")) {
    return Promise.allSettled([loadChatBootstrap(), loadChatUsers()]);
  }
  if (pathname === "/resources" || pathname.startsWith("/resources/") || pathname === "/drive" || pathname.startsWith("/drive/")) {
    return loadDriveBootstrap();
  }
  if (pathname === "/work-logs" || pathname.startsWith("/work-logs/")) {
    return Promise.allSettled([
      workLogOptions.load(),
      workLogDay(localToday()).load(),
      workLogActivity(workLogActivityCollapsedLimit + 1).load(),
    ]);
  }
  return Promise.resolve();
}

function predecodeBackgroundImage(url: string): Promise<void> {
  if (!url || typeof Image === "undefined") {
    return Promise.resolve();
  }
  if (decodedImageUrls.has(url)) {
    return Promise.resolve();
  }
  const existing = inFlightImageDecodes.get(url);
  if (existing) {
    return existing;
  }

  const decodeTask = new Promise<void>((resolve) => {
    const image = new Image();
    image.decoding = "async";

    let settled = false;
    const finish = (decoded: boolean) => {
      if (settled) return;
      settled = true;
      if (decoded) {
        if (decodedImageUrls.size >= maxDecodedImageCacheEntries) {
          const oldest = decodedImageUrls.values().next().value;
          if (oldest !== undefined) decodedImageUrls.delete(oldest);
        }
        decodedImageUrls.add(url);
      }
      resolve();
    };

    image.onload = () => {
      if (typeof image.decode === "function") {
        void image.decode().then(() => finish(true), () => finish(true));
      } else {
        finish(true);
      }
    };
    image.onerror = () => finish(false);
    image.src = url;

    if (image.complete && image.naturalWidth > 0) {
      if (typeof image.decode === "function") {
        void image.decode().then(() => finish(true), () => finish(true));
      } else {
        finish(true);
      }
    }
  }).finally(() => {
    inFlightImageDecodes.delete(url);
  });

  inFlightImageDecodes.set(url, decodeTask);
  return decodeTask;
}

async function preloadRouteBackground(pathname: string, userId: string | null): Promise<void> {
  if (!userId) return;
  const enabled = () => (getConfirmedUserPreferences(userId)?.display ?? readCachedDisplayPreferences(userId))?.wallpaperEnabled ?? false;
  const scene = effectiveBackgroundScene(pageVisualBackgroundSceneForPath(pathname), enabled(), false);
  if (!scene) return;
  try {
    const data = await loadPersonalBackground(userId, scene);
    if (!enabled()) return;
    const selection = prepareVisualBackground(data);
    if (selection?.url) {
      await predecodeBackgroundImage(selection.url);
    }
  } catch {
    // Background preloading is strictly best-effort and must not disrupt navigation.
  }
}

export function preloadRouteExperience(href: string, options?: RoutePreloadOptions): Promise<void> {
  const pathname = normalizePathname(href);
  const userId = options?.userId ?? null;
  const key = `${userId ?? "anon"}:${pathname}`;

  const existing = inFlightIntentPreloads.get(key);
  if (existing) {
    return existing;
  }

  const lastAt = lastIntentPreloadAt.get(key);
  if (lastAt !== undefined && Date.now() - lastAt < routeIntentCooldownMs) {
    return Promise.resolve();
  }
  lastIntentPreloadAt.set(key, Date.now());

  const task = Promise.allSettled([
    preloadRouteModule(pathname),
    preloadRouteReadModels(pathname),
    preloadRouteBackground(pathname, userId),
  ])
    .then(() => undefined)
    .finally(() => {
      inFlightIntentPreloads.delete(key);
    });

  inFlightIntentPreloads.set(key, task);
  return task;
}

export function preloadProductionRouteExperience(options?: RoutePreloadOptions & { pathname?: string }) {
  if (options?.pathname) {
    return preloadRouteExperience(options.pathname, options);
  }
  return Promise.allSettled([
    preloadProductionRouteModules(),
    preloadProductionReadModels(),
  ]);
}

export function resetRoutePreloadState() {
  lastIntentPreloadAt.clear();
  inFlightIntentPreloads.clear();
  decodedImageUrls.clear();
  inFlightImageDecodes.clear();
}
