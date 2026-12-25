import type { ChatMessage } from "../../../types/orf";
import { chatFeedSessionSnapshots, registerChatSessionResetHandler } from "./chatFeedSessionCache";
import {
  allChatMessageMutationFields,
  chatMessagePendingSend,
  mergeConfirmedChatMessage,
  syncedLatestPageFromSnapshot,
  type ChatFeedSnapshot,
  type ChatMessageMutationField,
  type ChatMessageProtectedFieldEntry,
  type ChatMessageProtectedFieldSources,
} from "./chatModels";

type TrackedFieldEntry = {
  emojiName?: string;
  field: ChatMessageMutationField;
  message: ChatMessage;
  seq: number;
};

let syncSeq = 0;
const inFlightSyncRequests = new Set<number>();
const latestPageCommittedSeqByChannel = new Map<string, number>();
const trackedFieldsByMessageId = new Map<string, Map<string, TrackedFieldEntry>>();

function fieldKey(field: ChatMessageMutationField, emojiName?: string) {
  return field === "selfReaction" && emojiName ? `${field}:${emojiName}` : field;
}

function minInFlightSyncSeq() {
  let minSeq = Number.POSITIVE_INFINITY;
  for (const seq of inFlightSyncRequests) {
    if (seq < minSeq) minSeq = seq;
  }
  return minSeq;
}

function pruneCompletedTrackedMutations() {
  if (trackedFieldsByMessageId.size === 0) return;
  const minSeq = minInFlightSyncSeq();
  if (!Number.isFinite(minSeq)) {
    trackedFieldsByMessageId.clear();
    return;
  }
  for (const [messageId, fieldMap] of trackedFieldsByMessageId) {
    for (const [key, entry] of fieldMap) {
      if (entry.seq <= minSeq) fieldMap.delete(key);
    }
    if (fieldMap.size === 0) trackedFieldsByMessageId.delete(messageId);
  }
}

export function resetChatMessageSyncTracker() {
  syncSeq = 0;
  inFlightSyncRequests.clear();
  latestPageCommittedSeqByChannel.clear();
  trackedFieldsByMessageId.clear();
}

registerChatSessionResetHandler(resetChatMessageSyncTracker);

export function beginChatMessageSyncRequest() {
  const requestSeq = ++syncSeq;
  inFlightSyncRequests.add(requestSeq);
  return requestSeq;
}

export function finishChatMessageSyncRequest(requestSeq: number) {
  inFlightSyncRequests.delete(requestSeq);
  pruneCompletedTrackedMutations();
}

export function commitChatLatestPageSyncSeq(channelId: string, requestSeq?: number) {
  if (requestSeq === undefined) return;
  const previous = latestPageCommittedSeqByChannel.get(channelId) ?? 0;
  if (requestSeq > previous) {
    latestPageCommittedSeqByChannel.set(channelId, requestSeq);
  }
}

export function recordChatMessageMutation(
  message: ChatMessage,
  fields: readonly ChatMessageMutationField[],
  reactionEmojiName?: string,
) {
  if (chatMessagePendingSend(message) || fields.length === 0) return;
  const nextSeq = ++syncSeq;
  if (inFlightSyncRequests.size === 0) return;
  let fieldMap = trackedFieldsByMessageId.get(message.id);
  if (!fieldMap) {
    fieldMap = new Map();
    trackedFieldsByMessageId.set(message.id, fieldMap);
  }
  for (const field of fields) {
    const emojiName = field === "selfReaction" ? reactionEmojiName : undefined;
    const key = fieldKey(field, emojiName);
    const existing = fieldMap.get(key);
    const nextMessage = existing && field === "content"
      ? mergeConfirmedChatMessage(existing.message, message, ["content"])
      : message;
    fieldMap.set(key, { emojiName, field, message: nextMessage, seq: nextSeq });
  }
}

