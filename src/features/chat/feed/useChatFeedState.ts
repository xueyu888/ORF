import { useCallback, useEffect, useRef, useState } from "react";
import {
  getActiveAuthSessionSnapshot,
  isAuthSessionSnapshotCurrent,
  type AuthSessionSnapshot,
} from "../../../state/authSessionGuard";
import {
  ApiError,
  getChatMessageContext,
  getChatMessages,
  getChatUnreadTarget,
} from "../../../state/apiClient";
import type { ChatChannel, ChatMessage } from "../../../types/orf";
import type { AppAttentionState } from "../../interaction/appAttentionState";
import { resolveChatFeedOpenIntent } from "./chatFeedOpenIntent";
import {
  clearChatFeedReadingPosition,
  readChatFeedReadingPosition,
  rememberChatLastChannel,
  type ChatFeedReadingPosition,
} from "./chatFeedReadingPosition";
import {
  isChatFeedNearOldest,
  isChatFeedScrollAnchorRestored,
  readChatFeedScrollAnchor,
  restoreChatFeedPrependedWindowPosition,
  restoreChatFeedScrollAnchor,
  scrollChatFeedToMessage,
  scrollChatFeedToUnread,
} from "./chatFeedScroll";
import {
  chatFeedSessionPrefetchRequests,
  chatFeedSessionSnapshots,
  subscribeChatFeedSnapshotChanges,
} from "./chatFeedSessionCache";
import {
  acknowledgeConfirmedSessionMessages,
  broadcastChatAuthoritativeMessages,
  collectChatMessageProtectedFields,
  commitChatLatestPageSyncSeq,
  createChatMessageSyncScope,
  observeChatAuthoritativeMessages,
  resetChatMessageSyncTracker,
  subscribeChatAuthoritativeMessages,
} from "./chatMessageSyncTracker";
import {
  buildUnreadAnchor,
  canLoadLatestFeedWindow,
  chatMessagePageSize,
  createFeedSnapshot,
  isFreshFeedSnapshot,
  prependOlderFeedMessages,
  promoteReconciledLatestWindow,
  reconcileFeedLatestWindow,
  replaceFeedMessages,
  selectFresherLatestMessages,
  shouldPreserveFeedWindow,
  type ChatFeedSnapshot,
  type ChatUnreadJumpTarget,
} from "./chatModels";
import { shouldRecordChatFeedReadingPosition } from "./chatScrollController";
import {
  useChatFeedAnchorController,
  type PendingMessageScroll,
  type PendingReadingPositionScroll,
  type PendingUnreadScroll,
} from "./useChatFeedAnchorController";
import { useChatFeedMessageMutations } from "./useChatFeedMessageMutations";
import { useChatFeedReadObserver } from "./useChatFeedReadObserver";

export type ChatFeedThreadTarget = {
  focusMessageId: string;
  rootMessageId: string;
};

export type ChatFeedViewportOwnership = {
  channelId: string;
  loadId: number;
  valid: boolean;
  viewportRevision: number;
};

type LatestViewportMode = "background" | "postSend" | "explicitUser";

type UseChatFeedStateInput = {
  activeChannel: ChatChannel | null;
  appAttentionState: AppAttentionState;
  channels: ChatChannel[];
  currentUserId?: string;
  notify: (message: string) => void;
  onChannelUpdate: (channel: ChatChannel) => void;
  onReconcileChannel?: (channelId: string) => Promise<ChatChannel | null>;
  onRequestedMessageConsumed: () => void;
  onRequestedMessageLocated: (messageId: string) => void;
  onRequestedMessageUnavailable: () => void;
  onRequestedMessageRedirect: (messageId: string) => void;
  onThreadTarget: (target: ChatFeedThreadTarget) => void;
  onUnreadSummaryRefresh: () => Promise<void>;
  requestedMessageId: string | null;
};

