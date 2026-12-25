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
  chatMessagePendingSend,
  createFeedSnapshot,
  markPendingChatMessageSendError,
  markPendingChatMessageSending,
  replaceFeedMessages,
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
  messagesRef: MutableRefObject<ChatMessage[]>;
  prefetchRequestsRef: MutableRefObject<Map<string, Promise<boolean>>>;
  setFeedChannelId: Dispatch<SetStateAction<string | null>>;
  setHasNewerMessages: Dispatch<SetStateAction<boolean>>;
  setHasOlderMessages: Dispatch<SetStateAction<boolean>>;
  setMessages: Dispatch<SetStateAction<ChatMessage[]>>;
};

function removePendingMessageById(messages: ChatMessage[], pendingMessageId: string) {
  return messages.filter(
    (item) => !(item.id === pendingMessageId && Boolean(chatMessagePendingSend(item))),
  );
}

function hasConfirmedMessageById(messages: ChatMessage[], messageId: string) {
  return messages.some((item) => item.id === messageId && !chatMessagePendingSend(item));
}

export function useChatFeedMessageMutations({
  activeChannelIdRef,
  feedCacheRef,
  messagesRef,
  prefetchRequestsRef,
  setFeedChannelId,
  setHasNewerMessages,
  setHasOlderMessages,
  setMessages,
}: UseChatFeedMessageMutationsInput) {
  const applySnapshotToActiveFeed = useCallback((channelId: string, snapshot: ChatFeedSnapshot) => {
    if (activeChannelIdRef.current !== channelId) return false;
    messagesRef.current = snapshot.messages;
    setFeedChannelId(channelId);
    setMessages(snapshot.messages);
    setHasNewerMessages(snapshot.hasNewerMessages);
    setHasOlderMessages(snapshot.hasOlderMessages);
    return true;
  }, [activeChannelIdRef, messagesRef, setFeedChannelId, setHasNewerMessages, setHasOlderMessages, setMessages]);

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
    messagesRef.current = snapshot.messages;
    setFeedChannelId(channelId);
    setMessages(snapshot.messages);
    setHasNewerMessages(snapshot.hasNewerMessages);
    setHasOlderMessages(snapshot.hasOlderMessages);
    return snapshot;
  }, [feedCacheRef, messagesRef, setFeedChannelId, setHasNewerMessages, setHasOlderMessages, setMessages]);

  const applyMessageToFeed = useCallback((message: ChatMessage) => {
    const isActive = activeChannelIdRef.current === message.channelId;
    const cached = feedCacheRef.current.get(message.channelId);
    const current = cached ?? (isActive ? createFeedSnapshot({ messages: messagesRef.current }) : undefined);
    const snapshot = applyFeedMessage(current, message);
    if (!snapshot) return;
    feedCacheRef.current.set(message.channelId, snapshot);
    if (isActive) {
      messagesRef.current = snapshot.messages;
      setFeedChannelId(message.channelId);
      setMessages(snapshot.messages);
    }
  }, [activeChannelIdRef, feedCacheRef, messagesRef, setFeedChannelId, setMessages]);

  const applyPendingMessageToFeed = useCallback((message: ChatMessage) => {
    const isActive = activeChannelIdRef.current === message.channelId;
    const cached = feedCacheRef.current.get(message.channelId);
    const current = cached ?? createFeedSnapshot({ messages: isActive ? messagesRef.current : [] });
    const snapshot: ChatFeedSnapshot = {
      ...current,
      messages: upsertChannelMessage(current.messages, message),
    };
    feedCacheRef.current.set(message.channelId, snapshot);
    if (isActive) {
      messagesRef.current = snapshot.messages;
      setFeedChannelId(message.channelId);
      setMessages(snapshot.messages);
    }
  }, [activeChannelIdRef, feedCacheRef, messagesRef, setFeedChannelId, setMessages]);

  const resolvePendingMessageInFeed = useCallback((pendingMessageId: string, message: ChatMessage) => {
    const isActive = activeChannelIdRef.current === message.channelId;
    const cached = feedCacheRef.current.get(message.channelId);
    const current = cached ?? createFeedSnapshot({ messages: isActive ? messagesRef.current : [] });
    const cleaned: ChatFeedSnapshot = {
      ...current,
      latestWindowMessages: removePendingMessageById(current.latestWindowMessages, pendingMessageId),
      messages: removePendingMessageById(current.messages, pendingMessageId),
    };
    const alreadyConfirmed =
      hasConfirmedMessageById(cleaned.messages, message.id) ||
      (cleaned.hasNewerMessages && hasConfirmedMessageById(cleaned.latestWindowMessages, message.id));
    const snapshot = alreadyConfirmed ? cleaned : (applyFeedMessage(cleaned, message) ?? cleaned);
    feedCacheRef.current.set(message.channelId, snapshot);
    if (isActive) {
      messagesRef.current = snapshot.messages;
      setFeedChannelId(message.channelId);
      setMessages(snapshot.messages);
    }
  }, [activeChannelIdRef, feedCacheRef, messagesRef, setFeedChannelId, setMessages]);

  const markPendingMessageSendingInFeed = useCallback((channelId: string, pendingMessageId: string) => {
    const isActive = activeChannelIdRef.current === channelId;
    const cached = feedCacheRef.current.get(channelId);
    const current = cached ?? (isActive ? createFeedSnapshot({ messages: messagesRef.current }) : undefined);
    if (!current) return;
    const snapshot: ChatFeedSnapshot = {
      ...current,
      messages: updatePendingMessageDelivery(current.messages, pendingMessageId, markPendingChatMessageSending),
    };
    feedCacheRef.current.set(channelId, snapshot);
    if (isActive) {
      messagesRef.current = snapshot.messages;
      setMessages(snapshot.messages);
    }
  }, [activeChannelIdRef, feedCacheRef, messagesRef, setMessages]);

  const markPendingMessageSendErrorInFeed = useCallback((channelId: string, pendingMessageId: string, error: ChatMessageSendError) => {
    const isActive = activeChannelIdRef.current === channelId;
    const cached = feedCacheRef.current.get(channelId);
    const current = cached ?? (isActive ? createFeedSnapshot({ messages: messagesRef.current }) : undefined);
    if (!current) return;
    const snapshot: ChatFeedSnapshot = {
      ...current,
      messages: updatePendingMessageDelivery(current.messages, pendingMessageId, (message) => markPendingChatMessageSendError(message, error)),
    };
    feedCacheRef.current.set(channelId, snapshot);
    if (isActive) {
      messagesRef.current = snapshot.messages;
      setMessages(snapshot.messages);
    }
  }, [activeChannelIdRef, feedCacheRef, messagesRef, setMessages]);

  const removePendingMessageFromFeed = useCallback((channelId: string, pendingMessageId: string) => {
    const isActive = activeChannelIdRef.current === channelId;
    const cached = feedCacheRef.current.get(channelId);
    const current = cached ?? (isActive ? createFeedSnapshot({ messages: messagesRef.current }) : undefined);
    if (!current) return;
    const snapshot: ChatFeedSnapshot = {
      ...current,
      latestWindowMessages: removePendingMessageById(current.latestWindowMessages, pendingMessageId),
      messages: removePendingMessageById(current.messages, pendingMessageId),
    };
    feedCacheRef.current.set(channelId, snapshot);
    if (isActive) {
      messagesRef.current = snapshot.messages;
      setMessages(snapshot.messages);
    }
  }, [activeChannelIdRef, feedCacheRef, messagesRef, setMessages]);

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
