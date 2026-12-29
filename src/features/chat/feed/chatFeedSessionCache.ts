import { removeFeedMessagesByIds, type ChatFeedSnapshot } from "./chatModels";
import type { ChatMessage } from "../../../types/orf";

export type ChatThreadPendingReplyEvent =
  | {
      kind: "confirmed";
      message: ChatMessage;
      pendingMessageId: string;
      rootMessageId: string;
    }
  | {
      kind: "updated";
      rootMessageId: string;
    };

type ChatThreadPendingReplyListener = (event: ChatThreadPendingReplyEvent) => boolean;
type ChatFeedSnapshotChangeListener = (channelId: string) => boolean;

let feedSnapshots = new Map<string, ChatFeedSnapshot>();
let prefetchRequests = new Map<string, Promise<boolean>>();
let threadPendingReplies = new Map<string, ChatMessage[]>();
let affectedMessageSequence = 0;
let affectedMessageIdsByChannel = new Map<string, Map<string, number>>();
let invalidationSequence = 0;
let allChannelsGeneration = 0;
const invalidationByChannel = new Map<string, number>();
const sessionResetHandlers = new Set<() => void>();
const threadPendingReplyListeners = new Set<ChatThreadPendingReplyListener>();
const feedSnapshotChangeListeners = new Set<ChatFeedSnapshotChangeListener>();

export function chatFeedInvalidationGeneration(channelId: string) {
  return invalidationByChannel.get(channelId) ?? allChannelsGeneration;
}

// A full invalidation also covers first loads that have no snapshot yet.
export function invalidateChatFeedPreviews(channels: Iterable<string> | null) {
  const generation = ++invalidationSequence;
  if (!channels) {
    allChannelsGeneration = generation;
    invalidationByChannel.clear();
    prefetchRequests.clear();
  }
  for (const id of channels ?? feedSnapshots.keys()) {
    if (channels) invalidationByChannel.set(id, generation);
    prefetchRequests.delete(id);
    const snapshot = feedSnapshots.get(id);
    if (snapshot) feedSnapshots.set(id, { ...snapshot, latestWindowSynced: false, syncedAt: undefined });
  }
}

export function recordChatFeedAffectedMessages(channelId: string, messageIds: Iterable<string>) {
  let map = affectedMessageIdsByChannel.get(channelId);
  for (const messageId of messageIds) {
    if (!messageId) continue;
    if (!map) {
      map = new Map<string, number>();
      affectedMessageIdsByChannel.set(channelId, map);
    }
    affectedMessageSequence += 1;
    map.set(messageId, affectedMessageSequence);
  }
}

export function captureChatFeedAffectedMessages(channelId: string): Map<string, number> {
  const map = affectedMessageIdsByChannel.get(channelId);
  return map ? new Map(map) : new Map();
}

export function peekChatFeedAffectedMessages(channelId: string): string[] {
  const map = affectedMessageIdsByChannel.get(channelId);
  return map ? Array.from(map.keys()) : [];
}

export function clearChatFeedAffectedMessages(
  channelId: string,
  resolved?: Iterable<string> | ReadonlyMap<string, number>,
) {
  const map = affectedMessageIdsByChannel.get(channelId);
  if (!map) return;
  if (!resolved) {
    affectedMessageIdsByChannel.delete(channelId);
    return;
  }
  if (resolved instanceof Map) {
    for (const [messageId, settledSeq] of resolved as ReadonlyMap<string, number>) {
      const currentSeq = map.get(messageId);
      if (currentSeq !== undefined && currentSeq <= settledSeq) {
        map.delete(messageId);
      }
    }
  } else {
    for (const messageId of resolved as Iterable<string>) {
      map.delete(messageId);
    }
  }
  if (map.size === 0) affectedMessageIdsByChannel.delete(channelId);
}

export function evictUnavailableChatFeedMessages(
  channelId: string,
  messageIds: Iterable<string>,
  options: { revokeSync?: boolean } = {},
): boolean {
  const idSet = new Set(messageIds);
  if (idSet.size === 0) return false;
  // Always invalidate any in-flight prefetch for this channel, even before a cached snapshot exists.
  prefetchRequests.delete(channelId);
  const existing = feedSnapshots.get(channelId);
  if (!existing) return false;
  const next = removeFeedMessagesByIds(existing, idSet, options);
  if (!next || next === existing) return false;
  feedSnapshots.set(channelId, next);
  notifyChatFeedSnapshotChanged(channelId);
  return true;
}

export function evictChatFeedChannelSnapshot(channelId: string) {
  invalidationByChannel.set(channelId, ++invalidationSequence);
  prefetchRequests.delete(channelId);
  feedSnapshots.delete(channelId);
  affectedMessageIdsByChannel.delete(channelId);
}

export function chatFeedSessionSnapshots() {
  return feedSnapshots;
}

export function chatFeedSessionPrefetchRequests() {
  return prefetchRequests;
}

export function chatThreadSessionPendingReplies() {
  return threadPendingReplies;
}

export function subscribeChatFeedSnapshotChanges(listener: ChatFeedSnapshotChangeListener) {
  feedSnapshotChangeListeners.add(listener);
  return () => {
    feedSnapshotChangeListeners.delete(listener);
  };
}

export function notifyChatFeedSnapshotChanged(channelId: string): boolean {
  let active = false;
  for (const listener of feedSnapshotChangeListeners) {
    if (listener(channelId)) active = true;
  }
  return active;
}

export function subscribeChatThreadPendingReplies(listener: ChatThreadPendingReplyListener) {
  threadPendingReplyListeners.add(listener);
  return () => {
    threadPendingReplyListeners.delete(listener);
  };
}

export function notifyChatThreadPendingReplies(event: ChatThreadPendingReplyEvent): boolean {
  let visible = false;
  for (const listener of threadPendingReplyListeners) {
    if (listener(event)) visible = true;
  }
  return visible;
}

export function acknowledgeSessionPendingThreadReplies(messages: readonly ChatMessage[]): ChatMessage[] {
  if (messages.length === 0 || threadPendingReplies.size === 0) return [];
  const acknowledged: ChatMessage[] = [];
  for (const message of messages) {
    if (!message.rootMessageId) continue;
    const existing = threadPendingReplies.get(message.rootMessageId);
    if (!existing?.length) continue;
    if (!existing.some((reply) => reply.id === message.id)) continue;
    const remaining = existing.filter((reply) => reply.id !== message.id);
    if (remaining.length === 0) threadPendingReplies.delete(message.rootMessageId);
    else threadPendingReplies.set(message.rootMessageId, remaining);
    acknowledged.push(message);
    notifyChatThreadPendingReplies({
      kind: "confirmed",
      message,
      pendingMessageId: message.id,
      rootMessageId: message.rootMessageId,
    });
  }
  return acknowledged;
}

export function registerChatSessionResetHandler(handler: () => void) {
  sessionResetHandlers.add(handler);
  return () => {
    sessionResetHandlers.delete(handler);
  };
}

export function clearChatFeedSessionCache() {
  allChannelsGeneration = ++invalidationSequence;
  invalidationByChannel.clear();
  feedSnapshots = new Map<string, ChatFeedSnapshot>();
  prefetchRequests = new Map<string, Promise<boolean>>();
  threadPendingReplies = new Map<string, ChatMessage[]>();
  affectedMessageIdsByChannel = new Map<string, Map<string, number>>();
  for (const handler of sessionResetHandlers) {
    handler();
  }
}
