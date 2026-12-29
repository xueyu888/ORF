import { useCallback, useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { getActiveAuthSessionSnapshot, isAuthSessionSnapshotCurrent } from "../../../state/authSessionGuard";
import { getChatMessages } from "../../../state/apiClient";
import type { ChatMessage, ChatMessagePageCursor } from "../../../types/orf";
import type { ChatFeedReadingPosition } from "./chatFeedReadingPosition";
import { notifyChatFeedSnapshotChanged } from "./chatFeedSessionCache";
import {
  acknowledgeConfirmedSessionMessages,
  beginChatMessageSyncRequest,
  broadcastChatAuthoritativeMessages,
  collectChatMessageProtectedFields,
  filterChatMessagesUnavailableForSyncRequest,
  finishChatMessageSyncRequest,
  observeChatAuthoritativeMessages,
  recordChatMessageMutation,
} from "./chatMessageSyncTracker";
import {
  type ChatFeedMessageApplyOptions,
  type ChatFeedSnapshot,
  type ChatFeedWindowKind,
  type ChatMessageMutationField,
  type ChatMessageProtectedFieldSources,
  type ChatMessageSendError,
  applyFeedMessage,
  applyFeedSyncMessages,
  chatMessagePageSize,
  chatMessagePendingSend,
  createFeedSnapshot,
  markPendingChatMessageSendError,
  markPendingChatMessageSending,
  replaceFeedMessages,
  updatePendingMessageDelivery,
  upsertChannelMessage,
} from "./chatModels";

export type { ChatFeedMessageApplyOptions };

export type ChatFeedContextWindow = {
  hasNewerMessages: boolean;
  hasOlderMessages: boolean;
  messages: ChatMessage[];
  nextBefore?: ChatMessagePageCursor | null;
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
  isTeamCurrent: () => boolean;
  messagesRef: MutableRefObject<ChatMessage[]>;
  prefetchRequestsRef: MutableRefObject<Map<string, Promise<boolean>>>;
  setFeedChannelId: Dispatch<SetStateAction<string | null>>;
  setHasNewerMessages: Dispatch<SetStateAction<boolean>>;
  setHasOlderMessages: Dispatch<SetStateAction<boolean>>;
  setMessages: (messages: ChatMessage[]) => void;
};

function removePendingMessageById(messages: ChatMessage[], pendingMessageId: string) {
  if (!messages.some((item) => item.id === pendingMessageId && Boolean(chatMessagePendingSend(item)))) {
    return messages;
  }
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
  isTeamCurrent,
  messagesRef,
  prefetchRequestsRef,
  setFeedChannelId,
  setHasNewerMessages,
  setHasOlderMessages,
  setMessages,
}: UseChatFeedMessageMutationsInput) {
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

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
    options: {
      actorUserId?: string;
      protectedFieldsByMessageId?: ReadonlyMap<string, ChatMessageProtectedFieldSources>;
    } = {},
  ) => {
    const snapshot = replaceFeedMessages(
      feedCacheRef.current.get(channelId),
      context.messages,
      chatMessagePageSize,
      {
        actorUserId: options.actorUserId,
        hasNewerMessages: context.hasNewerMessages,
        hasOlderMessages: context.hasOlderMessages,
        nextBefore: context.nextBefore,
        protectedFieldsByMessageId: options.protectedFieldsByMessageId,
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

  const commitFeedSnapshotUpdate = useCallback((
    channelId: string,
    updater: (current: ChatFeedSnapshot | undefined) => ChatFeedSnapshot | undefined,
    options: { notifyMounted?: boolean; syncChannelId?: boolean } = {},
  ) => {
    const isActive = isMountedRef.current && activeChannelIdRef.current === channelId;
    const cached = feedCacheRef.current.get(channelId);
    const current = cached ?? (isActive ? createFeedSnapshot({ messages: messagesRef.current }) : undefined);
    const snapshot = updater(current);
    if (!snapshot) return undefined;
    feedCacheRef.current.set(channelId, snapshot);
    if (isActive) {
      messagesRef.current = snapshot.messages;
      if (options.syncChannelId) setFeedChannelId(channelId);
      setMessages(snapshot.messages);
      setHasOlderMessages(snapshot.hasOlderMessages);
    }
    const notifiedActive = options.notifyMounted !== false ? notifyChatFeedSnapshotChanged(channelId) : isActive;
    return { isActive: isActive || notifiedActive, snapshot };
  }, [activeChannelIdRef, feedCacheRef, messagesRef, setFeedChannelId, setHasOlderMessages, setMessages]);

  const applyMessageToFeed = useCallback((message: ChatMessage, options: ChatFeedMessageApplyOptions = {}) => {
    const trackedFields = options.mutationFields?.length
      ? options.mutationFields
      : message.deletedAt || message.editedAt
        ? (["content"] as const)
        : undefined;
    const isConfirmedLocalMutation = !chatMessagePendingSend(message) && Boolean(trackedFields) && options.source !== "sync";
    if (isConfirmedLocalMutation && trackedFields) {
      recordChatMessageMutation(message, trackedFields, options.reactionEmojiName);
    }
    commitFeedSnapshotUpdate(message.channelId, (current) => applyFeedMessage(current, message, options), {
      syncChannelId: true,
    });
    if (isConfirmedLocalMutation && trackedFields) {
      broadcastChatAuthoritativeMessages([message], "mutation", {
        actorUserId: options.actorUserId ?? getActiveAuthSessionSnapshot().userId ?? undefined,
        mutationFields: trackedFields,
        reactionEmojiName: options.reactionEmojiName,
      });
    }
  }, [commitFeedSnapshotUpdate]);

  const applyAuthoritativeMessagesToFeed = useCallback((
    messages: readonly ChatMessage[],
    actorUserId?: string,
    mutationFields?: readonly ChatMessageMutationField[],
    reactionEmojiName?: string,
  ) => {
    const byChannel = new Map<string, Map<string, ChatMessage>>();
    for (const message of messages) {
      if (message.rootMessageId || chatMessagePendingSend(message)) continue;
      let channelMap = byChannel.get(message.channelId);
      if (!channelMap) {
        channelMap = new Map();
        byChannel.set(message.channelId, channelMap);
      }
      channelMap.set(message.id, message);
    }
    for (const [channelId, messagesById] of byChannel) {
      commitFeedSnapshotUpdate(channelId, (current) => {
        if (!current) return undefined;
        const next = applyFeedSyncMessages(current, messagesById, actorUserId, mutationFields, reactionEmojiName);
        if (next !== current) return next;
        return activeChannelIdRef.current === channelId && messagesRef.current !== current.messages
          ? current
          : undefined;
      }, { notifyMounted: false });
    }
  }, [activeChannelIdRef, commitFeedSnapshotUpdate, messagesRef]);

  const applyPendingMessageToFeed = useCallback((message: ChatMessage) => {
    commitFeedSnapshotUpdate(
      message.channelId,
      (current) => {
        const base = current ?? createFeedSnapshot();
        const pendingMessages = upsertChannelMessage(base.pendingMessages, message);
        return {
          ...base,
          messages: base.hasNewerMessages ? base.messages : upsertChannelMessage(base.messages, message),
          pendingMessages,
        };
      },
      { syncChannelId: true },
    );
  }, [commitFeedSnapshotUpdate]);

  const resolvePendingMessageInFeed = useCallback((pendingMessageId: string, message: ChatMessage) => {
    commitFeedSnapshotUpdate(
      message.channelId,
      (current) => {
        const base = current ?? createFeedSnapshot();
        const cleaned: ChatFeedSnapshot = {
          ...base,
          latestWindowMessages: removePendingMessageById(base.latestWindowMessages, pendingMessageId),
          messages: removePendingMessageById(base.messages, pendingMessageId),
          pendingMessages: removePendingMessageById(
            removePendingMessageById(base.pendingMessages, pendingMessageId),
            message.id,
          ),
        };
        const alreadyConfirmed =
          hasConfirmedMessageById(cleaned.messages, message.id) ||
          (cleaned.hasNewerMessages && hasConfirmedMessageById(cleaned.latestWindowMessages, message.id));
        return alreadyConfirmed ? cleaned : (applyFeedMessage(cleaned, message) ?? cleaned);
      },
      { syncChannelId: true },
    );
  }, [commitFeedSnapshotUpdate]);

  const updateUnconfirmedPendingInFeed = useCallback((
    channelId: string,
    pendingMessageId: string,
    updater: (message: ChatMessage) => ChatMessage,
  ): "inactive" | "hidden" | "visible" => {
    const state: { outcome: "inactive" | "hidden" | "visible" } = { outcome: "inactive" };
    const result = commitFeedSnapshotUpdate(channelId, (current) => {
      if (!current) return undefined;
      const stillPending = current.pendingMessages.some(
        (item) => item.id === pendingMessageId && Boolean(chatMessagePendingSend(item)),
      );
      const alreadyConfirmed =
        hasConfirmedMessageById(current.messages, pendingMessageId) ||
        hasConfirmedMessageById(current.latestWindowMessages, pendingMessageId);
      if (!stillPending || alreadyConfirmed) {
        const nextLatest = removePendingMessageById(current.latestWindowMessages, pendingMessageId);
        const nextMessages = removePendingMessageById(current.messages, pendingMessageId);
        const nextPending = removePendingMessageById(current.pendingMessages, pendingMessageId);
        if (
          nextLatest === current.latestWindowMessages &&
          nextMessages === current.messages &&
          nextPending === current.pendingMessages
        ) {
          return undefined;
        }
        return {
          ...current,
          latestWindowMessages: nextLatest,
          messages: nextMessages,
          pendingMessages: nextPending,
        };
      }
      const nextMessages = updatePendingMessageDelivery(current.messages, pendingMessageId, updater);
      const nextPending = updatePendingMessageDelivery(current.pendingMessages, pendingMessageId, updater);
      state.outcome = nextMessages.some((item) => item.id === pendingMessageId && Boolean(chatMessagePendingSend(item)))
        ? "visible"
        : "hidden";
      if (nextMessages === current.messages && nextPending === current.pendingMessages) {
        return undefined;
      }
      return {
        ...current,
        messages: nextMessages,
        pendingMessages: nextPending,
      };
    });
    if (state.outcome === "inactive") return "inactive";
    return result?.isActive && state.outcome === "visible" ? "visible" : "hidden";
  }, [commitFeedSnapshotUpdate]);

  const markPendingMessageSendingInFeed = useCallback((channelId: string, pendingMessageId: string) => {
    updateUnconfirmedPendingInFeed(channelId, pendingMessageId, markPendingChatMessageSending);
  }, [updateUnconfirmedPendingInFeed]);

  const markPendingMessageSendErrorInFeed = useCallback((channelId: string, pendingMessageId: string, error: ChatMessageSendError) => (
    updateUnconfirmedPendingInFeed(channelId, pendingMessageId, (message) => markPendingChatMessageSendError(message, error))
  ), [updateUnconfirmedPendingInFeed]);

  const removePendingMessageFromFeed = useCallback((channelId: string, pendingMessageId: string) => {
    commitFeedSnapshotUpdate(channelId, (current) => (
      current
        ? {
            ...current,
            latestWindowMessages: removePendingMessageById(current.latestWindowMessages, pendingMessageId),
            messages: removePendingMessageById(current.messages, pendingMessageId),
            pendingMessages: removePendingMessageById(current.pendingMessages, pendingMessageId),
          }
        : undefined
    ));
  }, [commitFeedSnapshotUpdate]);

  const prefetchChannelMessages = useCallback((channelId: string) => {
    if (!isTeamCurrent()) return Promise.resolve(false);
    if (activeChannelIdRef.current === channelId || feedCacheRef.current.has(channelId)) {
      return Promise.resolve(true);
    }
    const existingRequest = prefetchRequestsRef.current.get(channelId);
    if (existingRequest) return existingRequest;

    const authSession = getActiveAuthSessionSnapshot();
    const requestSeq = beginChatMessageSyncRequest();
    const request = getChatMessages({ channelId, limit: chatMessagePageSize })
      .then((response) => {
        if (!isAuthSessionSnapshotCurrent(authSession) || !isTeamCurrent()) return false;
        const availableMessages = filterChatMessagesUnavailableForSyncRequest(
          response.messages,
          (message) => message.id,
          requestSeq,
        );
        const actorUserId = authSession.userId ?? undefined;
        acknowledgeConfirmedSessionMessages(availableMessages, requestSeq, { actorUserId });
        if (
          prefetchRequestsRef.current.get(channelId) !== request ||
          activeChannelIdRef.current === channelId ||
          feedCacheRef.current.has(channelId)
        ) {
          return false;
        }
        const { protectedFieldsByMessageId } = collectChatMessageProtectedFields(availableMessages, requestSeq, {
          actorUserId,
          channelId,
        });
        observeChatAuthoritativeMessages(availableMessages, requestSeq, { actorUserId });
        const snapshot = replaceFeedMessages(undefined, availableMessages, chatMessagePageSize, {
          actorUserId,
          hasOlderMessages: response.hasMore,
          nextBefore: response.nextBefore,
          protectedFieldsByMessageId,
        });
        feedCacheRef.current.set(channelId, snapshot);
        return true;
      })
      .catch(() => false)
      .finally(() => {
        finishChatMessageSyncRequest(requestSeq);
        if (prefetchRequestsRef.current.get(channelId) === request) {
          prefetchRequestsRef.current.delete(channelId);
        }
      });

    prefetchRequestsRef.current.set(channelId, request);
    return request;
  }, [activeChannelIdRef, feedCacheRef, isTeamCurrent, prefetchRequestsRef]);

  return {
    applyAuthoritativeMessagesToFeed,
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
