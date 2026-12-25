import { useSyncExternalStore } from "react";
import { applyDesignTokens } from "../../config/designTokens";
import type { AppearanceMode } from "../../domain/settings/personalPreferences";
import { readStorage, writeStorage } from "../../utils/clientStorage";

export type { AppearanceMode } from "../../domain/settings/personalPreferences";
export const defaultAppearanceMode: AppearanceMode = "light";

export type AppearanceModeToggleResult =
  | { appearanceMode: AppearanceMode; ok: true }
  | { appearanceMode: AppearanceMode; error: unknown; ok: false };

let storeInitialized = false;
let activeAppearanceMode: AppearanceMode = defaultAppearanceMode;
let confirmedAppearanceMode: AppearanceMode = defaultAppearanceMode;
let sessionGeneration = 0;
let mutationGeneration = 0;
const appearanceListeners = new Set<() => void>();

function parseAppearanceMode(stored: string | null): AppearanceMode | null {
  return stored === "dark" || stored === "light" ? stored : null;
}

function readDocumentAppearanceMode(): AppearanceMode | null {
  if (typeof document === "undefined") return null;
  return parseAppearanceMode(document.documentElement.getAttribute("data-orf-appearance"));
}

function ensureStoreInitialized() {
  if (storeInitialized) return;
  const initialMode = readDocumentAppearanceMode() ?? readCachedAppearanceMode();
  activeAppearanceMode = initialMode;
  confirmedAppearanceMode = initialMode;
  storeInitialized = true;
}

function notifyAppearanceListeners() {
  for (const listener of Array.from(appearanceListeners)) {
    listener();
  }
}

function commitActiveAppearanceMode(appearanceMode: AppearanceMode) {
  ensureStoreInitialized();
  const changed = activeAppearanceMode !== appearanceMode;
  activeAppearanceMode = appearanceMode;
  applyAppearanceModeToDocument(appearanceMode);
  if (changed) {
    notifyAppearanceListeners();
  }
}

function writeConfirmedAppearanceCache(userId: string, appearanceMode: AppearanceMode) {
  if (!userId) return;
  writeStorage("appearanceMode", appearanceMode);
  writeStorage("userAppearanceMode", appearanceMode, { suffix: encodeURIComponent(userId) });
}

export function readCachedAppearanceMode(): AppearanceMode {
  return parseAppearanceMode(readStorage("appearanceMode")) ?? defaultAppearanceMode;
}

export function readCachedUserAppearanceMode(userId: string | null | undefined): AppearanceMode | null {
  if (!userId) return null;
  return parseAppearanceMode(readStorage("userAppearanceMode", { suffix: encodeURIComponent(userId) }));
}

export function getAppearanceModeSnapshot(): AppearanceMode {
  ensureStoreInitialized();
  return activeAppearanceMode;
}

export function getAppearanceMutationGeneration(): number {
  return mutationGeneration;
}

export function subscribeAppearanceMode(listener: () => void): () => void {
  appearanceListeners.add(listener);
  return () => {
    appearanceListeners.delete(listener);
  };
}

export function useAppearanceMode(): AppearanceMode {
  return useSyncExternalStore(
    subscribeAppearanceMode,
    getAppearanceModeSnapshot,
    () => defaultAppearanceMode,
  );
}

export function syncConfirmedAppearanceMode(appearanceMode: AppearanceMode) {
  storeInitialized = true;
  confirmedAppearanceMode = appearanceMode;
  sessionGeneration += 1;
  mutationGeneration += 1;
  commitActiveAppearanceMode(appearanceMode);
}

export function cacheConfirmedAppearanceMode(userId: string, appearanceMode: AppearanceMode) {
  if (userId) {
    writeConfirmedAppearanceCache(userId, appearanceMode);
  }
  syncConfirmedAppearanceMode(appearanceMode);
}

export function applyAppearanceModeToDocument(appearanceMode: AppearanceMode) {
  if (typeof document === "undefined") return;
  applyDesignTokens(appearanceMode, document.documentElement);
}

export function initializeAppearanceMode() {
  const appearanceMode = readCachedAppearanceMode();
  syncConfirmedAppearanceMode(appearanceMode);
  return appearanceMode;
}

export async function toggleAppearanceMode(options: {
  persist: (nextMode: AppearanceMode) => Promise<unknown>;
  userId?: string | null;
}): Promise<AppearanceModeToggleResult> {
  ensureStoreInitialized();
  const nextMode: AppearanceMode = activeAppearanceMode === "dark" ? "light" : "dark";
  const requestSession = sessionGeneration;
  const requestMutation = ++mutationGeneration;

  commitActiveAppearanceMode(nextMode);

  try {
    await options.persist(nextMode);
    if (requestSession !== sessionGeneration) {
      return { appearanceMode: activeAppearanceMode, ok: true };
    }
    confirmedAppearanceMode = nextMode;
    if (options.userId) {
      writeConfirmedAppearanceCache(options.userId, nextMode);
    }
    if (requestMutation === mutationGeneration) {
      commitActiveAppearanceMode(nextMode);
    }
    return { appearanceMode: nextMode, ok: true };
  } catch (error) {
    if (requestSession === sessionGeneration && requestMutation === mutationGeneration) {
      commitActiveAppearanceMode(confirmedAppearanceMode);
    }
    return { appearanceMode: confirmedAppearanceMode, error, ok: false };
  }
}
