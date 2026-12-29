import type { ChatMessageSendRequest } from "../../domain/chatMessageSend";
import type { ChatSyncResponse } from "../../domain/chatSync";
import type {
  ChatAttachment,
  ChatBootstrap,
  ChatChannel,
  ChatChannelType,
  ChatMessage,
  ChatMessageContext,
  ChatMessagePageCursor,
  ChatPollSelectionMode,
  ChatPollVisibility,
  ChatSearchResult,
  ChatThread,
  ChatThreadSummary,
  ChatUnreadSummary,
  ChatUnreadTarget,
  ChatUser,
  ProjectChatChannel,
} from "../../types/orf";
import { dedupeInFlightReadModel } from "../readModelCache";
import { apiJson, reconciliationReadOptions, uploadFormDataJson, type ApiUploadProgress } from "./httpClient";

export type ChatBootstrapResponse = ChatBootstrap;
export type ChatUsersResponse = { status?: "ok"; users: ChatUser[] };
export type ChatUnreadSummaryResponse = ChatUnreadSummary;
export type ChatSyncApiResponse = ChatSyncResponse;
export type ChatMessagesResponse = {
  anchorFound?: boolean;
  hasMore?: boolean;
  messages: ChatMessage[];
  nextBefore?: ChatMessagePageCursor | null;
  status?: "ok";
};
export type ChatMessageContextResponse = { status?: "ok" } & ChatMessageContext;
export type ChatUnreadTargetResponse = { status?: "ok"; target: ChatUnreadTarget };
export type ChatChannelResponse = { status?: "ok"; channel: ChatChannel };
export type ChatChannelReadStateResponse = ChatChannelResponse & {
  lastReadOrderKey?: string | null;
  readStateVersion?: string | null;
};
export type ProjectChatChannelsResponse = { status?: "ok"; channels: ProjectChatChannel[] };
export type ChatNullableChannelResponse = { status?: "ok"; channel: ChatChannel | null };
export type ChatMessageResponse = { status?: "ok"; channel?: ChatChannel; message: ChatMessage };
export type ChatThreadResponse = { status?: "ok"; channel?: ChatChannel; thread: ChatThread };
export type ChatThreadsResponse = { status?: "ok"; threads: ChatThreadSummary[] };
export type ChatAttachmentUploadResponse = { status?: "ok"; attachment: ChatAttachment };
export type ChatMentionableUsersResponse = { status?: "ok"; users: ChatUser[] };
export type ChatSearchResponse = { status?: "ok"; results: ChatSearchResult[] };

// Stamp the actual HTTP read inside both deduplication layers. Callers sharing
// a response share its start order. Reading a cached value never renews it.
type ChatReadResponse = ChatBootstrapResponse | ChatMessagesResponse | ChatMessageContextResponse | ChatUnreadTargetResponse;
const readStarts = new WeakMap<ChatReadResponse, number>();
let readSequence = 0;

export function nextChatReadSequence() {
  return ++readSequence;
}

export function chatReadStartedAt(response: ChatReadResponse) {
  return readStarts.get(response) ?? 0;
}

export type ChatChannelReadProof = { channel: ChatChannel | null; startedAt: number };

export function chatChannelReadProof(data: ChatBootstrapResponse, channelId: string): ChatChannelReadProof {
  return { channel: data.channels.find(channel => channel.id === channelId) ?? null, startedAt: chatReadStartedAt(data) };
}

async function readChatPage<T extends ChatReadResponse>(path: string, signal?: AbortSignal) {
  const startedAt = nextChatReadSequence();
  const response = await apiJson<T>(path, reconciliationReadOptions(signal));
  readStarts.set(response, startedAt);
  return response;
}

export async function getChatBootstrap(options: { fresh?: boolean; signal?: AbortSignal } = {}) {
  const load = () => readChatPage<ChatBootstrapResponse>("/api/chat/bootstrap", options.signal);
  return options.fresh ? load() : dedupeInFlightReadModel("api:chat.bootstrap", load);
}

