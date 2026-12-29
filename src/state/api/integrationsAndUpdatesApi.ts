import type { ChatIntegrationProvider } from "../../domain/chatIntegrationProvider";
import type {
  ClientReleaseInfo,
  ClientUpdateNativePlatform,
  ClientUpdateReceiptStage,
} from "../../features/client-updates/clientUpdateModel";
import type { AppNotification } from "../../types/orf";
import { apiJson, reconciliationReadOptions, type ApiEnvelope } from "./httpClient";

export type NotificationsResponse = {
  notifications: AppNotification[];
  unreadCount: number;
};
export type NotificationReadResponse = {
  notification: AppNotification;
  unreadCount: number;
};
export type NotificationsReadAllResponse = {
  updated: number;
  unreadCount: number;
};
export type ClientUpdateReleaseResponse = {
  release: ClientReleaseInfo;
};
export type PushDeviceRegistrationInput = {
  appBuild?: string | null;
  appVersion?: string | null;
  deviceLabel?: string | null;
  deviceManufacturer?: string | null;
  deviceModel?: string | null;
  googlePlayServicesAvailable?: boolean | null;
  notificationPermission?: string | null;
  osVersion?: string | null;
  platform: "android";
  sdkInt?: number | null;
  token: string;
};
export type PushRegistrationStatusInput = Omit<PushDeviceRegistrationInput, "token"> & {
  detail?: string | null;
  reason?: string | null;
  status: "starting" | "unavailable" | "permission_denied" | "registering" | "token_registered" | "registration_error";
};
export type PushDeviceRegistrationResponse = {
  deviceId: string;
  ok: true;
  pushEnabled: boolean;
};
export type GitLabOrfChatConfigStatus = {
  accessTokenConfigured: boolean;
  enabled: boolean;
  gitlabUrlConfigured: boolean;
  groupPath: string;
  hookMode: "group" | "project" | "both";
  signingTokenConfigured: boolean;
  webhookConfigured: boolean;
  webhookSecretConfigured: boolean;
  webhookUrlConfigured: boolean;
};
export type GitLabOrfChatEventType = "push" | "tag_push" | "merge_request" | "issue" | "pipeline";
export type GitLabOrfChatChannelOption = {
  displayName: string;
  id: string;
  integrationProvider: ChatIntegrationProvider | null;
  memberCount: number;
  name: string | null;
  type: "public" | "private";
};
export type GitLabOrfChatProjectOption = {
  id: string;
  path: string;
  url: string;
};
export type GitLabOrfChatSubscription = {
  channelDisplayName: string;
  channelId: string;
  channelIntegrationProvider: ChatIntegrationProvider | null;
  channelProviderConflict: boolean;
  channelType: "public" | "private";
  createdAt: string;
  enabled: boolean;
  eventTypes: GitLabOrfChatEventType[];
  gitlabGroupPath: string;
  gitlabProjectId: string | null;
  gitlabProjectPath: string | null;
  gitlabProjectUrl: string;
  id: string;
  scope: "group" | "project";
  updatedAt: string;
};
export type GitLabOrfChatSettingsData = {
  channels: GitLabOrfChatChannelOption[];
  config: GitLabOrfChatConfigStatus;
  eventTypes: GitLabOrfChatEventType[];
  gitlabProjectListError: string | null;
  projects: GitLabOrfChatProjectOption[];
  subscriptions: GitLabOrfChatSubscription[];
};

export async function getNotifications(options: { signal?: AbortSignal } = {}) {
  return apiJson<NotificationsResponse>("/api/notifications", reconciliationReadOptions(options.signal));
}

export async function markNotificationReadRequest(notificationId: string) {
  return apiJson<NotificationReadResponse>(
    `/api/notifications/${encodeURIComponent(notificationId)}/read`,
    { method: "PATCH" },
  );
}

export async function markAllNotificationsReadRequest() {
  return apiJson<NotificationsReadAllResponse>("/api/notifications/read-all", { method: "PATCH" });
}

