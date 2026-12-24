import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from "react";
import { markChatChannelReadRequest, setChatChannelUnreadRequest } from "../../../state/apiClient";
import type { ChatChannel, ChatMessage } from "../../../types/orf";
import type { AppAttentionState } from "../../interaction/appAttentionState";
import type { ChatFeedReadingPosition } from "./chatFeedReadingPosition";
import { buildUnreadAnchor, currentMembership, hasMainFeedUnread, type UnreadAnchor } from "./chatModels";
import { chatReadReceiptRetryMs, chatReadReceiptStableMs, selectChatReadThroughCandidate } from "./chatReadObserver";
import type { PendingUnreadScroll } from "./useChatFeedAnchorController";

type UseChatFeedReadObserverInput = {
  activeChannel: ChatChannel | null;
  activeChannelId: string | null;
  activeChannelIdRef: MutableRefObject<string | null>;
  appAttentionState: AppAttentionState;
  appAttentionStateRef: MutableRefObject<AppAttentionState>;
  currentUserId?: string;
  currentUserIdRef: MutableRefObject<string | undefined>;
  messageScrollRef: MutableRefObject<HTMLDivElement | null>;
  messages: ChatMessage[];
  messagesLoading: boolean;
  messagesLoadingRef: MutableRefObject<boolean>;
  messagesRef: MutableRefObject<ChatMessage[]>;
  notify: (message: string) => void;
  onChannelUpdate: (channel: ChatChannel) => void;
  onUnreadSummaryRefresh: () => Promise<void>;
  pendingReadingPositionScrollRef: MutableRefObject<ChatFeedReadingPosition | null>;
  pendingUnreadScrollRef: MutableRefObject<PendingUnreadScroll | null>;
  subscribeLayoutChanges: (listener: () => void) => () => void;
};

