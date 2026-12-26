import type {
  ChatDriveLink,
  ChatMessage,
  DriveBootstrap,
  DriveContextType,
  DriveFileVersion,
  DriveNode,
  DriveNodeDetails,
  DrivePreviewKind,
  DriveSearchContextFilter,
  DriveSearchScope,
  DriveSearchSource,
  DriveSearchStatus,
  DriveSearchType,
  DriveSearchUpdatedRange,
  LegacyDriveContextOption,
} from "../../types/orf";
import { apiJson, uploadFormDataJson, type ApiUploadProgress } from "./httpClient";

export type DriveBootstrapResponse = {
  status?: "ok";
  drive: DriveBootstrap;
};
export type ChatDriveBootstrapResponse = {
  status?: "ok";
  drive: DriveBootstrap;
  links: ChatDriveLink[];
};
export type DriveChildrenResponse = {
  status?: "ok";
  children: DriveNode[];
  parentNodeId: string;
};
export type DriveSearchResponse = {
  status?: "ok";
  nodes: DriveNode[];
};
export type DriveNodeResponse = {
  status?: "ok";
  announcementMessage?: ChatMessage | null;
  node: DriveNode;
};
export type DriveNodeDetailsResponse = {
  status?: "ok";
  details: DriveNodeDetails;
};
export type DriveNodeRestoreResponse = {
  status?: "ok";
  node: DriveNode;
  restoredNodeIds: string[];
};
export type DriveFileVersionsResponse = {
  status?: "ok";
  versions: DriveFileVersion[];
};
export type DriveVersionMutationResponse = {
  status?: "ok";
  node: DriveNode;
  versions: DriveFileVersion[];
};

export async function getDriveBootstrap() {
  return apiJson<DriveBootstrapResponse>("/api/drive");
}

export async function getLegacyDriveContextOptions(signal: AbortSignal) {
  const result = await apiJson<{ options: LegacyDriveContextOption[] }>("/api/drive/legacy-contexts", { signal });
  return result.options;
}

export async function getChatDriveBootstrap(channelId: string) {
  return apiJson<ChatDriveBootstrapResponse>(`/api/chat/channels/${encodeURIComponent(channelId)}/drive`);
}

export async function getDriveChildren(input: { parentNodeId: string }) {
  return apiJson<DriveChildrenResponse>(
    `/api/drive/nodes/${encodeURIComponent(input.parentNodeId)}/children`,
  );
}

export async function searchDriveRequest(input: {
  contextId?: string;
  contextType?: DriveSearchContextFilter;
  limit?: number;
  previewKind?: DrivePreviewKind | "all";
  query?: string;
  scope?: DriveSearchScope;
  signal?: AbortSignal;
  source?: DriveSearchSource;
  status?: DriveSearchStatus;
  type?: DriveSearchType;
  updated?: DriveSearchUpdatedRange;
  uploaderId?: string;
}) {
  const query = new URLSearchParams();
  if (input.query?.trim()) query.set("q", input.query.trim());
  if (input.type) query.set("type", input.type);
  if (input.scope) query.set("scope", input.scope);
  if (input.status) query.set("status", input.status);
  if (input.previewKind) query.set("previewKind", input.previewKind);
  if (input.source) query.set("source", input.source);
  if (input.uploaderId) query.set("uploaderId", input.uploaderId);
  if (input.updated) query.set("updated", input.updated);
  if (input.contextId) query.set("contextId", input.contextId);
  if (input.contextType) query.set("contextType", input.contextType);
  if (input.limit) query.set("limit", String(input.limit));
  const suffix = query.toString() ? `?${query.toString()}` : "";
  return apiJson<DriveSearchResponse>(`/api/drive/search${suffix}`, { signal: input.signal });
}

export async function getDriveTrashRequest() {
  return apiJson<DriveSearchResponse>("/api/drive/trash");
}

function contextFilterQuery(type?: DriveContextType) {
  return type ? `?contextFilter=${encodeURIComponent(type)}` : "";
}

export async function getDriveNodeDetailsRequest(input: { nodeId: string; contextFilter?: DriveContextType }) {
  return apiJson<DriveNodeDetailsResponse>(
    `/api/drive/nodes/${encodeURIComponent(input.nodeId)}/details${contextFilterQuery(input.contextFilter)}`,
  );
}

export async function createDriveFolderRequest(input: { name: string; parentNodeId: string }) {
  return apiJson<DriveNodeResponse>("/api/drive/folders", {
    method: "POST",
    body: JSON.stringify({
      name: input.name,
      parentNodeId: input.parentNodeId,
    }),
  });
}

