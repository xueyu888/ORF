import { useCallback, useEffect, useRef, useState } from "react";
import { getActiveAuthSessionSnapshot, isAuthSessionSnapshotCurrent } from "../../../state/authSessionGuard";
import { ApiError, getChatThread } from "../../../state/apiClient";
import type { ChatChannel, ChatMessage, ChatThread } from "../../../types/orf";
import {
  broadcastChatAuthoritativeMessages,
  collectChatMessageProtectedFields,
  createChatMessageSyncScope,
  observeChatAuthoritativeMessages,
  observeChatThreadFollow,
  resolveChatThreadFollowing,
  subscribeChatAuthoritativeMessages,
} from "./chatMessageSyncTracker";
import {
  type ChatFeedMessageApplyOptions,
  type ChatMessageSendError,
  allChatMessageMutationFields,
  deriveThreadRootReplySummary,
  mergeConfirmedChatMessage,
  reconcileChatThread,
  markPendingChatMessageSendError,
  markPendingChatMessageSending,
  removeMessageById,
  replacePendingMessage,
  updatePendingMessageDelivery,
  upsertMessage,
} from "./chatModels";
import type { ChatFeedThreadTarget } from "./useChatFeedState";

type UseChatThreadStateInput = {
  isThreadPanelActive?: boolean;
  notify: (message: string) => void;
  onActivateThreadPanel: () => void;
  onChannelUpdate: (channel: ChatChannel) => void;
  onUnreadSummaryRefresh: () => Promise<void>;
  onThreadUnavailable?: () => void;
};

export type ChatOpenThreadOptions = {
  focusComposer?: boolean;
  focusMessageId?: string | null;
  revalidate?: boolean;
};

function chatThreadContainsMessage(thread: ChatThread, messageId: string | null | undefined) {
  if (!messageId) return true;
  return thread.rootMessage.id === messageId || thread.replies.some((reply) => reply.id === messageId);
}

