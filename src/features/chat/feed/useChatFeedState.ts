import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  getActiveAuthSessionSnapshot,
  isAuthSessionSnapshotCurrent,
  type AuthSessionSnapshot,
} from "../../../state/authSessionGuard";
import {
  ApiError,
  chatReadStartedAt,
  getChatMessage,
  getChatMessageContext,
  getChatMessages,
  getChatUnreadTarget,
  isAbortLikeError,
} from "../../../state/apiClient";
import type { ChatChannel, ChatMessage, ChatMessagePageCursor } from "../../../types/orf";
import type { AppAttentionState } from "../../interaction/appAttentionState";
import { getActiveChatSyncTeamSwitchEpoch, subscribeActiveChatSyncTeam } from "../sync/chatSyncCursor";
import { resolveChatFeedOpenIntent } from "./chatFeedOpenIntent";
import {
  forgetChatFeedAnchor,
  readChatFeedReadingPosition,
  rememberChatLastChannel,
  type ChatFeedReadingPosition,
} from "./chatFeedReadingPosition";
import {
  isChatFeedAnchorAtBottom,
  isChatFeedAtLatest,
  isChatFeedNearOldest,
  isChatFeedScrollAnchorRestored,
  readChatFeedScrollAnchor,
  restoreChatFeedPrependedWindowPosition,
  restoreChatFeedScrollAnchor,
  scrollChatFeedToUnread,
} from "./chatFeedScroll";
import { chatViewportHasPendingLayout } from "./chatViewportLayout";
import {
  captureChatFeedAffectedMessages,
  chatFeedInvalidationGeneration,
  chatFeedSessionPrefetchRequests,
  chatFeedSessionSnapshots,
  clearChatFeedAffectedMessages,
  subscribeChatFeedSnapshotChanges,
} from "./chatFeedSessionCache";
import {
  acknowledgeConfirmedSessionMessages,
  broadcastChatAuthoritativeMessages,
  collectChatMessageProtectedFields,
  commitChatLatestPageSyncSeq,
  createChatContextRequest,
  createChatMessageSyncScope,
  filterChatMessagesUnavailableForSyncRequest,
  isChatMessageUnavailableForSyncRequest,
  observeChatAuthoritativeMessages,
  publishChatMessageRefresh,
  publishChatUnavailableMessages,
  reconciledChatLatestWindowSince,
  resetChatMessageSyncTracker,
  subscribeChatAuthoritativeMessages,
  subscribeChatUnavailableMessages,
} from "./chatMessageSyncTracker";
import {
  buildUnreadAnchor,
  canLoadLatestFeedWindow,
  chatMessagePageSize,
  chatMessageRawOrderKey,
  createFeedSnapshot,
  feedPreviewMessages,
  hasMainFeedUnread,
  hasUnverifiedConfirmedTail,
  isChatFeedSnapshotAtCompleteTail,
  prependOlderFeedMessages,
  promoteReconciledLatestWindow,
  reconcileFeedLatestWindow,
  replaceFeedMessages,
  resolveChatFeedPositionSettleTail,
  selectFresherLatestMessages,
  type ChatFeedSnapshot,
  type ChatUnreadJumpTarget,
} from "./chatModels";
import type { ChatReadReceiptSubscriber } from "./chatReadReceiptController";
import { shouldRecordChatFeedReadingPosition } from "./chatScrollController";
import {
  useChatFeedAnchorController,
  type ChatFeedPositionSettleOptions,
  type PendingMessageScroll,
  type PendingReadingPositionScroll,
  type PendingUnreadScroll,
} from "./useChatFeedAnchorController";
import { type ChatFeedContextWindow, useChatFeedMessageMutations } from "./useChatFeedMessageMutations";
import { useChatFeedReadObserver } from "./useChatFeedReadObserver";

export type ChatFeedThreadTarget = {
  channelId?: string;
  focusMessageId: string;
  rootMessageId: string;
};

type FeedLoadState = "idle" | "loading" | "preview";

export type ChatFeedViewportOwnership = {
  authSession: AuthSessionSnapshot;
  channelId: string;
  loadId: number;
  requestedMessageId: string | null;
  valid: boolean;
  viewportRevision: number;
};

export type PendingMainSend = {
  ownership: ChatFeedViewportOwnership;
  cancel: () => void;
};

type LatestWindowIntent =
  | { intent: "open" | "preview" | "explicitUser" }
  | { intent: "postSend"; requiredMessageId: string; ownership: ChatFeedViewportOwnership; retryFilteredPage?: () => void };

type PendingLatestWindow = { ownership: ChatFeedViewportOwnership } & (
  | { intent: "sending" }
  | (LatestWindowIntent & { requestSeq: number; behavior: ScrollBehavior })
);

type UseChatFeedStateInput = {
  activeChannel: ChatChannel | null;
  appAttentionState: AppAttentionState;
  bootstrapSwitchEpoch?: number;
  channels: ChatChannel[];
  currentUserId?: string;
  notify: (message: string) => void;
  onChannelUpdate: (channel: ChatChannel) => void;
  onReconcileChannel?: ChatReadReceiptSubscriber["onReconcileChannel"];
  onRequestedMessageConsumed: (expectedId?: string) => void;
  onRequestedMessageLocated: (messageId: string) => void;
  onRequestedMessageUnavailable: () => void;
  onRequestedMessageRedirect: (messageId: string) => void;
  onThreadTarget: (target: ChatFeedThreadTarget) => void;
  onUnreadSummaryRefresh: () => Promise<void>;
  requestedMessageId: string | null;
};