export async function getChatSync(input: {
  cursor?: string;
  limit?: number;
  permissionFingerprint?: string;
  protocolVersion: number;
  signal?: AbortSignal;
}) {
  const query = new URLSearchParams({ protocolVersion: String(input.protocolVersion) });
  if (input.cursor !== undefined) query.set("cursor", input.cursor);
  if (input.limit !== undefined) query.set("limit", String(input.limit));
  if (input.permissionFingerprint !== undefined) query.set("permissionFingerprint", input.permissionFingerprint);
  return apiJson<ChatSyncApiResponse>(`/api/chat/sync?${query.toString()}`, reconciliationReadOptions(input.signal));
}

export async function getChatUsers() {
  return dedupeInFlightReadModel("api:chat.users", () => apiJson<ChatUsersResponse>("/api/chat/users"));
}

export async function getChatMessages(input: {
  before?: string;
  beforeId?: string;
  channelId: string;
  limit?: number;
  signal?: AbortSignal;
}) {
  const query = new URLSearchParams();
  if (input.before) query.set("before", input.before);
  if (input.beforeId) query.set("beforeId", input.beforeId);
  if (input.limit) query.set("limit", String(input.limit));
  const suffix = query.toString() ? `?${query.toString()}` : "";
  return readChatPage<ChatMessagesResponse>(
    `/api/chat/channels/${encodeURIComponent(input.channelId)}/messages${suffix}`,
    input.signal,
  );
}

export async function getChatMessage(input: { channelId: string; messageId: string; signal?: AbortSignal }) {
  return apiJson<{ message: ChatMessage }>(
    `/api/chat/channels/${encodeURIComponent(input.channelId)}/messages/${encodeURIComponent(input.messageId)}`,
    reconciliationReadOptions(input.signal),
  );
}

export async function getChatMessageContext(input: {
  channelId: string;
  limit?: number;
  messageId: string;
  signal?: AbortSignal;
}) {
  const query = new URLSearchParams();
  if (input.limit) query.set("limit", String(input.limit));
  const suffix = query.toString() ? `?${query.toString()}` : "";
  return readChatPage<ChatMessageContextResponse>(
    `/api/chat/channels/${encodeURIComponent(input.channelId)}/messages/${encodeURIComponent(input.messageId)}/context${suffix}`,
    input.signal,
  );
}

export async function getChatUnreadTarget(input: {
  anchor?: {
    lastReadAt?: string | null;
    lastReadMessageId?: string | null;
    lastReadOrderKey?: string | null;
    manuallyUnread: boolean;
  } | null;
  channelId: string;
  limit?: number;
  signal?: AbortSignal;
  surface: "main" | "threadMention";
}) {
  const query = new URLSearchParams({ surface: input.surface });
  if (input.limit) query.set("limit", String(input.limit));
  if (input.anchor) {
    query.set("lastReadAt", input.anchor.lastReadAt ?? "");
    if (input.anchor.lastReadOrderKey) query.set("lastReadOrderKey", input.anchor.lastReadOrderKey);
    if (input.anchor.lastReadMessageId) query.set("lastReadMessageId", input.anchor.lastReadMessageId);
    query.set("manuallyUnread", input.anchor.manuallyUnread ? "true" : "false");
  }
  return readChatPage<ChatUnreadTargetResponse>(
    `/api/chat/channels/${encodeURIComponent(input.channelId)}/unread-target?${query.toString()}`,
    input.signal,
  );
}

