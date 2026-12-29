import type { ChatRealtimeEvent } from "../../types/realtime";

export type ChatSyncChannelInvalidation = {
  evict?: boolean;
  feed: boolean;
  messageIds: ReadonlySet<string>;
  thread: boolean;
  // null means any open thread in this channel may be affected.
  threadRootMessageIds: ReadonlySet<string> | null;
};

export type ChatSyncChanges = {
  // null means full reconciliation of all views and cached previews.
  bootstrap: boolean;
  channels: ReadonlyMap<string, ChatSyncChannelInvalidation> | null;
};

export type ChatViewEvent = ChatRealtimeEvent | (ChatSyncChanges & { eventType: "sync" });

type ChatRealtimeEventListener = (event: ChatViewEvent) => void;

const chatEventListeners = new Set<ChatRealtimeEventListener>();

export function publishChatRealtimeEvent(event: ChatViewEvent) {
  for (const listener of Array.from(chatEventListeners)) {
    try {
      listener(event);
    } catch {
      // Isolate individual listener errors so every subscriber still receives realtime updates.
    }
  }
}

export function subscribeChatRealtimeEvents(listener: ChatRealtimeEventListener) {
  chatEventListeners.add(listener);
  return () => {
    chatEventListeners.delete(listener);
  };
}
