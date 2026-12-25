import type { FilterPreferenceRecord, UserFilterPreferences } from "../../domain/settings/filterPreferences";
import type { AppearanceMode, UserDisplayPreferences } from "../../domain/settings/personalPreferences";
import {
  normalizeVisualBackgroundConfig,
  type VisualBackgroundConfig,
  type VisualBackgroundScene,
} from "../../domain/settings/visualBackgrounds";
import { readPersonalPreferencesWithRetry } from "../../utils/personalPreferences";
import {
  getActiveAuthSessionSnapshot,
  isAuthSessionSnapshotCurrent,
} from "../authSessionGuard";
import {
  dedupeInFlightReadModel,
  loadReadModel,
  removeReadModel,
  removeReadModelPrefix,
  setReadModelSnapshot,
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
  Pick<UserPreferences, "defaultLandingPath" | "sidebarCollapsed" | "sidebarWidth" | "appearanceMode" | "display" | "backgrounds">
> & {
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

function normalizeVisualBackgroundsData<T extends VisualBackgroundsData>(data: T): T {
  return {
    ...data,
    config: normalizeVisualBackgroundConfig(data.config),
  };
}

function normalizeUserPreferencesPayload(preferences: UserPreferences): UserPreferences {
  return {
    ...preferences,
    backgrounds: Object.fromEntries(
      Object.entries(preferences.backgrounds ?? {}).map(([scene, config]) => [
        scene,
        config ? normalizeVisualBackgroundConfig(config) : null,
      ]),
    ) as UserPreferences["backgrounds"],
  };
}

async function fetchUserPreferencesFromApi() {
  const response = await readPersonalPreferencesWithRetry(
    () => apiJson<ApiEnvelope<UserPreferences>>("/api/settings/personal/preferences", { cache: "no-store" }),
  );
  return normalizeUserPreferencesPayload(response.data);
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
  if (userId) {
    removeReadModel(userPreferencesReadModelKey(userId));
    return;
  }
  removeReadModelPrefix(USER_PREFERENCES_KEY_PREFIX);
  removeReadModel(USER_PREFERENCES_ANONYMOUS_INFLIGHT_KEY);
}

export async function getUserPreferences(options: UserPreferencesRequestOptions = {}) {
  const expectedUserId = options.userId ?? null;
  const capturedSession = getActiveAuthSessionSnapshot();
  if (expectedUserId) {
    return loadReadModel(
      userPreferencesReadModelKey(expectedUserId),
      async () => {
        const preferences = await fetchUserPreferencesFromApi();
        if (!isAuthSessionSnapshotCurrent(capturedSession)) {
          throw new ApiError(409, "/api/settings/personal/preferences", "登录会话已变更，请刷新后重试");
        }
        if (preferences.userId !== expectedUserId) {
          throw new UserPreferencesSessionMismatchError(expectedUserId, preferences.userId);
        }
        return preferences;
      },
      { force: options.force, maxAgeMs: Number.POSITIVE_INFINITY },
    );
  }

  const preferences = await dedupeInFlightReadModel(USER_PREFERENCES_ANONYMOUS_INFLIGHT_KEY, fetchUserPreferencesFromApi);
  if (
    isAuthSessionSnapshotCurrent(capturedSession) &&
    (capturedSession.userId === null || preferences.userId === capturedSession.userId)
  ) {
    setReadModelSnapshot(userPreferencesReadModelKey(preferences.userId), preferences);
  }
  return preferences;
}

export async function saveUserPreferences(input: UserPreferencesPatch) {
  const capturedSession = getActiveAuthSessionSnapshot();
  const response = await apiJson<ApiEnvelope<UserPreferences>>("/api/settings/personal/preferences", {
    method: "PUT",
    body: JSON.stringify(input),
  });
  const normalized = normalizeUserPreferencesPayload(response.data);
  if (!isAuthSessionSnapshotCurrent(capturedSession)) {
    return normalized;
  }
  if (capturedSession.userId !== null && normalized.userId !== capturedSession.userId) {
    throw new UserPreferencesSessionMismatchError(capturedSession.userId, normalized.userId);
  }
  removeReadModel(USER_PREFERENCES_ANONYMOUS_INFLIGHT_KEY);
  setReadModelSnapshot(userPreferencesReadModelKey(normalized.userId), normalized);
  return normalized;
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
