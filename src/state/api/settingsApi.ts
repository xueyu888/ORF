import type { FilterPreferenceRecord, UserFilterPreferences } from "../../domain/settings/filterPreferences";
import {
  normalizeUserDisplayPreferences,
  type AppearanceMode,
  type UserDisplayPreferences,
  type UserDisplayPreferencesPatch,
} from "../../domain/settings/personalPreferences";
import {
  normalizeVisualBackgroundConfig,
  type VisualBackgroundConfig,
  type VisualBackgroundScene,
} from "../../domain/settings/visualBackgrounds";
import { cacheConfirmedDisplayPreferences } from "../../features/display/displayCache";
import { readPersonalPreferencesWithRetry } from "../../utils/personalPreferences";
import {
  getActiveAuthSessionSnapshot,
  isAuthSessionSnapshotCurrent,
  type AuthSessionSnapshot,
} from "../authSessionGuard";
import {
  loadReadModel,
  readModelSnapshot,
  removeReadModel,
  removeReadModelPrefix,
  setReadModelSnapshot,
  subscribeReadModel,
} from "../readModelCache";
import { ApiError, apiJson, type ApiEnvelope } from "./httpClient";

export type {
  VisualBackgroundConfig,
  VisualBackgroundCrop,
  VisualBackgroundFitMode,
  VisualBackgroundMode,
  VisualBackgroundScene,
  VisualBackgroundSwitchOrder,
  VisualBackgroundSwitchTrigger,
} from "../../domain/settings/visualBackgrounds";

export type VisualBackgroundImage = {
  id: string;
  scene: VisualBackgroundScene;
  fileName: string;
  url: string;
  fileKey: string;
  mimeType: string;
  fileSize: number;
  isDefault: boolean;
  createdAt?: string;
  community?: {
    shareId: string;
    state: "active" | "withdrawn";
    role: "community-copy" | "shared-source";
    canWithdraw: boolean;
  };
};
export type VisualBackgroundsData = {
  scene: VisualBackgroundScene;
  config: VisualBackgroundConfig;
  list: VisualBackgroundImage[];
};
export type ChatSettingsData = {
  attachmentMaxBytes: number;
  infrastructureMaxBytes: number;
};
export type FeedbackSettingsData = ChatSettingsData;
export type UserPreferences = {
  userId: string;
  defaultLandingPath: string | null;
  sidebarCollapsed: boolean | null;
  sidebarWidth: number;
  appearanceMode: AppearanceMode;
  display: UserDisplayPreferences;
  filterPreferences: UserFilterPreferences;
  backgrounds: Partial<Record<VisualBackgroundScene, VisualBackgroundConfig | null>>;
  notificationDisplay: {
    toastEnabled: boolean;
  };
};
export type UserPreferencesPatch = Partial<
  Pick<UserPreferences, "defaultLandingPath" | "sidebarCollapsed" | "sidebarWidth" | "appearanceMode" | "backgrounds">
> & {
  display?: UserDisplayPreferencesPatch;
  filterPreferences?: Record<string, FilterPreferenceRecord | null>;
  notificationDisplay?: Partial<UserPreferences["notificationDisplay"]>;
};
export type UserPreferencesRequestOptions = {
  force?: boolean;
  userId?: string | null;
};
export type PersonalBackgroundsData = VisualBackgroundsData & {
  preferences: UserPreferences;
};

const USER_PREFERENCES_KEY_PREFIX = "settings.userPreferences:";
const USER_PREFERENCES_ANONYMOUS_INFLIGHT_KEY = "api:settings.userPreferences";
const userPreferenceWrites = new WeakMap<AuthSessionSnapshot, Promise<void>>();
export const USER_PREFERENCES_SESSION_MISMATCH_MESSAGE =
  "当前账号会话与服务端返回不一致，请刷新页面后重试";

export class UserPreferencesSessionMismatchError extends ApiError {
  readonly actualUserId: string;
  readonly expectedUserId: string;

  constructor(expectedUserId: string, actualUserId: string) {
    super(
      409,
      "/api/settings/personal/preferences",
      USER_PREFERENCES_SESSION_MISMATCH_MESSAGE,
    );
    this.name = "UserPreferencesSessionMismatchError";
    this.expectedUserId = expectedUserId;
    this.actualUserId = actualUserId;
  }
}