export function useChatThreadState({
  isThreadPanelActive = true,
  notify,
  onActivateThreadPanel,
  onChannelUpdate,
  onThreadUnavailable,
  onUnreadSummaryRefresh,
}: UseChatThreadStateInput) {
  const [thread, setThread] = useState<ChatThread | null>(null);
  const [threadFocusMessageId, setThreadFocusMessageId] = useState<string | null>(null);
  const [threadComposerFocusRootId, setThreadComposerFocusRootId] = useState<string | null>(null);
  const [threadComposerFocusSignal, setThreadComposerFocusSignal] = useState(0);
  const [threadLoading, setThreadLoading] = useState(false);
  const [pendingThreadTarget, setPendingThreadTarget] = useState<ChatFeedThreadTarget | null>(null);
  const isThreadPanelActiveRef = useRef(isThreadPanelActive);
  const wasThreadPanelActiveRef = useRef(isThreadPanelActive);
  const loadingThreadRootIdRef = useRef<string | null>(null);
  const threadRef = useRef<ChatThread | null>(null);
  const threadRequestIdRef = useRef(0);
  const threadSyncScopeRef = useRef(createChatMessageSyncScope());

  isThreadPanelActiveRef.current = isThreadPanelActive;

  useEffect(() => {
    threadRef.current = thread;
  }, [thread]);

  useEffect(() => {
    const wasActive = wasThreadPanelActiveRef.current;
    wasThreadPanelActiveRef.current = isThreadPanelActive;
    if (
      !isThreadPanelActive &&
      (wasActive || thread !== null || threadLoading || loadingThreadRootIdRef.current !== null)
    ) {
      threadRequestIdRef.current += 1;
      loadingThreadRootIdRef.current = null;
      threadSyncScopeRef.current.releaseAll();
      threadRef.current = null;
      setThread(null);
      setThreadFocusMessageId(null);
      setThreadComposerFocusRootId(null);
      setThreadLoading(false);
    }
  }, [isThreadPanelActive, thread, threadLoading]);

  useEffect(() => {
    const syncScope = threadSyncScopeRef.current;
    return () => {
      threadRequestIdRef.current += 1;
      loadingThreadRootIdRef.current = null;
      syncScope.releaseAll();
    };
  }, []);

  const openThread = useCallback(
    async (rootMessageId: string, options: ChatOpenThreadOptions = {}) => {
      onActivateThreadPanel();
      setThreadFocusMessageId(options.focusMessageId ?? null);
      if (options.focusComposer) {
        setThreadComposerFocusRootId(rootMessageId);
        setThreadComposerFocusSignal((signal) => signal + 1);
      } else {
        setThreadComposerFocusRootId(null);
      }
      const currentThread = threadRef.current;
      if (
        !options.revalidate &&
        isThreadPanelActiveRef.current &&
        currentThread?.rootMessage.id === rootMessageId &&
        chatThreadContainsMessage(currentThread, options.focusMessageId)
      ) {
        setThreadLoading(false);
        return;
      }
      if (loadingThreadRootIdRef.current === rootMessageId) {
        setThreadLoading(true);
        return;
      }
      const requestId = threadRequestIdRef.current + 1;
      threadRequestIdRef.current = requestId;
      threadSyncScopeRef.current.releaseAll();
      loadingThreadRootIdRef.current = rootMessageId;
      setThread((item) => item?.rootMessage.id === rootMessageId ? item : null);
      setThreadLoading(true);
      const authSession = getActiveAuthSessionSnapshot();
      const requestSeq = threadSyncScopeRef.current.begin();
      try {
        const response = await getChatThread(rootMessageId);
        if (!isAuthSessionSnapshotCurrent(authSession) || threadRequestIdRef.current !== requestId) return;
        const threadMessages = [response.thread.rootMessage, ...response.thread.replies];
        const { protectedFieldsByMessageId } = collectChatMessageProtectedFields(threadMessages, requestSeq, {
          actorUserId: authSession.userId ?? undefined,
        });
        const resolvedFollowing = resolveChatThreadFollowing(rootMessageId, response.thread.following, requestSeq);
        observeChatAuthoritativeMessages(threadMessages, requestSeq);
        observeChatThreadFollow(rootMessageId, response.thread.following, requestSeq);
        if (response.channel) {
          onChannelUpdate(response.channel);
          void onUnreadSummaryRefresh().catch(() => undefined);
        }
        const confirmedThread = resolvedFollowing === response.thread.following
          ? response.thread
          : { ...response.thread, following: resolvedFollowing };
        setThread((current) => reconcileChatThread(current, confirmedThread, {
          actorUserId: authSession.userId ?? undefined,
          protectedFieldsByMessageId,
        }));
        broadcastChatAuthoritativeMessages(threadMessages, "thread", {
          actorUserId: authSession.userId ?? undefined,
          protectedFieldsByMessageId,
        });
      } catch (error) {
        if (!isAuthSessionSnapshotCurrent(authSession) || threadRequestIdRef.current !== requestId) return;
        setThread(null);
        setThreadFocusMessageId(null);
        setThreadComposerFocusRootId(null);
        if (error instanceof ApiError && [403, 404, 410].includes(error.status)) {
          onThreadUnavailable?.();
        } else {
          notify(error instanceof Error ? error.message : "加载线程失败");
        }
      } finally {
        threadSyncScopeRef.current.finish(requestSeq);
        if (isAuthSessionSnapshotCurrent(authSession) && threadRequestIdRef.current === requestId) {
          loadingThreadRootIdRef.current = null;
          setThreadLoading(false);
        }
      }
    },
    [notify, onActivateThreadPanel, onChannelUpdate, onThreadUnavailable, onUnreadSummaryRefresh],
  );

  useEffect(() => {
    if (!pendingThreadTarget) return;
    void openThread(pendingThreadTarget.rootMessageId, { focusMessageId: pendingThreadTarget.focusMessageId });
    setPendingThreadTarget(null);
  }, [openThread, pendingThreadTarget]);

  const applyThreadMessage = useCallback((message: ChatMessage, options: ChatFeedMessageApplyOptions = {}) => {
    setThread((item) => {
      if (!item) return item;
      const isOpenRoot = item.rootMessage.id === message.id;
      const isOpenReply = message.rootMessageId === item.rootMessage.id;
      if (!isOpenRoot && !isOpenReply) return item;
      const rootMessageBase = isOpenRoot
        ? mergeConfirmedChatMessage(
            item.rootMessage,
            message,
            options.mutationFields,
            options.actorUserId,
            options.reactionEmojiName,
          )
        : item.rootMessage;
      let replies = item.replies;
      if (isOpenReply) {
        const existingReply = item.replies.find((reply) => reply.id === message.id);
        if (existingReply) {
          const mergedReply = mergeConfirmedChatMessage(
            existingReply,
            message,
            options.mutationFields,
            options.actorUserId,
            options.reactionEmojiName,
          );
          if (mergedReply !== existingReply) {
            replies = item.replies
              .map((reply) => (reply.id === message.id ? mergedReply : reply))
              .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
          }
        } else if (!options.updateOnly) {
          replies = upsertMessage(item.replies, message).filter((reply) => reply.rootMessageId === item.rootMessage.id);
        }
      }
      const rootMessage = isOpenReply && replies !== item.replies
        ? deriveThreadRootReplySummary(rootMessageBase, replies)
        : rootMessageBase;
      if (rootMessage === item.rootMessage && replies === item.replies) return item;
      return {
        ...item,
        rootMessage,
        replies,
      };
    });
  }, []);

  const reconcileOpenThread = useCallback(async () => {
    if (!isThreadPanelActiveRef.current) return;
    const rootMessageId = threadRef.current?.rootMessage.id;
    if (!rootMessageId) return;
    const requestId = threadRequestIdRef.current + 1;
    threadRequestIdRef.current = requestId;
    threadSyncScopeRef.current.releaseAll();
    const authSession = getActiveAuthSessionSnapshot();
    const requestSeq = threadSyncScopeRef.current.begin();
    try {
      const response = await getChatThread(rootMessageId);
      if (
        !isAuthSessionSnapshotCurrent(authSession) ||
        !isThreadPanelActiveRef.current ||
        threadRequestIdRef.current !== requestId ||
        threadRef.current?.rootMessage.id !== rootMessageId
      ) {
        return;
      }
      const threadMessages = [response.thread.rootMessage, ...response.thread.replies];
      const { protectedFieldsByMessageId } = collectChatMessageProtectedFields(threadMessages, requestSeq, {
        actorUserId: authSession.userId ?? undefined,
      });
      const resolvedFollowing = resolveChatThreadFollowing(rootMessageId, response.thread.following, requestSeq);
      observeChatAuthoritativeMessages(threadMessages, requestSeq);
      observeChatThreadFollow(rootMessageId, response.thread.following, requestSeq);
      if (response.channel) onChannelUpdate(response.channel);
      const confirmedThread = resolvedFollowing === response.thread.following
        ? response.thread
        : { ...response.thread, following: resolvedFollowing };
      setThread((current) => (
        current?.rootMessage.id === rootMessageId
          ? reconcileChatThread(current, confirmedThread, {
              actorUserId: authSession.userId ?? undefined,
              protectedFieldsByMessageId,
            })
          : current
      ));
      broadcastChatAuthoritativeMessages(threadMessages, "thread", {
        actorUserId: authSession.userId ?? undefined,
        protectedFieldsByMessageId,
      });
    } finally {
      threadSyncScopeRef.current.finish(requestSeq);
      if (isAuthSessionSnapshotCurrent(authSession) && threadRequestIdRef.current === requestId) {
        if (loadingThreadRootIdRef.current === rootMessageId) {
          loadingThreadRootIdRef.current = null;
        }
        setThreadLoading(false);
      }
    }
  }, [onChannelUpdate]);

  useEffect(() => subscribeChatAuthoritativeMessages((authoritativeMessages, sourceView, actorUserId) => {
    if (sourceView === "thread" || authoritativeMessages.length === 0) return;
    const sessionUserId = getActiveAuthSessionSnapshot().userId ?? undefined;
    if (actorUserId && sessionUserId && actorUserId !== sessionUserId) return;
    const effectiveActorUserId = actorUserId ?? sessionUserId;
    const authoritativeById = new Map<string, ChatMessage>();
    for (const message of authoritativeMessages) {
      authoritativeById.set(message.id, message);
    }
    setThread((item) => {
      if (!item) return item;
      const incomingRoot = authoritativeById.get(item.rootMessage.id);
      const rootMessageBase = incomingRoot
        ? mergeConfirmedChatMessage(
            item.rootMessage,
            incomingRoot,
            allChatMessageMutationFields,
            effectiveActorUserId,
          )
        : item.rootMessage;
      let repliesChanged = false;
      const nextReplies = item.replies.map((reply) => {
        const incomingReply = authoritativeById.get(reply.id);
        if (!incomingReply || incomingReply.rootMessageId !== item.rootMessage.id) return reply;
        const mergedReply = mergeConfirmedChatMessage(
          reply,
          incomingReply,
          allChatMessageMutationFields,
          effectiveActorUserId,
        );
        if (mergedReply !== reply) repliesChanged = true;
        return mergedReply;
      });
      const replies = repliesChanged
        ? nextReplies.sort((left, right) => left.createdAt.localeCompare(right.createdAt))
        : item.replies;
      const rootMessage = rootMessageBase !== item.rootMessage || repliesChanged
        ? deriveThreadRootReplySummary(rootMessageBase, replies)
        : rootMessageBase;
      if (rootMessage === item.rootMessage && replies === item.replies) return item;
      return {
        ...item,
        rootMessage,
        replies,
      };
    });
  }), []);

  const appendThreadReply = useCallback((message: ChatMessage) => {
    setThread((item) => {
      if (!item) return item;
      const nextReplies = upsertMessage(item.replies, message).filter((reply) => reply.rootMessageId === item.rootMessage.id);
      return {
        ...item,
        rootMessage: deriveThreadRootReplySummary(item.rootMessage, nextReplies),
        replies: nextReplies,
      };
    });
  }, []);

  const resolveThreadPendingMessage = useCallback((pendingMessageId: string, message: ChatMessage) => {
    setThread((item) => {
      if (!item) return item;
      const isOpenRoot = item.rootMessage.id === message.id || item.rootMessage.id === pendingMessageId;
      const isOpenReply = message.rootMessageId === item.rootMessage.id;
      if (!isOpenRoot && !isOpenReply) return item;
      const replies = isOpenReply ? replacePendingMessage(item.replies, pendingMessageId, message) : item.replies;
      const rootMessageBase = isOpenRoot ? mergeConfirmedChatMessage(item.rootMessage, message, ["content"]) : item.rootMessage;
      const rootMessage = isOpenReply ? deriveThreadRootReplySummary(rootMessageBase, replies) : rootMessageBase;
      if (rootMessage === item.rootMessage && replies === item.replies) return item;
      return {
        ...item,
        rootMessage,
        replies,
      };
    });
  }, []);

  const markThreadPendingMessageSending = useCallback((pendingMessageId: string) => {
    setThread((item) => {
      if (!item) return item;
      return {
        ...item,
        rootMessage: item.rootMessage.id === pendingMessageId ? markPendingChatMessageSending(item.rootMessage) : item.rootMessage,
        replies: updatePendingMessageDelivery(item.replies, pendingMessageId, markPendingChatMessageSending),
      };
    });
  }, []);

  const markThreadPendingMessageSendError = useCallback((pendingMessageId: string, error: ChatMessageSendError) => {
    setThread((item) => {
      if (!item) return item;
      return {
        ...item,
        rootMessage: item.rootMessage.id === pendingMessageId ? markPendingChatMessageSendError(item.rootMessage, error) : item.rootMessage,
        replies: updatePendingMessageDelivery(item.replies, pendingMessageId, (message) => markPendingChatMessageSendError(message, error)),
      };
    });
  }, []);

  const removeThreadPendingMessage = useCallback((pendingMessageId: string) => {
    setThread((item) => {
      if (!item) return item;
      const nextReplies = removeMessageById(item.replies, pendingMessageId);
      if (nextReplies.length === item.replies.length) return item;
      return {
        ...item,
        replies: nextReplies,
        rootMessage: deriveThreadRootReplySummary(item.rootMessage, nextReplies),
      };
    });
  }, []);

  return {
    appendThreadReply,
    applyThreadMessage,
    markThreadPendingMessageSendError,
    markThreadPendingMessageSending,
    openThread,
    reconcileOpenThread,
    removeThreadPendingMessage,
    requestThreadTarget: setPendingThreadTarget,
    resolveThreadPendingMessage,
    setThread,
    thread,
    threadComposerFocusRootId,
    threadComposerFocusSignal,
    threadFocusMessageId,
    threadLoading,
  };
}