export async function getLatestClientUpdateRelease(signal?: AbortSignal) {
  return apiJson<ClientUpdateReleaseResponse>("/api/client-updates/latest", { signal });
}

export async function getClientUpdateRelease(version: string, signal?: AbortSignal) {
  return apiJson<ClientUpdateReleaseResponse>(`/api/client-updates/releases/${encodeURIComponent(version)}`, { signal });
}

export async function recordClientUpdateReceiptRequest(input: {
  currentVersion: string;
  platform: ClientUpdateNativePlatform;
  releaseVersion: string;
  stage: ClientUpdateReceiptStage;
}) {
  return apiJson<{ ok: true }>(`/api/client-updates/releases/${encodeURIComponent(input.releaseVersion)}/receipt`, {
    body: JSON.stringify({
      currentVersion: input.currentVersion,
      platform: input.platform,
      stage: input.stage,
    }),
    method: "POST",
  });
}

export async function registerPushDeviceRequest(input: PushDeviceRegistrationInput) {
  return apiJson<PushDeviceRegistrationResponse>("/api/push/devices", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function reportPushRegistrationStatusRequest(input: PushRegistrationStatusInput) {
  return apiJson<{ ok: true; pushEnabled: boolean }>("/api/push/registration-status", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function revokePushDeviceRequest(input: Pick<PushDeviceRegistrationInput, "platform" | "token">) {
  return apiJson<{ revoked: number }>("/api/push/devices/revoke", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function getGitLabOrfChatSettings() {
  const response = await apiJson<ApiEnvelope<GitLabOrfChatSettingsData>>("/api/settings/gitlab-orf-chat");
  return response.data;
}

export async function getGitLabOrfChatChannelSubscriptions(channelId: string) {
  const response = await apiJson<ApiEnvelope<GitLabOrfChatSettingsData>>(
    `/api/chat/channels/${encodeURIComponent(channelId)}/gitlab-subscriptions`,
  );
  return response.data;
}

export async function createGitLabOrfChatChannelSubscription(input: {
  channelId: string;
  enabled?: boolean;
  eventTypes?: GitLabOrfChatEventType[];
  projectId?: string;
  projectPath?: string;
  projectUrl?: string;
  scope: "group" | "project";
}) {
  const response = await apiJson<ApiEnvelope<GitLabOrfChatSettingsData>>(
    `/api/chat/channels/${encodeURIComponent(input.channelId)}/gitlab-subscriptions`,
    {
      method: "POST",
      body: JSON.stringify({
        enabled: input.enabled,
        eventTypes: input.eventTypes,
        projectId: input.projectId,
        projectPath: input.projectPath,
        projectUrl: input.projectUrl ?? "",
        scope: input.scope,
      }),
    },
  );
  return response.data;
}

export async function updateGitLabOrfChatChannelSubscription(input: {
  channelId: string;
  enabled?: boolean;
  eventTypes?: GitLabOrfChatEventType[];
  subscriptionId: string;
}) {
  const response = await apiJson<ApiEnvelope<GitLabOrfChatSettingsData>>(
    `/api/chat/channels/${encodeURIComponent(input.channelId)}/gitlab-subscriptions/${encodeURIComponent(input.subscriptionId)}`,
    {
      method: "PATCH",
      body: JSON.stringify({
        enabled: input.enabled,
        eventTypes: input.eventTypes,
      }),
    },
  );
  return response.data;
}

export async function deleteGitLabOrfChatChannelSubscription(input: {
  channelId: string;
  subscriptionId: string;
}) {
  const response = await apiJson<ApiEnvelope<GitLabOrfChatSettingsData>>(
    `/api/chat/channels/${encodeURIComponent(input.channelId)}/gitlab-subscriptions/${encodeURIComponent(input.subscriptionId)}`,
    { method: "DELETE" },
  );
  return response.data;
}

export async function reconcileGitLabOrfChatSettings() {
  const response = await apiJson<ApiEnvelope<{ settings: GitLabOrfChatSettingsData }>>("/api/settings/gitlab-orf-chat/reconcile", {
    method: "POST",
  });
  return response.data.settings;
}
