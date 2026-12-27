export type ClientStorageArea = "local" | "session";

export type ClientStorageScope = "device" | "user";

type DeviceExactStorageKeySpec = {
  readonly area: ClientStorageArea;
  readonly key: string;
  readonly prefix?: undefined;
  readonly scope: "device";
  readonly version: number;
};

type DevicePrefixStorageKeySpec = {
  readonly area: ClientStorageArea;
  readonly key?: undefined;
  readonly prefix: string;
  readonly scope: "device";
  readonly version: number;
};

type UserExactStorageKeySpec = {
  readonly area: ClientStorageArea;
  readonly key: string;
  readonly prefix?: undefined;
  readonly scope: "user";
  readonly version: number;
  readonly matchesUser: (storageKey: string, userId: string) => boolean;
};

type UserPrefixStorageKeySpec = {
  readonly area: ClientStorageArea;
  readonly key?: undefined;
  readonly prefix: string;
  readonly scope: "user";
  readonly version: number;
  readonly matchesUser: (storageKey: string, userId: string) => boolean;
};

export type ClientStorageKeySpec =
  | DeviceExactStorageKeySpec
  | DevicePrefixStorageKeySpec
  | UserExactStorageKeySpec
  | UserPrefixStorageKeySpec;

const CHAT_DRAFT_PREFIX = "orf.chat.draft.";
const CHAT_IMAGE_POPOUT_PREFIX = "orf:chat-image-popout:";
const DRIVE_FILE_PREVIEW_POPOUT_PREFIX = "orf:drive-file-preview-popout:";
const USER_DISPLAY_PREFERENCES_PREFIX = "orf.userDisplayPreferences.v1.";

export function encodeClientStorageSegment(value: string): string {
  return encodeURIComponent(value).replace(/\./g, "%2E");
}

export function createUserScopedPopoutId(userId: string, token: string): string {
  const normalizedUserId = userId.trim();
  const normalizedToken = token.trim();
  if (!normalizedUserId || !normalizedToken) {
    throw new Error("Scoped popout id requires non-empty userId and token");
  }
  return `${encodeClientStorageSegment(normalizedUserId)}.${encodeClientStorageSegment(normalizedToken)}`;
}