export function useChatFeedState({
  activeChannel,
  appAttentionState,
  channels,
  currentUserId,
  notify,
  onChannelUpdate,
  onReconcileChannel,
  onRequestedMessageConsumed,
  onRequestedMessageLocated,
  onRequestedMessageUnavailable,
  onRequestedMessageRedirect,
  onThreadTarget,
  onUnreadSummaryRefresh,
  requestedMessageId,
}: UseChatFeedStateInput) {
  const [messages, setMessagesState] = useState<ChatMessage[]>([]);
  const latestQueuedMessagesRef = useRef<ChatMessage[]>(messages);
  const setMessages = useCallback((next: ChatMessage[]) => {
    latestQueuedMessagesRef.current = next;
    setMessagesState(next);
  }, []);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [olderMessagesLoading, setOlderMessagesLoading] = useState(false);
  const [hasNewerMessages, setHasNewerMessages] = useState(false);
  const [hasOlderMessages, setHasOlderMessages] = useState(false);
  const [feedChannelId, setFeedChannelId] = useState<string | null>(null);
  const activeChannelRef = useRef<ChatChannel | null>(activeChannel);
  const activeChannelIdRef = useRef<string | null>(null);
  const appAttentionStateRef = useRef(appAttentionState);
  const currentUserIdRef = useRef<string | undefined>(undefined);
  const contextRequestKeyRef = useRef<string | null>(null);
  const feedCacheRef = useRef(chatFeedSessionSnapshots());
  const feedWindowLoadIdRef = useRef(0);
  const windowSyncScopeRef = useRef(createChatMessageSyncScope());
  const channelSyncScopeRef = useRef(createChatMessageSyncScope());
  const hasNewerMessagesRef = useRef(false);
  const lastSyncUserIdRef = useRef<string | undefined>(currentUserId);
  const loadedChannelWindowIdRef = useRef<string | null>(null);
  const standardWindowLoadRef = useRef<{ channelId: string; intent: "latest" | "restore" | "unread" } | null>(null);
  const messageScrollRef = useRef<HTMLDivElement | null>(null);
  const messagesLoadingRef = useRef(false);
  const messagesRef = useRef<ChatMessage[]>([]);
  const olderLoadInFlightRef = useRef(false);
  const pendingMessageScrollRef = useRef<PendingMessageScroll | null>(null);
  const pendingReadingPositionScrollRef = useRef<PendingReadingPositionScroll | null>(null);
  const pendingUnreadScrollRef = useRef<PendingUnreadScroll | null>(null);
  const prefetchRequestsRef = useRef(chatFeedSessionPrefetchRequests());
  const requestedMessageIdRef = useRef<string | null>(requestedMessageId);
  const deepLinkCallbacksRef = useRef({
    notify,
    onRequestedMessageConsumed,
    onRequestedMessageRedirect,
    onRequestedMessageUnavailable,
    onThreadTarget,
  });
  deepLinkCallbacksRef.current = {
    notify,
    onRequestedMessageConsumed,
    onRequestedMessageRedirect,
    onRequestedMessageUnavailable,
    onThreadTarget,
  };
  const scheduleVisibleReadReceiptRef = useRef<() => void>(() => undefined);
  const validatedRequestedMessageKeyRef = useRef<string | null>(null);
  const activeChannelId = activeChannel?.id ?? null;
  const activeFeedIsState = Boolean(activeChannelId) && feedChannelId === activeChannelId;
  const activeWindowOwnerKey = activeChannelId ? `${currentUserId ?? ""}:${activeChannelId}` : null;
  const feedWindowReady = Boolean(
    activeWindowOwnerKey &&
    activeFeedIsState &&
    loadedChannelWindowIdRef.current === activeWindowOwnerKey,
  );
  activeChannelRef.current = activeChannel;
  activeChannelIdRef.current = activeChannelId;
  appAttentionStateRef.current = appAttentionState;
  currentUserIdRef.current = currentUserId;
  requestedMessageIdRef.current = requestedMessageId;
  const windowOwnerKey = useCallback(
    (channelId: string) => `${currentUserIdRef.current ?? ""}:${channelId}`,
    [],
  );

  useEffect(() => {
    if (lastSyncUserIdRef.current !== currentUserId) {
      lastSyncUserIdRef.current = currentUserId;
      resetChatMessageSyncTracker();
    }
  }, [currentUserId]);

  const {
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
  } = useChatFeedMessageMutations({
    activeChannelIdRef,
    feedCacheRef,
    messagesRef,
    prefetchRequestsRef,
    setFeedChannelId,
    setHasNewerMessages,
    setHasOlderMessages,
    setMessages,
  });

  useEffect(() => subscribeChatFeedSnapshotChanges((channelId) => {
    if (activeChannelIdRef.current !== channelId) return false;
    const latest = feedCacheRef.current.get(channelId);
    if (latest && messagesRef.current !== latest.messages) {
      applySnapshotToActiveFeed(channelId, latest);
    }
    return true;
  }), [applySnapshotToActiveFeed]);

  useEffect(() => subscribeChatAuthoritativeMessages((
    authoritativeMessages,
    sourceView,
    actorUserId,
    mutationFields,
    reactionEmojiName,
  ) => {
    if (sourceView === "feed" || authoritativeMessages.length === 0) return;
    if (actorUserId && currentUserIdRef.current && actorUserId !== currentUserIdRef.current) return;
    applyAuthoritativeMessagesToFeed(
      authoritativeMessages,
      actorUserId ?? currentUserIdRef.current,
      mutationFields,
      reactionEmojiName,
    );
  }), [applyAuthoritativeMessagesToFeed]);

  const {
    bumpViewportLayoutIntentRevision,
    handleLatestStickinessScroll,
    isLatestScrollPending,
    isLayoutTogglePending,
    readPendingLayoutToggle,
    readRestorableFeedPosition,
    readViewportSnapshot,
    rememberActiveFeedScroll,
    requestScrollToLatest,
    restoreActiveFeedAnchorUntilStable,
    runProgrammaticScroll,
    scrolledAwayFromLatest,
    setFollowingLatest,
    subscribeLayoutChanges,
  } = useChatFeedAnchorController({
    activeChannelId,
    activeChannelIdRef,
    appAttentionState,
    currentUserIdRef,
    feedCacheRef,
    latestQueuedMessagesRef,
    messageScrollRef,
    messages,
    messagesLoading,
    messagesRef,
    onAfterAnchorSettleRef: scheduleVisibleReadReceiptRef,
    onRequestedMessageConsumed,
    onRequestedMessageLocated,
    pendingMessageScrollRef,
    pendingReadingPositionScrollRef,
    pendingUnreadScrollRef,
    requestedMessageId,
  });

  const {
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
  } = useChatFeedReadObserver({
    activeChannel,
    activeChannelId,
    activeChannelIdRef,
    appAttentionState,
    appAttentionStateRef,
    channels,
    currentUserId,
    currentUserIdRef,
    feedCacheRef,
    feedWindowReady,
    hasNewerMessagesRef,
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
  });
  scheduleVisibleReadReceiptRef.current = scheduleVisibleReadReceipt;

  const claimFeedWindowOwnership = useCallback(() => {
    olderLoadInFlightRef.current = false;
    setOlderMessagesLoading(false);
    windowSyncScopeRef.current.releaseAll();
    return ++feedWindowLoadIdRef.current;
  }, []);

  const grantWindowReadEligibility = useCallback((channelId: string, options: { clearStandardOpenIntent?: boolean } = {}) => {
    loadedChannelWindowIdRef.current = windowOwnerKey(channelId);
    if (options.clearStandardOpenIntent && standardWindowLoadRef.current?.channelId === channelId) {
      standardWindowLoadRef.current = null;
    }
  }, [windowOwnerKey]);

  const hasPendingMainPositioning = useCallback((channelId: string) => Boolean(
    pendingUnreadScrollRef.current?.channelId === channelId ||
    pendingMessageScrollRef.current?.channelId === channelId ||
    pendingReadingPositionScrollRef.current?.channelId === channelId,
  ), []);

  const clearPendingPositioningForUserLatest = useCallback((options: { consumeRequestedMessage?: boolean } = {}) => {
    const hadRequestedIntent = Boolean(pendingMessageScrollRef.current || requestedMessageIdRef.current);
    pendingMessageScrollRef.current = null;
    pendingReadingPositionScrollRef.current = null;
    pendingUnreadScrollRef.current = null;
    if (options.consumeRequestedMessage && hadRequestedIntent) {
      onRequestedMessageConsumed();
    }
  }, [onRequestedMessageConsumed]);

  const canGrantLatestWindowReadEligibility = useCallback((
    channelId: string,
    options: { explicitUserLatest?: boolean; mergedIntoVisibleWindow: boolean },
  ) => {
    if (!options.mergedIntoVisibleWindow) return false;
    if (!options.explicitUserLatest && (requestedMessageIdRef.current || hasPendingMainPositioning(channelId))) {
      return false;
    }
    if (
      !options.explicitUserLatest &&
      loadedChannelWindowIdRef.current !== windowOwnerKey(channelId) &&
      standardWindowLoadRef.current?.channelId === channelId &&
      standardWindowLoadRef.current.intent === "unread"
    ) {
      // Failed unread-target fallback keeps preview restriction until an explicit user recovery succeeds.
      return false;
    }
    return true;
  }, [hasPendingMainPositioning, windowOwnerKey]);

  const acknowledgeChannelServerMessages = useCallback((
    _channelId: string,
    authSession: AuthSessionSnapshot,
    serverMessages: ChatMessage[],
  ) => {
    if (!isAuthSessionSnapshotCurrent(authSession)) return;
    acknowledgeConfirmedSessionMessages(serverMessages);
  }, []);

  const loadLatestWindowForOpen = useCallback(async (
    channelId: string,
    isCancelled: () => boolean,
    options: { grantReadEligibility?: boolean } = {},
  ) => {
    const grantReadEligibility = options.grantReadEligibility ?? true;
    const authSession = getActiveAuthSessionSnapshot();
    const requestSeq = windowSyncScopeRef.current.begin();
    try {
      const response = await getChatMessages({ channelId, limit: chatMessagePageSize });
      acknowledgeChannelServerMessages(channelId, authSession, response.messages);
      if (!isAuthSessionSnapshotCurrent(authSession) || isCancelled()) return;
      const currentSnapshot = feedCacheRef.current.get(channelId);
      const selection = selectFresherLatestMessages(
        currentSnapshot,
        response.messages,
        collectChatMessageProtectedFields(response.messages, requestSeq, {
          actorUserId: currentUserIdRef.current,
          channelId,
        }),
      );
      observeChatAuthoritativeMessages(response.messages, requestSeq);
      commitChatLatestPageSyncSeq(channelId, requestSeq);
      const snapshot = replaceFeedMessages(currentSnapshot, selection.messages, chatMessagePageSize, {
        latestPageSyncedMessageAt: selection.syncedPageThroughAt,
        requireTailVerification: true,
        versionIndex: selection.versionIndex,
      });
      feedCacheRef.current.set(channelId, snapshot);
      broadcastChatAuthoritativeMessages(selection.messages, "feed", { actorUserId: currentUserIdRef.current });
      if (grantReadEligibility) {
        grantWindowReadEligibility(channelId);
      }
      messagesRef.current = snapshot.messages;
      setFeedChannelId(channelId);
      setMessages(snapshot.messages);
      setHasNewerMessages(snapshot.hasNewerMessages);
      setHasOlderMessages(snapshot.hasOlderMessages);
      setFollowingLatest(grantReadEligibility);
      if (grantReadEligibility) {
        requestScrollToLatest("auto");
      }
    } finally {
      windowSyncScopeRef.current.finish(requestSeq);
    }
  }, [
    acknowledgeChannelServerMessages,
    grantWindowReadEligibility,
    requestScrollToLatest,
    setFollowingLatest,
  ]);

  const applyLatestMessagesToViewport = useCallback((
    channelId: string,
    latestMessages: ChatMessage[],
    behavior: ScrollBehavior,
    options: { mode?: LatestViewportMode; requestSeq?: number } = {},
  ) => {
    if (activeChannelIdRef.current !== channelId) return;
    const mode = options.mode ?? "background";
    const explicitUserLatest = mode === "explicitUser";
    const userLatestCommit = mode !== "background";
    const viewport = readViewportSnapshot();
    const pendingLayoutToggle = !userLatestCommit ? readPendingLayoutToggle() : null;
    const layoutTogglePending = Boolean(pendingLayoutToggle);
    const pendingPositioning =
      !userLatestCommit &&
      (hasPendingMainPositioning(channelId) || Boolean(requestedMessageIdRef.current));
    const commitLatest = userLatestCommit || (viewport.mode === "followingLatest" && !pendingPositioning);
    const scrollAnchor = !commitLatest && !pendingPositioning && !layoutTogglePending && viewport.mode === "browsingHistory"
      ? readChatFeedScrollAnchor(messageScrollRef.current)
      : null;
    const protectedMessageId = pendingLayoutToggle?.protectedMessageId ?? scrollAnchor?.messageId ?? null;
    const currentSnapshot = feedCacheRef.current.get(channelId);
    const selection = selectFresherLatestMessages(
      currentSnapshot,
      latestMessages,
      collectChatMessageProtectedFields(latestMessages, options.requestSeq, {
        actorUserId: currentUserIdRef.current,
        channelId,
      }),
    );
    observeChatAuthoritativeMessages(latestMessages, options.requestSeq);
    commitChatLatestPageSyncSeq(channelId, options.requestSeq);
    const reconciliation = commitLatest
      ? {
          mergedIntoVisibleWindow: true,
          snapshot: replaceFeedMessages(currentSnapshot, selection.messages, chatMessagePageSize, {
            latestPageSyncedMessageAt: selection.syncedPageThroughAt,
            requireTailVerification: explicitUserLatest,
            versionIndex: selection.versionIndex,
          }),
        }
      : reconcileFeedLatestWindow(currentSnapshot, selection.messages, chatMessagePageSize, {
          latestPageSyncedMessageAt: selection.syncedPageThroughAt,
          preserveVisibleWindow: pendingPositioning,
          protectedMessageId,
          versionIndex: selection.versionIndex,
        });
    if (
      canGrantLatestWindowReadEligibility(channelId, {
        explicitUserLatest,
        mergedIntoVisibleWindow: reconciliation.mergedIntoVisibleWindow,
      })
    ) {
      grantWindowReadEligibility(channelId, { clearStandardOpenIntent: explicitUserLatest });
    }
    feedCacheRef.current.set(channelId, reconciliation.snapshot);
    applySnapshotToActiveFeed(channelId, reconciliation.snapshot);
    broadcastChatAuthoritativeMessages(selection.messages, "feed", { actorUserId: currentUserIdRef.current });

    if (commitLatest) {
      requestScrollToLatest(behavior);
      return;
    }

    if (!reconciliation.mergedIntoVisibleWindow || !scrollAnchor) return;
    restoreActiveFeedAnchorUntilStable({
      channelId,
      restore: () => restoreChatFeedScrollAnchor(messageScrollRef.current, scrollAnchor),
      settled: () => isChatFeedScrollAnchorRestored(messageScrollRef.current, scrollAnchor),
      viewport,
    });
  }, [
    applySnapshotToActiveFeed,
    canGrantLatestWindowReadEligibility,
    grantWindowReadEligibility,
    hasPendingMainPositioning,
    readPendingLayoutToggle,
    readViewportSnapshot,
    requestScrollToLatest,
    restoreActiveFeedAnchorUntilStable,
  ]);

  const captureFeedViewportOwnership = useCallback((channelId: string): ChatFeedViewportOwnership => ({
    channelId,
    loadId: feedWindowLoadIdRef.current,
    valid: activeChannelIdRef.current === channelId,
    viewportRevision: readViewportSnapshot().revision,
  }), [readViewportSnapshot]);

  const isFeedViewportOwnershipCurrent = useCallback((ownership?: ChatFeedViewportOwnership) => {
    if (!ownership) return true;
    return (
      ownership.valid &&
      activeChannelIdRef.current === ownership.channelId &&
      feedWindowLoadIdRef.current === ownership.loadId &&
      readViewportSnapshot().revision === ownership.viewportRevision
    );
  }, [readViewportSnapshot]);

  const loadLatestMessages = useCallback(async (
    behavior: ScrollBehavior = "smooth",
    options: { explicitUserLatest?: boolean; requiredMessageId?: string; viewportOwnership?: ChatFeedViewportOwnership } = {},
  ) => {
    const channelId = activeChannelIdRef.current;
    if (!channelId) return;
    if (options.viewportOwnership && !isFeedViewportOwnershipCurrent(options.viewportOwnership)) return;
    const requestedMode: LatestViewportMode = options.explicitUserLatest
      ? "explicitUser"
      : options.requiredMessageId
        ? "postSend"
        : "background";
    const explicitUserLatest = requestedMode === "explicitUser";
    const loadId = explicitUserLatest
      ? claimFeedWindowOwnership()
      : feedWindowLoadIdRef.current;
    const isStale = () => feedWindowLoadIdRef.current !== loadId || activeChannelIdRef.current !== channelId;
    if (requestedMode !== "background") {
      clearPendingPositioningForUserLatest();
    }
    const startViewport = readViewportSnapshot();
    const hasExpiredLatestIntent = () => readViewportSnapshot().revision !== startViewport.revision;

    const previousSnapshot = feedCacheRef.current.get(channelId);
    const reconciledSnapshot = !options.requiredMessageId
      ? promoteReconciledLatestWindow(previousSnapshot)
      : undefined;
    if (reconciledSnapshot && reconciledSnapshot !== previousSnapshot) {
      feedCacheRef.current.set(channelId, reconciledSnapshot);
      if (
        canGrantLatestWindowReadEligibility(channelId, {
          explicitUserLatest,
          mergedIntoVisibleWindow: true,
        })
      ) {
        grantWindowReadEligibility(channelId, { clearStandardOpenIntent: explicitUserLatest });
        if (requestedMode !== "background" && requestedMessageIdRef.current) {
          onRequestedMessageConsumed();
        }
      }
      if (applySnapshotToActiveFeed(channelId, reconciledSnapshot)) {
        requestScrollToLatest(behavior);
      } else {
        setFollowingLatest(true);
      }
      if (explicitUserLatest) {
        setMessagesLoading(false);
      }
      return;
    }

    if (!feedCacheRef.current.has(channelId)) {
      setMessagesLoading(true);
    }
    const authSession = getActiveAuthSessionSnapshot();
    const requestSeq = windowSyncScopeRef.current.begin();
    try {
      const response = await getChatMessages({ channelId, limit: chatMessagePageSize });
      acknowledgeChannelServerMessages(channelId, authSession, response.messages);
      if (!isAuthSessionSnapshotCurrent(authSession) || isStale()) return;
      const effectiveMode: LatestViewportMode = hasExpiredLatestIntent() ? "background" : requestedMode;
      if (effectiveMode !== "background") {
        setFollowingLatest(true);
      }
      applyLatestMessagesToViewport(channelId, response.messages, behavior, {
        mode: effectiveMode,
        requestSeq,
      });
    } catch (error) {
      if (isAuthSessionSnapshotCurrent(authSession) && !isStale()) {
        notify(error instanceof Error ? error.message : "加载最新消息失败");
      }
    } finally {
      windowSyncScopeRef.current.finish(requestSeq);
      if (isAuthSessionSnapshotCurrent(authSession) && !isStale()) {
        setMessagesLoading(false);
        if (requestedMode !== "background" && requestedMessageIdRef.current) {
          onRequestedMessageConsumed();
        }
      }
    }
  }, [
    acknowledgeChannelServerMessages,
    applyLatestMessagesToViewport,
    applySnapshotToActiveFeed,
    canGrantLatestWindowReadEligibility,
    claimFeedWindowOwnership,
    clearPendingPositioningForUserLatest,
    grantWindowReadEligibility,
    isFeedViewportOwnershipCurrent,
    notify,
    onRequestedMessageConsumed,
    readViewportSnapshot,
    requestScrollToLatest,
    setFollowingLatest,
  ]);

  const reconcileLatestMessagesPreservingPosition = useCallback(async () => {
    const channelId = activeChannelIdRef.current;
    if (!channelId) return;
    const loadId = feedWindowLoadIdRef.current;
    const authSession = getActiveAuthSessionSnapshot();
    const requestSeq = windowSyncScopeRef.current.begin();
    try {
      const response = await getChatMessages({ channelId, limit: chatMessagePageSize });
      acknowledgeChannelServerMessages(channelId, authSession, response.messages);
      if (!isAuthSessionSnapshotCurrent(authSession) || feedWindowLoadIdRef.current !== loadId || activeChannelIdRef.current !== channelId) return;
      applyLatestMessagesToViewport(channelId, response.messages, "auto", { requestSeq });
    } finally {
      windowSyncScopeRef.current.finish(requestSeq);
    }
  }, [acknowledgeChannelServerMessages, applyLatestMessagesToViewport]);

  const clearCachedPromotableLatestTail = useCallback((channelId: string) => {
    const existing = feedCacheRef.current.get(channelId);
    if (existing?.latestWindowMessages.length) {
      feedCacheRef.current.set(channelId, {
        ...existing,
        latestPageSyncedMessageAt: existing.windowKind === "latest" && !existing.hasNewerMessages
          ? existing.latestPageSyncedMessageAt
          : null,
        latestWindowMessages: [],
      });
    }
  }, []);

  const startStandardChannelOpen = useCallback((
    channel: ChatChannel,
    options: { initialRequestedMessageId?: string | null; resetReadObserver?: boolean } = {},
  ) => {
    const loadId = claimFeedWindowOwnership();
    const channelId = channel.id;
    if (options.resetReadObserver) {
      clearCachedPromotableLatestTail(channelId);
    }
    const initialRequestedMessageId = options.initialRequestedMessageId ?? null;
    const anchor = buildUnreadAnchor(channel, currentUserId);
    const cachedFeed = feedCacheRef.current.get(channelId);
    const readingPosition = initialRequestedMessageId ? null : readRestorableFeedPosition(channelId);
    const openIntent = resolveChatFeedOpenIntent({
      readingPosition,
      requestedMessageId: initialRequestedMessageId,
      unreadAnchor: anchor,
    });
    const cachedHasReadingPositionMessage = Boolean(
      openIntent.kind === "restore" &&
      cachedFeed?.messages.some((message) => message.id === openIntent.position.messageId),
    );
    const shouldPreserveCachedWindow = openIntent.kind === "latest" && shouldPreserveFeedWindow(cachedFeed);
    if (options.resetReadObserver) {
      resetForChannelOpen(anchor, channel);
    }
    pendingMessageScrollRef.current = openIntent.kind === "message"
      ? { channelId, messageId: openIntent.messageId, positioned: false }
      : null;
    pendingReadingPositionScrollRef.current = null;
    pendingUnreadScrollRef.current = openIntent.kind === "unread" ? { channelId, source: "channel-open" } : null;
    standardWindowLoadRef.current = openIntent.kind === "message"
      ? null
      : { channelId, intent: openIntent.kind };
    setFollowingLatest(openIntent.kind === "latest" && !shouldPreserveCachedWindow);
    olderLoadInFlightRef.current = false;
    rememberChatLastChannel({
      channelId,
      userId: currentUserId,
    });
    const initialMessages = cachedFeed?.messages ?? [];
    messagesRef.current = initialMessages;
    setFeedChannelId(channelId);
    setMessages(initialMessages);
    setHasNewerMessages(cachedFeed?.hasNewerMessages ?? false);
    setHasOlderMessages(cachedFeed?.hasOlderMessages ?? false);
    const loadingInitially =
      openIntent.kind === "unread" ||
      Boolean(openIntent.kind === "restore" && !cachedHasReadingPositionMessage) ||
      Boolean(openIntent.kind === "latest" && !cachedFeed) ||
      openIntent.kind === "message";
    setMessagesLoading(loadingInitially);
    if (!loadingInitially) {
      grantWindowReadEligibility(channelId);
    }

    const openAuthSession = getActiveAuthSessionSnapshot();
    const isCancelled = () =>
      !isAuthSessionSnapshotCurrent(openAuthSession) ||
      feedWindowLoadIdRef.current !== loadId ||
      activeChannelIdRef.current !== channelId;
    const loadLatestFallback = async (fallbackOptions: { grantReadEligibility?: boolean } = {}) => {
      try {
        await loadLatestWindowForOpen(channelId, isCancelled, fallbackOptions);
      } catch (latestError) {
        if (!isCancelled()) notify(latestError instanceof Error ? latestError.message : "加载消息失败");
      }
    };
    const restoreReadingPosition = async (
      position: ChatFeedReadingPosition,
      restoreOptions: { grantReadEligibility?: boolean } = {},
    ) => {
      const grantReadEligibility = restoreOptions.grantReadEligibility ?? true;
      const authSession = getActiveAuthSessionSnapshot();
      const requestSeq = windowSyncScopeRef.current.begin();
      try {
        const response = await getChatMessageContext({ channelId, messageId: position.messageId, limit: chatMessagePageSize });
        acknowledgeChannelServerMessages(channelId, authSession, response.messages);
        if (!isAuthSessionSnapshotCurrent(authSession) || isCancelled()) return;
        const { actorUserId, protectedFieldsByMessageId } = collectChatMessageProtectedFields(
          response.messages,
          requestSeq,
          { actorUserId: currentUserIdRef.current, channelId },
        );
        observeChatAuthoritativeMessages(response.messages, requestSeq);
        applyContextWindowToFeed(channelId, response, "context", { actorUserId, protectedFieldsByMessageId });
        broadcastChatAuthoritativeMessages(response.messages, "feed", { actorUserId, protectedFieldsByMessageId });
        if (grantReadEligibility) {
          grantWindowReadEligibility(channelId);
        }
        pendingReadingPositionScrollRef.current = position;
      } catch (error) {
        if (!isAuthSessionSnapshotCurrent(authSession) || isCancelled()) return;
        if (error instanceof ApiError && [403, 404, 410].includes(error.status)) {
          const snapshot = feedCacheRef.current.get(channelId);
          if (snapshot?.scrollAnchor?.messageId === position.messageId) {
            feedCacheRef.current.set(channelId, { ...snapshot, hasScrollPosition: false, scrollAnchor: null, scrollTop: 0 });
          }
          if (readChatFeedReadingPosition(currentUserId, channelId)?.messageId === position.messageId) {
            clearChatFeedReadingPosition(currentUserId, channelId);
          }
        } else {
          notify(error instanceof Error ? error.message : "恢复阅读位置失败");
        }
        await loadLatestFallback({ grantReadEligibility });
      } finally {
        windowSyncScopeRef.current.finish(requestSeq);
      }
    };
    if (openIntent.kind === "unread") {
      const authSession = getActiveAuthSessionSnapshot();
      const requestSeq = windowSyncScopeRef.current.begin();
      void getChatUnreadTarget({
        anchor: openIntent.anchor,
        channelId,
        limit: chatMessagePageSize,
        surface: "main",
      })
        .then((response) => {
          if (response.target.kind === "main") {
            acknowledgeChannelServerMessages(channelId, authSession, response.target.context.messages);
          }
          if (!isAuthSessionSnapshotCurrent(authSession) || isCancelled()) return;
          if (response.target.kind === "threadMention") {
            pendingUnreadScrollRef.current = null;
            if (feedCacheRef.current.has(channelId)) {
              grantWindowReadEligibility(channelId);
            }
            onThreadTarget({
              focusMessageId: response.target.targetMessageId,
              rootMessageId: response.target.rootMessageId,
            });
            return;
          }
          const { actorUserId, protectedFieldsByMessageId } = collectChatMessageProtectedFields(
            response.target.context.messages,
            requestSeq,
            { actorUserId: currentUserIdRef.current, channelId },
          );
          observeChatAuthoritativeMessages(response.target.context.messages, requestSeq);
          applyContextWindowToFeed(channelId, response.target.context, "unread", { actorUserId, protectedFieldsByMessageId });
          broadcastChatAuthoritativeMessages(response.target.context.messages, "feed", { actorUserId, protectedFieldsByMessageId });
          grantWindowReadEligibility(channelId);
          pendingUnreadScrollRef.current = {
            channelId,
            messageId: response.target.context.targetMessageId,
            source: "channel-open",
          };
        })
        .catch(async (error) => {
          if (isCancelled()) return;
          pendingUnreadScrollRef.current = null;
          const unreadTargetMissing = error instanceof ApiError && [404, 410].includes(error.status);
          if (!unreadTargetMissing) {
            notify(error instanceof Error ? error.message : "加载未读消息失败");
          }
          const fallbackPosition = readRestorableFeedPosition(channelId);
          if (fallbackPosition) {
            await restoreReadingPosition(fallbackPosition, { grantReadEligibility: unreadTargetMissing });
            return;
          }
          await loadLatestFallback({ grantReadEligibility: unreadTargetMissing });
        })
        .finally(() => {
          windowSyncScopeRef.current.finish(requestSeq);
          if (!isCancelled()) setMessagesLoading(false);
        });
    } else if (openIntent.kind === "restore" && cachedHasReadingPositionMessage) {
      pendingReadingPositionScrollRef.current = openIntent.position;
      grantWindowReadEligibility(channelId);
      setMessagesLoading(false);
    } else if (openIntent.kind === "restore") {
      void restoreReadingPosition(openIntent.position).finally(() => {
        if (!isCancelled()) setMessagesLoading(false);
      });
    } else if (openIntent.kind === "latest" && isFreshFeedSnapshot(cachedFeed)) {
      grantWindowReadEligibility(channelId);
      setMessagesLoading(false);
      if (shouldPreserveCachedWindow) {
        setFollowingLatest(false);
      } else if (cachedFeed?.hasNewerMessages) {
        void loadLatestMessages("auto");
      } else {
        requestScrollToLatest("auto");
        void loadLatestMessages("auto");
      }
    } else if (openIntent.kind === "latest") {
      void loadLatestWindowForOpen(channelId, isCancelled)
        .catch((error) => {
          if (!isCancelled()) notify(error instanceof Error ? error.message : "加载消息失败");
        })
        .finally(() => {
          if (!isCancelled()) setMessagesLoading(false);
        });
    }
  }, [
    acknowledgeChannelServerMessages,
    applyContextWindowToFeed,
    claimFeedWindowOwnership,
    clearCachedPromotableLatestTail,
    currentUserId,
    grantWindowReadEligibility,
    loadLatestMessages,
    loadLatestWindowForOpen,
    notify,
    onThreadTarget,
    readRestorableFeedPosition,
    requestScrollToLatest,
    resetForChannelOpen,
    setFollowingLatest,
  ]);

  const startStandardChannelOpenRef = useRef(startStandardChannelOpen);
  startStandardChannelOpenRef.current = startStandardChannelOpen;

  // Rebuild the feed only when the channel identity changes; channel read updates are reconciled
  // through the read observer, and deep-link message changes/consumption are handled by the
  // dedicated requestedMessageId effect below so consuming ?message=... never re-opens the channel.
  useEffect(() => {
    if (!activeChannel) {
      claimFeedWindowOwnership();
      channelSyncScopeRef.current.releaseAll();
      setFollowingLatest(false);
      loadedChannelWindowIdRef.current = null;
      standardWindowLoadRef.current = null;
      pendingMessageScrollRef.current = null;
      pendingReadingPositionScrollRef.current = null;
      pendingUnreadScrollRef.current = null;
      messagesRef.current = [];
      setFeedChannelId(null);
      return undefined;
    }
    const channelId = activeChannel.id;
    loadedChannelWindowIdRef.current = null;
    standardWindowLoadRef.current = null;
    startStandardChannelOpenRef.current(activeChannel, {
      initialRequestedMessageId: requestedMessageIdRef.current,
      resetReadObserver: true,
    });
    const channelSyncScope = channelSyncScopeRef.current;
    return () => {
      // Unconditionally invalidate all async window loads belonging to the outgoing open lifecycle
      // and flush only already-observed progress without re-reading the shared scroll container.
      claimFeedWindowOwnership();
      channelSyncScope.releaseAll();
      if (loadedChannelWindowIdRef.current === windowOwnerKey(channelId)) {
        loadedChannelWindowIdRef.current = null;
      }
      if (standardWindowLoadRef.current?.channelId === channelId) {
        standardWindowLoadRef.current = null;
      }
      clearCachedPromotableLatestTail(channelId);
      flushPendingReadReceipt(channelId);
    };
  }, [
    activeChannelId,
    claimFeedWindowOwnership,
    clearCachedPromotableLatestTail,
    currentUserId,
    flushPendingReadReceipt,
    setFollowingLatest,
    windowOwnerKey,
  ]);

  useEffect(() => {
    if (!activeChannelId || !requestedMessageId) {
      validatedRequestedMessageKeyRef.current = null;
      pendingMessageScrollRef.current = null;
      if (
        activeChannelId &&
        loadedChannelWindowIdRef.current !== windowOwnerKey(activeChannelId) &&
        standardWindowLoadRef.current?.channelId !== activeChannelId
      ) {
        const channelToRecover = activeChannelRef.current?.id === activeChannelId ? activeChannelRef.current : null;
        if (channelToRecover) {
          startStandardChannelOpenRef.current(channelToRecover, { resetReadObserver: false });
        } else {
          setMessagesLoading(false);
        }
      } else if (
        activeChannelId &&
        messagesLoadingRef.current &&
        standardWindowLoadRef.current?.channelId !== activeChannelId &&
        !pendingUnreadScrollRef.current &&
        !pendingReadingPositionScrollRef.current
      ) {
        setMessagesLoading(false);
      }
      return undefined;
    }
    const requestKey = `${activeChannelId}:${requestedMessageId}`;
    const targetInCurrentFeed = messagesRef.current.some(
      (message) => message.id === requestedMessageId || message.rootMessageId === requestedMessageId,
    );
    if (targetInCurrentFeed && validatedRequestedMessageKeyRef.current === requestKey) {
      contextRequestKeyRef.current = null;
      return undefined;
    }

    if (contextRequestKeyRef.current === requestKey) return undefined;
    contextRequestKeyRef.current = requestKey;
    // Preempt any in-flight channel-open unread/restore window load so message deep links
    // always uphold highest priority without competing with pendingUnreadScrollRef.
    const loadId = claimFeedWindowOwnership();
    standardWindowLoadRef.current = null;
    pendingUnreadScrollRef.current = null;
    pendingReadingPositionScrollRef.current = null;
    pendingMessageScrollRef.current = {
      channelId: activeChannelId,
      messageId: requestedMessageId,
      positioned: false,
    };
    setMessagesLoading(true);
    let cancelled = false;
    const authSession = getActiveAuthSessionSnapshot();
    const windowSyncScope = windowSyncScopeRef.current;
    const requestSeq = windowSyncScope.begin();
    void getChatMessageContext({ channelId: activeChannelId, messageId: requestedMessageId, limit: chatMessagePageSize })
      .then((response) => {
        acknowledgeChannelServerMessages(activeChannelId, authSession, response.messages);
        if (!isAuthSessionSnapshotCurrent(authSession) || cancelled || feedWindowLoadIdRef.current !== loadId || activeChannelIdRef.current !== activeChannelId) return;
        const currentSnapshot = feedCacheRef.current.get(activeChannelId);
        const { actorUserId, protectedFieldsByMessageId } = collectChatMessageProtectedFields(
          response.messages,
          requestSeq,
          { actorUserId: currentUserIdRef.current, channelId: activeChannelId },
        );
        observeChatAuthoritativeMessages(response.messages, requestSeq);
        const snapshot = replaceFeedMessages(
          currentSnapshot,
          response.messages,
          chatMessagePageSize,
          {
            actorUserId,
            hasNewerMessages: response.hasNewerMessages,
            hasOlderMessages: response.hasOlderMessages,
            protectedFieldsByMessageId,
            windowKind: "context",
          },
        );
        feedCacheRef.current.set(activeChannelId, snapshot);
        broadcastChatAuthoritativeMessages(response.messages, "feed", { actorUserId, protectedFieldsByMessageId });
        grantWindowReadEligibility(activeChannelId, { clearStandardOpenIntent: true });
        validatedRequestedMessageKeyRef.current = requestKey;
        messagesRef.current = snapshot.messages;
        setFeedChannelId(activeChannelId);
        setMessages(snapshot.messages);
        setHasNewerMessages(snapshot.hasNewerMessages);
        setHasOlderMessages(snapshot.hasOlderMessages);
        if (response.targetMessageId !== requestedMessageId) {
          deepLinkCallbacksRef.current.onThreadTarget({
            focusMessageId: requestedMessageId,
            rootMessageId: response.targetMessageId,
          });
          deepLinkCallbacksRef.current.onRequestedMessageRedirect(response.targetMessageId);
        }
      })
      .catch((error) => {
        if (!isAuthSessionSnapshotCurrent(authSession) || cancelled || feedWindowLoadIdRef.current !== loadId || activeChannelIdRef.current !== activeChannelId) return;
        if (validatedRequestedMessageKeyRef.current === requestKey) validatedRequestedMessageKeyRef.current = null;
        pendingMessageScrollRef.current = null;
        deepLinkCallbacksRef.current.onRequestedMessageConsumed();
        if (error instanceof ApiError && [403, 404, 410].includes(error.status)) {
          deepLinkCallbacksRef.current.onRequestedMessageUnavailable();
        } else {
          deepLinkCallbacksRef.current.notify(error instanceof Error ? error.message : "加载目标消息失败");
        }
        if (loadedChannelWindowIdRef.current !== windowOwnerKey(activeChannelId)) {
          const channelToRecover = activeChannelRef.current?.id === activeChannelId ? activeChannelRef.current : null;
          if (channelToRecover) {
            startStandardChannelOpenRef.current(channelToRecover, { resetReadObserver: false });
          }
        }
      })
      .finally(() => {
        windowSyncScope.finish(requestSeq);
        if (contextRequestKeyRef.current === requestKey) {
          contextRequestKeyRef.current = null;
        }
        if (isAuthSessionSnapshotCurrent(authSession) && !cancelled && feedWindowLoadIdRef.current === loadId && activeChannelIdRef.current === activeChannelId) {
          setMessagesLoading(false);
        }
      });
    return () => {
      cancelled = true;
      windowSyncScope.finish(requestSeq);
      if (contextRequestKeyRef.current === requestKey) contextRequestKeyRef.current = null;
    };
  }, [
    acknowledgeChannelServerMessages,
    activeChannelId,
    claimFeedWindowOwnership,
    grantWindowReadEligibility,
    requestedMessageId,
    windowOwnerKey,
  ]);

  const loadOlderMessages = useCallback(async () => {
    if (!activeChannelId || messages.length === 0 || olderLoadInFlightRef.current || isLatestScrollPending() || !hasOlderMessages) return;
    const channelId = activeChannelId;
    const loadId = feedWindowLoadIdRef.current;
    const oldestMessage = messages[0];
    const isStale = () => feedWindowLoadIdRef.current !== loadId || activeChannelIdRef.current !== channelId;
    setFollowingLatest(false);
    const viewport = readViewportSnapshot();
    const scrollElement = messageScrollRef.current;
    const previousLayout = {
      scrollHeight: scrollElement?.scrollHeight ?? 0,
      scrollTop: scrollElement?.scrollTop ?? 0,
    };
    const scrollAnchor = readChatFeedScrollAnchor(scrollElement);
    olderLoadInFlightRef.current = true;
    setOlderMessagesLoading(true);
    const authSession = getActiveAuthSessionSnapshot();
    const requestSeq = windowSyncScopeRef.current.begin();
    try {
      const response = await getChatMessages({ channelId, before: oldestMessage.createdAt, limit: chatMessagePageSize });
      acknowledgeChannelServerMessages(channelId, authSession, response.messages);
      if (!isAuthSessionSnapshotCurrent(authSession) || isStale() || messagesRef.current[0]?.id !== oldestMessage.id) return;
      const currentSnapshot =
        feedCacheRef.current.get(channelId) ??
        createFeedSnapshot({ messages: messagesRef.current, scrollTop: previousLayout.scrollTop });
      const { actorUserId, protectedFieldsByMessageId } = collectChatMessageProtectedFields(
        response.messages,
        requestSeq,
        { actorUserId: currentUserIdRef.current, channelId },
      );
      observeChatAuthoritativeMessages(response.messages, requestSeq);
      const snapshot = prependOlderFeedMessages(
        currentSnapshot,
        response.messages,
        chatMessagePageSize,
        { actorUserId, protectedFieldsByMessageId },
      );
      feedCacheRef.current.set(channelId, snapshot);
      broadcastChatAuthoritativeMessages(response.messages, "feed", { actorUserId, protectedFieldsByMessageId });
      messagesRef.current = snapshot.messages;
      setFeedChannelId(channelId);
      setMessages(snapshot.messages);
      setHasNewerMessages(snapshot.hasNewerMessages);
      setHasOlderMessages(snapshot.hasOlderMessages);
      restoreActiveFeedAnchorUntilStable({
        channelId,
        restore: () => restoreChatFeedPrependedWindowPosition(messageScrollRef.current, scrollAnchor, previousLayout),
        settled: () => !scrollAnchor || isChatFeedScrollAnchorRestored(messageScrollRef.current, scrollAnchor),
        viewport,
      });
    } catch (error) {
      if (isAuthSessionSnapshotCurrent(authSession) && !isStale()) {
        notify(error instanceof Error ? error.message : "加载更早消息失败");
      }
    } finally {
      windowSyncScopeRef.current.finish(requestSeq);
      if (isAuthSessionSnapshotCurrent(authSession) && !isStale()) {
        olderLoadInFlightRef.current = false;
        setOlderMessagesLoading(false);
      }
    }
  }, [
    acknowledgeChannelServerMessages,
    activeChannelId,
    hasOlderMessages,
    isLatestScrollPending,
    messages,
    notify,
    readViewportSnapshot,
    restoreActiveFeedAnchorUntilStable,
    setFollowingLatest,
  ]);

  const handleMessageScroll = useCallback(() => {
    const result = handleLatestStickinessScroll();
    if (shouldRecordChatFeedReadingPosition(result.source)) {
      rememberActiveFeedScroll(activeChannelIdRef.current, { persistReadingPosition: true });
    }
    if (result.source === "ambient") return;
    if (!isLatestScrollPending() && !isLayoutTogglePending()) scheduleVisibleReadReceipt();
    if (
      result.source === "user" &&
      !isLatestScrollPending() &&
      isChatFeedNearOldest(messageScrollRef.current)
    ) {
      void loadOlderMessages();
    }
  }, [
    handleLatestStickinessScroll,
    isLatestScrollPending,
    isLayoutTogglePending,
    loadOlderMessages,
    rememberActiveFeedScroll,
    scheduleVisibleReadReceipt,
  ]);

  const jumpToUnread = useCallback(async (target: ChatUnreadJumpTarget) => {
    const channelId = activeChannelIdRef.current;
    if (!channelId) return;
    setFollowingLatest(false);
    if (target.surface === "main" && !target.contextRequired) {
      const targetMessageId = target.messageId;
      const scrolledLocally =
        runProgrammaticScroll(
          "unread",
          () => scrollChatFeedToUnread(messageScrollRef.current, { behavior: "auto" }),
          "auto",
        ) ||
        Boolean(
          targetMessageId &&
          runProgrammaticScroll(
            "unread",
            () => scrollChatFeedToMessage(messageScrollRef.current, targetMessageId, { behavior: "auto", block: "start", offset: 48 }),
            "auto",
          ),
        );
      if (scrolledLocally) {
        // Local jump takes over window ownership so any earlier in-flight latest/unread load
        // is invalidated, while pendingUnreadScroll.positioned gates first sampling until settled.
        claimFeedWindowOwnership();
        pendingMessageScrollRef.current = null;
        pendingReadingPositionScrollRef.current = null;
        pendingUnreadScrollRef.current = { channelId, messageId: targetMessageId, source: "jump" };
        grantWindowReadEligibility(channelId, { clearStandardOpenIntent: true });
        if (requestedMessageIdRef.current) {
          onRequestedMessageConsumed();
        }
        setMessagesLoading(false);
        bumpViewportLayoutIntentRevision();
        rememberActiveFeedScroll(channelId, { persistReadingPosition: true });
        return;
      }
    }

    let mainWindowLoadId: number | null = null;
    if (target.surface === "main") {
      mainWindowLoadId = claimFeedWindowOwnership();
      // Preserve any existing preview restriction in standardWindowLoadRef until the remote jump succeeds.
      pendingMessageScrollRef.current = null;
      pendingReadingPositionScrollRef.current = null;
      setMessagesLoading(true);
    }
    const authSession = getActiveAuthSessionSnapshot();
    const jumpSyncScope = mainWindowLoadId !== null ? windowSyncScopeRef.current : channelSyncScopeRef.current;
    const requestSeq = jumpSyncScope.begin();
    try {
      const response = await getChatUnreadTarget({
        anchor: unreadAnchor,
        channelId,
        limit: chatMessagePageSize,
        surface: target.surface,
      });
      if (response.target.kind === "main") {
        acknowledgeChannelServerMessages(channelId, authSession, response.target.context.messages);
      }
      if (
        !isAuthSessionSnapshotCurrent(authSession) ||
        !jumpSyncScope.isActive(requestSeq) ||
        activeChannelIdRef.current !== channelId
      ) {
        return;
      }
      if (mainWindowLoadId !== null && feedWindowLoadIdRef.current !== mainWindowLoadId) return;
      if (response.target.kind === "threadMention") {
        onThreadTarget({
          focusMessageId: response.target.targetMessageId,
          rootMessageId: response.target.rootMessageId,
        });
        return;
      }
      const context = response.target.context;
      const currentSnapshot = feedCacheRef.current.get(channelId);
      const { actorUserId, protectedFieldsByMessageId } = collectChatMessageProtectedFields(
        context.messages,
        requestSeq,
        { actorUserId: currentUserIdRef.current, channelId },
      );
      observeChatAuthoritativeMessages(context.messages, requestSeq);
      const snapshot = replaceFeedMessages(
        currentSnapshot,
        context.messages,
        chatMessagePageSize,
        {
          actorUserId,
          hasNewerMessages: context.hasNewerMessages,
          hasOlderMessages: context.hasOlderMessages,
          protectedFieldsByMessageId,
          windowKind: "unread",
        },
      );
      feedCacheRef.current.set(channelId, snapshot);
      broadcastChatAuthoritativeMessages(context.messages, "feed", { actorUserId, protectedFieldsByMessageId });
      grantWindowReadEligibility(channelId, { clearStandardOpenIntent: true });
      if (applySnapshotToActiveFeed(channelId, snapshot)) {
        pendingUnreadScrollRef.current = {
          channelId,
          messageId: context.targetMessageId,
          source: "jump",
        };
      }
    } catch (error) {
      if (
        isAuthSessionSnapshotCurrent(authSession) &&
        jumpSyncScope.isActive(requestSeq) &&
        activeChannelIdRef.current === channelId &&
        (mainWindowLoadId === null || feedWindowLoadIdRef.current === mainWindowLoadId)
      ) {
        notify(error instanceof Error ? error.message : "加载未读消息失败");
      }
    } finally {
      jumpSyncScope.finish(requestSeq);
      if (
        isAuthSessionSnapshotCurrent(authSession) &&
        target.surface === "main" &&
        activeChannelIdRef.current === channelId &&
        mainWindowLoadId !== null &&
        feedWindowLoadIdRef.current === mainWindowLoadId
      ) {
        setMessagesLoading(false);
        if (requestedMessageIdRef.current) {
          onRequestedMessageConsumed();
        }
      }
    }
  }, [
    acknowledgeChannelServerMessages,
    applySnapshotToActiveFeed,
    bumpViewportLayoutIntentRevision,
    claimFeedWindowOwnership,
    grantWindowReadEligibility,
    notify,
    onRequestedMessageConsumed,
    onThreadTarget,
    rememberActiveFeedScroll,
    runProgrammaticScroll,
    setFollowingLatest,
    unreadAnchor,
  ]);

  const requestScrollToLatestForFeed = useCallback((
    behavior: ScrollBehavior = "smooth",
    options: { viewportOwnership?: ChatFeedViewportOwnership } = {},
  ) => {
    if (options.viewportOwnership && !isFeedViewportOwnershipCurrent(options.viewportOwnership)) return;
    const channelId = activeChannelIdRef.current;
    const hasLoadedWindow = Boolean(channelId && loadedChannelWindowIdRef.current === windowOwnerKey(channelId));
    const hasUnreadyDeepLink = Boolean(
      channelId &&
      !hasLoadedWindow &&
      (pendingMessageScrollRef.current?.channelId === channelId || Boolean(requestedMessageIdRef.current)),
    );
    if (hasUnreadyDeepLink) {
      void loadLatestMessages(behavior, { explicitUserLatest: true });
      return;
    }
    clearPendingPositioningForUserLatest({ consumeRequestedMessage: true });
    requestScrollToLatest(behavior);
  }, [clearPendingPositioningForUserLatest, isFeedViewportOwnershipCurrent, loadLatestMessages, requestScrollToLatest, windowOwnerKey]);

  const loadLatestOrScroll = useCallback(() => {
    const channelId = activeChannelIdRef.current;
    const snapshot = channelId ? feedCacheRef.current.get(channelId) : undefined;
    const windowNotReady = Boolean(channelId && loadedChannelWindowIdRef.current !== windowOwnerKey(channelId));
    if (hasNewerMessages || windowNotReady || canLoadLatestFeedWindow(snapshot)) {
      void loadLatestMessages("smooth", { explicitUserLatest: true });
    } else {
      clearPendingPositioningForUserLatest({ consumeRequestedMessage: true });
      requestScrollToLatest("smooth");
    }
  }, [clearPendingPositioningForUserLatest, hasNewerMessages, loadLatestMessages, requestScrollToLatest, windowOwnerKey]);

  const activeFeedSnapshot = activeChannelId ? feedCacheRef.current.get(activeChannelId) : undefined;
  const displayedMessages = !activeChannelId
    ? []
    : activeFeedIsState
      ? messages
      : activeFeedSnapshot?.messages ?? [];
  const displayedHasNewerMessages = !activeChannelId
    ? false
    : activeFeedIsState
      ? hasNewerMessages
      : activeFeedSnapshot?.hasNewerMessages ?? false;
  const displayedHasOlderMessages = !activeChannelId
    ? false
    : activeFeedIsState
      ? hasOlderMessages
      : activeFeedSnapshot?.hasOlderMessages ?? false;
  const displayedMessagesLoading = !activeChannelId
    ? false
    : activeFeedIsState
      ? messagesLoading
      : !activeFeedSnapshot;
  const displayedCanLoadLatest = Boolean(
    activeChannelId && (
      displayedHasNewerMessages ||
      activeFeedSnapshot?.unverifiedTailNeedsRecovery ||
      (!displayedMessagesLoading && !feedWindowReady) ||
      scrolledAwayFromLatest
    ),
  );
  hasNewerMessagesRef.current = displayedHasNewerMessages;
  messagesLoadingRef.current = displayedMessagesLoading;
  messagesRef.current = displayedMessages;

  return {
    applyMessageToFeed,
    applyPendingMessageToFeed,
    beginMainMessageSendRead,
    canLoadLatest: displayedCanLoadLatest,
    captureFeedViewportOwnership,
    clearActiveChannelUnread,
    completeMainMessageSendRead,
    failMainMessageSendRead,
    handleMessageScroll,
    hasNewerMessages: displayedHasNewerMessages,
    hasOlderMessages: displayedHasOlderMessages,
    jumpToUnread,
    loadLatestMessages,
    loadLatestOrScroll,
    loadOlderMessages,
    markActiveChannelUnread,
    markChannelReadOnComposerFocus,
    markMessageUnread,
    messageScrollRef,
    messages: displayedMessages,
    messagesLoading: displayedMessagesLoading,
    markPendingMessageSendErrorInFeed,
    markPendingMessageSendingInFeed,
    olderMessagesLoading,
    optimisticReadByChannelId,
    prefetchChannelMessages,
    reconcileLatestMessagesPreservingPosition,
    removePendingMessageFromFeed,
    requestScrollToLatest: requestScrollToLatestForFeed,
    resolvePendingMessageInFeed,
    unreadAnchor,
  };
}
