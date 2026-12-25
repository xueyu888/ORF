import type { ChatFeedSnapshot } from "./chatModels";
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
const sessionResetHandlers = new Set<() => void>();
const threadPendingReplyListeners = new Set<ChatThreadPendingReplyListener>();
const feedSnapshotChangeListeners = new Set<ChatFeedSnapshotChangeListener>();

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
  feedSnapshots = new Map<string, ChatFeedSnapshot>();
  prefetchRequests = new Map<string, Promise<boolean>>();
  threadPendingReplies = new Map<string, ChatMessage[]>();
  for (const handler of sessionResetHandlers) {
    handler();
  }
}
