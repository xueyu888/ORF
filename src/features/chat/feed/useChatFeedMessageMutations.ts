import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { getChatMessages } from "../../../state/apiClient";
import type { ChatMessage } from "../../../types/orf";
import type { ChatFeedReadingPosition } from "./chatFeedReadingPosition";
import {
  type ChatFeedSnapshot,
  type ChatFeedWindowKind,
  type ChatMessageSendError,
  applyFeedMessage,
  chatMessagePageSize,
  createFeedSnapshot,
  markPendingChatMessageSendError,
  markPendingChatMessageSending,
  removeMessageById,
  replaceFeedMessages,
  replacePendingMessage,
  updatePendingMessageDelivery,
  upsertChannelMessage,
} from "./chatModels";

export type ChatFeedContextWindow = {
  hasNewerMessages: boolean;
  hasOlderMessages: boolean;
  messages: ChatMessage[];
};

export function readingPositionFromFeedSnapshot(
  channelId: string,
  snapshot: ChatFeedSnapshot | undefined,
): ChatFeedReadingPosition | null {
  if (!snapshot?.scrollAnchor) return null;
  return {
    capturedAt: snapshot.syncedAt ?? new Date(0).toISOString(),
    channelId,
    messageId: snapshot.scrollAnchor.messageId,
    offsetTop: snapshot.scrollAnchor.offsetTop,
    scrollTop: snapshot.scrollTop,
  };
}

type UseChatFeedMessageMutationsInput = {
  activeChannelIdRef: MutableRefObject<string | null>;
  feedCacheRef: MutableRefObject<Map<string, ChatFeedSnapshot>>;
  prefetchRequestsRef: MutableRefObject<Map<string, Promise<boolean>>>;
  setFeedChannelId: Dispatch<SetStateAction<string | null>>;
  setHasNewerMessages: Dispatch<SetStateAction<boolean>>;
  setHasOlderMessages: Dispatch<SetStateAction<boolean>>;
  setMessages: Dispatch<SetStateAction<ChatMessage[]>>;
};