export async function createChatChannel(input: {
  displayName: string;
  header?: string;
  memberUserIds?: string[];
  name?: string;
  projectId?: string | null;
  purpose?: string;
  type: "public" | "private";
}) {
  return apiJson<ChatChannelResponse>("/api/chat/channels", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function getProjectChatChannels(projectId: string) {
  const query = new URLSearchParams({ projectId });
  return apiJson<ProjectChatChannelsResponse>(`/api/chat/project-channels?${query.toString()}`);
}

export async function openChatConversation(userIds: string[]) {
  return apiJson<ChatChannelResponse>("/api/chat/direct", {
    method: "POST",
    body: JSON.stringify({ userIds }),
  });
}

export async function updateChatChannelRequest(
  channelId: string,
  input: Partial<Pick<ChatChannel, "displayName" | "header" | "purpose">> & {
    favorite?: boolean;
    muted?: boolean;
    name?: string;
    projectId?: string | null;
  },
) {
  return apiJson<ChatChannelResponse>(`/api/chat/channels/${encodeURIComponent(channelId)}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export async function archiveChatChannelRequest(channelId: string) {
  return apiJson<{ status?: "ok"; channelId: string }>(`/api/chat/channels/${encodeURIComponent(channelId)}`, { method: "DELETE" });
}

export async function addChatChannelMembersRequest(channelId: string, userIds: string[]) {
  return apiJson<ChatChannelResponse>(`/api/chat/channels/${encodeURIComponent(channelId)}/members`, {
    method: "POST",
    body: JSON.stringify({ userIds }),
  });
}

export async function removeChatChannelMemberRequest(channelId: string, userId: string) {
  return apiJson<ChatNullableChannelResponse>(
    `/api/chat/channels/${encodeURIComponent(channelId)}/members/${encodeURIComponent(userId)}`,
    { method: "DELETE" },
  );
}

export async function sendChatMessageRequest(input: ChatMessageSendRequest) {
  return apiJson<ChatMessageResponse & ChatChannelResponse>(`/api/chat/channels/${encodeURIComponent(input.channelId)}/messages`, {
    method: "POST",
    body: JSON.stringify({
      messageId: input.messageId,
      body: input.body,
      attachmentIds: input.attachmentIds ?? [],
      parentMessageId: input.parentMessageId ?? null,
      requireAcknowledgement: input.requireAcknowledgement ?? false,
      rootMessageId: input.rootMessageId ?? null,
    }),
  });
}

export async function createChatPollRequest(input: {
  channelId: string;
  options: string[];
  question: string;
  selectionMode: ChatPollSelectionMode;
  visibility: ChatPollVisibility;
}) {
  return apiJson<ChatMessageResponse & ChatChannelResponse>(`/api/chat/channels/${encodeURIComponent(input.channelId)}/polls`, {
    method: "POST",
    body: JSON.stringify({
      options: input.options,
      question: input.question,
      selectionMode: input.selectionMode,
      visibility: input.visibility,
    }),
  });
}

export async function setChatPollVoteRequest(input: {
  channelId: string;
  messageId: string;
  optionIds: string[];
}) {
  return apiJson<ChatMessageResponse & ChatChannelResponse>(
    `/api/chat/channels/${encodeURIComponent(input.channelId)}/messages/${encodeURIComponent(input.messageId)}/poll/vote`,
    { method: "PUT", body: JSON.stringify({ optionIds: input.optionIds }) },
  );
}

export async function closeChatPollRequest(input: { channelId: string; messageId: string }) {
  return apiJson<ChatMessageResponse & ChatChannelResponse>(
    `/api/chat/channels/${encodeURIComponent(input.channelId)}/messages/${encodeURIComponent(input.messageId)}/poll/close`,
    { method: "POST" },
  );
}

export async function updateChatMessageRequest(input: { body: string; channelId: string; messageId: string }) {
  return apiJson<ChatMessageResponse>(
    `/api/chat/channels/${encodeURIComponent(input.channelId)}/messages/${encodeURIComponent(input.messageId)}`,
    {
      method: "PATCH",
      body: JSON.stringify({ body: input.body }),
    },
  );
}

export async function deleteChatMessageRequest(input: { channelId: string; messageId: string }) {
  return apiJson<ChatMessageResponse>(
    `/api/chat/channels/${encodeURIComponent(input.channelId)}/messages/${encodeURIComponent(input.messageId)}`,
    { method: "DELETE" },
  );
}

export async function requestChatMessageAcknowledgementRequest(input: { channelId: string; messageId: string }) {
  return apiJson<ChatMessageResponse & ChatChannelResponse>(
    `/api/chat/channels/${encodeURIComponent(input.channelId)}/messages/${encodeURIComponent(input.messageId)}/acknowledgement`,
    { method: "POST" },
  );
}

export async function setChatReactionRequest(input: { channelId: string; emojiName: string; messageId: string; reacting: boolean }) {
  const path = `/api/chat/channels/${encodeURIComponent(input.channelId)}/messages/${encodeURIComponent(input.messageId)}/reactions`;
  if (input.reacting) {
    return apiJson<ChatMessageResponse>(path, {
      method: "POST",
      body: JSON.stringify({ emojiName: input.emojiName }),
    });
  }
  return apiJson<ChatMessageResponse>(`${path}/${encodeURIComponent(input.emojiName)}`, { method: "DELETE" });
}

export async function setChatMessagePinRequest(input: { channelId: string; messageId: string; pinned: boolean }) {
  return apiJson<ChatMessageResponse>(
    `/api/chat/channels/${encodeURIComponent(input.channelId)}/messages/${encodeURIComponent(input.messageId)}/pin`,
    {
      method: "PATCH",
      body: JSON.stringify({ pinned: input.pinned }),
    },
  );
}

export async function setChatMessageSavedRequest(input: { channelId: string; messageId: string; saved: boolean }) {
  return apiJson<ChatMessageResponse>(
    `/api/chat/channels/${encodeURIComponent(input.channelId)}/messages/${encodeURIComponent(input.messageId)}/save`,
    {
      method: "PATCH",
      body: JSON.stringify({ saved: input.saved }),
    },
  );
}

export async function markChatChannelReadRequest(channelId: string, input: { includeThreads?: boolean; messageId?: string | null } = {}) {
  return apiJson<ChatChannelReadStateResponse>(`/api/chat/channels/${encodeURIComponent(channelId)}/read`, {
    method: "PATCH",
    body: JSON.stringify({
      includeThreads: input.includeThreads ?? false,
      messageId: input.messageId ?? null,
    }),
  });
}

export async function setChatChannelUnreadRequest(input: { channelId: string; messageId?: string }) {
  return apiJson<ChatChannelReadStateResponse>(`/api/chat/channels/${encodeURIComponent(input.channelId)}/unread`, {
    method: "PATCH",
    body: JSON.stringify({ messageId: input.messageId ?? null }),
  });
}

export async function publishChatTypingRequest(channelId: string) {
  return apiJson<{ status?: "ok"; ok: true }>(`/api/chat/channels/${encodeURIComponent(channelId)}/typing`, { method: "POST" });
}

export async function getChatThread(rootMessageId: string, options: { signal?: AbortSignal } = {}) {
  return apiJson<ChatThreadResponse>(
    `/api/chat/threads/${encodeURIComponent(rootMessageId)}`,
    reconciliationReadOptions(options.signal),
  );
}

export async function getChatThreads() {
  return apiJson<ChatThreadsResponse>("/api/chat/threads");
}

export async function setChatThreadFollowRequest(rootMessageId: string, following: boolean) {
  return apiJson<ChatThreadResponse>(`/api/chat/threads/${encodeURIComponent(rootMessageId)}/follow`, {
    method: "PATCH",
    body: JSON.stringify({ following }),
  });
}

export async function uploadChatAttachment(input: {
  channelId: string;
  file: File;
  onProgress?: (progress: ApiUploadProgress) => void;
  signal?: AbortSignal;
}) {
  const formData = new FormData();
  formData.set("file", input.file);
  return uploadFormDataJson<ChatAttachmentUploadResponse>(
    `/api/chat/channels/${encodeURIComponent(input.channelId)}/attachments`,
    formData,
    { onProgress: input.onProgress, signal: input.signal },
  );
}

export async function getChatMentionableUsers(channelId: string) {
  return apiJson<ChatMentionableUsersResponse>(`/api/chat/channels/${encodeURIComponent(channelId)}/mentionable-users`);
}

export async function searchChat(input: { channelId?: string; q: string; type?: ChatChannelType }) {
  const query = new URLSearchParams({ q: input.q });
  if (input.channelId) query.set("channelId", input.channelId);
  if (input.type) query.set("type", input.type);
  return apiJson<ChatSearchResponse>(`/api/chat/search?${query.toString()}`);
}

export async function getPinnedChatMessages(channelId: string) {
  return apiJson<ChatSearchResponse>(`/api/chat/channels/${encodeURIComponent(channelId)}/pins`);
}

export async function getSavedChatMessages() {
  return apiJson<ChatSearchResponse>("/api/chat/saved");
}

export async function getChatUnreadSummary(options: { signal?: AbortSignal } = {}) {
  return apiJson<ChatUnreadSummaryResponse>("/api/chat/unread-summary", reconciliationReadOptions(options.signal));
}