export function useChatFeedState({
  activeChannel: channel,
  appAttentionState,
  bootstrapSwitchEpoch,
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
  const switchEpoch = useMemo(
    () => bootstrapSwitchEpoch ?? getActiveChatSyncTeamSwitchEpoch(currentUserId),
    [bootstrapSwitchEpoch, channel?.id, currentUserId],
  );
  const isTeamCurrent = useCallback(
    () => getActiveChatSyncTeamSwitchEpoch(currentUserId) === switchEpoch,
    [currentUserId, switchEpoch],
  );
  const activeChannel = isTeamCurrent() ? channel : null;
  const [messages, setMessagesState] = useState<ChatMessage[]>([]);
  const latestQueuedMessagesRef = useRef<ChatMessage[]>(messages);
  const setMessages = useCallback((next: ChatMessage[]) => {
    latestQueuedMessagesRef.current = next;
    setMessagesState(next);
  }, []);
  const [feedLoadState, setFeedLoadState] = useState<FeedLoadState>("idle");
  const messagesLoading = feedLoadState === "loading";
  const windowValidating = feedLoadState !== "idle";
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
  const pendingLatestWindowRef = useRef<PendingLatestWindow | null>(null);
  const windowAbortControllerRef = useRef<AbortController | null>(null);
  const windowSyncScopeRef = useRef(createChatMessageSyncScope());
  const channelSyncScopeRef = useRef(createChatMessageSyncScope());
  const hasNewerMessagesRef = useRef(false);
  const lastSyncUserIdRef = useRef<string | undefined>(currentUserId);
  const loadedChannelWindowIdRef = useRef<string | null>(null);
  const standardWindowLoadRef = useRef<{
    allowColdUnreadUpgrade?: boolean;
    channelId: string;
    intent: "latest" | "restore" | "unread" | "preview";
    startViewportRevision?: number;
  } | null>(null);
  const messageScrollRef = useRef<HTMLDivElement | null>(null);
  const messagesLoadingRef = useRef(false);
  const messagesRef = useRef<ChatMessage[]>([]);
  const olderLoadInFlightRef = useRef(false);
  const pendingDeferredFollowLatestRef = useRef<{
    channelId: string;
    loadId: number;
    viewportRevision: number;
  } | null>(null);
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
  const activeChannelHasMainUnread = Boolean(activeChannel && hasMainFeedUnread(buildUnreadAnchor(activeChannel, currentUserId)));
  const activeFeedIsState = Boolean(activeChannelId) && feedChannelId === activeChannelId;
  const windowOwnerKey = useCallback(
    (channelId: string) => `${currentUserId ?? ""}:${switchEpoch}:${channelId}`,
    [currentUserId, switchEpoch],
  );
  const activeWindowOwnerKey = activeChannelId ? windowOwnerKey(activeChannelId) : null;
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
    isTeamCurrent,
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

  const mergeDeferredTailRef = useRef<(channelId: string, options: ChatFeedPositionSettleOptions) => boolean>(() => false);
  const handlePositionSettled = useCallback(
    (channelId: string, options: ChatFeedPositionSettleOptions) => mergeDeferredTailRef.current(channelId, options),
    [],
  );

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
    settlePosition,
    subscribeLayoutChanges,
  } = useChatFeedAnchorController({
    activeChannelId,
    activeChannelIdRef,
    appAttentionState,
    currentUserIdRef,
    feedCacheRef,
    hasNewerMessages,
    latestQueuedMessagesRef,
    messageScrollRef,
    messages,
    // A cancelled cold open can still be in follow mode. Do not stick to a growing preview.
    messagesLoading: messagesLoading || (!feedWindowReady && standardWindowLoadRef.current?.intent === "preview"),
    messagesRef,
    onAfterAnchorSettleRef: scheduleVisibleReadReceiptRef,
    onPositionSettled: handlePositionSettled,
    onRequestedMessageConsumed,
    onRequestedMessageLocated,
    pendingMessageScrollRef,
    pendingReadingPositionScrollRef,
    pendingUnreadScrollRef,
    requestedMessageId,
  });

  mergeDeferredTailRef.current = (channelId: string, options: ChatFeedPositionSettleOptions) => {
    if (activeChannelIdRef.current !== channelId) return false;
    const snapshot = feedCacheRef.current.get(channelId);
    const viewport = readViewportSnapshot();
    const scrollAnchor = viewport.mode === "browsingHistory"
      ? readChatFeedScrollAnchor(messageScrollRef.current)
      : null;
    const resolution = resolveChatFeedPositionSettleTail({
      allowFollowMergedTail: options.allowFollowMergedTail,
      atBottom: options.atBottom,
      interrupted: options.interrupted,
      protectedMessageId: scrollAnchor?.messageId,
      snapshot,
    });
    if (resolution.outcome === "deferred") {
      pendingDeferredFollowLatestRef.current = {
        channelId,
        loadId: feedWindowLoadIdRef.current,
        viewportRevision: viewport.revision,
      };
    } else if (pendingDeferredFollowLatestRef.current?.channelId === channelId) {
      pendingDeferredFollowLatestRef.current = null;
    }
    if (resolution.snapshot && resolution.snapshot !== snapshot) {
      feedCacheRef.current.set(channelId, resolution.snapshot);
      applySnapshotToActiveFeed(channelId, resolution.snapshot);
      if (scrollAnchor && resolution.outcome === "merged") {
        restoreActiveFeedAnchorUntilStable({
          channelId,
          restore: () => restoreChatFeedScrollAnchor(messageScrollRef.current, scrollAnchor),
          settled: () => isChatFeedScrollAnchorRestored(messageScrollRef.current, scrollAnchor),
          viewport,
        });
      }
    }
    return resolution.shouldFollowLatest;
  };

  const {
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
    isTeamCurrent,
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

  const clearPendingPositioning = useCallback((options: { consumeRequestedMessage?: boolean } = {}) => {
    const hadRequestedIntent = Boolean(pendingMessageScrollRef.current || requestedMessageIdRef.current);
    pendingDeferredFollowLatestRef.current = null;
    pendingMessageScrollRef.current = null;
    pendingReadingPositionScrollRef.current = null;
    pendingUnreadScrollRef.current = null;
    if (options.consumeRequestedMessage && hadRequestedIntent) {
      deepLinkCallbacksRef.current.onRequestedMessageConsumed();
    }
  }, []);

  const claimFeedWindowOwnership = useCallback((options?: { consumeRequestedMessage?: boolean }) => {
    olderLoadInFlightRef.current = false;
    setOlderMessagesLoading(false);
    clearPendingPositioning(options);
    pendingLatestWindowRef.current = null;
    windowAbortControllerRef.current?.abort();
    windowAbortControllerRef.current = new AbortController();
    windowSyncScopeRef.current.releaseAll();
    return ++feedWindowLoadIdRef.current;
  }, [clearPendingPositioning]);

  const revokeFeedWindow = useCallback(() => {
    claimFeedWindowOwnership();
    channelSyncScopeRef.current.releaseAll();
    loadedChannelWindowIdRef.current = null;
    standardWindowLoadRef.current = null;
    contextRequestKeyRef.current = null;
    validatedRequestedMessageKeyRef.current = null;
  }, [claimFeedWindowOwnership]);

  // Revoke before a layout callback or queued sync event can reuse the previous team's DOM.
  useLayoutEffect(() => subscribeActiveChatSyncTeam(() => {
    if (isTeamCurrent()) return;
    activeChannelIdRef.current = null;
    activeChannelRef.current = null;
    revokeFeedWindow();
  }), [isTeamCurrent, revokeFeedWindow]);

  const grantWindowReadEligibility = useCallback((channelId: string, options: { clearStandardOpenIntent?: boolean } = {}) => {
    loadedChannelWindowIdRef.current = windowOwnerKey(channelId);
    if (standardWindowLoadRef.current?.channelId === channelId) {
      if (options.clearStandardOpenIntent) {
        standardWindowLoadRef.current = null;
      } else {
        standardWindowLoadRef.current.allowColdUnreadUpgrade = false;
      }
    }
  }, [windowOwnerKey]);

  const hasPendingMainPositioning = useCallback((channelId: string) => Boolean(
    pendingUnreadScrollRef.current?.channelId === channelId ||
    pendingMessageScrollRef.current?.channelId === channelId ||
    pendingReadingPositionScrollRef.current?.channelId === channelId,
  ), []);

  const acknowledgeChannelServerMessages = useCallback((
    authSession: AuthSessionSnapshot,
    serverMessages: ChatMessage[],
    requestSeq: number,
  ) => {
    if (!isAuthSessionSnapshotCurrent(authSession) || !isTeamCurrent()) return;
    acknowledgeConfirmedSessionMessages(filterChatMessagesUnavailableForSyncRequest(serverMessages, m => m.id, requestSeq));
  }, [isTeamCurrent]);

  const captureFeedViewportOwnership = useCallback((channelId: string): ChatFeedViewportOwnership => ({
    authSession: getActiveAuthSessionSnapshot(),
    channelId,
    loadId: feedWindowLoadIdRef.current,
    requestedMessageId: requestedMessageIdRef.current,
    valid: activeChannelIdRef.current === channelId,
    viewportRevision: readViewportSnapshot().revision,
  }), [readViewportSnapshot]);

  const isFeedViewportOwnershipCurrent = useCallback((
    ownership: ChatFeedViewportOwnership, scope: "visit" | "viewport" = "viewport",
  ) => (
    ownership.valid && isTeamCurrent() && isAuthSessionSnapshotCurrent(ownership.authSession) &&
    activeChannelIdRef.current === ownership.channelId &&
    feedWindowLoadIdRef.current === ownership.loadId &&
    (scope === "visit" || readViewportSnapshot().revision === ownership.viewportRevision)
  ), [isTeamCurrent, readViewportSnapshot]);

  const commitContextWindow = useCallback((
    channelId: string,
    context: ChatFeedContextWindow,
    kind: "unread" | "context",
    requestSeq: number,
  ) => {
    const { actorUserId, protectedFieldsByMessageId } = collectChatMessageProtectedFields(
      context.messages, requestSeq, { actorUserId: currentUserIdRef.current, channelId },
    );
    observeChatAuthoritativeMessages(context.messages, requestSeq);
    applyContextWindowToFeed(channelId, context, kind, { actorUserId, protectedFieldsByMessageId });
    broadcastChatAuthoritativeMessages(context.messages, "feed", { actorUserId, protectedFieldsByMessageId });
  }, [applyContextWindowToFeed]);

  const finishLatestWindow = useCallback((
    channelId: string, mode: PendingLatestWindow | { intent: "explicitUser" }, outcome: ScrollBehavior | "cancelled",
  ) => {
    // A scroll revokes the viewport, but this visit still owns the interrupted link.
    if ("ownership" in mode && (pendingLatestWindowRef.current !== mode ||
      !isFeedViewportOwnershipCurrent(mode.ownership, "visit"))) return;
    pendingLatestWindowRef.current = null;
    const isSendIntent = mode.intent === "sending" || mode.intent === "postSend";
    const link = isSendIntent ? mode.ownership.requestedMessageId
      : mode.intent === "explicitUser" && outcome !== "cancelled" ? requestedMessageIdRef.current : null;
    if (link && link === requestedMessageIdRef.current) deepLinkCallbacksRef.current.onRequestedMessageConsumed(link);
    if (outcome === "cancelled" || mode.intent === "sending") {
      if (isSendIntent) settlePosition(channelId, { interrupted: true });
      return;
    }
    setFeedLoadState("idle");
    if (mode.intent === "preview") return setFollowingLatest(false);
    grantWindowReadEligibility(channelId, { clearStandardOpenIntent: mode.intent !== "open" });
    requestScrollToLatest(outcome);
  }, [grantWindowReadEligibility, isFeedViewportOwnershipCurrent, requestScrollToLatest, setFollowingLatest, settlePosition]);

  useEffect(() => {
    const cancelUnavailableSend = (
      requestSeq: number | undefined, matches: (channelId: string, messageId: string) => boolean,
    ) => {
      const pending = pendingLatestWindowRef.current;
      if (pending?.intent === "postSend" && requestSeq !== undefined && requestSeq >= pending.requestSeq &&
        matches(pending.ownership.channelId, pending.requiredMessageId) && isFeedViewportOwnershipCurrent(pending.ownership)) {
        finishLatestWindow(pending.ownership.channelId, pending, "cancelled");
      }
    };
    const unsubscribeAuthoritative = subscribeChatAuthoritativeMessages((
      messages, sourceView, actorUserId, mutationFields, reactionEmojiName, requestSeq,
    ) => {
      if (sourceView === "feed" || (actorUserId !== undefined && actorUserId !== currentUserIdRef.current)) return;
      applyAuthoritativeMessagesToFeed(messages, actorUserId ?? currentUserIdRef.current, mutationFields, reactionEmojiName);
      if (sourceView === "refresh") {
        cancelUnavailableSend(requestSeq, (channelId, id) =>
          messages.some(message => message.channelId === channelId && message.id === id && message.deletedAt));
      }
    });
    const unsubscribeUnavailable = subscribeChatUnavailableMessages(event => {
      if (event.actorUserId !== undefined && event.actorUserId !== currentUserIdRef.current) return;
      cancelUnavailableSend(event.requestSeq, (channelId, id) => event.channelId === channelId && event.messageIds.has(id));
    });
    return () => {
      unsubscribeAuthoritative();
      unsubscribeUnavailable();
    };
  }, [applyAuthoritativeMessagesToFeed, finishLatestWindow, isFeedViewportOwnershipCurrent]);

  const applyLatestMessagesToViewport = useCallback((
    channelId: string,
    latestMessages: ChatMessage[],
    behavior: ScrollBehavior,
    options: {
      hasOlderMessages?: boolean;
      nextBefore?: ChatMessagePageCursor | null;
      requestSeq: number;
    },
  ) => {
    if (activeChannelIdRef.current !== channelId) return;
    const currentSnapshot = feedCacheRef.current.get(channelId);
    const availableLatestMessages = filterChatMessagesUnavailableForSyncRequest(
      latestMessages,
      (message) => message.id,
      options.requestSeq,
    );
    const selection = selectFresherLatestMessages(
      currentSnapshot,
      availableLatestMessages,
      {
        ...collectChatMessageProtectedFields(availableLatestMessages, options.requestSeq, {
          actorUserId: currentUserIdRef.current,
          channelId,
        }),
        incomingHasOlderMessages: options.hasOlderMessages,
        incomingNextBefore: options.nextBefore,
      },
    );
    const pending = pendingLatestWindowRef.current;
    const hasExpiredLatestIntent = pending && !isFeedViewportOwnershipCurrent(pending.ownership);
    const canSettle = pending && pending.intent !== "sending" && !hasExpiredLatestIntent && options.requestSeq >= pending.requestSeq;
    const postSend = canSettle && pending.intent === "postSend" ? pending : null;
    // An evicted row cannot be displayed, but its irreversible deletion still settles this send.
    const rawRequiredMessage = postSend
      ? latestMessages.find(m => m.id === postSend.requiredMessageId && m.channelId === channelId) : undefined;
    const targetDeleted = postSend &&
      Boolean(selection.versionIndex.get(postSend.requiredMessageId)?.deletedAt || rawRequiredMessage?.deletedAt);
    const takeover = canSettle && !targetDeleted &&
      (pending.intent !== "postSend" || (
        availableLatestMessages.some(m => m.id === pending.requiredMessageId && !m.deletedAt) &&
        selection.messages.some(m => m.id === pending.requiredMessageId && !m.deletedAt)
      )) ? pending : null;
    const viewport = readViewportSnapshot();
    const pendingLayoutToggle = !takeover ? readPendingLayoutToggle() : null;
    const layoutTogglePending = Boolean(pendingLayoutToggle);
    const opening = loadedChannelWindowIdRef.current !== windowOwnerKey(channelId) &&
      standardWindowLoadRef.current?.channelId === channelId ? standardWindowLoadRef.current : null;
    const awaitingAuthoritativeRestoreOpen = opening?.intent === "restore" &&
      viewport.revision === opening.startViewportRevision;
    const pendingPositioning = !takeover && Boolean(
      (pending && !hasExpiredLatestIntent) ||
      messagesLoadingRef.current ||
      hasPendingMainPositioning(channelId) ||
      requestedMessageIdRef.current ||
      awaitingAuthoritativeRestoreOpen
    );
    const commitLatest = Boolean(takeover) || (viewport.mode === "followingLatest" && !pendingPositioning);
    const deferredFollow = pendingDeferredFollowLatestRef.current;
    const element = messageScrollRef.current;
    const canEvaluateDeferredBottomFollow = Boolean(
      deferredFollow &&
      !commitLatest &&
      !pendingPositioning &&
      !layoutTogglePending &&
      deferredFollow.channelId === channelId &&
      deferredFollow.loadId === feedWindowLoadIdRef.current &&
      viewport.mode === "browsingHistory" &&
      deferredFollow.viewportRevision === viewport.revision &&
      element &&
      element.clientHeight > 0 &&
      isChatFeedAtLatest(element, 1),
    );
    if (
      deferredFollow &&
      (
        commitLatest ||
        !pendingPositioning ||
        deferredFollow.channelId !== channelId ||
        deferredFollow.loadId !== feedWindowLoadIdRef.current ||
        deferredFollow.viewportRevision !== viewport.revision
      )
    ) {
      pendingDeferredFollowLatestRef.current = null;
    }
    const scrollAnchor = !pendingPositioning && !layoutTogglePending &&
      (viewport.mode === "browsingHistory" || opening?.intent === "restore")
      ? readChatFeedScrollAnchor(messageScrollRef.current) : null;
    const protectedMessageId = pendingLayoutToggle?.protectedMessageId ?? scrollAnchor?.messageId ?? null;
    observeChatAuthoritativeMessages(availableLatestMessages, options.requestSeq);
    commitChatLatestPageSyncSeq(channelId, options.requestSeq);
    const reconciliation = commitLatest
      ? {
          mergedIntoVisibleWindow: true,
          snapshot: replaceFeedMessages(currentSnapshot, selection.messages, chatMessagePageSize, {
            hasOlderMessages: selection.hasOlderMessages,
            latestPageSyncedMessageAt: selection.syncedPageThroughAt,
            latestPageSyncedMessageId: selection.syncedPageThroughMessageId,
            nextBefore: selection.nextBefore,
            requireTailVerification: Boolean(takeover),
            versionIndex: selection.versionIndex,
          }),
        }
      : reconcileFeedLatestWindow(currentSnapshot, selection.messages, chatMessagePageSize, {
          hasOlderMessages: selection.hasOlderMessages,
          latestPageSyncedMessageAt: selection.syncedPageThroughAt,
          latestPageSyncedMessageId: selection.syncedPageThroughMessageId,
          nextBefore: selection.nextBefore,
          preserveVisibleWindow: pendingPositioning,
          protectedMessageId,
          versionIndex: selection.versionIndex,
        });
    feedCacheRef.current.set(channelId, reconciliation.snapshot);
    applySnapshotToActiveFeed(channelId, reconciliation.snapshot);
    // A merged page may confirm a scrolled preview only if it actually covers the live anchor.
    const canGrantLatestWindowReadEligibility = !opening || opening.intent === "latest" ||
      (opening.intent === "restore" && scrollAnchor && isChatFeedSnapshotAtCompleteTail(reconciliation.snapshot) &&
        availableLatestMessages.some(message => message.id === scrollAnchor.messageId && !message.deletedAt));
    if (targetDeleted) finishLatestWindow(channelId, postSend, "cancelled");
    else if (takeover) finishLatestWindow(channelId, takeover, takeover.behavior);
    else if (postSend?.retryFilteredPage && rawRequiredMessage &&
      isChatMessageUnavailableForSyncRequest(postSend.requiredMessageId, options.requestSeq)) {
      const retry = postSend.retryFilteredPage;
      delete postSend.retryFilteredPage;
      channelSyncScopeRef.current.afterLatest(() => {
        if (pendingLatestWindowRef.current === postSend && isFeedViewportOwnershipCurrent(postSend.ownership) &&
          requestedMessageIdRef.current === postSend.ownership.requestedMessageId) retry();
      });
    } else if (reconciliation.mergedIntoVisibleWindow && canGrantLatestWindowReadEligibility) {
      grantWindowReadEligibility(channelId);
    }
    broadcastChatAuthoritativeMessages(selection.messages, "feed", { actorUserId: currentUserIdRef.current });

    if (commitLatest) {
      if (!takeover) requestScrollToLatest(behavior);
      return;
    }

    if (
      canEvaluateDeferredBottomFollow &&
      reconciliation.mergedIntoVisibleWindow &&
      isChatFeedSnapshotAtCompleteTail(reconciliation.snapshot)
    ) {
      requestScrollToLatest("auto");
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
    finishLatestWindow,
    grantWindowReadEligibility,
    hasPendingMainPositioning,
    isFeedViewportOwnershipCurrent,
    readPendingLayoutToggle,
    readViewportSnapshot,
    requestScrollToLatest,
    restoreActiveFeedAnchorUntilStable,
    windowOwnerKey,
  ]);

  const fetchLatestWindow = useCallback(async (
    channelId: string,
    mode: LatestWindowIntent | "background",
    behavior: ScrollBehavior = "auto",
  ) => {
    const generation = chatFeedInvalidationGeneration(channelId);
    const ownership = mode !== "background" && mode.intent === "postSend"
      ? mode.ownership : captureFeedViewportOwnership(channelId);
    const { authSession } = ownership;
    const signal = windowAbortControllerRef.current?.signal;
    const scope = windowSyncScopeRef.current;
    const requestSeq = scope.begin();
    const current = () => scope.isActive(requestSeq) && isTeamCurrent() && isAuthSessionSnapshotCurrent(authSession) &&
      activeChannelIdRef.current === channelId && generation === chatFeedInvalidationGeneration(channelId);
    if (mode !== "background") {
      pendingReadingPositionScrollRef.current = null;
      pendingLatestWindowRef.current = { ...mode, behavior, ownership, requestSeq };
    }
    const owner = pendingLatestWindowRef.current;
    try {
      const response = await getChatMessages({ channelId, limit: chatMessagePageSize, signal });
      acknowledgeChannelServerMessages(authSession, response.messages, requestSeq);
      if (!current()) return;
      confirmAuthoritativeChannelReadable(channelId, chatReadStartedAt(response));
      applyLatestMessagesToViewport(channelId, response.messages, behavior, {
        hasOlderMessages: response.hasMore,
        nextBefore: response.nextBefore,
        requestSeq,
      });
    } catch (error) {
      if (!current() || (isAbortLikeError(error) && signal?.aborted)) return;
      if (owner && (mode !== "background" || owner.intent === "postSend")) {
        finishLatestWindow(channelId, owner, "cancelled");
      }
      deepLinkCallbacksRef.current.notify(error instanceof Error ? error.message : "加载最新消息失败");
    } finally {
      scope.finish(requestSeq);
    }
  }, [
    acknowledgeChannelServerMessages, applyLatestMessagesToViewport, captureFeedViewportOwnership,
    confirmAuthoritativeChannelReadable, finishLatestWindow, isTeamCurrent,
  ]);

  const beginContextRequest = useCallback((
    channelId: string,
    intent: "open" | "preview" | "restore" | "link" | "jump" | "older" | "thread",
  ) => {
    const ownership = captureFeedViewportOwnership(channelId);
    const { authSession } = ownership;
    const isCurrent = () => isTeamCurrent() && isAuthSessionSnapshotCurrent(authSession) &&
      activeChannelIdRef.current === channelId && (intent !== "restore" || (
        ownership.loadId === feedWindowLoadIdRef.current && loadedChannelWindowIdRef.current !== windowOwnerKey(channelId)
      ));
    const ownsViewport = () => isFeedViewportOwnershipCurrent(ownership);
    const scope = intent === "thread" ? channelSyncScopeRef.current : windowSyncScopeRef.current;
    return createChatContextRequest(channelId, scope, {
      mode: intent === "link" || intent === "jump" ? "explicit" : intent === "restore" ? "restore" : "preview",
      isCurrent,
      ownsViewport,
      acknowledge: (messages, seq) => acknowledgeChannelServerMessages(authSession, messages, seq),
      confirm: response => confirmAuthoritativeChannelReadable(channelId, chatReadStartedAt(response)),
      onExhausted: requestSeq => {
        if (intent === "older" || intent === "thread") return;
        if (intent === "restore" && !ownsViewport()) {
          channelSyncScopeRef.current.afterLatest(() => {
            if (isCurrent()) void fetchLatestWindow(channelId, "background");
          });
          return;
        }
        // Keep the retry's lower bound so an overlapping, still valid page can take over.
        const pending: PendingLatestWindow = {
          behavior: "auto", intent: intent === "preview" ? "preview" : "open", ownership, requestSeq,
        };
        pendingLatestWindowRef.current = pending;
        if (intent === "link") standardWindowLoadRef.current = { channelId, intent: "latest" };
        clearPendingPositioning({ consumeRequestedMessage: intent === "link" });
        const latest = reconciledChatLatestWindowSince(channelId, requestSeq);
        if (latest) {
          feedCacheRef.current.set(channelId, latest);
          applySnapshotToActiveFeed(channelId, latest);
          finishLatestWindow(channelId, pending, pending.behavior);
          return;
        }
        channelSyncScopeRef.current.afterLatest(() => {
          if (pendingLatestWindowRef.current === pending && isCurrent() && ownsViewport()) {
            void fetchLatestWindow(channelId, { intent: pending.intent });
          }
        });
      },
    });
  }, [
    acknowledgeChannelServerMessages, applySnapshotToActiveFeed, captureFeedViewportOwnership,
    clearPendingPositioning, confirmAuthoritativeChannelReadable, fetchLatestWindow,
    finishLatestWindow, isFeedViewportOwnershipCurrent, isTeamCurrent, windowOwnerKey,
  ]);

  const loadLatestMessages = useCallback(async (
    behavior: ScrollBehavior = "smooth",
    options: { explicitUserLatest?: boolean; requiredMessageId?: string; viewportOwnership?: ChatFeedViewportOwnership } = {},
  ) => {
    const channelId = activeChannelIdRef.current;
    if (!channelId || !isTeamCurrent()) return;
    const { requiredMessageId, viewportOwnership } = options;
    if (requiredMessageId) {
      const pending = pendingLatestWindowRef.current;
      if (pending?.intent !== "sending" || pending.ownership !== viewportOwnership) return;
      if (!isFeedViewportOwnershipCurrent(viewportOwnership) || viewportOwnership.requestedMessageId !== requestedMessageIdRef.current) {
        return finishLatestWindow(channelId, pending, "cancelled");
      }
      return fetchLatestWindow(channelId, {
        intent: "postSend", requiredMessageId, ownership: viewportOwnership,
        retryFilteredPage: () => void fetchLatestWindow(channelId, "background"),
      }, behavior);
    }
    if (viewportOwnership && !isFeedViewportOwnershipCurrent(viewportOwnership)) return;
    if (!options.explicitUserLatest) return fetchLatestWindow(channelId, "background", behavior);
    const loadId = claimFeedWindowOwnership();
    const cached = feedCacheRef.current.get(channelId);
    const latest = promoteReconciledLatestWindow(cached);
    if (latest && latest !== cached) {
      feedCacheRef.current.set(channelId, latest);
      applySnapshotToActiveFeed(channelId, latest);
      finishLatestWindow(channelId, { intent: "explicitUser" }, behavior);
      return;
    }
    if (!cached) setFeedLoadState("loading");
    const authSession = getActiveAuthSessionSnapshot();
    await fetchLatestWindow(channelId, { intent: "explicitUser" }, behavior);
    if (isAuthSessionSnapshotCurrent(authSession) && isTeamCurrent() && feedWindowLoadIdRef.current === loadId) {
      setFeedLoadState("idle");
    }
  }, [
    applySnapshotToActiveFeed, claimFeedWindowOwnership,
    fetchLatestWindow, finishLatestWindow, isFeedViewportOwnershipCurrent, isTeamCurrent,
  ]);

  const reconcileLatestMessagesPreservingPosition = useCallback(async (signal?: AbortSignal) => {
    const channelId = activeChannelIdRef.current;
    if (!channelId || !isTeamCurrent()) return;
    // Positioning and jumps own window loads only; channel-scoped reconciliation runs independently per visit.
    const scope = channelSyncScopeRef.current;
    const authSession = getActiveAuthSessionSnapshot();
    const requestSeq = scope.begin("latest");
    const generation = chatFeedInvalidationGeneration(channelId);
    const pendingAffected = captureChatFeedAffectedMessages(channelId);
    const isCurrent = () =>
      !signal?.aborted &&
      isTeamCurrent() &&
      generation === chatFeedInvalidationGeneration(channelId) &&
      isAuthSessionSnapshotCurrent(authSession) &&
      scope.isActive(requestSeq) &&
      activeChannelIdRef.current === channelId;
    try {
      const response = await getChatMessages({ channelId, limit: chatMessagePageSize, signal });
      acknowledgeChannelServerMessages(authSession, response.messages, requestSeq);
      if (!isCurrent()) return;
      confirmAuthoritativeChannelReadable(channelId, chatReadStartedAt(response));
      applyLatestMessagesToViewport(channelId, response.messages, "auto", {
        hasOlderMessages: response.hasMore,
        nextBefore: response.nextBefore,
        requestSeq,
      });

      const coveredIds = new Set(response.messages.map((message) => message.id));

      // The latest page cannot repair edits or deletions around a distant history anchor.
      if (
        readViewportSnapshot().mode === "browsingHistory" &&
        !messagesLoadingRef.current &&
        loadedChannelWindowIdRef.current === windowOwnerKey(channelId)
      ) {
        const anchor = readChatFeedScrollAnchor(messageScrollRef.current);
        if (anchor && !coveredIds.has(anchor.messageId)) {
          try {
            const context = await getChatMessageContext({
              channelId,
              limit: chatMessagePageSize,
              messageId: anchor.messageId,
              signal,
            });
            acknowledgeChannelServerMessages(authSession, context.messages, requestSeq);
            if (!isCurrent()) return;
            confirmAuthoritativeChannelReadable(channelId, chatReadStartedAt(context));
            const availableContextMessages = publishChatMessageRefresh(context.messages, requestSeq, {
              actorUserId: currentUserIdRef.current,
              channelId,
            });
            for (const message of availableContextMessages) coveredIds.add(message.id);
          } catch (error) {
            if (!isCurrent()) return;
            if (error instanceof ApiError && [403, 404, 410].includes(error.status)) {
              publishChatUnavailableMessages(channelId, [anchor.messageId], {
                actorUserId: currentUserIdRef.current,
                excludeRequestSeq: requestSeq,
                revokeSync: error.status === 403,
              });
              coveredIds.add(anchor.messageId);
            } else {
              throw error;
            }
          }
        }
      }

      // Refresh any loaded historical message whose ID was invalidated outside the newly fetched latest/context pages.
      if (pendingAffected.size > 0) {
        const loadedWindowIds = new Set((feedCacheRef.current.get(channelId)?.messages ?? []).map((message) => message.id));
        // A confirmed send may exist only in the deferred tail while browsing history.
        const pending = pendingLatestWindowRef.current;
        if (pending?.intent === "postSend" && requestSeq >= pending.requestSeq && isFeedViewportOwnershipCurrent(pending.ownership)) {
          loadedWindowIds.add(pending.requiredMessageId);
        }
        const resolvedVersions = new Map<string, number>();
        const uncoveredLoadedEntries: Array<[string, number]> = [];
        for (const [messageId, version] of pendingAffected) {
          if (coveredIds.has(messageId) || !loadedWindowIds.has(messageId)) {
            resolvedVersions.set(messageId, version);
          } else {
            uncoveredLoadedEntries.push([messageId, version]);
          }
        }
        if (resolvedVersions.size > 0) {
          clearChatFeedAffectedMessages(channelId, resolvedVersions);
        }
        if (uncoveredLoadedEntries.length > 0) {
          const refreshedMessages: ChatMessage[] = [];
          const unavailableIds = new Set<string>();
          let hasForbiddenUnavailable = false;
          const settledVersions = new Map<string, number>();
          let retryableError: unknown = null;
          const results = await Promise.allSettled(
            uncoveredLoadedEntries.map(async ([messageId, version]) => {
              try {
                const detail = await getChatMessage({ channelId, messageId, signal });
                refreshedMessages.push(detail.message);
                settledVersions.set(messageId, version);
              } catch (error) {
                if (error instanceof ApiError && [403, 404, 410].includes(error.status)) {
                  unavailableIds.add(messageId);
                  if (error.status === 403) hasForbiddenUnavailable = true;
                  settledVersions.set(messageId, version);
                  return;
                }
                throw error;
              }
            }),
          );
          for (const result of results) {
            if (result.status === "rejected" && retryableError === null) {
              retryableError = result.reason;
            }
          }
          if (refreshedMessages.length > 0) {
            acknowledgeChannelServerMessages(authSession, refreshedMessages, requestSeq);
          }
          if (!isCurrent()) {
            if (retryableError !== null) throw retryableError;
            return;
          }
          // Evict unavailable messages across all views and settle completed IDs BEFORE rethrowing retryable errors.
          if (unavailableIds.size > 0) {
            publishChatUnavailableMessages(channelId, unavailableIds, {
              actorUserId: currentUserIdRef.current,
              excludeRequestSeq: requestSeq,
              revokeSync: hasForbiddenUnavailable,
            });
          }
          if (refreshedMessages.length > 0) {
            publishChatMessageRefresh(refreshedMessages, requestSeq, {
              actorUserId: currentUserIdRef.current,
              channelId,
            });
          }
          if (settledVersions.size > 0) {
            clearChatFeedAffectedMessages(channelId, settledVersions);
          }
          if (retryableError !== null) {
            throw retryableError;
          }
        }
      }
    } finally {
      scope.finish(requestSeq);
    }
  }, [acknowledgeChannelServerMessages, applyLatestMessagesToViewport, confirmAuthoritativeChannelReadable, isFeedViewportOwnershipCurrent, isTeamCurrent, readViewportSnapshot, windowOwnerKey]);

  const clearCachedPromotableLatestTail = useCallback((channelId: string) => {
    const existing = feedCacheRef.current.get(channelId);
    if (existing?.latestWindowMessages.length) {
      feedCacheRef.current.set(channelId, {
        ...existing,
        latestPageSyncedMessageAt: existing.windowKind === "latest" && !existing.hasNewerMessages
          ? existing.latestPageSyncedMessageAt
          : null,
        latestPageSyncedMessageId: existing.windowKind === "latest" && !existing.hasNewerMessages
          ? existing.latestPageSyncedMessageId
          : null,
        latestWindowHasOlderMessages: undefined,
        latestWindowMessages: [],
        latestWindowNextBefore: null,
        latestWindowSynced: false,
      });
    }
  }, []);

  const startStandardChannelOpen = useCallback((
    channel: ChatChannel,
    options: { initialRequestedMessageId?: string | null; resetReadObserver?: boolean } = {},
  ) => {
    const loadId = claimFeedWindowOwnership();
    const signal = windowAbortControllerRef.current?.signal;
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
    const canSilentPreviewLatest = Boolean(
      openIntent.kind === "latest" &&
      cachedFeed?.syncedAt &&
      cachedFeed.windowKind === "latest" &&
      !cachedFeed.hasNewerMessages &&
      cachedFeed.messages.length > 0,
    );
    const canSilentPreviewRestore = Boolean(
      openIntent.kind === "restore" &&
      cachedFeed?.syncedAt &&
      cachedFeed.messages.some((message) => message.id === openIntent.position.messageId),
    );
    const previewRestoreStartedAtLiveTail = Boolean(
      canSilentPreviewRestore && !canLoadLatestFeedWindow(cachedFeed),
    );
    if (options.resetReadObserver) {
      resetForChannelOpen(anchor, channel);
    }
    setFollowingLatest(openIntent.kind === "latest");
    const openStartViewport = readViewportSnapshot();
    pendingMessageScrollRef.current = openIntent.kind === "message"
      ? { channelId, messageId: openIntent.messageId, positioned: false, viewportRevision: openStartViewport.revision }
      : null;
    pendingReadingPositionScrollRef.current = canSilentPreviewRestore && openIntent.kind === "restore"
      ? {
          ...openIntent.position,
          isPreview: true,
          viewportRevision: openStartViewport.revision,
        }
      : null;
    pendingUnreadScrollRef.current = openIntent.kind === "unread"
      ? { channelId, source: "channel-open", viewportRevision: openStartViewport.revision }
      : null;
    standardWindowLoadRef.current = openIntent.kind === "message"
      ? null
      : {
          allowColdUnreadUpgrade: openIntent.kind === "latest" || openIntent.kind === "restore",
          channelId,
          intent: openIntent.kind,
          startViewportRevision: openStartViewport.revision,
        };
    olderLoadInFlightRef.current = false;
    rememberChatLastChannel({
      channelId,
      userId: currentUserId,
    });
    const initialMessages = feedPreviewMessages(cachedFeed);
    messagesRef.current = initialMessages;
    setFeedChannelId(channelId);
    setMessages(initialMessages);
    setHasNewerMessages(cachedFeed?.hasNewerMessages ?? false);
    setHasOlderMessages(cachedFeed?.hasOlderMessages ?? false);
    // Clean cached previews avoid loading chips, but never grant read eligibility until the server confirms the window.
    setFeedLoadState(canSilentPreviewLatest || canSilentPreviewRestore ? "preview" : "loading");
    if (canSilentPreviewRestore) {
      bumpViewportLayoutIntentRevision();
    }

    const openAuthSession = getActiveAuthSessionSnapshot();
    const isCancelled = () =>
      !isTeamCurrent() ||
      !isAuthSessionSnapshotCurrent(openAuthSession) ||
      feedWindowLoadIdRef.current !== loadId ||
      activeChannelIdRef.current !== channelId;
    const loadLatestFallback = ({
      grantReadEligibility = true,
      previewStartViewport,
    }: {
      grantReadEligibility?: boolean;
      previewStartViewport?: ReturnType<typeof readViewportSnapshot> | null;
    } = {}) => {
      const browsed = previewStartViewport && readViewportSnapshot().revision !== previewStartViewport.revision;
      if (!grantReadEligibility) standardWindowLoadRef.current = { channelId, intent: "preview" };
      return fetchLatestWindow(channelId, browsed ? "background" : { intent: grantReadEligibility ? "open" : "preview" });
    };
    const restoreReadingPosition = async (
      position: ChatFeedReadingPosition,
      restoreOptions: {
        grantReadEligibility?: boolean;
        previewStartViewport?: ReturnType<typeof readViewportSnapshot> | null;
        previewStartedAtLiveTail?: boolean;
      } = {},
    ) => {
      const grantReadEligibility = restoreOptions.grantReadEligibility ?? true;
      const start = restoreOptions.previewStartViewport;
      const moved = () => start && start.revision !== readViewportSnapshot().revision;
      const readAnchor = () => moved() ? readChatFeedScrollAnchor(messageScrollRef.current) : null;
      const request = beginContextRequest(channelId, !grantReadEligibility ? "preview" : start ? "restore" : "open");
      const fetchContext = () => getChatMessageContext({
        channelId, limit: chatMessagePageSize, messageId: readAnchor()?.messageId ?? position.messageId, signal,
      });
      try {
        let effectiveContext = await request.load(fetchContext);
        if (!effectiveContext || !request.current() || isCancelled()) return;
        // Re-read the anchor after each response, including an invalidation retry.
        let postFetchAnchor = readAnchor();
        for (let attempt = 0; postFetchAnchor && attempt < 5; attempt += 1) {
          if (effectiveContext.messages.some(message => message.id === postFetchAnchor!.messageId)) break;
          publishChatMessageRefresh(effectiveContext.messages, request.requestSeq, {
            actorUserId: currentUserIdRef.current, channelId,
          });
          effectiveContext = await request.load(fetchContext);
          if (!effectiveContext || !request.current() || isCancelled()) return;
          postFetchAnchor = readAnchor();
        }
        const currentViewport = readViewportSnapshot();
        const userBrowsedDuringPreview = moved();
        if (userBrowsedDuringPreview && (!postFetchAnchor ||
          !effectiveContext.messages.some((message) => message.id === postFetchAnchor!.messageId))) {
          publishChatMessageRefresh(effectiveContext.messages, request.requestSeq, {
            actorUserId: currentUserIdRef.current, channelId,
          });
          return;
        }
        const availableContextMessages = filterChatMessagesUnavailableForSyncRequest(
          effectiveContext.messages,
          (message) => message.id,
          request.requestSeq,
        );
        const expectedAnchorId = userBrowsedDuringPreview && postFetchAnchor
          ? postFetchAnchor.messageId
          : position.messageId;
        if (!availableContextMessages.some((message) => message.id === expectedAnchorId)) {
          if (!userBrowsedDuringPreview) {
            const snapshot = feedCacheRef.current.get(channelId);
            if (snapshot?.scrollAnchor?.messageId === position.messageId) {
              feedCacheRef.current.set(channelId, { ...snapshot, scrollAnchor: null, scrollTop: 0 });
            }
            if (readChatFeedReadingPosition(currentUserId, channelId)?.messageId === position.messageId) {
              forgetChatFeedAnchor(currentUserId, channelId);
            }
          }
          await loadLatestFallback({
            grantReadEligibility,
            previewStartViewport: restoreOptions.previewStartViewport,
          });
          return;
        }
        const filteredContext = availableContextMessages === effectiveContext.messages
          ? effectiveContext
          : { ...effectiveContext, messages: availableContextMessages };
        const preReplaceElement = messageScrollRef.current;
        const previewAtBottomBeforeReplace = Boolean(
          preReplaceElement &&
          preReplaceElement.clientHeight > 0 &&
          !chatViewportHasPendingLayout(preReplaceElement) &&
          (
            ((!pendingReadingPositionScrollRef.current?.isPreview || pendingReadingPositionScrollRef.current.positioned) &&
              isChatFeedAtLatest(preReplaceElement, 1)) ||
            isChatFeedAnchorAtBottom(preReplaceElement, position, 1)
          ),
        );
        const previewPositionedAtLiveBottom = Boolean(
          !userBrowsedDuringPreview &&
          restoreOptions.previewStartedAtLiveTail &&
          restoreOptions.previewStartViewport &&
          currentViewport.mode === "browsingHistory" &&
          currentViewport.revision === restoreOptions.previewStartViewport.revision &&
          previewAtBottomBeforeReplace,
        );
        commitContextWindow(channelId, filteredContext, "context", request.requestSeq);
        if (grantReadEligibility) {
          grantWindowReadEligibility(channelId);
        }
        if (userBrowsedDuringPreview && postFetchAnchor) {
          restoreActiveFeedAnchorUntilStable({
            channelId,
            restore: () => restoreChatFeedScrollAnchor(messageScrollRef.current, postFetchAnchor),
            settled: () => isChatFeedScrollAnchorRestored(messageScrollRef.current, postFetchAnchor),
            viewport: currentViewport,
          });
        } else if (previewPositionedAtLiveBottom && !filteredContext.hasNewerMessages) {
          pendingReadingPositionScrollRef.current = null;
          const settledToLatest = settlePosition(channelId, {
            allowFollowMergedTail: true,
            atBottomOverride: true,
          });
          if (!settledToLatest && (!preReplaceElement || !isChatFeedAtLatest(preReplaceElement, 1))) {
            const currentRestoreViewport = readViewportSnapshot();
            pendingReadingPositionScrollRef.current = {
              ...position,
              startedAtLiveTail: true,
              ...(currentRestoreViewport.mode === "browsingHistory"
                ? { viewportRevision: currentRestoreViewport.revision }
                : {}),
            };
            bumpViewportLayoutIntentRevision();
          } else {
            window.requestAnimationFrame(() => scheduleVisibleReadReceiptRef.current());
          }
        } else {
          const currentRestoreViewport = readViewportSnapshot();
          pendingReadingPositionScrollRef.current = {
            ...position,
            startedAtLiveTail: !filteredContext.hasNewerMessages,
            ...(currentRestoreViewport.mode === "browsingHistory"
              ? { viewportRevision: currentRestoreViewport.revision }
              : {}),
          };
          bumpViewportLayoutIntentRevision();
        }
      } catch (error) {
        if (!request.current() || isCancelled()) return;
        if (isAbortLikeError(error) && signal?.aborted) return;
        if (error instanceof ApiError && [403, 404, 410].includes(error.status)) {
          const snapshot = feedCacheRef.current.get(channelId);
          if (snapshot?.scrollAnchor?.messageId === position.messageId) {
            feedCacheRef.current.set(channelId, { ...snapshot, scrollAnchor: null, scrollTop: 0 });
          }
          if (readChatFeedReadingPosition(currentUserId, channelId)?.messageId === position.messageId) {
            forgetChatFeedAnchor(currentUserId, channelId);
          }
        } else {
          notify(error instanceof Error ? error.message : "恢复阅读位置失败");
        }
        await loadLatestFallback({
          grantReadEligibility: grantReadEligibility && error instanceof ApiError && [404, 410].includes(error.status),
          previewStartViewport: restoreOptions.previewStartViewport,
        });
      } finally {
        request.finish();
      }
    };
    if (openIntent.kind === "unread") {
      const request = beginContextRequest(channelId, "open");
      const unreadStartViewport = openStartViewport;
      void request.load(() => getChatUnreadTarget({
        anchor: openIntent.anchor,
        channelId,
        limit: chatMessagePageSize,
        signal,
        surface: "main",
      }))
        .then((response) => {
          if (!response || !request.current() || isCancelled()) return;
          const { requestSeq } = request;
          if (response.target.kind === "threadMention") {
            pendingUnreadScrollRef.current = null;
            if (feedCacheRef.current.has(channelId)) {
              grantWindowReadEligibility(channelId);
            }
            onThreadTarget({
              channelId,
              focusMessageId: response.target.targetMessageId,
              rootMessageId: response.target.rootMessageId,
            });
            return;
          }
          const unreadContext = response.target.context;
          const availableUnreadMessages = filterChatMessagesUnavailableForSyncRequest(
            unreadContext.messages,
            (message) => message.id,
            requestSeq,
          );
          if (!availableUnreadMessages.some((message) => message.id === unreadContext.targetMessageId)) {
            pendingUnreadScrollRef.current = null;
            const fallbackPosition = readRestorableFeedPosition(channelId);
            if (fallbackPosition) {
              return restoreReadingPosition(fallbackPosition, {
                grantReadEligibility: true,
                previewStartViewport: unreadStartViewport,
              });
            }
            return loadLatestFallback({
              grantReadEligibility: true,
              previewStartViewport: unreadStartViewport,
            });
          }
          const currentViewport = readViewportSnapshot();
          const userBrowsedDuringUnreadLoad = Boolean(
            unreadStartViewport && currentViewport.revision !== unreadStartViewport.revision,
          );
          const filteredUnreadContext = availableUnreadMessages === unreadContext.messages
            ? unreadContext
            : { ...unreadContext, messages: availableUnreadMessages };
          if (userBrowsedDuringUnreadLoad) {
            pendingUnreadScrollRef.current = null;
            const postFetchAnchor = readChatFeedScrollAnchor(messageScrollRef.current);
            if (
              postFetchAnchor &&
              !filteredUnreadContext.messages.some((message) => message.id === postFetchAnchor.messageId)
            ) {
              publishChatMessageRefresh(unreadContext.messages, requestSeq, {
                actorUserId: currentUserIdRef.current,
                channelId,
              });
              return;
            }
            commitContextWindow(channelId, filteredUnreadContext, "unread", requestSeq);
            grantWindowReadEligibility(channelId);
            if (currentViewport.mode === "browsingHistory" && postFetchAnchor) {
              restoreActiveFeedAnchorUntilStable({
                channelId,
                restore: () => restoreChatFeedScrollAnchor(messageScrollRef.current, postFetchAnchor),
                settled: () => isChatFeedScrollAnchorRestored(messageScrollRef.current, postFetchAnchor),
                viewport: currentViewport,
              });
            }
            return;
          }
          commitContextWindow(channelId, filteredUnreadContext, "unread", requestSeq);
          grantWindowReadEligibility(channelId);
          pendingUnreadScrollRef.current = {
            channelId,
            messageId: response.target.context.targetMessageId,
            source: "channel-open",
            startedAtLiveTail: !filteredUnreadContext.hasNewerMessages,
            viewportRevision: openStartViewport.revision,
          };
          bumpViewportLayoutIntentRevision();
        })
        .catch(async (error) => {
          if (isCancelled() || !request.current()) return;
          if (isAbortLikeError(error) && signal?.aborted) return;
          pendingUnreadScrollRef.current = null;
          const unreadTargetMissing = error instanceof ApiError && [404, 410].includes(error.status);
          if (!unreadTargetMissing) {
            notify(error instanceof Error ? error.message : "加载未读消息失败");
          }
          const fallbackPosition = readRestorableFeedPosition(channelId);
          if (fallbackPosition) {
            await restoreReadingPosition(fallbackPosition, {
              grantReadEligibility: unreadTargetMissing,
              previewStartViewport: unreadStartViewport,
            });
            return;
          }
          await loadLatestFallback({
            grantReadEligibility: unreadTargetMissing,
            previewStartViewport: unreadStartViewport,
          });
        })
        .finally(() => {
          request.finish();
          if (!isCancelled()) setFeedLoadState("idle");
        });
    } else if (openIntent.kind === "restore") {
      void restoreReadingPosition(openIntent.position, {
        previewStartViewport: canSilentPreviewRestore ? openStartViewport : null,
        previewStartedAtLiveTail: previewRestoreStartedAtLiveTail,
      }).finally(() => {
        if (!isCancelled()) setFeedLoadState("idle");
      });
    } else if (openIntent.kind === "latest") {
      void loadLatestFallback({
        previewStartViewport: canSilentPreviewLatest ? openStartViewport : null,
      }).finally(() => {
        if (!isCancelled()) setFeedLoadState("idle");
      });
    }
  }, [
    isTeamCurrent,
    beginContextRequest,
    commitContextWindow,
    bumpViewportLayoutIntentRevision,
    claimFeedWindowOwnership,
    clearCachedPromotableLatestTail,
    currentUserId,
    grantWindowReadEligibility,
    fetchLatestWindow,
    notify,
    onThreadTarget,
    readRestorableFeedPosition,
    readViewportSnapshot,
    resetForChannelOpen,
    restoreActiveFeedAnchorUntilStable,
    setFollowingLatest,
    settlePosition,
  ]);

  const startStandardChannelOpenRef = useRef(startStandardChannelOpen);
  startStandardChannelOpenRef.current = startStandardChannelOpen;

  // Rebuild the feed only when the channel identity changes; channel read updates are reconciled
  // through the read observer, and deep-link message changes/consumption are handled by the
  // dedicated requestedMessageId effect below so consuming ?message=... never re-opens the channel.
  useEffect(() => {
    if (!activeChannel || !isTeamCurrent()) {
      revokeFeedWindow();
      setFollowingLatest(false);
      messagesRef.current = [];
      setMessages([]);
      setFeedLoadState("idle");
      setHasNewerMessages(false);
      setHasOlderMessages(false);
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
    isTeamCurrent,
    revokeFeedWindow,
    setFollowingLatest,
    windowOwnerKey,
  ]);

  useEffect(() => {
    if (!activeChannelId || !activeChannelHasMainUnread) return;
    const channel = activeChannelRef.current;
    const pendingOpen = standardWindowLoadRef.current;
    if (
      !channel ||
      channel.id !== activeChannelId ||
      !pendingOpen ||
      pendingOpen.channelId !== activeChannelId ||
      !pendingOpen.allowColdUnreadUpgrade ||
      loadedChannelWindowIdRef.current === windowOwnerKey(activeChannelId) ||
      requestedMessageIdRef.current ||
      readViewportSnapshot().revision !== pendingOpen.startViewportRevision
    ) {
      return;
    }
    startStandardChannelOpenRef.current(channel, { resetReadObserver: true });
  }, [activeChannelHasMainUnread, activeChannelId, readViewportSnapshot, windowOwnerKey]);

  useEffect(() => {
    if (!isTeamCurrent()) return;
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
          setFeedLoadState("idle");
        }
      } else if (
        activeChannelId &&
        messagesLoadingRef.current &&
        standardWindowLoadRef.current?.channelId !== activeChannelId &&
        !pendingUnreadScrollRef.current &&
        !pendingReadingPositionScrollRef.current
      ) {
        setFeedLoadState("idle");
      }
      return undefined;
    }
    const requestKey = `${windowOwnerKey(activeChannelId)}:${requestedMessageId}`;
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
    const signal = windowAbortControllerRef.current?.signal;
    standardWindowLoadRef.current = null;
    setFollowingLatest(false);
    pendingMessageScrollRef.current = {
      viewportRevision: readViewportSnapshot().revision,
      channelId: activeChannelId,
      messageId: requestedMessageId,
      positioned: false,
    };
    setFeedLoadState("loading");
    let cancelled = false;
    const authSession = getActiveAuthSessionSnapshot();
    const request = beginContextRequest(activeChannelId, "link");
    const isCurrent = () => !cancelled && isTeamCurrent() && isAuthSessionSnapshotCurrent(authSession) &&
      feedWindowLoadIdRef.current === loadId && activeChannelIdRef.current === activeChannelId;
    void request.load(() => getChatMessageContext({ channelId: activeChannelId, messageId: requestedMessageId, limit: chatMessagePageSize, signal }))
      .then((response) => {
        if (!response || !request.current() || !isCurrent()) return;
        const { requestSeq } = request;
        const availableMessages = filterChatMessagesUnavailableForSyncRequest(
          response.messages,
          (message) => message.id,
          requestSeq,
        );
        if (!availableMessages.some((message) => message.id === response.targetMessageId)) {
          if (validatedRequestedMessageKeyRef.current === requestKey) validatedRequestedMessageKeyRef.current = null;
          pendingMessageScrollRef.current = null;
          deepLinkCallbacksRef.current.onRequestedMessageConsumed();
          deepLinkCallbacksRef.current.onRequestedMessageUnavailable();
          if (loadedChannelWindowIdRef.current !== windowOwnerKey(activeChannelId)) {
            const channelToRecover = activeChannelRef.current?.id === activeChannelId ? activeChannelRef.current : null;
            if (channelToRecover) {
              startStandardChannelOpenRef.current(channelToRecover, { resetReadObserver: false });
            }
          }
          return;
        }
        commitContextWindow(activeChannelId, { ...response, messages: availableMessages }, "context", requestSeq);
        grantWindowReadEligibility(activeChannelId, { clearStandardOpenIntent: true });
        validatedRequestedMessageKeyRef.current = requestKey;
        if (
          pendingMessageScrollRef.current?.channelId === activeChannelId &&
          pendingMessageScrollRef.current.messageId === requestedMessageId
        ) {
          pendingMessageScrollRef.current.startedAtLiveTail = !response.hasNewerMessages;
        }
        if (response.targetMessageId !== requestedMessageId) {
          deepLinkCallbacksRef.current.onThreadTarget({
            channelId: activeChannelId,
            focusMessageId: requestedMessageId,
            rootMessageId: response.targetMessageId,
          });
          deepLinkCallbacksRef.current.onRequestedMessageRedirect(response.targetMessageId);
        }
      })
      .catch((error) => {
        if (!isCurrent() || !request.current()) return;
        if (isAbortLikeError(error) && signal?.aborted) return;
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
        request.finish();
        if (contextRequestKeyRef.current === requestKey) {
          contextRequestKeyRef.current = null;
        }
        if (isCurrent()) {
          setFeedLoadState("idle");
        }
      });
    return () => {
      cancelled = true;
      request.finish();
      if (contextRequestKeyRef.current === requestKey) contextRequestKeyRef.current = null;
    };
  }, [
    isTeamCurrent,
    activeChannelId,
    beginContextRequest,
    commitContextWindow,
    claimFeedWindowOwnership,
    grantWindowReadEligibility,
    requestedMessageId,
    readViewportSnapshot,
    setFollowingLatest,
    windowOwnerKey,
  ]);

  const loadOlderMessages = useCallback(async () => {
    if (
      !activeChannelId ||
      !isTeamCurrent() ||
      messagesLoadingRef.current ||
      loadedChannelWindowIdRef.current !== windowOwnerKey(activeChannelId) ||
      messages.length === 0 ||
      olderLoadInFlightRef.current ||
      isLatestScrollPending() ||
      !hasOlderMessages
    ) {
      return;
    }
    const channelId = activeChannelId;
    const loadId = feedWindowLoadIdRef.current;
    const signal = windowAbortControllerRef.current?.signal;
    const oldestMessage = messages[0];
    const currentCached = feedCacheRef.current.get(channelId);
    const beforeCursor = currentCached?.nextBefore ?? {
      createdAt: chatMessageRawOrderKey(oldestMessage),
      messageId: oldestMessage.id,
    };
    const isStale = () => !isTeamCurrent() || feedWindowLoadIdRef.current !== loadId || activeChannelIdRef.current !== channelId;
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
    const request = beginContextRequest(channelId, "older");
    try {
      const response = await request.load(() => getChatMessages({
        before: beforeCursor.createdAt,
        beforeId: beforeCursor.messageId,
        channelId,
        limit: chatMessagePageSize,
        signal,
      }));
      if (!response || !request.current()) return;
      const { requestSeq } = request;
      if (!isAuthSessionSnapshotCurrent(authSession) || isStale() || messagesRef.current[0]?.id !== oldestMessage.id) return;
      const currentSnapshot =
        feedCacheRef.current.get(channelId) ??
        createFeedSnapshot({ messages: messagesRef.current, scrollTop: previousLayout.scrollTop });
      const availableOlderMessages = filterChatMessagesUnavailableForSyncRequest(
        response.messages,
        (message) => message.id,
        requestSeq,
      );
      const { actorUserId, protectedFieldsByMessageId } = collectChatMessageProtectedFields(
        availableOlderMessages,
        requestSeq,
        { actorUserId: currentUserIdRef.current, channelId },
      );
      observeChatAuthoritativeMessages(availableOlderMessages, requestSeq);
      const snapshot = prependOlderFeedMessages(
        currentSnapshot,
        availableOlderMessages,
        chatMessagePageSize,
        {
          actorUserId,
          anchorFound: response.anchorFound,
          hasOlderMessages: response.hasMore,
          nextBefore: response.nextBefore,
          protectedFieldsByMessageId,
        },
      );
      feedCacheRef.current.set(channelId, snapshot);
      broadcastChatAuthoritativeMessages(availableOlderMessages, "feed", { actorUserId, protectedFieldsByMessageId });
      applySnapshotToActiveFeed(channelId, snapshot);
      if (response.messages.length > 0) {
        restoreActiveFeedAnchorUntilStable({
          channelId,
          restore: () => restoreChatFeedPrependedWindowPosition(messageScrollRef.current, scrollAnchor, previousLayout),
          settled: () => !scrollAnchor || isChatFeedScrollAnchorRestored(messageScrollRef.current, scrollAnchor),
          viewport,
        });
      }
    } catch (error) {
      if (isAuthSessionSnapshotCurrent(authSession) && !isStale() && !(isAbortLikeError(error) && signal?.aborted)) {
        notify(error instanceof Error ? error.message : "加载更早消息失败");
      }
    } finally {
      request.finish();
      if (isAuthSessionSnapshotCurrent(authSession) && !isStale()) {
        olderLoadInFlightRef.current = false;
        setOlderMessagesLoading(false);
      }
    }
  }, [
    isTeamCurrent,
    activeChannelId,
    beginContextRequest,
    applySnapshotToActiveFeed,
    hasOlderMessages,
    isLatestScrollPending,
    messages,
    notify,
    readViewportSnapshot,
    restoreActiveFeedAnchorUntilStable,
    setFollowingLatest,
    windowOwnerKey,
  ]);

  const handleMessageScroll = useCallback(() => {
    const result = handleLatestStickinessScroll();
    if (result.source === "user") {
      const pending = pendingLatestWindowRef.current;
      if (pending) finishLatestWindow(pending.ownership.channelId, pending, "cancelled");
      pendingDeferredFollowLatestRef.current = null;
      if (pendingReadingPositionScrollRef.current?.isPreview) pendingReadingPositionScrollRef.current = null;
      const jump = pendingUnreadScrollRef.current;
      if ((pendingMessageScrollRef.current && contextRequestKeyRef.current) || (jump?.source === "jump" && !jump.messageId)) {
        claimFeedWindowOwnership({ consumeRequestedMessage: true });
        setFeedLoadState("idle");
      }
    }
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
    claimFeedWindowOwnership,
    finishLatestWindow,
    handleLatestStickinessScroll,
    isLatestScrollPending,
    isLayoutTogglePending,
    loadOlderMessages,
    rememberActiveFeedScroll,
    scheduleVisibleReadReceipt,
  ]);

  const jumpToUnread = useCallback(async (target: ChatUnreadJumpTarget) => {
    const channelId = activeChannelIdRef.current;
    if (!channelId || !isTeamCurrent()) return;
    setFollowingLatest(false);
    const hasAuthoritativeWindow =
      loadedChannelWindowIdRef.current === windowOwnerKey(channelId) &&
      !messagesLoadingRef.current;
    if (target.surface === "main" && !target.contextRequired && hasAuthoritativeWindow) {
      const targetMessageId = target.messageId;
      const scrolledLocally = runProgrammaticScroll(
        "unread",
        () => scrollChatFeedToUnread(messageScrollRef.current, { behavior: "auto", messageId: targetMessageId }),
        "auto",
      );
      if (scrolledLocally) {
        // Local jump takes over window positioning without aborting channel-scoped reconciliation.
        claimFeedWindowOwnership();
        pendingUnreadScrollRef.current = {
          channelId,
          messageId: targetMessageId,
          source: "jump",
          startedAtLiveTail: isChatFeedSnapshotAtCompleteTail(feedCacheRef.current.get(channelId)),
        };
        grantWindowReadEligibility(channelId, { clearStandardOpenIntent: true });
        if (requestedMessageIdRef.current) {
          onRequestedMessageConsumed();
        }
        setFeedLoadState("idle");
        bumpViewportLayoutIntentRevision();
        rememberActiveFeedScroll(channelId, { persistReadingPosition: true });
        return;
      }
    }
    // Never abort an already-in-flight authoritative unread-target open load during unconfirmed preview.
    if (
      target.surface === "main" &&
      !hasAuthoritativeWindow &&
      standardWindowLoadRef.current?.channelId === channelId &&
      standardWindowLoadRef.current.intent === "unread" &&
      !pendingLatestWindowRef.current &&
      messagesLoadingRef.current
    ) {
      return;
    }

    const viewportRevision = readViewportSnapshot().revision;
    let mainWindowLoadId: number | null = null;
    let signal: AbortSignal | undefined;
    if (target.surface === "main") {
      mainWindowLoadId = claimFeedWindowOwnership();
      signal = windowAbortControllerRef.current?.signal;
      // Preserve any existing preview restriction in standardWindowLoadRef until the remote jump succeeds.
      pendingUnreadScrollRef.current = { channelId, source: "jump", viewportRevision };
      setFeedLoadState("loading");
    }
    const authSession = getActiveAuthSessionSnapshot();
    const request = beginContextRequest(channelId, target.surface === "main" ? "jump" : "thread");
    try {
      const response = await request.load(() => getChatUnreadTarget({
        anchor: unreadAnchor,
        channelId,
        limit: chatMessagePageSize,
        signal,
        surface: target.surface,
      }));
      if (!response || !request.current()) return;
      const { requestSeq } = request;
      if (
        !isAuthSessionSnapshotCurrent(authSession) ||
        !isTeamCurrent() ||
        activeChannelIdRef.current !== channelId
      ) {
        return;
      }
      if (mainWindowLoadId !== null && feedWindowLoadIdRef.current !== mainWindowLoadId) return;
      if (response.target.kind === "threadMention") {
        onThreadTarget({
          channelId,
          focusMessageId: response.target.targetMessageId,
          rootMessageId: response.target.rootMessageId,
        });
        return;
      }
      const context = response.target.context;
      const availableContextMessages = filterChatMessagesUnavailableForSyncRequest(
        context.messages,
        (message) => message.id,
        requestSeq,
      );
      if (!availableContextMessages.some((message) => message.id === context.targetMessageId)) {
        pendingUnreadScrollRef.current = null;
        if (loadedChannelWindowIdRef.current !== windowOwnerKey(channelId)) {
          const channelToRecover = activeChannelRef.current?.id === channelId ? activeChannelRef.current : null;
          if (channelToRecover) {
            // Consume any preempted deep-link before fallback advances feedWindowLoadIdRef.
            if (requestedMessageIdRef.current) {
              onRequestedMessageConsumed();
            }
            startStandardChannelOpenRef.current(channelToRecover, { resetReadObserver: false });
          }
        }
        return;
      }
      commitContextWindow(channelId, { ...context, messages: availableContextMessages }, "unread", requestSeq);
      grantWindowReadEligibility(channelId, { clearStandardOpenIntent: true });
      pendingUnreadScrollRef.current = {
        channelId,
        messageId: context.targetMessageId,
        source: "jump",
        viewportRevision,
        startedAtLiveTail: !context.hasNewerMessages,
      };
      bumpViewportLayoutIntentRevision();
    } catch (error) {
      if (
        isAuthSessionSnapshotCurrent(authSession) &&
        request.current() &&
        activeChannelIdRef.current === channelId &&
        (mainWindowLoadId === null || feedWindowLoadIdRef.current === mainWindowLoadId) &&
        !(isAbortLikeError(error) && signal?.aborted)
      ) {
        notify(error instanceof Error ? error.message : "加载未读消息失败");
      }
    } finally {
      request.finish();
      if (
        isAuthSessionSnapshotCurrent(authSession) &&
        target.surface === "main" &&
        activeChannelIdRef.current === channelId &&
        mainWindowLoadId !== null &&
        feedWindowLoadIdRef.current === mainWindowLoadId
      ) {
        if (!pendingUnreadScrollRef.current?.messageId) pendingUnreadScrollRef.current = null;
        setFeedLoadState("idle");
        if (requestedMessageIdRef.current) {
          onRequestedMessageConsumed();
        }
      }
    }
  }, [
    isTeamCurrent,
    beginContextRequest,
    commitContextWindow,
    bumpViewportLayoutIntentRevision,
    claimFeedWindowOwnership,
    grantWindowReadEligibility,
    notify,
    onRequestedMessageConsumed,
    onThreadTarget,
    readViewportSnapshot,
    rememberActiveFeedScroll,
    runProgrammaticScroll,
    setFollowingLatest,
    unreadAnchor,
  ]);

  const prepareChannelForMainSend = useCallback((channelId: string): PendingMainSend | undefined => {
    if (activeChannelIdRef.current !== channelId || !isTeamCurrent()) return;
    pendingDeferredFollowLatestRef.current = null;
    if (feedWindowReady && !hasNewerMessagesRef.current && !messagesLoadingRef.current &&
      !hasPendingMainPositioning(channelId) && !requestedMessageIdRef.current && !pendingLatestWindowRef.current) return;

    claimFeedWindowOwnership();
    standardWindowLoadRef.current = feedWindowReady ? null : { channelId, intent: "preview" };
    setFeedLoadState("idle");
    const ownership = captureFeedViewportOwnership(channelId);
    const pending: PendingLatestWindow = { intent: "sending", ownership };
    pendingLatestWindowRef.current = pending;
    return { ownership, cancel: () => finishLatestWindow(channelId, pending, "cancelled") };
  }, [captureFeedViewportOwnership, claimFeedWindowOwnership, feedWindowReady, finishLatestWindow, hasPendingMainPositioning, isTeamCurrent]);

  const requestScrollToLatestForFeed = useCallback((
    behavior: ScrollBehavior = "smooth",
    options: { viewportOwnership?: ChatFeedViewportOwnership } = {},
  ) => {
    if (options.viewportOwnership && !isFeedViewportOwnershipCurrent(options.viewportOwnership)) return;
    const channelId = activeChannelIdRef.current;
    const hasLoadedWindow = Boolean(channelId && loadedChannelWindowIdRef.current === windowOwnerKey(channelId));
    if (channelId && (!hasLoadedWindow || messagesLoadingRef.current)) {
      void loadLatestMessages(behavior, { explicitUserLatest: true });
      return;
    }
    claimFeedWindowOwnership({ consumeRequestedMessage: true });
    requestScrollToLatest(behavior);
  }, [claimFeedWindowOwnership, isFeedViewportOwnershipCurrent, loadLatestMessages, requestScrollToLatest, windowOwnerKey]);

  const loadLatestOrScroll = useCallback(() => {
    const channelId = activeChannelIdRef.current;
    const snapshot = channelId ? feedCacheRef.current.get(channelId) : undefined;
    const windowNotReady = Boolean(channelId && loadedChannelWindowIdRef.current !== windowOwnerKey(channelId));
    if (hasNewerMessages || windowNotReady || canLoadLatestFeedWindow(snapshot)) {
      void loadLatestMessages("smooth", { explicitUserLatest: true });
    } else {
      requestScrollToLatestForFeed("smooth");
    }
  }, [hasNewerMessages, loadLatestMessages, requestScrollToLatestForFeed, windowOwnerKey]);

  const activeFeedSnapshot = activeChannelId ? feedCacheRef.current.get(activeChannelId) : undefined;
  const previewableOnSwitch = Boolean(
    activeFeedSnapshot?.syncedAt &&
    activeFeedSnapshot.windowKind === "latest" &&
    !activeFeedSnapshot.hasNewerMessages &&
    activeFeedSnapshot.messages.length > 0 &&
    !requestedMessageId &&
    !activeChannelHasMainUnread,
  );
  const displayedMessages = !activeChannelId
    ? []
    : activeFeedIsState
      ? messages
      : feedPreviewMessages(activeFeedSnapshot);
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
      : !previewableOnSwitch;
  const displayedWindowValidating = !activeChannelId
    ? false
    : activeFeedIsState
      ? windowValidating
      : true;
  const displayedCanLoadLatest = Boolean(
    activeChannelId && (
      displayedHasNewerMessages ||
      activeFeedSnapshot?.unverifiedTailNeedsRecovery ||
      (!displayedWindowValidating && !feedWindowReady) ||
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
    hasUnverifiedTailMessages: Boolean(activeChannelId && hasUnverifiedConfirmedTail(activeFeedSnapshot)),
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
    prepareChannelForMainSend,
    reconcileLatestMessagesPreservingPosition,
    removePendingMessageFromFeed,
    requestScrollToLatest: requestScrollToLatestForFeed,
    resolvePendingMessageInFeed,
    unreadAnchor,
  };
}