export function useChatFeedMessageMutations({
  activeChannelIdRef,
  feedCacheRef,
  prefetchRequestsRef,
  setFeedChannelId,
  setHasNewerMessages,
  setHasOlderMessages,
  setMessages,
}: UseChatFeedMessageMutationsInput) {
  const applySnapshotToActiveFeed = useCallback((channelId: string, snapshot: ChatFeedSnapshot) => {
    if (activeChannelIdRef.current !== channelId) return false;
    setFeedChannelId(channelId);
    setMessages(snapshot.messages);
    setHasNewerMessages(snapshot.hasNewerMessages);
    setHasOlderMessages(snapshot.hasOlderMessages);
    return true;
  }, [activeChannelIdRef, setFeedChannelId, setHasNewerMessages, setHasOlderMessages, setMessages]);

  const applyContextWindowToFeed = useCallback((
    channelId: string,
    context: ChatFeedContextWindow,
    windowKind: ChatFeedWindowKind,
  ) => {
    const snapshot = replaceFeedMessages(
      feedCacheRef.current.get(channelId),
      context.messages,
      chatMessagePageSize,
      {
        hasNewerMessages: context.hasNewerMessages,
        hasOlderMessages: context.hasOlderMessages,
        windowKind,
      },
    );
    feedCacheRef.current.set(channelId, snapshot);
    setFeedChannelId(channelId);
    setMessages(snapshot.messages);
    setHasNewerMessages(snapshot.hasNewerMessages);
    setHasOlderMessages(snapshot.hasOlderMessages);
    return snapshot;
  }, [feedCacheRef, setFeedChannelId, setHasNewerMessages, setHasOlderMessages, setMessages]);

  const applyMessageToFeed = useCallback((message: ChatMessage) => {
    if (activeChannelIdRef.current === message.channelId) {
      setFeedChannelId(message.channelId);
      setMessages((items) => {
        const snapshot = applyFeedMessage(
          feedCacheRef.current.get(message.channelId) ?? createFeedSnapshot({ messages: items }),
          message,
        );
        if (!snapshot) return items;
        feedCacheRef.current.set(message.channelId, snapshot);
        return snapshot.messages;
      });
      return;
    }
    const snapshot = applyFeedMessage(feedCacheRef.current.get(message.channelId), message);
    if (snapshot) feedCacheRef.current.set(message.channelId, snapshot);
  }, [activeChannelIdRef, feedCacheRef, setFeedChannelId, setMessages]);

  const applyPendingMessageToFeed = useCallback((message: ChatMessage) => {
    if (activeChannelIdRef.current === message.channelId) {
      setFeedChannelId(message.channelId);
      setHasNewerMessages(false);
      setMessages((items) => {
        const current = feedCacheRef.current.get(message.channelId) ?? createFeedSnapshot({ messages: items });
        const snapshot = {
          ...current,
          hasNewerMessages: false,
          messages: upsertChannelMessage(items, message),
        };
        feedCacheRef.current.set(message.channelId, snapshot);
        return snapshot.messages;
      });
      return;
    }
    const current = feedCacheRef.current.get(message.channelId) ?? createFeedSnapshot();
    feedCacheRef.current.set(message.channelId, {
      ...current,
      hasNewerMessages: false,
      messages: upsertChannelMessage(current.messages, message),
    });
  }, [activeChannelIdRef, feedCacheRef, setFeedChannelId, setHasNewerMessages, setMessages]);

  const resolvePendingMessageInFeed = useCallback((pendingMessageId: string, message: ChatMessage) => {
    if (activeChannelIdRef.current === message.channelId) {
      setFeedChannelId(message.channelId);
      setMessages((items) => {
        const messagesWithoutPending = removeMessageById(items, pendingMessageId);
        const snapshot = applyFeedMessage(
          {
            ...(feedCacheRef.current.get(message.channelId) ?? createFeedSnapshot({ messages: items })),
            messages: message.rootMessageId ? messagesWithoutPending : replacePendingMessage(items, pendingMessageId, message),
          },
          message,
        );
        if (!snapshot) return items;
        feedCacheRef.current.set(message.channelId, snapshot);
        return snapshot.messages;
      });
      return;
    }
    const snapshot = feedCacheRef.current.get(message.channelId);
    const messagesWithoutPending = removeMessageById(snapshot?.messages ?? [], pendingMessageId);
    const nextSnapshot = applyFeedMessage(
      {
        ...(snapshot ?? createFeedSnapshot()),
        messages: message.rootMessageId ? messagesWithoutPending : replacePendingMessage(snapshot?.messages ?? [], pendingMessageId, message),
      },
      message,
    );
    if (nextSnapshot) feedCacheRef.current.set(message.channelId, nextSnapshot);
  }, [activeChannelIdRef, feedCacheRef, setFeedChannelId, setMessages]);

  const markPendingMessageSendingInFeed = useCallback((channelId: string, pendingMessageId: string) => {
    if (activeChannelIdRef.current === channelId) {
      setMessages((items) => {
        const snapshot = {
          ...(feedCacheRef.current.get(channelId) ?? createFeedSnapshot({ messages: items })),
          messages: updatePendingMessageDelivery(items, pendingMessageId, markPendingChatMessageSending),
        };
        feedCacheRef.current.set(channelId, snapshot);
        return snapshot.messages;
      });
      return;
    }
    const snapshot = feedCacheRef.current.get(channelId);
    if (snapshot) {
      feedCacheRef.current.set(channelId, {
        ...snapshot,
        messages: updatePendingMessageDelivery(snapshot.messages, pendingMessageId, markPendingChatMessageSending),
      });
    }
  }, [activeChannelIdRef, feedCacheRef, setMessages]);

  const markPendingMessageSendErrorInFeed = useCallback((channelId: string, pendingMessageId: string, error: ChatMessageSendError) => {
    if (activeChannelIdRef.current === channelId) {
      setMessages((items) => {
        const snapshot = {
          ...(feedCacheRef.current.get(channelId) ?? createFeedSnapshot({ messages: items })),
          messages: updatePendingMessageDelivery(items, pendingMessageId, (message) => markPendingChatMessageSendError(message, error)),
        };
        feedCacheRef.current.set(channelId, snapshot);
        return snapshot.messages;
      });
      return;
    }
    const snapshot = feedCacheRef.current.get(channelId);
    if (snapshot) {
      feedCacheRef.current.set(channelId, {
        ...snapshot,
        messages: updatePendingMessageDelivery(snapshot.messages, pendingMessageId, (message) => markPendingChatMessageSendError(message, error)),
      });
    }
  }, [activeChannelIdRef, feedCacheRef, setMessages]);

  const removePendingMessageFromFeed = useCallback((channelId: string, pendingMessageId: string) => {
    if (activeChannelIdRef.current === channelId) {
      setMessages((items) => {
        const snapshot = {
          ...(feedCacheRef.current.get(channelId) ?? createFeedSnapshot({ messages: items })),
          messages: removeMessageById(items, pendingMessageId),
        };
        feedCacheRef.current.set(channelId, snapshot);
        return snapshot.messages;
      });
      return;
    }
    const snapshot = feedCacheRef.current.get(channelId);
    if (snapshot) {
      feedCacheRef.current.set(channelId, {
        ...snapshot,
        messages: removeMessageById(snapshot.messages, pendingMessageId),
      });
    }
  }, [activeChannelIdRef, feedCacheRef, setMessages]);

  const prefetchChannelMessages = useCallback((channelId: string) => {
    if (feedCacheRef.current.has(channelId)) return Promise.resolve(true);
    const existingRequest = prefetchRequestsRef.current.get(channelId);
    if (existingRequest) return existingRequest;

    const request = getChatMessages({ channelId, limit: chatMessagePageSize })
      .then((response) => {
        const snapshot = replaceFeedMessages(feedCacheRef.current.get(channelId), response.messages);
        feedCacheRef.current.set(channelId, snapshot);
        applySnapshotToActiveFeed(channelId, snapshot);
        return true;
      })
      .catch(() => false)
      .finally(() => {
        prefetchRequestsRef.current.delete(channelId);
      });

    prefetchRequestsRef.current.set(channelId, request);
    return request;
  }, [applySnapshotToActiveFeed, feedCacheRef, prefetchRequestsRef]);

  return {
    applyContextWindowToFeed,
    applyMessageToFeed,
    applyPendingMessageToFeed,
    applySnapshotToActiveFeed,
    markPendingMessageSendErrorInFeed,
    markPendingMessageSendingInFeed,
    prefetchChannelMessages,
    removePendingMessageFromFeed,
    resolvePendingMessageInFeed,
  };
}