export function useChatFeedReadObserver({
  activeChannel,
  activeChannelId,
  activeChannelIdRef,
  appAttentionState,
  appAttentionStateRef,
  currentUserId,
  currentUserIdRef,
  messageScrollRef,
  messages,
  messagesLoading,
  messagesLoadingRef,
  messagesRef,
  notify,
  onChannelUpdate,
  onUnreadSummaryRefresh,
  pendingReadingPositionScrollRef,
  pendingUnreadScrollRef,
  subscribeLayoutChanges,
}: UseChatFeedReadObserverInput) {
  const [unreadAnchor, setUnreadAnchor] = useState<UnreadAnchor | null>(null);
  const [readReceiptRevision, setReadReceiptRevision] = useState(0);
  const manualUnreadAutoReadSuppressedRef = useRef(false);
  const pendingReadReceiptRef = useRef<{ channelId: string; messageId: string; timer: number } | null>(null);
  const readMarkInFlightRef = useRef<string | null>(null);
  const readReceiptRetryAfterRef = useRef(0);
  const unreadAnchorRef = useRef<UnreadAnchor | null>(null);
  unreadAnchorRef.current = unreadAnchor;

  const cancelPendingReadReceipt = useCallback(() => {
    const pending = pendingReadReceiptRef.current;
    if (pending) window.clearTimeout(pending.timer);
    pendingReadReceiptRef.current = null;
  }, []);

  const resetForChannelOpen = useCallback((anchor: UnreadAnchor | null) => {
    manualUnreadAutoReadSuppressedRef.current = false;
    cancelPendingReadReceipt();
    setUnreadAnchor(anchor);
  }, [cancelPendingReadReceipt]);

  const markReadThroughMessage = useCallback(async (channelId: string, messageId: string) => {
    const requestKey = `${channelId}:${messageId}`;
    if (readMarkInFlightRef.current !== null) return;
    readMarkInFlightRef.current = requestKey;
    try {
      const response = await markChatChannelReadRequest(channelId, { messageId });
      readReceiptRetryAfterRef.current = 0;
      void onUnreadSummaryRefresh().catch(() => undefined);
      onChannelUpdate(response.channel);
      if (activeChannelIdRef.current !== channelId || manualUnreadAutoReadSuppressedRef.current) return;
      setUnreadAnchor(buildUnreadAnchor(response.channel, currentUserIdRef.current));
    } catch {
      // Retry only after rechecking the current viewport and attention state.
      readReceiptRetryAfterRef.current = Date.now() + chatReadReceiptRetryMs;
    } finally {
      if (readMarkInFlightRef.current === requestKey) readMarkInFlightRef.current = null;
      setReadReceiptRevision((revision) => revision + 1);
    }
  }, [activeChannelIdRef, currentUserIdRef, onChannelUpdate, onUnreadSummaryRefresh]);

  const scheduleVisibleReadReceipt = useCallback(() => {
    const channelId = activeChannelIdRef.current;
    const anchor = unreadAnchorRef.current;
    if (
      !channelId ||
      !anchor ||
      !hasMainFeedUnread(anchor) ||
      messagesLoadingRef.current ||
      !appAttentionStateRef.current.activelyViewed ||
      (anchor.manuallyUnread && manualUnreadAutoReadSuppressedRef.current) ||
      pendingUnreadScrollRef.current?.channelId === channelId ||
      pendingReadingPositionScrollRef.current?.channelId === channelId
    ) {
      cancelPendingReadReceipt();
      return;
    }

    const candidate = selectChatReadThroughCandidate({
      container: messageScrollRef.current,
      currentUserId: currentUserIdRef.current,
      messages: messagesRef.current,
      unreadAnchor: anchor,
    });
    if (!candidate) {
      cancelPendingReadReceipt();
      return;
    }

    if (readMarkInFlightRef.current !== null) {
      cancelPendingReadReceipt();
      return;
    }
    const pending = pendingReadReceiptRef.current;
    if (pending?.channelId === channelId && pending.messageId === candidate.id) return;

    cancelPendingReadReceipt();
    const timer = window.setTimeout(() => {
      const latestCandidate = selectChatReadThroughCandidate({
        container: messageScrollRef.current,
        currentUserId: currentUserIdRef.current,
        messages: messagesRef.current,
        unreadAnchor: unreadAnchorRef.current,
      });
      pendingReadReceiptRef.current = null;
      if (
        activeChannelIdRef.current !== channelId ||
        messagesLoadingRef.current ||
        !appAttentionStateRef.current.activelyViewed ||
        (unreadAnchorRef.current?.manuallyUnread && manualUnreadAutoReadSuppressedRef.current) ||
        pendingUnreadScrollRef.current?.channelId === channelId ||
        pendingReadingPositionScrollRef.current?.channelId === channelId ||
        latestCandidate?.id !== candidate.id
      ) {
        window.requestAnimationFrame(scheduleVisibleReadReceipt);
        return;
      }
      void markReadThroughMessage(channelId, candidate.id);
    }, Math.max(chatReadReceiptStableMs, readReceiptRetryAfterRef.current - Date.now()));

    pendingReadReceiptRef.current = { channelId, messageId: candidate.id, timer };
  }, [
    activeChannelIdRef,
    appAttentionStateRef,
    cancelPendingReadReceipt,
    currentUserIdRef,
    markReadThroughMessage,
    messageScrollRef,
    messagesLoadingRef,
    messagesRef,
    pendingReadingPositionScrollRef,
    pendingUnreadScrollRef,
  ]);

  useEffect(() => {
    if (!activeChannel) return;
    const nextAnchor = buildUnreadAnchor(activeChannel, currentUserId);
    setUnreadAnchor(nextAnchor);
  }, [activeChannel, currentUserId]);

  useEffect(() => {
    if (appAttentionState.activelyViewed) {
      scheduleVisibleReadReceipt();
    } else {
      cancelPendingReadReceipt();
    }
    return cancelPendingReadReceipt;
  }, [appAttentionState.activelyViewed, cancelPendingReadReceipt, scheduleVisibleReadReceipt]);

  useLayoutEffect(() => {
    scheduleVisibleReadReceipt();
  }, [messages, messagesLoading, readReceiptRevision, scheduleVisibleReadReceipt, unreadAnchor]);

  useEffect(() => {
    if (!hasMainFeedUnread(unreadAnchor)) return undefined;
    const element = messageScrollRef.current;
    if (!element) return undefined;

    let frame: number | null = null;
    const scheduleAfterLayout = () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        frame = null;
        scheduleVisibleReadReceipt();
      });
    };

    const unsubscribeLayoutChanges = subscribeLayoutChanges(scheduleAfterLayout);
    scheduleAfterLayout();
    return () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      unsubscribeLayoutChanges();
    };
  }, [messageScrollRef, scheduleVisibleReadReceipt, subscribeLayoutChanges, unreadAnchor]);

  const markActiveChannelUnread = useCallback(async () => {
    if (!activeChannelId) return;
    cancelPendingReadReceipt();
    manualUnreadAutoReadSuppressedRef.current = true;
    const response = await setChatChannelUnreadRequest({ channelId: activeChannelId });
    void onUnreadSummaryRefresh().catch(() => undefined);
    onChannelUpdate(response.channel);
    const member = currentMembership(response.channel, currentUserIdRef.current);
    setUnreadAnchor({
      channelId: response.channel.id,
      lastReadAt: member?.lastReadAt ?? null,
      lastReadMessageId: member?.lastReadMessageId ?? null,
      manuallyUnread: true,
      mainMentionCount: response.channel.mainMentionCount,
      mentionCount: response.channel.mentionCount,
      threadMentionCount: response.channel.threadMentionCount,
      threadUnreadCount: response.channel.threadUnreadCount,
      unreadCount: response.channel.unreadCount,
    });
  }, [activeChannelId, cancelPendingReadReceipt, currentUserIdRef, onChannelUpdate, onUnreadSummaryRefresh]);

  const clearActiveChannelUnread = useCallback(async () => {
    const channelId = activeChannelIdRef.current;
    if (!channelId) return;
    try {
      cancelPendingReadReceipt();
      const response = await markChatChannelReadRequest(channelId, { includeThreads: true });
      void onUnreadSummaryRefresh().catch(() => undefined);
      if (activeChannelIdRef.current !== channelId) return;
      onChannelUpdate(response.channel);
      setUnreadAnchor(null);
      manualUnreadAutoReadSuppressedRef.current = false;
    } catch (error) {
      if (activeChannelIdRef.current === channelId) {
        notify(error instanceof Error ? error.message : "标记已读失败");
      }
    }
  }, [activeChannelIdRef, cancelPendingReadReceipt, notify, onChannelUpdate, onUnreadSummaryRefresh]);

  const markMessageUnread = useCallback(async (message: ChatMessage) => {
    cancelPendingReadReceipt();
    manualUnreadAutoReadSuppressedRef.current = true;
    const response = await setChatChannelUnreadRequest({ channelId: message.channelId, messageId: message.id });
    void onUnreadSummaryRefresh().catch(() => undefined);
    onChannelUpdate(response.channel);
    if (message.channelId !== activeChannelIdRef.current) return;
    const member = currentMembership(response.channel, currentUserIdRef.current);
    setUnreadAnchor({
      channelId: response.channel.id,
      lastReadAt: member?.lastReadAt ?? null,
      lastReadMessageId: member?.lastReadMessageId ?? null,
      manuallyUnread: true,
      mainMentionCount: response.channel.mainMentionCount,
      mentionCount: response.channel.mentionCount,
      threadMentionCount: response.channel.threadMentionCount,
      threadUnreadCount: response.channel.threadUnreadCount,
      unreadCount: response.channel.unreadCount,
    });
  }, [activeChannelIdRef, cancelPendingReadReceipt, currentUserIdRef, onChannelUpdate, onUnreadSummaryRefresh]);

  return {
    cancelPendingReadReceipt,
    clearActiveChannelUnread,
    markActiveChannelUnread,
    markMessageUnread,
    resetForChannelOpen,
    scheduleVisibleReadReceipt,
    unreadAnchor,
  };
}