export function parseUserScopedPopoutOwnerId(popoutId: string): string | null {
  const segments = popoutId.split(".");
  if (segments.length !== 2 || segments.some((segment) => segment.length === 0)) {
    return null;
  }
  try {
    const decoded = decodeURIComponent(segments[0]).trim();
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

export function isLegacyUnscopedPopoutPayloadKey(prefix: string, storageKey: string): boolean {
  if (!storageKey.startsWith(prefix)) return false;
  const suffix = storageKey.slice(prefix.length);
  const segments = suffix.split(".");
  return segments.length !== 2 || segments.some((segment) => segment.length === 0);
}

export function matchesScopedPopoutPayloadKey(prefix: string, storageKey: string, userId: string): boolean {
  const normalizedUserId = userId.trim();
  if (!normalizedUserId || !storageKey.startsWith(prefix)) return false;
  const suffix = storageKey.slice(prefix.length);
  const segments = suffix.split(".");
  if (segments.length !== 2 || segments.some((segment) => segment.length === 0)) {
    return false;
  }
  return segments[0] === encodeClientStorageSegment(normalizedUserId);
}

export function isLegacyUnscopedChatDraftKey(storageKey: string): boolean {
  if (!storageKey.startsWith(CHAT_DRAFT_PREFIX)) return false;
  const suffix = storageKey.slice(CHAT_DRAFT_PREFIX.length);
  const segments = suffix.split(".");
  return segments.length !== 3 || segments.some((segment) => segment.length === 0);
}

export function matchesScopedChatDraftKey(storageKey: string, userId: string): boolean {
  const normalizedUserId = userId.trim();
  if (!normalizedUserId || !storageKey.startsWith(CHAT_DRAFT_PREFIX)) return false;
  const suffix = storageKey.slice(CHAT_DRAFT_PREFIX.length);
  const segments = suffix.split(".");
  if (segments.length !== 3 || segments.some((segment) => segment.length === 0)) {
    return false;
  }
  return segments[0] === encodeClientStorageSegment(normalizedUserId);
}

export const clientStorageRegistry = {
  // Device-scoped keys (persist across sign-out and account switching)
  androidFcmPushToken: {
    area: "local",
    key: "orf.android.fcmPushToken",
    scope: "device",
    version: 1,
  },
  appearanceMode: {
    area: "local",
    key: "orf.appearanceMode.v1",
    scope: "device",
    version: 1,
  },
  clientReleaseNotesSeen: {
    area: "local",
    prefix: "orf-client-release-notes-seen:",
    scope: "device",
    version: 1,
  },
  clientUpdateDismissed: {
    area: "local",
    prefix: "orf-client-update-dismissed:",
    scope: "device",
    version: 1,
  },
  clientUpdatePromptDismissed: {
    area: "local",
    prefix: "orf-client-update-prompt-dismissed:",
    scope: "device",
    version: 1,
  },
  driveFilePreviewFontSize: {
    area: "local",
    key: "orf.driveFilePreview.fontSizePx.v1",
    scope: "device",
    version: 1,
  },
  legacyRealtimeClientIdSession: {
    area: "session",
    key: "orf.realtime.clientId",
    scope: "device",
    version: 1,
  },
  legacySavedLoginAccounts: {
    area: "local",
    key: "orf.auth.savedLoginAccounts.v1",
    scope: "device",
    version: 1,
  },
  loginBackgroundPreview: {
    area: "local",
    key: "orf.loginBackgroundPreview.v1",
    scope: "device",
    version: 1,
  },
  nativeNotificationPresentationClaims: {
    area: "local",
    key: "orf.nativeNotification.presentationClaims.v1",
    scope: "device",
    version: 1,
  },
  realtimeClientId: {
    area: "local",
    key: "orf.realtime.clientId",
    scope: "device",
    version: 1,
  },
  visualBackgroundCacheInvalidationEpoch: {
    area: "local",
    prefix: "orf.visualBackgroundImageCache.epoch.v1.",
    scope: "device",
    version: 1,
  },
  visualBackgroundRotation: {
    area: "local",
    prefix: "orf.visualBackgroundRotation.",
    scope: "device",
    version: 1,
  },

  // User-scoped keys (eligible for sign-out / user-switch cleanup via clearUserScopedStorage)
  chatDraft: {
    area: "local",
    matchesUser: (storageKey, userId) =>
      matchesScopedChatDraftKey(storageKey, userId) || isLegacyUnscopedChatDraftKey(storageKey),
    prefix: CHAT_DRAFT_PREFIX,
    scope: "user",
    version: 1,
  },
  chatFeedReadingPosition: {
    area: "local",
    matchesUser: (storageKey, userId) => storageKey === `orf.chat.reading-position.${userId}`,
    prefix: "orf.chat.reading-position.",
    scope: "user",
    version: 1,
  },
  chatImagePopoutPayload: {
    area: "local",
    matchesUser: (storageKey, userId) =>
      matchesScopedPopoutPayloadKey(CHAT_IMAGE_POPOUT_PREFIX, storageKey, userId),
    prefix: CHAT_IMAGE_POPOUT_PREFIX,
    scope: "user",
    version: 1,
  },
  chatSyncCursor: {
    area: "local",
    matchesUser: (storageKey, userId) => storageKey.startsWith(`orf.chat.syncCursor:${userId}:`),
    prefix: "orf.chat.syncCursor:",
    scope: "user",
    version: 1,
  },
  driveFilePreviewPopoutPayload: {
    area: "local",
    matchesUser: (storageKey, userId) =>
      matchesScopedPopoutPayloadKey(DRIVE_FILE_PREVIEW_POPOUT_PREFIX, storageKey, userId),
    prefix: DRIVE_FILE_PREVIEW_POPOUT_PREFIX,
    scope: "user",
    version: 1,
  },
  userAppearanceMode: {
    area: "local",
    matchesUser: (storageKey, userId) => storageKey === `orf.userAppearanceMode.v1.${encodeURIComponent(userId)}`,
    prefix: "orf.userAppearanceMode.v1.",
    scope: "user",
    version: 1,
  },
  userDisplayPreferences: {
    area: "local",
    matchesUser: (storageKey, userId) => storageKey === `${USER_DISPLAY_PREFERENCES_PREFIX}${encodeURIComponent(userId)}`,
    prefix: USER_DISPLAY_PREFERENCES_PREFIX,
    scope: "user",
    version: 1,
  },
  visualBackgroundImageCache: {
    area: "local",
    matchesUser: (storageKey, userId) => storageKey.startsWith(`orf.visualBackgroundImageCache.v1.${encodeURIComponent(userId)}.`),
    prefix: "orf.visualBackgroundImageCache.v1.",
    scope: "user",
    version: 1,
  },
  workbenchNavigationLastLocation: {
    area: "local",
    matchesUser: (storageKey, userId) => storageKey === `orf.workbench.navigation.last.${userId}`,
    prefix: "orf.workbench.navigation.last.",
    scope: "user",
    version: 1,
  },
  workbenchNavigationStack: {
    area: "session",
    matchesUser: (storageKey, userId) => storageKey === `orf.workbench.navigation.stack.${userId}`,
    prefix: "orf.workbench.navigation.stack.",
    scope: "user",
    version: 1,
  },
  workLogEditorDraft: {
    area: "local",
    matchesUser: (storageKey, userId) => storageKey.startsWith(`orf.workLogs.editorDraft.v1.${userId}.`),
    prefix: "orf.workLogs.editorDraft.v1.",
    scope: "user",
    version: 1,
  },
} as const satisfies Record<string, ClientStorageKeySpec>;

export type ClientStorageKeyId = keyof typeof clientStorageRegistry;

export type ClientStorageAccessOptions = {
  suffix?: string;
};

export type ClientStorageEntry = {
  key: string;
  suffix: string;
  value: string | null;
};

export function isClientStorageAvailable(area: ClientStorageArea = "local"): boolean {
  return resolveBrowserStorage(area) !== null;
}

function getStorageSpec(keyId: ClientStorageKeyId): ClientStorageKeySpec {
  return clientStorageRegistry[keyId];
}

export function resolveClientStorageKey(keyId: ClientStorageKeyId, suffix?: string): string {
  const spec = getStorageSpec(keyId);
  if (spec.key !== undefined) {
    return suffix ? `${spec.key}${suffix}` : spec.key;
  }
  return `${spec.prefix}${suffix ?? ""}`;
}

export function readStorage(keyId: ClientStorageKeyId, options: ClientStorageAccessOptions = {}): string | null {
  const spec = clientStorageRegistry[keyId];
  const storage = resolveBrowserStorage(spec.area);
  if (!storage) return null;
  try {
    return storage.getItem(resolveClientStorageKey(keyId, options.suffix));
  } catch {
    return null;
  }
}

export function readJsonStorage<T>(keyId: ClientStorageKeyId, options: ClientStorageAccessOptions = {}): T | null {
  const raw = readStorage(keyId, options);
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function writeStorage(keyId: ClientStorageKeyId, value: string, options: ClientStorageAccessOptions = {}): boolean {
  const spec = clientStorageRegistry[keyId];
  const storage = resolveBrowserStorage(spec.area);
  if (!storage) return false;
  try {
    storage.setItem(resolveClientStorageKey(keyId, options.suffix), value);
    return true;
  } catch {
    // Ignore quota exceeded and private/restricted browsing storage failures.
    return false;
  }
}

export function writeJsonStorage(keyId: ClientStorageKeyId, value: unknown, options: ClientStorageAccessOptions = {}): boolean {
  try {
    return writeStorage(keyId, JSON.stringify(value), options);
  } catch {
    return false;
  }
}

export function removeStorage(keyId: ClientStorageKeyId, options: ClientStorageAccessOptions = {}): boolean {
  const spec = clientStorageRegistry[keyId];
  const storage = resolveBrowserStorage(spec.area);
  if (!storage) return false;
  try {
    storage.removeItem(resolveClientStorageKey(keyId, options.suffix));
    return true;
  } catch {
    return false;
  }
}

export function listStorageEntries(
  keyId: ClientStorageKeyId,
  options: { suffixPrefix?: string } = {},
): ClientStorageEntry[] {
  const spec = getStorageSpec(keyId);
  const storage = resolveBrowserStorage(spec.area);
  if (!storage) return [];

  const basePrefix = spec.prefix ?? spec.key;
  const fullPrefix = `${basePrefix}${options.suffixPrefix ?? ""}`;
  const entries: ClientStorageEntry[] = [];
  try {
    for (let index = 0; index < storage.length; index += 1) {
      const storageKey = storage.key(index);
      if (!storageKey) continue;
      if (spec.key !== undefined && !options.suffixPrefix) {
        if (storageKey !== spec.key) continue;
        entries.push({ key: storageKey, suffix: "", value: storage.getItem(storageKey) });
        continue;
      }
      if (!storageKey.startsWith(fullPrefix)) continue;
      entries.push({
        key: storageKey,
        suffix: storageKey.slice(basePrefix.length),
        value: storage.getItem(storageKey),
      });
    }
  } catch {
    return [];
  }
  return entries;
}

export function removeStorageByPrefix(
  keyId: ClientStorageKeyId,
  options: { suffixPrefix?: string } = {},
): number {
  const spec = getStorageSpec(keyId);
  const storage = resolveBrowserStorage(spec.area);
  if (!storage) return 0;

  const basePrefix = spec.prefix ?? spec.key;
  const fullPrefix = `${basePrefix}${options.suffixPrefix ?? ""}`;
  const matchedKeys = collectMatchingKeys(storage, (storageKey) => (
    spec.key !== undefined && !options.suffixPrefix
      ? storageKey === spec.key
      : storageKey.startsWith(fullPrefix)
  ));
  return removeCollectedKeys(storage, matchedKeys);
}

export function clearLegacyUnscopedChatDrafts(): number {
  const storage = resolveBrowserStorage("local");
  if (!storage) return 0;
  const legacyKeys = collectMatchingKeys(storage, isLegacyUnscopedChatDraftKey);
  return removeCollectedKeys(storage, legacyKeys);
}

export function clearLegacyUnscopedPopoutPayloads(): number {
  const storage = resolveBrowserStorage("local");
  if (!storage) return 0;
  const legacyKeys = collectMatchingKeys(
    storage,
    (storageKey) =>
      isLegacyUnscopedPopoutPayloadKey(CHAT_IMAGE_POPOUT_PREFIX, storageKey)
      || isLegacyUnscopedPopoutPayloadKey(DRIVE_FILE_PREVIEW_POPOUT_PREFIX, storageKey),
  );
  return removeCollectedKeys(storage, legacyKeys);
}

export function clearUserScopedStorage(options: { userId?: string | null } = {}): number {
  const targetUserId = typeof options.userId === "string" && options.userId.trim() ? options.userId.trim() : null;
  let removedCount = 0;

  for (const area of ["local", "session"] as const) {
    const storage = resolveBrowserStorage(area);
    if (!storage) continue;

    const specs = (Object.values(clientStorageRegistry) as ClientStorageKeySpec[])
      .filter((spec) => spec.scope === "user" && spec.area === area);
    if (specs.length === 0) continue;

    const matchedKeys = collectMatchingKeys(storage, (storageKey) => specs.some((spec) => matchesUserScopedSpec(spec, storageKey, targetUserId)));
    removedCount += removeCollectedKeys(storage, matchedKeys);
  }

  return removedCount;
}

function matchesUserScopedSpec(spec: ClientStorageKeySpec, storageKey: string, targetUserId: string | null): boolean {
  const belongsToSpec = spec.key !== undefined
    ? storageKey === spec.key
    : storageKey.startsWith(spec.prefix);
  if (!belongsToSpec) return false;
  if (!targetUserId) return true;
  if (spec.scope !== "user" || typeof spec.matchesUser !== "function") {
    return false;
  }
  return spec.matchesUser(storageKey, targetUserId);
}

function collectMatchingKeys(storage: Storage, predicate: (storageKey: string) => boolean): string[] {
  const matched: string[] = [];
  try {
    for (let index = 0; index < storage.length; index += 1) {
      const storageKey = storage.key(index);
      if (storageKey && predicate(storageKey)) {
        matched.push(storageKey);
      }
    }
  } catch {
    return [];
  }
  return matched;
}

function removeCollectedKeys(storage: Storage, keys: string[]): number {
  let removedCount = 0;
  for (const storageKey of keys) {
    try {
      storage.removeItem(storageKey);
      removedCount += 1;
    } catch {
      // Best-effort purge; continue clearing remaining keys.
    }
  }
  return removedCount;
}

function resolveBrowserStorage(area: ClientStorageArea): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    const candidate = area === "session" ? window.sessionStorage : window.localStorage;
    return candidate ?? null;
  } catch {
    return null;
  }
}
