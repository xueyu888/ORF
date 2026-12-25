import { useSyncExternalStore } from "react";
import { applyDesignTokens } from "../../config/designTokens";
import type { AppearanceMode } from "../../domain/settings/personalPreferences";
import { readStorage, writeStorage } from "../../utils/clientStorage";

export type { AppearanceMode } from "../../domain/settings/personalPreferences";
export const defaultAppearanceMode: AppearanceMode = "light";

export type AppearanceModeToggleResult =
  | { appearanceMode: AppearanceMode; applied: boolean; ok: true }
  | { appearanceMode: AppearanceMode; error: unknown; ok: false; rolledBack: boolean };

let storeInitialized = false;
let activeAppearanceMode: AppearanceMode = defaultAppearanceMode;
let confirmedAppearanceMode: AppearanceMode = defaultAppearanceMode;
let sessionGeneration = 0;
let mutationGeneration = 0;
let pendingMutationCount = 0;
const serializedPersistQueues = new Map<string, Promise<void>>();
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

export function hasPendingAppearanceMutation(): boolean {
  return pendingMutationCount > 0;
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

function appearancePersistQueueKey(userId: string | null | undefined): string {
  return userId ? `user:${userId}` : "anonymous";
}

function enqueueSerializedAppearanceWork<T>(
  queueKey: string,
  work: () => Promise<T>,
): Promise<T> {
  const previous = serializedPersistQueues.get(queueKey);
  const next = previous ? previous.catch(() => undefined).then(work) : work();
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  serializedPersistQueues.set(queueKey, tail);
  void tail.finally(() => {
    if (serializedPersistQueues.get(queueKey) === tail) {
      serializedPersistQueues.delete(queueKey);
    }
  });
  return next;
}

export async function toggleAppearanceMode(options: {
  onCommitted?: (appearanceMode: AppearanceMode) => void;
  persist: (nextMode: AppearanceMode) => Promise<unknown>;
  serialize?: boolean;
  userId?: string | null;
}): Promise<AppearanceModeToggleResult> {
  ensureStoreInitialized();
  const nextMode: AppearanceMode = activeAppearanceMode === "dark" ? "light" : "dark";
  const requestSession = sessionGeneration;
  const requestMutation = ++mutationGeneration;

  commitActiveAppearanceMode(nextMode);
  pendingMutationCount += 1;

  const executePersist = async (): Promise<AppearanceModeToggleResult> => {
    if (options.serialize) {
      if (
        requestSession !== sessionGeneration ||
        requestMutation !== mutationGeneration
      ) {
        return { appearanceMode: activeAppearanceMode, applied: false, ok: true };
      }
    }

    try {
      await options.persist(nextMode);
      if (requestSession !== sessionGeneration) {
        return { appearanceMode: activeAppearanceMode, applied: false, ok: true };
      }
      if (requestMutation !== mutationGeneration) {
        if (options.serialize) {
          confirmedAppearanceMode = nextMode;
        }
        return { appearanceMode: activeAppearanceMode, applied: false, ok: true };
      }
      confirmedAppearanceMode = nextMode;
      if (options.userId) {
        writeConfirmedAppearanceCache(options.userId, nextMode);
      }
      commitActiveAppearanceMode(nextMode);
      options.onCommitted?.(nextMode);
      return { appearanceMode: nextMode, applied: true, ok: true };
    } catch (error) {
      const shouldRollback =
        requestSession === sessionGeneration &&
        requestMutation === mutationGeneration;
      if (shouldRollback) {
        commitActiveAppearanceMode(confirmedAppearanceMode);
        if (options.serialize && options.userId) {
          writeConfirmedAppearanceCache(options.userId, confirmedAppearanceMode);
        }
      }
      return {
        appearanceMode: confirmedAppearanceMode,
        error,
        ok: false,
        rolledBack: shouldRollback,
      };
    }
  };

  try {
    return options.serialize
      ? await enqueueSerializedAppearanceWork(
          appearancePersistQueueKey(options.userId),
          executePersist,
        )
      : await executePersist();
  } finally {
    pendingMutationCount = Math.max(0, pendingMutationCount - 1);
  }
}
