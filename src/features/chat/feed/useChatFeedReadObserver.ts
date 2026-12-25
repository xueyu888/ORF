import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { markChatChannelReadRequest, setChatChannelUnreadRequest } from "../../../state/apiClient";
import {
  getActiveAuthSessionSnapshot,
  isAuthSessionSnapshotCurrent,
  type AuthSessionSnapshot,
} from "../../../state/authSessionGuard";
import type { ChatChannel, ChatMessage } from "../../../types/orf";
import type { AppAttentionState } from "../../interaction/appAttentionState";
import type { ChatFeedReadingPosition } from "./chatFeedReadingPosition";
import { buildUnreadAnchor, currentMembership, hasMainFeedUnread, type UnreadAnchor } from "./chatModels";
import {
  type OptimisticChannelReadEntry,
  isOptimisticReadSupersededByServer,
  projectUnreadAnchorWithOptimisticRead,
  resolveComposerInteractionReadPlan,
  selectChatReadThroughCandidate,
} from "./chatReadObserver";
import { ChatReadReceiptController } from "./chatReadReceiptController";
import type { PendingMessageScroll, PendingUnreadScroll } from "./useChatFeedAnchorController";

export type MainMessageSendReadToken = {
  sendEpoch?: number;
  sessionSnapshot: AuthSessionSnapshot;
};

type UseChatFeedReadObserverInput = {
  activeChannel: ChatChannel | null;
  activeChannelId: string | null;
  activeChannelIdRef: MutableRefObject<string | null>;
  appAttentionState: AppAttentionState;
  appAttentionStateRef: MutableRefObject<AppAttentionState>;
  channels: ChatChannel[];
  currentUserId?: string;
  currentUserIdRef: MutableRefObject<string | undefined>;
  hasNewerMessagesRef: MutableRefObject<boolean>;
  messageScrollRef: MutableRefObject<HTMLDivElement | null>;
  messages: ChatMessage[];
  messagesLoading: boolean;
  messagesLoadingRef: MutableRefObject<boolean>;
  messagesRef: MutableRefObject<ChatMessage[]>;
  notify: (message: string) => void;
  onChannelUpdate: (channel: ChatChannel) => void;
  onUnreadSummaryRefresh: () => Promise<void>;
  pendingMessageScrollRef: MutableRefObject<PendingMessageScroll | null>;
  pendingReadingPositionScrollRef: MutableRefObject<ChatFeedReadingPosition | null>;
  pendingUnreadScrollRef: MutableRefObject<PendingUnreadScroll | null>;
  requestedMessageIdRef: MutableRefObject<string | null>;
  subscribeLayoutChanges: (listener: () => void) => () => void;
};

