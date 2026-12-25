import { useSyncExternalStore } from "react";
import { applyDesignTokens } from "../../config/designTokens";
import type { AppearanceMode } from "../../domain/settings/personalPreferences";
import {
  getActiveAuthSessionSnapshot,
  isAuthSessionSnapshotCurrent,
  type AuthSessionSnapshot,
} from "../../state/authSessionGuard";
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
const pendingMutationsBySession = new Map<string, number>();
const serializedPersistQueues = new Map<string, Promise<void>>();
const appearanceListeners = new Set<() => void>();

function normalizeUserId(userId: string | null | undefined): string | null {
  const normalized = typeof userId === "string" ? userId.trim() : "";
  return normalized.length > 0 ? normalized : null;
}

function authSessionKey(session: AuthSessionSnapshot): string {
  return `${session.generation}:${session.userId ?? ""}`;
}

function adjustPendingMutationCount(session: AuthSessionSnapshot, delta: 1 | -1) {
  const key = authSessionKey(session);
  const next = (pendingMutationsBySession.get(key) ?? 0) + delta;
  if (next <= 0) {
    pendingMutationsBySession.delete(key);
  } else {
    pendingMutationsBySession.set(key, next);
  }
}

function extractPersistResponseUserId(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = (value as { userId?: unknown }).userId;
  return typeof candidate === "string" && candidate.trim().length > 0
    ? candidate.trim()
    : null;
}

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

export function hasPendingAppearanceMutation(
  session: AuthSessionSnapshot = getActiveAuthSessionSnapshot(),
): boolean {
  return (pendingMutationsBySession.get(authSessionKey(session)) ?? 0) > 0;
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

function extractExpectedAuthSession(
  optionsOrSession?: { authSession?: AuthSessionSnapshot } | AuthSessionSnapshot,
): AuthSessionSnapshot | undefined {
  if (!optionsOrSession) return undefined;
  if ("authSession" in optionsOrSession) {
    return optionsOrSession.authSession;
  }
  if ("generation" in optionsOrSession && "userId" in optionsOrSession) {
    return optionsOrSession;
  }
  return undefined;
}

export function cacheConfirmedAppearanceMode(
  userId: string,
  appearanceMode: AppearanceMode,
  optionsOrSession?: { authSession?: AuthSessionSnapshot } | AuthSessionSnapshot,
): boolean {
  const normalizedUserId = normalizeUserId(userId);
  if (!normalizedUserId) {
    return false;
  }
  const expectedSession = extractExpectedAuthSession(optionsOrSession);
  const activeSession = getActiveAuthSessionSnapshot();
  if (expectedSession) {
    if (
      !isAuthSessionSnapshotCurrent(expectedSession, activeSession) ||
      expectedSession.userId !== normalizedUserId
    ) {
      return false;
    }
  } else {
    const authSessionInitialized =
      activeSession.generation > 0 || activeSession.userId !== null;
    if (authSessionInitialized && activeSession.userId !== normalizedUserId) {
      return false;
    }
  }
  writeConfirmedAppearanceCache(normalizedUserId, appearanceMode);
  syncConfirmedAppearanceMode(appearanceMode);
  return true;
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

function appearancePersistQueueKey(
  session: AuthSessionSnapshot,
  userId: string | null | undefined,
): string {
  const effectiveUserId = session.userId ?? normalizeUserId(userId) ?? "anonymous";
  return `${session.generation}:${effectiveUserId}`;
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
  authSession?: AuthSessionSnapshot;
  onCommitted?: (appearanceMode: AppearanceMode) => void;
  persist: (nextMode: AppearanceMode) => Promise<unknown>;
  serialize?: boolean;
  userId?: string | null;
}): Promise<AppearanceModeToggleResult> {
  ensureStoreInitialized();
  const capturedSession = options.authSession ?? getActiveAuthSessionSnapshot();
  const requestedUserId = normalizeUserId(options.userId);
  const isSessionStillCurrent = () =>
    isAuthSessionSnapshotCurrent(capturedSession) &&
    (requestedUserId === null ||
      capturedSession.userId === null ||
      capturedSession.userId === requestedUserId);

  if (!isSessionStillCurrent()) {
    return { appearanceMode: activeAppearanceMode, applied: false, ok: true };
  }

  const nextMode: AppearanceMode = activeAppearanceMode === "dark" ? "light" : "dark";
  const requestSession = sessionGeneration;
  const requestMutation = ++mutationGeneration;

  commitActiveAppearanceMode(nextMode);
  adjustPendingMutationCount(capturedSession, 1);

  const executePersist = async (): Promise<AppearanceModeToggleResult> => {
    if (!isSessionStillCurrent()) {
      return { appearanceMode: activeAppearanceMode, applied: false, ok: true };
    }

    if (options.serialize) {
      if (
        requestSession !== sessionGeneration ||
        requestMutation !== mutationGeneration
      ) {
        return { appearanceMode: activeAppearanceMode, applied: false, ok: true };
      }
    }

    try {
      const persistResult = await options.persist(nextMode);
      if (!isSessionStillCurrent()) {
        return { appearanceMode: activeAppearanceMode, applied: false, ok: true };
      }
      const responseUserId = extractPersistResponseUserId(persistResult);
      const expectedCacheUserId = requestedUserId ?? capturedSession.userId;
      if (
        responseUserId !== null &&
        expectedCacheUserId !== null &&
        responseUserId !== expectedCacheUserId
      ) {
        return { appearanceMode: activeAppearanceMode, applied: false, ok: true };
      }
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
      if (expectedCacheUserId) {
        writeConfirmedAppearanceCache(expectedCacheUserId, nextMode);
      }
      commitActiveAppearanceMode(nextMode);
      options.onCommitted?.(nextMode);
      return { appearanceMode: nextMode, applied: true, ok: true };
    } catch (error) {
      const shouldRollback =
        isSessionStillCurrent() &&
        requestSession === sessionGeneration &&
        requestMutation === mutationGeneration;
      if (shouldRollback) {
        commitActiveAppearanceMode(confirmedAppearanceMode);
        const expectedCacheUserId = requestedUserId ?? capturedSession.userId;
        if (options.serialize && expectedCacheUserId) {
          writeConfirmedAppearanceCache(expectedCacheUserId, confirmedAppearanceMode);
        }
      }
      return {
        appearanceMode: shouldRollback ? confirmedAppearanceMode : activeAppearanceMode,
        error,
        ok: false,
        rolledBack: shouldRollback,
      };
    }
  };

  try {
    return options.serialize
      ? await enqueueSerializedAppearanceWork(
          appearancePersistQueueKey(capturedSession, requestedUserId),
          executePersist,
        )
      : await executePersist();
  } finally {
    adjustPendingMutationCount(capturedSession, -1);
  }
}