export function isUserPreferencesSessionMismatchError(error: unknown): boolean {
  return error instanceof UserPreferencesSessionMismatchError;
}

function userPreferencesReadModelKey(userId: string) {
  return `${USER_PREFERENCES_KEY_PREFIX}${userId}`;
}

export function getConfirmedUserPreferences(userId: string | null) {
  return userId ? readModelSnapshot<UserPreferences>(userPreferencesReadModelKey(userId)) : undefined;
}

export function subscribeUserPreferences(userId: string, listener: () => void) {
  return subscribeReadModel(userPreferencesReadModelKey(userId), listener);
}

function normalizeVisualBackgroundsData<T extends VisualBackgroundsData>(data: T): T {
  return {
    ...data,
    config: normalizeVisualBackgroundConfig(data.config),
  };
}

function normalizeUserPreferencesPayload(preferences: UserPreferences): UserPreferences {
  return {
    ...preferences,
    display: normalizeUserDisplayPreferences(preferences.display),
    backgrounds: Object.fromEntries(
      Object.entries(preferences.backgrounds ?? {}).map(([scene, config]) => [
        scene,
        config ? normalizeVisualBackgroundConfig(config) : null,
      ]),
    ) as UserPreferences["backgrounds"],
  };
}

function assertPreferencesSession(session: AuthSessionSnapshot) {
  if (!isAuthSessionSnapshotCurrent(session)) {
    throw new ApiError(409, "/api/settings/personal/preferences", "登录会话已变更，请刷新后重试");
  }
}

function assertPreferencesOwner(expected: string | null, actual: string) {
  if (expected !== null && expected !== actual) {
    throw new UserPreferencesSessionMismatchError(expected, actual);
  }
}

export async function getVisualBackgrounds(scene: VisualBackgroundScene) {
  const response = await apiJson<ApiEnvelope<VisualBackgroundsData>>(
    `/api/settings/visual/backgrounds?scene=${encodeURIComponent(scene)}`,
  );
  return normalizeVisualBackgroundsData(response.data);
}

export async function getChatSettings() {
  const response = await apiJson<ApiEnvelope<ChatSettingsData>>("/api/settings/chat");
  return response.data;
}

export async function saveChatSettings(input: Pick<ChatSettingsData, "attachmentMaxBytes">) {
  const response = await apiJson<ApiEnvelope<ChatSettingsData>>("/api/settings/chat", {
    method: "PUT",
    body: JSON.stringify(input),
  });
  return response.data;
}

export async function getFeedbackSettings() {
  const response = await apiJson<ApiEnvelope<FeedbackSettingsData>>("/api/settings/feedback");
  return response.data;
}

export async function saveFeedbackSettings(input: Pick<FeedbackSettingsData, "attachmentMaxBytes">) {
  const response = await apiJson<ApiEnvelope<FeedbackSettingsData>>("/api/settings/feedback", {
    method: "PUT",
    body: JSON.stringify(input),
  });
  return response.data;
}

export async function uploadVisualBackground(scene: VisualBackgroundScene, file: File) {
  const formData = new FormData();
  formData.set("scene", scene);
  formData.set("file", file);

  const response = await apiJson<ApiEnvelope<VisualBackgroundImage>>("/api/settings/visual/backgrounds", {
    method: "POST",
    body: formData,
  });
  return response.data;
}

export async function setDefaultVisualBackground(id: string) {
  const response = await apiJson<ApiEnvelope<{ id: string; scene: VisualBackgroundScene; config: VisualBackgroundConfig; isDefault: boolean }>>(
    `/api/settings/visual/backgrounds/${encodeURIComponent(id)}/default`,
    { method: "PUT" },
  );
  return response.data;
}

export async function saveVisualBackgroundConfig(scene: VisualBackgroundScene, config: VisualBackgroundConfig) {
  const response = await apiJson<ApiEnvelope<{ scene: VisualBackgroundScene; config: VisualBackgroundConfig }>>(
    "/api/settings/visual/background-config",
    {
      method: "PUT",
      body: JSON.stringify({ scene, config }),
    },
  );
  return response.data;
}

export function invalidateUserPreferencesCache(userId?: string | null) {
  removeReadModel(USER_PREFERENCES_ANONYMOUS_INFLIGHT_KEY);
  if (userId) {
    removeReadModel(userPreferencesReadModelKey(userId));
    return;
  }
  removeReadModelPrefix(USER_PREFERENCES_KEY_PREFIX);
}