export async function uploadDriveRequest(input: {
  contextLink?: { contextId: string; contextType: DriveContextType; label?: string | null };
  file: File;
  onProgress?: (progress: ApiUploadProgress) => void;
  parentNodeId: string;
}) {
  const formData = new FormData();
  formData.set("parentNodeId", input.parentNodeId);
  if (input.contextLink) {
    formData.set("contextId", input.contextLink.contextId);
    formData.set("contextType", input.contextLink.contextType);
    if (input.contextLink.label) formData.set("contextLabel", input.contextLink.label);
  }
  formData.set("file", input.file);
  return uploadFormDataJson<DriveNodeResponse>(
    "/api/drive/upload",
    formData,
    { onProgress: input.onProgress },
  );
}

export async function uploadChatDriveFileRequest(input: {
  channelId: string;
  file: File;
  onProgress?: (progress: ApiUploadProgress) => void;
  parentNodeId: string;
}) {
  const formData = new FormData();
  formData.set("parentNodeId", input.parentNodeId);
  formData.set("file", input.file);
  return uploadFormDataJson<DriveNodeResponse>(
    `/api/chat/channels/${encodeURIComponent(input.channelId)}/drive/upload`,
    formData,
    { onProgress: input.onProgress },
  );
}

export async function deleteDriveNodeRequest(input: { nodeId: string }) {
  return apiJson<{ status?: "ok"; deletedNodeIds: string[] }>(
    `/api/drive/nodes/${encodeURIComponent(input.nodeId)}`,
    { method: "DELETE" },
  );
}

export async function restoreDriveNodeRequest(input: { nodeId: string }) {
  return apiJson<DriveNodeRestoreResponse>(
    `/api/drive/nodes/${encodeURIComponent(input.nodeId)}/restore`,
    { method: "POST" },
  );
}

export async function getDriveFileVersionsRequest(input: { fileId: string }) {
  return apiJson<DriveFileVersionsResponse>(
    `/api/drive/files/${encodeURIComponent(input.fileId)}/versions`,
  );
}

export async function uploadDriveFileVersionRequest(input: {
  file: File;
  fileId: string;
  onProgress?: (progress: ApiUploadProgress) => void;
}) {
  const formData = new FormData();
  formData.set("file", input.file);
  return uploadFormDataJson<DriveVersionMutationResponse>(
    `/api/drive/files/${encodeURIComponent(input.fileId)}/versions`,
    formData,
    { onProgress: input.onProgress },
  );
}

export async function restoreDriveFileVersionRequest(input: { fileId: string; versionId: string }) {
  return apiJson<DriveVersionMutationResponse>(
    `/api/drive/files/${encodeURIComponent(input.fileId)}/versions/${encodeURIComponent(input.versionId)}/restore`,
    { method: "POST" },
  );
}

export async function addDriveContextLinkRequest(input: {
  contextFilter?: DriveContextType;
  contextId: string;
  contextType: DriveContextType;
  label?: string | null;
  nodeId: string;
}) {
  return apiJson<DriveNodeDetailsResponse>(
    `/api/drive/nodes/${encodeURIComponent(input.nodeId)}/context-links${contextFilterQuery(input.contextFilter)}`,
    {
      method: "POST",
      body: JSON.stringify({
        contextId: input.contextId,
        contextType: input.contextType,
        label: input.label ?? null,
      }),
    },
  );
}

export async function deleteDriveContextLinkRequest(input: { linkId: string; nodeId: string; contextFilter?: DriveContextType }) {
  return apiJson<DriveNodeDetailsResponse>(
    `/api/drive/nodes/${encodeURIComponent(input.nodeId)}/context-links/${encodeURIComponent(input.linkId)}${contextFilterQuery(input.contextFilter)}`,
    { method: "DELETE" },
  );
}

export async function addChatDriveLinkRequest(input: {
  channelId: string;
  isDefaultUploadTarget?: boolean;
  label?: string | null;
  nodeId: string;
}) {
  return apiJson<ChatDriveBootstrapResponse>(`/api/chat/channels/${encodeURIComponent(input.channelId)}/drive/links`, {
    method: "POST",
    body: JSON.stringify({
      isDefaultUploadTarget: input.isDefaultUploadTarget,
      label: input.label,
      nodeId: input.nodeId,
    }),
  });
}

export async function updateChatDriveLinkRequest(input: {
  channelId: string;
  isDefaultUploadTarget?: boolean;
  label?: string | null;
  linkId: string;
}) {
  return apiJson<ChatDriveBootstrapResponse>(
    `/api/chat/channels/${encodeURIComponent(input.channelId)}/drive/links/${encodeURIComponent(input.linkId)}`,
    {
      method: "PATCH",
      body: JSON.stringify({
        isDefaultUploadTarget: input.isDefaultUploadTarget,
        label: input.label,
      }),
    },
  );
}

export async function deleteChatDriveLinkRequest(input: { channelId: string; linkId: string }) {
  return apiJson<ChatDriveBootstrapResponse>(
    `/api/chat/channels/${encodeURIComponent(input.channelId)}/drive/links/${encodeURIComponent(input.linkId)}`,
    { method: "DELETE" },
  );
}