export function observeChatAuthoritativeMessages(
  authoritativeMessages: ChatMessage[],
  requestSeq?: number,
  actorUserId?: string,
) {
  if (requestSeq === undefined || authoritativeMessages.length === 0) return;
  const hasOlderInFlight = minInFlightSyncSeq() < requestSeq;
  if (trackedFieldsByMessageId.size === 0 && !hasOlderInFlight) return;
  for (const message of authoritativeMessages) {
    if (chatMessagePendingSend(message)) continue;
    let fieldMap = trackedFieldsByMessageId.get(message.id);
    if (fieldMap) {
      for (const [key, entry] of fieldMap) {
        if (entry.seq < requestSeq) {
          const takenOver = mergeConfirmedChatMessage(
            entry.message,
            message,
            [entry.field],
            actorUserId,
            entry.emojiName,
          );
          fieldMap.set(key, { ...entry, message: takenOver, seq: requestSeq });
        }
      }
    }
    if (hasOlderInFlight && (message.deletedAt || message.editedAt)) {
      if (!fieldMap) {
        fieldMap = new Map();
        trackedFieldsByMessageId.set(message.id, fieldMap);
      }
      const existingContent = fieldMap.get("content");
      if (!existingContent || existingContent.seq < requestSeq) {
        const mergedContent = existingContent
          ? mergeConfirmedChatMessage(existingContent.message, message, ["content"], actorUserId)
          : message;
        fieldMap.set("content", { field: "content", message: mergedContent, seq: requestSeq });
      }
    }
  }
}

export function collectChatMessageProtectedFields(
  incomingMessages: ChatMessage[],
  requestSeq?: number,
  options: {
    actorUserId?: string;
    channelId?: string;
    currentSnapshot?: ChatFeedSnapshot;
  } = {},
): {
  actorUserId?: string;
  isStaleRequest?: boolean;
  protectedFieldsByMessageId?: Map<string, ChatMessageProtectedFieldSources>;
} {
  if (requestSeq === undefined) return { actorUserId: options.actorUserId };
  const channelCommittedSeq = options.channelId ? (latestPageCommittedSeqByChannel.get(options.channelId) ?? 0) : 0;
  const isStaleRequest = Boolean(options.channelId && requestSeq < channelCommittedSeq);
  let protectedFieldsByMessageId: Map<string, ChatMessageProtectedFieldSources> | undefined;
  const syncedLatestByChannel = new Map<string, Map<string, ChatMessage>>();

  const getSyncedLatestById = (channelId: string) => {
    let byId = syncedLatestByChannel.get(channelId);
    if (byId) return byId;
    const snapshot =
      options.channelId === channelId && options.currentSnapshot
        ? options.currentSnapshot
        : chatFeedSessionSnapshots().get(channelId);
    byId = new Map(syncedLatestPageFromSnapshot(snapshot).map((item) => [item.id, item]));
    syncedLatestByChannel.set(channelId, byId);
    return byId;
  };

  for (const message of incomingMessages) {
    if (chatMessagePendingSend(message)) continue;
    let entriesByKey: Map<string, ChatMessageProtectedFieldEntry> | undefined;
    const setFieldEntry = (key: string, entry: ChatMessageProtectedFieldEntry) => {
      if (!entriesByKey) entriesByKey = new Map();
      entriesByKey.set(key, entry);
    };
    const msgCommittedSeq = latestPageCommittedSeqByChannel.get(message.channelId) ?? 0;
    const committedLatestMessage =
      !message.rootMessageId && requestSeq < msgCommittedSeq
        ? getSyncedLatestById(message.channelId).get(message.id)
        : undefined;
    if (committedLatestMessage) {
      for (const field of allChatMessageMutationFields) {
        setFieldEntry(field, { field, source: committedLatestMessage });
      }
    }
    const sourceSeq = committedLatestMessage ? msgCommittedSeq : requestSeq;
    const fieldSeqs = trackedFieldsByMessageId.get(message.id);
    if (fieldSeqs) {
      const ordered = Array.from(fieldSeqs.entries())
        .filter(([, entry]) => entry.seq > sourceSeq)
        .sort(([, left], [, right]) => left.seq - right.seq);
      for (const [key, entry] of ordered) {
        setFieldEntry(key, { emojiName: entry.emojiName, field: entry.field, source: entry.message });
      }
    }
    if (entriesByKey && entriesByKey.size > 0) {
      if (!protectedFieldsByMessageId) protectedFieldsByMessageId = new Map();
      protectedFieldsByMessageId.set(message.id, Array.from(entriesByKey.values()));
    }
  }

  return {
    actorUserId: options.actorUserId,
    isStaleRequest,
    protectedFieldsByMessageId,
  };
}