export async function getUserPreferences(options: UserPreferencesRequestOptions = {}) {
  const session = getActiveAuthSessionSnapshot();
  const userId = options.userId || session.userId;
  if (userId) assertPreferencesOwner(session.userId, userId);
  const key = userId ? userPreferencesReadModelKey(userId) : USER_PREFERENCES_ANONYMOUS_INFLIGHT_KEY;
  async function fetchPreferences() {
    const response = await readPersonalPreferencesWithRetry(() => {
      assertPreferencesSession(session);
      return apiJson<ApiEnvelope<UserPreferences>>("/api/settings/personal/preferences", { cache: "no-store" });
    });
    assertPreferencesSession(session);
    assertPreferencesOwner(userId, response.data.userId);
    return normalizeUserPreferencesPayload(response.data);
  }
  const data = await loadReadModel(key, fetchPreferences, {
    force: options.force,
    maxAgeMs: userId ? Number.POSITIVE_INFINITY : -1,
  });
  assertPreferencesSession(session);
  if (!userId && readModelSnapshot(key) === data) {
    removeReadModel(key);
    setReadModelSnapshot(userPreferencesReadModelKey(data.userId), data);
  }
  // A PUT may have replaced the read slot while the GET was still in flight.
  const confirmed = getConfirmedUserPreferences(data.userId);
  if (!confirmed) throw new ApiError(409, "/api/settings/personal/preferences", "个人设置已失效，请重试");
  if (userId) cacheConfirmedDisplayPreferences(userId, confirmed.display);
  return confirmed;
}

export async function saveUserPreferences(input: UserPreferencesPatch) {
  const session = getActiveAuthSessionSnapshot();
  const body = JSON.stringify(input);
  const previous = userPreferenceWrites.get(session) ?? Promise.resolve();
  const pending = previous.then(async () => {
    assertPreferencesSession(session);
    const response = await apiJson<ApiEnvelope<UserPreferences>>("/api/settings/personal/preferences", {
      method: "PUT",
      body,
    });
    assertPreferencesSession(session);
    assertPreferencesOwner(session.userId, response.data.userId);
    const saved = normalizeUserPreferencesPayload(response.data);
    removeReadModel(USER_PREFERENCES_ANONYMOUS_INFLIGHT_KEY);
    cacheConfirmedDisplayPreferences(saved.userId, saved.display);
    return setReadModelSnapshot(userPreferencesReadModelKey(saved.userId), saved);
  });
  userPreferenceWrites.set(session, pending.then(() => undefined, () => undefined));
  return pending;
}

export async function getPersonalBackgrounds(scene: VisualBackgroundScene = "sidebar_background") {
  const response = await apiJson<ApiEnvelope<PersonalBackgroundsData>>(
    `/api/settings/personal/backgrounds?scene=${encodeURIComponent(scene)}`,
    { cache: "no-store" },
  );
  return {
    ...normalizeVisualBackgroundsData(response.data),
    preferences: normalizeUserPreferencesPayload(response.data.preferences),
  };
}

export async function uploadPersonalBackground(scene: VisualBackgroundScene, file: File) {
  const formData = new FormData();
  formData.set("scene", scene);
  formData.set("file", file);

  const response = await apiJson<ApiEnvelope<VisualBackgroundImage>>("/api/settings/personal/backgrounds", {
    method: "POST",
    body: formData,
  });
  return response.data;
}

export async function deletePersonalBackground(id: string) {
  const response = await apiJson<ApiEnvelope<{ id: string }>>(
    `/api/settings/personal/backgrounds/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
  return response.data;
}

export async function sharePersonalBackground(id: string) {
  const response = await apiJson<ApiEnvelope<VisualBackgroundImage>>(
    `/api/settings/personal/backgrounds/${encodeURIComponent(id)}/community-share`,
    { method: "POST" },
  );
  return response.data;
}

export async function withdrawCommunityBackground(shareId: string) {
  const response = await apiJson<ApiEnvelope<{ id: string; shareId: string; withdrawnAt: string }>>(
    `/api/settings/community-backgrounds/${encodeURIComponent(shareId)}/withdraw`,
    { method: "POST" },
  );
  return response.data;
}
