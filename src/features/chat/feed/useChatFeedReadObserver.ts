import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { isAuthSessionSnapshotCurrent } from "../../../state/authSessionGuard";
import type { ChatChannel, ChatMessage } from "../../../types/orf";
import type { AppAttentionState } from "../../interaction/appAttentionState";
import type { ChatFeedReadingPosition } from "./chatFeedReadingPosition";
import {
  buildUnreadAnchor,
  chatMessageRawOrderKey,
  currentMembership,
  hasMainFeedUnread,
  type ChatFeedSnapshot,
  type UnreadAnchor,
} from "./chatModels";
import {
  type OptimisticChannelReadEntry,
  isOptimisticReadSupersededByServer,
  projectUnreadAnchorWithOptimisticRead,
  resolveComposerInteractionReadPlan,
  selectChatReadThroughCandidate,
} from "./chatReadObserver";
import {
  getSessionChatReadReceiptController,
  type ChatReadReceiptController,
  type ChatReadReceiptSubscriber,
  type MainMessageSendReadToken,
} from "./chatReadReceiptController";
import type { PendingMessageScroll, PendingUnreadScroll } from "./useChatFeedAnchorController";

export type { MainMessageSendReadToken } from "./chatReadReceiptController";

export type BeginMainMessageSendReadOptions = {
  sendId?: string;
  showsOverlay?: boolean;
};