export function useChatFeedReadObserver({
  activeChannel,
  activeChannelId,
  activeChannelIdRef,
  appAttentionState,
  appAttentionStateRef,
  channels,
  currentUserId,
  currentUserIdRef,
  hasNewerMessagesRef,
  messageScrollRef,
  messages,
  messagesLoading,
  messagesLoadingRef,
  messagesRef,
  notify,
  onChannelUpdate,
  onUnreadSummaryRefresh,
  pendingMessageScrollRef,
  pendingReadingPositionScrollRef,
  pendingUnreadScrollRef,
  requestedMessageIdRef,
  subscribeLayoutChanges,
}: UseChatFeedReadObserverInput) {
  const [serverUnreadAnchor, setServerUnreadAnchor] = useState<UnreadAnchor | null>(null);
  const [optimisticReadByChannelId, setOptimisticReadByChannelId] = useState<ReadonlyMap<string, OptimisticChannelReadEntry>>(
    () => new Map(),
  );
  const [readReceiptRevision, setReadReceiptRevision] = useState(0);

  const activeChannelRef = useRef<ChatChannel | null>(activeChannel);
  activeChannelRef.current = activeChannel;
  const channelsRef = useRef<ChatChannel[]>(channels);
  channelsRef.current = channels;
  const manualUnreadAutoReadSuppressedRef = useRef(false);
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
  const onChannelUpdateRef = useRef(onChannelUpdate);
  onChannelUpdateRef.current = onChannelUpdate;
  const onUnreadSummaryRefreshRef = useRef(onUnreadSummaryRefresh);
  onUnreadSummaryRefreshRef.current = onUnreadSummaryRefresh;
  const scheduleVisibleReadReceiptRef = useRef<() => void>(() => undefined);
  const serverUnreadAnchorRef = useRef<UnreadAnchor | null>(null);
  serverUnreadAnchorRef.current = serverUnreadAnchor;

  const applyServerAnchorIfCurrent = useCallback((channelId: string, responseChannel: ChatChannel) => {
    if (activeChannelIdRef.current !== channelId || manualUnreadAutoReadSuppressedRef.current) return;
    const currentActiveChannel = activeChannelRef.current?.id === channelId ? activeChannelRef.current : null;
    const currentViewedAt = currentMembership(currentActiveChannel, currentUserIdRef.current)?.lastViewedAt ?? null;
    const responseViewedAt = currentMembership(responseChannel, currentUserIdRef.current)?.lastViewedAt ?? null;
    const responseNotOlderThanActive = !currentViewedAt || (responseViewedAt !== null && responseViewedAt >= currentViewedAt);
    if (responseNotOlderThanActive) {
      setServerUnreadAnchor(buildUnreadAnchor(responseChannel, currentUserIdRef.current));
    }
  }, [activeChannelIdRef, currentUserIdRef]);
  const applyServerAnchorIfCurrentRef = useRef(applyServerAnchorIfCurrent);
  applyServerAnchorIfCurrentRef.current = applyServerAnchorIfCurrent;

  const controllerRef = useRef<ChatReadReceiptController | null>(null);
  if (controllerRef.current === null) {
    controllerRef.current = new ChatReadReceiptController({
      getAuthSession: getActiveAuthSessionSnapshot,
      isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
      markChannelRead: markChatChannelReadRequest,
      onChannelUpdate: (channel) => onChannelUpdateRef.current(channel),
      onManualUnreadConfirmed: (channel) => {
        if (activeChannelIdRef.current !== channel.id) return;
        const member = currentMembership(channel, currentUserIdRef.current);
        setServerUnreadAnchor({
          channelId: channel.id,
          lastReadAt: member?.lastReadAt ?? null,
          lastReadMessageId: member?.lastReadMessageId ?? null,
          manuallyUnread: true,
          mainMentionCount: channel.mainMentionCount,
          mentionCount: channel.mentionCount,
          threadMentionCount: channel.threadMentionCount,
          threadUnreadCount: channel.threadUnreadCount,
          unreadCount: channel.unreadCount,
        });
      },
      onManualUnreadFailed: (channelId, error) => {
        if (activeChannelIdRef.current === channelId) {
          manualUnreadAutoReadSuppressedRef.current = false;
          notifyRef.current(error instanceof Error ? error.message : "标记未读失败");
        }
      },
      onNotify: (message) => notifyRef.current(message),
      onOptimisticMapChange: (entries) => setOptimisticReadByChannelId(entries),
      onReadCycleSettled: () => {
        setReadReceiptRevision((revision) => revision + 1);
      },
      onReadResponseConfirmed: (channel) => {
        applyServerAnchorIfCurrentRef.current(channel.id, channel);
      },
      onRetryReady: (channelId) => {
        if (activeChannelIdRef.current === channelId) {
          scheduleVisibleReadReceiptRef.current();
        }
      },
      onUnreadSummaryRefresh: () => onUnreadSummaryRefreshRef.current(),
      setChannelUnread: setChatChannelUnreadRequest,
    });
  }
  const controller = controllerRef.current;

  const flushPendingReadReceipt = useCallback((channelId = activeChannelIdRef.current) => {
    controller.flushChannel(channelId);
  }, [activeChannelIdRef, controller]);

  const resetForChannelOpen = useCallback((anchor: UnreadAnchor | null) => {
    manualUnreadAutoReadSuppressedRef.current = false;
    setServerUnreadAnchor(anchor);
  }, []);

  const scheduleVisibleReadReceipt = useCallback(() => {
    const channelId = activeChannelIdRef.current;
    const anchor = serverUnreadAnchorRef.current;
    const pendingUnreadScroll = pendingUnreadScrollRef.current;
    const unreadScrollBlocking = Boolean(pendingUnreadScroll?.channelId === channelId && !pendingUnreadScroll.positioned);
    const requestedMessageId = requestedMessageIdRef.current;
    const pendingMessageScroll = pendingMessageScrollRef.current;
    const messageScrollBlocking = Boolean(
      requestedMessageId &&
      !(
        pendingMessageScroll?.channelId === channelId &&
        pendingMessageScroll.messageId === requestedMessageId &&
        pendingMessageScroll.positioned
      ),
    );
    if (
      !channelId ||
      !anchor ||
      !hasMainFeedUnread(anchor) ||
      messagesLoadingRef.current ||
      !appAttentionStateRef.current.activelyViewed ||
      manualUnreadAutoReadSuppressedRef.current ||
      unreadScrollBlocking ||
      messageScrollBlocking ||
      pendingReadingPositionScrollRef.current?.channelId === channelId
    ) {
      return;
    }

    if (controller.ensureRetryTimer(channelId)) {
      return;
    }

    const selection = selectChatReadThroughCandidate({
      container: messageScrollRef.current,
      currentUserId: currentUserIdRef.current,
      hasNewerMessages: hasNewerMessagesRef.current,
      messages: messagesRef.current,
      unreadAnchor: anchor,
    });
    if (!selection) {
      return;
    }

    const channel = activeChannelRef.current?.id === channelId ? activeChannelRef.current : null;
    const member = currentMembership(channel, currentUserIdRef.current);
    controller.commitReadTarget(
      {
        baselineLastViewedAt: member?.lastViewedAt ?? null,
        baselineMainMentionCount: anchor.mainMentionCount,
        baselineUnreadCount: anchor.unreadCount,
        channelId,
        clearsAllMainUnread: selection.coversAllMainUnread,
        clearsThreads: false,
        remainingMainMentionCount: selection.remainingMainMentionCount,
        remainingMainUnreadCount: selection.remainingMainUnreadCount,
        targetCreatedAt: selection.candidate.createdAt,
        targetMessageId: selection.candidate.id,
      },
      { immediate: selection.coversAllMainUnread },
    );
  }, [
    activeChannelIdRef,
    appAttentionStateRef,
    controller,
    currentUserIdRef,
    hasNewerMessagesRef,
    messageScrollRef,
    messagesLoadingRef,
    messagesRef,
    pendingMessageScrollRef,
    pendingReadingPositionScrollRef,
    pendingUnreadScrollRef,
    requestedMessageIdRef,
  ]);
  scheduleVisibleReadReceiptRef.current = scheduleVisibleReadReceipt;

  const markChannelReadOnComposerFocus = useCallback((targetChannelId?: string) => {
    const channelId = targetChannelId ?? activeChannelIdRef.current;
    if (!channelId || channelId !== activeChannelIdRef.current) return;
    const anchor = serverUnreadAnchorRef.current;
    if (
      !anchor ||
      !hasMainFeedUnread(anchor) ||
      messagesLoadingRef.current ||
      !appAttentionStateRef.current.activelyViewed ||
      manualUnreadAutoReadSuppressedRef.current
    ) {
      return;
    }

    const plan = resolveComposerInteractionReadPlan({
      hasNewerMessages: hasNewerMessagesRef.current,
      interaction: "composer-focus",
      messages: messagesRef.current,
    });
    if (plan.kind === "flush-visible") {
      scheduleVisibleReadReceipt();
      flushPendingReadReceipt(channelId);
      return;
    }

    const channel = activeChannelRef.current?.id === channelId ? activeChannelRef.current : null;
    const member = currentMembership(channel, currentUserIdRef.current);
    controller.commitReadTarget(
      {
        baselineLastViewedAt: member?.lastViewedAt ?? null,
        baselineMainMentionCount: anchor.mainMentionCount,
        baselineUnreadCount: anchor.unreadCount,
        channelId,
        clearsAllMainUnread: true,
        clearsThreads: false,
        remainingMainMentionCount: 0,
        remainingMainUnreadCount: 0,
        targetCreatedAt: plan.targetCreatedAt,
        targetMessageId: plan.targetMessageId,
      },
      { immediate: true },
    );
  }, [
    activeChannelIdRef,
    appAttentionStateRef,
    controller,
    currentUserIdRef,
    flushPendingReadReceipt,
    hasNewerMessagesRef,
    messagesLoadingRef,
    messagesRef,
    scheduleVisibleReadReceipt,
  ]);

  const beginMainMessageSendRead = useCallback((channelId: string): MainMessageSendReadToken => {
    const isActive = channelId === activeChannelIdRef.current;
    const channel = isActive
      ? activeChannelRef.current
      : channelsRef.current.find((item) => item.id === channelId) ?? null;
    const anchor = isActive
      ? serverUnreadAnchorRef.current
      : channel ? buildUnreadAnchor(channel, currentUserIdRef.current) : null;
    return controller.beginMainMessageSend({
      anchor,
      channel,
      channelId,
    });
  }, [activeChannelIdRef, controller, currentUserIdRef]);

  const completeMainMessageSendRead = useCallback((
    channelId: string,
    sentMessage: ChatMessage,
    token: MainMessageSendReadToken,
  ) => {
    if (!isAuthSessionSnapshotCurrent(token.sessionSnapshot) || sentMessage.rootMessageId) return;
    const isActive = channelId === activeChannelIdRef.current;
    if (isActive) {
      manualUnreadAutoReadSuppressedRef.current = false;
    }
    const channel = isActive
      ? activeChannelRef.current
      : channelsRef.current.find((item) => item.id === channelId) ?? null;
    const anchor = isActive
      ? serverUnreadAnchorRef.current
      : channel ? buildUnreadAnchor(channel, currentUserIdRef.current) : null;
    controller.completeMainMessageSend({
      anchor,
      channel,
      channelId,
      sendEpoch: token.sendEpoch,
      sentMessage,
      sessionSnapshot: token.sessionSnapshot,
    });
  }, [activeChannelIdRef, controller, currentUserIdRef]);

  const failMainMessageSendRead = useCallback((channelId: string, token: MainMessageSendReadToken) => {
    controller.failMainMessageSend(channelId, token.sessionSnapshot);
  }, [controller]);

  useEffect(() => () => {
    controller.dispose();
  }, [controller]);

  useEffect(() => {
    manualUnreadAutoReadSuppressedRef.current = false;
    controller.resetForUserChange();
  }, [controller, currentUserId]);

  useEffect(() => {
    setServerUnreadAnchor(activeChannel ? buildUnreadAnchor(activeChannel, currentUserId) : null);
  }, [activeChannel, currentUserId]);

  useEffect(() => {
    controller.reconcileServerChannels(channels);
  }, [channels, controller]);

  useEffect(() => {
    if (appAttentionState.activelyViewed) {
      scheduleVisibleReadReceipt();
    } else {
      flushPendingReadReceipt(activeChannelIdRef.current);
    }
  }, [activeChannelIdRef, appAttentionState.activelyViewed, flushPendingReadReceipt, scheduleVisibleReadReceipt]);

  useLayoutEffect(() => {
    scheduleVisibleReadReceipt();
  }, [messages, messagesLoading, readReceiptRevision, scheduleVisibleReadReceipt, serverUnreadAnchor]);

  useEffect(() => {
    if (!hasMainFeedUnread(serverUnreadAnchor)) return undefined;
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
  }, [messageScrollRef, scheduleVisibleReadReceipt, serverUnreadAnchor, subscribeLayoutChanges]);

  const markActiveChannelUnread = useCallback(async () => {
    const channelId = activeChannelId;
    if (!channelId) return;
    manualUnreadAutoReadSuppressedRef.current = true;
    await controller.markUnread(channelId);
  }, [activeChannelId, controller]);

  const clearActiveChannelUnread = useCallback(async () => {
    const channelId = activeChannelIdRef.current;
    if (!channelId) return;
    manualUnreadAutoReadSuppressedRef.current = false;
    await controller.clearChannelUnread({
      anchor: serverUnreadAnchorRef.current,
      channel: activeChannelRef.current?.id === channelId ? activeChannelRef.current : null,
      channelId,
    });
  }, [activeChannelIdRef, controller]);

  const markMessageUnread = useCallback(async (message: ChatMessage) => {
    if (message.channelId === activeChannelIdRef.current) {
      manualUnreadAutoReadSuppressedRef.current = true;
    }
    await controller.markUnread(message.channelId, message.id);
  }, [activeChannelIdRef, controller]);

  const activeOptimisticEntry = useMemo(() => {
    if (!activeChannelId) return undefined;
    const entry = optimisticReadByChannelId.get(activeChannelId);
    if (!entry) return undefined;
    if (activeChannel && isOptimisticReadSupersededByServer(activeChannel, entry, currentUserId)) {
      return undefined;
    }
    return entry;
  }, [activeChannel, activeChannelId, currentUserId, optimisticReadByChannelId]);

  const unreadAnchor = useMemo(
    () => projectUnreadAnchorWithOptimisticRead(serverUnreadAnchor, activeOptimisticEntry),
    [activeOptimisticEntry, serverUnreadAnchor],
  );

  return {
    beginMainMessageSendRead,
    clearActiveChannelUnread,
    completeMainMessageSendRead,
    failMainMessageSendRead,
    flushPendingReadReceipt,
    markActiveChannelUnread,
    markChannelReadOnComposerFocus,
    markMessageUnread,
    optimisticReadByChannelId,
    resetForChannelOpen,
    scheduleVisibleReadReceipt,
    unreadAnchor,
  };
}