type UseChatFeedReadObserverInput = {
  activeChannel: ChatChannel | null;
  activeChannelId: string | null;
  activeChannelIdRef: MutableRefObject<string | null>;
  appAttentionState: AppAttentionState;
  appAttentionStateRef: MutableRefObject<AppAttentionState>;
  channels: ChatChannel[];
  controller?: ChatReadReceiptController;
  currentUserId?: string;
  currentUserIdRef: MutableRefObject<string | undefined>;
  feedCacheRef?: MutableRefObject<Map<string, ChatFeedSnapshot>>;
  feedWindowReady?: boolean;
  hasNewerMessagesRef: MutableRefObject<boolean>;
  isTeamCurrent: () => boolean;
  isLatestScrollPending?: () => boolean;
  isLayoutTogglePending?: () => boolean;
  messageScrollRef: MutableRefObject<HTMLDivElement | null>;
  messages: ChatMessage[];
  messagesLoading: boolean;
  messagesLoadingRef: MutableRefObject<boolean>;
  messagesRef: MutableRefObject<ChatMessage[]>;
  notify: (message: string) => void;
  onChannelUpdate: (channel: ChatChannel) => void;
  onReconcileChannel?: ChatReadReceiptSubscriber["onReconcileChannel"];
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
  controller: injectedController,
  currentUserId,
  currentUserIdRef,
  feedCacheRef,
  feedWindowReady = true,
  hasNewerMessagesRef,
  isTeamCurrent,
  isLatestScrollPending,
  isLayoutTogglePending,
  messageScrollRef,
  messages,
  messagesLoading,
  messagesLoadingRef,
  messagesRef,
  notify,
  onChannelUpdate,
  onReconcileChannel,
  onUnreadSummaryRefresh,
  pendingMessageScrollRef,
  pendingReadingPositionScrollRef,
  pendingUnreadScrollRef,
  requestedMessageIdRef,
  subscribeLayoutChanges,
}: UseChatFeedReadObserverInput) {
  const controller = injectedController ?? getSessionChatReadReceiptController();
  const [anchorOverride, setAnchorOverride] = useState<{
    anchor: UnreadAnchor | null;
    channelId: string;
    lastViewedAt: string | null;
  } | null>(null);
  const [optimisticReadByChannelId, setOptimisticReadByChannelId] = useState<ReadonlyMap<string, OptimisticChannelReadEntry>>(
    () => controller.getOptimisticEntries(),
  );
  const [readReceiptRevision, setReadReceiptRevision] = useState(0);

  // Derive serverUnreadAnchor synchronously from activeChannel so unreadAnchor and ChatSidebar
  // ALWAYS share the exact same render commit (eliminating 1-commit lag behind channels updates).
  const derivedServerUnreadAnchor = useMemo(
    () => (activeChannel ? buildUnreadAnchor(activeChannel, currentUserId) : null),
    [activeChannel, currentUserId],
  );
  const serverUnreadAnchor = useMemo(() => {
    if (!activeChannelId) return null;
    if (!anchorOverride || anchorOverride.channelId !== activeChannelId) {
      return derivedServerUnreadAnchor;
    }
    const channelViewedAt = currentMembership(activeChannel, currentUserId)?.lastViewedAt ?? null;
    const overrideNewerThanChannel = Boolean(
      anchorOverride.lastViewedAt &&
      (!channelViewedAt || anchorOverride.lastViewedAt > channelViewedAt),
    );
    return overrideNewerThanChannel ? anchorOverride.anchor : derivedServerUnreadAnchor;
  }, [activeChannel, activeChannelId, anchorOverride, currentUserId, derivedServerUnreadAnchor]);

  const activeChannelRef = useRef<ChatChannel | null>(activeChannel);
  activeChannelRef.current = activeChannel;
  const channelsRef = useRef<ChatChannel[]>(channels);
  channelsRef.current = channels;
  const controllerRef = useRef<ChatReadReceiptController>(controller);
  controllerRef.current = controller;
  const feedWindowReadyRef = useRef(feedWindowReady);
  feedWindowReadyRef.current = feedWindowReady;
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
  const onChannelUpdateRef = useRef(onChannelUpdate);
  onChannelUpdateRef.current = onChannelUpdate;
  const onReconcileChannelRef = useRef(onReconcileChannel);
  onReconcileChannelRef.current = onReconcileChannel;
  const onUnreadSummaryRefreshRef = useRef(onUnreadSummaryRefresh);
  onUnreadSummaryRefreshRef.current = onUnreadSummaryRefresh;
  const scheduleVisibleReadReceiptRef = useRef<() => void>(() => undefined);
  const serverUnreadAnchorRef = useRef<UnreadAnchor | null>(null);
  serverUnreadAnchorRef.current = serverUnreadAnchor;

  const applyServerAnchorIfCurrent = useCallback((channelId: string, responseChannel: ChatChannel) => {
    if (
      activeChannelIdRef.current !== channelId ||
      controllerRef.current.isManualUnreadSuppressed(channelId)
    ) {
      return;
    }
    const currentActiveChannel = activeChannelRef.current?.id === channelId ? activeChannelRef.current : null;
    const currentViewedAt = currentMembership(currentActiveChannel, currentUserIdRef.current)?.lastViewedAt ?? null;
    const responseViewedAt = currentMembership(responseChannel, currentUserIdRef.current)?.lastViewedAt ?? null;
    const responseNotOlderThanActive = !currentViewedAt || (responseViewedAt !== null && responseViewedAt >= currentViewedAt);
    if (responseNotOlderThanActive) {
      setAnchorOverride({
        anchor: buildUnreadAnchor(responseChannel, currentUserIdRef.current),
        channelId,
        lastViewedAt: responseViewedAt,
      });
    }
  }, [activeChannelIdRef, currentUserIdRef]);
  const applyServerAnchorIfCurrentRef = useRef(applyServerAnchorIfCurrent);
  applyServerAnchorIfCurrentRef.current = applyServerAnchorIfCurrent;

  const hasReconcileChannel = Boolean(onReconcileChannel);

  useEffect(() => {
    controller.setSessionUnreadSummaryRefresh(() => onUnreadSummaryRefreshRef.current());
    const unsubscribe = controller.subscribe({
      onChannelUpdate: (channel) => onChannelUpdateRef.current(channel),
      onManualUnreadConfirmed: (channel) => {
        if (activeChannelIdRef.current !== channel.id) return;
        const member = currentMembership(channel, currentUserIdRef.current);
        setAnchorOverride({
          anchor: {
            channelId: channel.id,
            lastReadAt: member?.lastReadAt ?? null,
            lastReadMessageId: member?.lastReadMessageId ?? null,
            lastReadOrderKey: member?.lastReadOrderKey ?? null,
            manuallyUnread: true,
            mainMentionCount: channel.mainMentionCount,
            mentionCount: channel.mentionCount,
            threadMentionCount: channel.threadMentionCount,
            threadUnreadCount: channel.threadUnreadCount,
            unreadCount: channel.unreadCount,
          },
          channelId: channel.id,
          lastViewedAt: member?.lastViewedAt ?? null,
        });
      },
      onManualUnreadFailed: (channelId, error) => {
        if (activeChannelIdRef.current === channelId) {
          notifyRef.current(error instanceof Error ? error.message : "标记未读失败");
        }
      },
      onNotify: (message) => notifyRef.current(message),
      onOptimisticMapChange: (entries) => setOptimisticReadByChannelId(entries),
      onReadCycleSettled: (channelId, session) => {
        if (activeChannelIdRef.current !== channelId || !isAuthSessionSnapshotCurrent(session)) return;
        setReadReceiptRevision((revision) => revision + 1);
      },
      onReadResponseConfirmed: (channel) => {
        applyServerAnchorIfCurrentRef.current(channel.id, channel);
      },
      onReconcileChannel: hasReconcileChannel ? (channelId) => onReconcileChannelRef.current!(channelId) : undefined,
      onRetryReady: (channelId) => {
        if (activeChannelIdRef.current === channelId) {
          scheduleVisibleReadReceiptRef.current();
        }
      },
      onUnreadSummaryRefresh: () => onUnreadSummaryRefreshRef.current(),
    });
    return () => {
      controller.flushAllForPageLeave();
      unsubscribe();
    };
  }, [activeChannelIdRef, controller, currentUserIdRef, hasReconcileChannel]);

  const flushPendingReadReceipt = useCallback((channelId = activeChannelIdRef.current) => {
    controllerRef.current.flushChannel(channelId);
  }, [activeChannelIdRef]);

  const confirmAuthoritativeChannelReadable = useCallback((channelId: string, startedAt: number) => {
    controllerRef.current.confirmAuthoritativeChannelReadable(channelId, startedAt);
  }, []);

  const resetForChannelOpen = useCallback((anchor: UnreadAnchor | null, channel: ChatChannel | null = null) => {
    const channelId = channel?.id ?? anchor?.channelId ?? activeChannelIdRef.current;
    if (channelId) {
      controllerRef.current.onChannelOpen(channelId, channel);
    }
    setAnchorOverride(null);
  }, [activeChannelIdRef]);

  const isFeedPositioningBlocking = useCallback((channelId: string) => {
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
    return (
      unreadScrollBlocking ||
      messageScrollBlocking ||
      pendingReadingPositionScrollRef.current?.channelId === channelId
    );
  }, [
    pendingMessageScrollRef,
    pendingReadingPositionScrollRef,
    pendingUnreadScrollRef,
    requestedMessageIdRef,
  ]);

  const scheduleVisibleReadReceipt = useCallback(() => {
    const channelId = activeChannelIdRef.current;
    const anchor = serverUnreadAnchorRef.current;
    if (
      !channelId ||
      !anchor ||
      !hasMainFeedUnread(anchor) ||
      !feedWindowReadyRef.current ||
      !isTeamCurrent() ||
      messagesLoadingRef.current ||
      !appAttentionStateRef.current.activelyViewed ||
      controllerRef.current.isAutomaticReadBlocked(channelId) ||
      isFeedPositioningBlocking(channelId) ||
      Boolean(isLatestScrollPending?.()) ||
      Boolean(isLayoutTogglePending?.())
    ) {
      return;
    }

    if (controllerRef.current.ensureRetryTimer(channelId)) {
      return;
    }

    const feedSnapshot = feedCacheRef?.current.get(channelId);
    const selection = selectChatReadThroughCandidate({
      container: messageScrollRef.current,
      currentUserId: currentUserIdRef.current,
      hasNewerMessages: hasNewerMessagesRef.current,
      hasOlderMessages: feedSnapshot?.hasOlderMessages ?? false,
      messages: messagesRef.current,
      unreadAnchor: anchor,
      visiblePageSyncedThroughAt: feedSnapshot?.visiblePageSyncedThroughAt,
      visiblePageSyncedThroughMessageId: feedSnapshot?.visiblePageSyncedThroughMessageId,
    });
    if (!selection) {
      return;
    }

    const channel = activeChannelRef.current?.id === channelId ? activeChannelRef.current : null;
    const member = currentMembership(channel, currentUserIdRef.current);
    const toTargetInput = (coverage: {
      candidate: ChatMessage;
      coveredLoadedCount: number;
      coveredLoadedMentionCount: number;
      coversAllMainUnread: boolean;
      remainingMainMentionCount: number;
      remainingMainUnreadCount: number;
    }) => ({
      baselineLastViewedAt: member?.lastViewedAt ?? null,
      baselineMainMentionCount: anchor.mainMentionCount,
      baselineUnreadCount: anchor.unreadCount,
      channelId,
      clearsAllMainUnread: coverage.coversAllMainUnread,
      clearsThreads: false,
      coveredMentionCount: coverage.coveredLoadedMentionCount,
      coveredUnreadCount: coverage.coveredLoadedCount,
      remainingMainMentionCount: coverage.remainingMainMentionCount,
      remainingMainUnreadCount: coverage.remainingMainUnreadCount,
      targetCreatedAt: coverage.candidate.createdAt,
      targetMessageId: coverage.candidate.id,
      targetOrderKey: chatMessageRawOrderKey(coverage.candidate),
    });
    const fallbackTarget = selection.fallbackSelection ? toTargetInput(selection.fallbackSelection) : null;
    controllerRef.current.commitReadTarget(
      toTargetInput(selection),
      { fallbackTarget, immediate: selection.coversAllMainUnread },
    );
  }, [
    activeChannelIdRef,
    appAttentionStateRef,
    currentUserIdRef,
    hasNewerMessagesRef,
    isFeedPositioningBlocking,
    isTeamCurrent,
    isLatestScrollPending,
    isLayoutTogglePending,
    messageScrollRef,
    messagesLoadingRef,
    messagesRef,
  ]);
  scheduleVisibleReadReceiptRef.current = scheduleVisibleReadReceipt;

  const markChannelReadOnComposerFocus = useCallback((targetChannelId?: string) => {
    const channelId = targetChannelId ?? activeChannelIdRef.current;
    if (!channelId || channelId !== activeChannelIdRef.current) return;
    const anchor = serverUnreadAnchorRef.current;
    if (
      !anchor ||
      !hasMainFeedUnread(anchor) ||
      !feedWindowReadyRef.current ||
      !isTeamCurrent() ||
      messagesLoadingRef.current ||
      !appAttentionStateRef.current.activelyViewed ||
      controllerRef.current.isAutomaticReadBlocked(channelId) ||
      isFeedPositioningBlocking(channelId)
    ) {
      return;
    }

    const feedSnapshot = feedCacheRef?.current.get(channelId);
    const plan = resolveComposerInteractionReadPlan({
      hasNewerMessages: hasNewerMessagesRef.current,
      interaction: "composer-focus",
      messages: messagesRef.current,
      visiblePageSyncedThroughAt: feedSnapshot?.visiblePageSyncedThroughAt,
      visiblePageSyncedThroughMessageId: feedSnapshot?.visiblePageSyncedThroughMessageId,
    });
    if (plan.kind === "flush-visible") {
      scheduleVisibleReadReceipt();
      flushPendingReadReceipt(channelId);
      return;
    }

    const channel = activeChannelRef.current?.id === channelId ? activeChannelRef.current : null;
    const member = currentMembership(channel, currentUserIdRef.current);
    controllerRef.current.commitReadTarget(
      {
        baselineLastViewedAt: member?.lastViewedAt ?? null,
        baselineMainMentionCount: anchor.mainMentionCount,
        baselineUnreadCount: anchor.unreadCount,
        channelId,
        clearsAllMainUnread: true,
        clearsThreads: false,
        coveredMentionCount: anchor.mainMentionCount,
        coveredUnreadCount: anchor.unreadCount,
        remainingMainMentionCount: 0,
        remainingMainUnreadCount: 0,
        targetCreatedAt: plan.targetCreatedAt,
        targetMessageId: plan.targetMessageId,
        targetOrderKey: plan.targetOrderKey,
      },
      { immediate: true },
    );
  }, [
    activeChannelIdRef,
    appAttentionStateRef,
    currentUserIdRef,
    flushPendingReadReceipt,
    hasNewerMessagesRef,
    isFeedPositioningBlocking,
    isTeamCurrent,
    messagesLoadingRef,
    messagesRef,
    scheduleVisibleReadReceipt,
  ]);

  const beginMainMessageSendRead = useCallback((
    channelId: string,
    options: BeginMainMessageSendReadOptions = {},
  ): MainMessageSendReadToken => {
    const isActive = channelId === activeChannelIdRef.current;
    const channel = isActive
      ? activeChannelRef.current
      : channelsRef.current.find((item) => item.id === channelId) ?? null;
    const anchor = isActive
      ? serverUnreadAnchorRef.current
      : channel ? buildUnreadAnchor(channel, currentUserIdRef.current) : null;
    return controllerRef.current.beginMainMessageSend({
      anchor,
      channel,
      channelId,
      sendId: options.sendId,
      showsOverlay: options.showsOverlay,
    });
  }, [activeChannelIdRef, currentUserIdRef]);

  const completeMainMessageSendRead = useCallback((
    channelId: string,
    sentMessage: ChatMessage,
    token: MainMessageSendReadToken,
    responseChannel?: ChatChannel | null,
  ) => {
    if (!isAuthSessionSnapshotCurrent(token.sessionSnapshot) || sentMessage.rootMessageId) return;
    const isActive = channelId === activeChannelIdRef.current;
    const channel = isActive
      ? activeChannelRef.current
      : channelsRef.current.find((item) => item.id === channelId) ?? null;
    const anchor = isActive
      ? serverUnreadAnchorRef.current
      : channel ? buildUnreadAnchor(channel, currentUserIdRef.current) : null;
    controllerRef.current.completeMainMessageSend({
      anchor,
      channel,
      channelId,
      responseChannel,
      sentMessage,
      token,
    });
  }, [activeChannelIdRef, currentUserIdRef]);

  const failMainMessageSendRead = useCallback((channelId: string, token: MainMessageSendReadToken) => {
    controllerRef.current.failMainMessageSend(channelId, token);
  }, []);

  // Reconcile server channel read-state versions synchronously in useLayoutEffect BEFORE
  // scheduleVisibleReadReceipt runs in the next useLayoutEffect so batched React updates
  // containing external manual-unread cannot leak a visibility sample before suppression engages.
  useLayoutEffect(() => {
    controllerRef.current.reconcileServerChannels(channels, activeChannel?.id ?? null);
  }, [activeChannel?.id, channels]);

  useEffect(() => {
    if (appAttentionState.activelyViewed) {
      scheduleVisibleReadReceipt();
    } else {
      flushPendingReadReceipt(activeChannelIdRef.current);
    }
  }, [activeChannelIdRef, appAttentionState.activelyViewed, flushPendingReadReceipt, scheduleVisibleReadReceipt]);

  useLayoutEffect(() => {
    scheduleVisibleReadReceipt();
  }, [feedWindowReady, messages, messagesLoading, readReceiptRevision, scheduleVisibleReadReceipt, serverUnreadAnchor]);

  useEffect(() => {
    if (!hasMainFeedUnread(serverUnreadAnchor)) return undefined;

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
  }, [scheduleVisibleReadReceipt, serverUnreadAnchor, subscribeLayoutChanges]);

  const markActiveChannelUnread = useCallback(async () => {
    const channelId = activeChannelId;
    if (!channelId) return;
    await controllerRef.current.markUnread(channelId);
  }, [activeChannelId]);

  const clearActiveChannelUnread = useCallback(async () => {
    const channelId = activeChannelIdRef.current;
    if (!channelId) return;
    await controllerRef.current.clearChannelUnread({
      anchor: serverUnreadAnchorRef.current,
      channel: activeChannelRef.current?.id === channelId ? activeChannelRef.current : null,
      channelId,
    });
  }, [activeChannelIdRef]);

  const markMessageUnread = useCallback(async (message: ChatMessage) => {
    await controllerRef.current.markUnread(message.channelId, message.id);
  }, []);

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
    confirmAuthoritativeChannelReadable,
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
