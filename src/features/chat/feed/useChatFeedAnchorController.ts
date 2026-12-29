import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from "react";
import type { ChatMessage } from "../../../types/orf";
import type { AppAttentionState } from "../../interaction/appAttentionState";
import {
  type ChatFeedReadingPosition,
  forgetChatFeedAnchor,
  readChatFeedReadingPosition,
  rememberChatFeedReadingPosition,
} from "./chatFeedReadingPosition";
import {
  type ChatFeedViewportMode,
  computeChatFeedScrollTopForAnchor,
  isChatFeedAtLatest,
  isChatFeedMessagePositioned,
  isChatFeedUnreadPositioned,
  readChatFeedScrollAnchor,
  restoreChatFeedScrollAnchor,
  scrollChatFeedToMessage,
  scrollChatFeedToUnread,
  setChatFeedScrollTopInstant,
} from "./chatFeedScroll";
import { type ChatFeedSnapshot, rememberFeedScroll } from "./chatModels";
import { runChatViewportLayoutIntent } from "./chatViewportLayout";
import { readingPositionFromFeedSnapshot } from "./useChatFeedMessageMutations";
import {
  type PendingChatLayoutToggleSnapshot,
  useChatLatestScrollStickiness,
} from "./useChatLatestScrollStickiness";

export type RememberActiveFeedScrollOptions = {
  persistReadingPosition?: boolean;
};

export type PendingUnreadScroll = {
  channelId: string;
  lockedMessageId?: string | null;
  messageId?: string | null;
  positioned?: boolean;
  source: "channel-open" | "jump";
  startedAtLiveTail?: boolean;
  viewportRevision?: number;
};

export type PendingMessageScroll = {
  channelId: string;
  messageId: string;
  positioned: boolean;
  startedAtLiveTail?: boolean;
  viewportRevision: number;
};

export type PendingReadingPositionScroll = ChatFeedReadingPosition & {
  isPreview?: boolean;
  positioned?: boolean;
  startedAtLiveTail?: boolean;
  viewportRevision?: number;
};

export type ChatFeedPositionSettleOptions = {
  allowFollowMergedTail: boolean;
  atBottom: boolean;
  interrupted: boolean;
};

type UseChatFeedAnchorControllerInput = {
  activeChannelId: string | null;
  activeChannelIdRef: MutableRefObject<string | null>;
  appAttentionState: AppAttentionState;
  currentUserIdRef: MutableRefObject<string | undefined>;
  feedCacheRef: MutableRefObject<Map<string, ChatFeedSnapshot>>;
  hasNewerMessages: boolean;
  latestQueuedMessagesRef?: MutableRefObject<ChatMessage[]>;
  messageScrollRef: MutableRefObject<HTMLDivElement | null>;
  messages: ChatMessage[];
  messagesLoading: boolean;
  messagesRef: MutableRefObject<ChatMessage[]>;
  onAfterAnchorSettleRef: MutableRefObject<() => void>;
  onPositionSettled: (channelId: string, options: ChatFeedPositionSettleOptions) => boolean;
  onRequestedMessageConsumed: () => void;
  onRequestedMessageLocated: (messageId: string) => void;
  pendingMessageScrollRef: MutableRefObject<PendingMessageScroll | null>;
  pendingReadingPositionScrollRef: MutableRefObject<PendingReadingPositionScroll | null>;
  pendingUnreadScrollRef: MutableRefObject<PendingUnreadScroll | null>;
  requestedMessageId: string | null;
};

export function useChatFeedAnchorController({
  activeChannelId,
  activeChannelIdRef,
  appAttentionState,
  currentUserIdRef,
  feedCacheRef,
  hasNewerMessages,
  latestQueuedMessagesRef,
  messageScrollRef,
  messages,
  messagesLoading,
  messagesRef,
  onAfterAnchorSettleRef,
  onPositionSettled,
  onRequestedMessageConsumed,
  onRequestedMessageLocated,
  pendingMessageScrollRef,
  pendingReadingPositionScrollRef,
  pendingUnreadScrollRef,
  requestedMessageId,
}: UseChatFeedAnchorControllerInput) {
  const [viewportLayoutIntentRevision, setViewportLayoutIntentRevision] = useState(0);
  const readModeRef = useRef<() => ChatFeedViewportMode>(() => "followingLatest");
  const pendingAnchorLayoutRestoreCancelRef = useRef<(() => void) | null>(null);
  const readPendingLayoutToggleRef = useRef<() => PendingChatLayoutToggleSnapshot | null>(() => null);

  const rememberActiveFeedScroll = useCallback((
    channelId = activeChannelIdRef.current,
    options: RememberActiveFeedScrollOptions = {},
  ) => {
    const element = messageScrollRef.current;
    if (!channelId || channelId !== activeChannelIdRef.current || !element) return;
    if (readModeRef.current() === "followingLatest") {
      const snapshot = feedCacheRef.current.get(channelId);
      if (!snapshot || snapshot.hasNewerMessages) return;
      if (snapshot.scrollAnchor) {
        feedCacheRef.current.set(channelId, { ...snapshot, scrollAnchor: null, scrollTop: 0 });
      }
      if (options.persistReadingPosition) {
        forgetChatFeedAnchor(currentUserIdRef.current, channelId);
      }
      return;
    }
    const pendingToggleAnchor = readPendingLayoutToggleRef.current()?.anchor ?? null;
    const scrollAnchor = pendingToggleAnchor ?? readChatFeedScrollAnchor(element);
    const scrollTop = pendingToggleAnchor
      ? (computeChatFeedScrollTopForAnchor(element, pendingToggleAnchor) ?? element.scrollTop)
      : element.scrollTop;
    const snapshot = rememberFeedScroll(feedCacheRef.current.get(channelId), channelId, scrollTop, scrollAnchor);
    if (!snapshot) return;
    feedCacheRef.current.set(channelId, snapshot);
    if (options.persistReadingPosition && scrollAnchor) {
      rememberChatFeedReadingPosition({
        channelId,
        scrollAnchor,
        scrollTop,
        userId: currentUserIdRef.current,
      });
    }
  }, [activeChannelIdRef, currentUserIdRef, feedCacheRef, messageScrollRef]);

  const rememberSettledFeedScroll = useCallback(() => {
    rememberActiveFeedScroll(activeChannelIdRef.current, { persistReadingPosition: true });
    onAfterAnchorSettleRef.current();
  }, [activeChannelIdRef, onAfterAnchorSettleRef, rememberActiveFeedScroll]);

  const {
    handleScroll: handleLatestStickinessScroll,
    isLatestScrollPending,
    isLayoutTogglePending,
    readEffectiveViewportMode,
    readPendingLayoutToggle,
    readViewportSnapshot,
    requestScrollToLatest,
    runProgrammaticScroll,
    scrolledAwayFromLatest,
    setFollowingLatest,
    subscribeLayoutChanges,
  } = useChatLatestScrollStickiness({
    activeChannelId,
    appAttentionState,
    contentSelector: ".orf-chat-message-list",
    disabled: messagesLoading,
    hasNewerMessages,
    latestScrollKeyRef: latestQueuedMessagesRef ?? messagesRef,
    onAfterLayoutAnchorRestore: rememberSettledFeedScroll,
    onAfterScrollToLatest: rememberSettledFeedScroll,
    scrollKey: messages,
    scrollRef: messageScrollRef,
  });
  readPendingLayoutToggleRef.current = readPendingLayoutToggle;
  readModeRef.current = readEffectiveViewportMode;

  const cancelPendingAnchorLayoutRestore = useCallback(() => {
    pendingAnchorLayoutRestoreCancelRef.current?.();
    pendingAnchorLayoutRestoreCancelRef.current = null;
  }, []);

  useEffect(() => cancelPendingAnchorLayoutRestore, [cancelPendingAnchorLayoutRestore]);

  const restoreActiveFeedAnchorUntilStable = useCallback((input: {
    channelId: string;
    restore: () => boolean;
    settled?: () => boolean;
    viewport: ReturnType<typeof readViewportSnapshot>;
  }) => {
    cancelPendingAnchorLayoutRestore();
    const cancel = runChatViewportLayoutIntent({
      element: messageScrollRef.current,
      restore: () => runProgrammaticScroll("layout-correction", input.restore, "auto"),
      settled: input.settled,
      subscribeLayoutChanges,
      valid: () => {
        const currentViewport = readViewportSnapshot();
        return (
          activeChannelIdRef.current === input.channelId &&
          currentViewport.mode === "browsingHistory" &&
          currentViewport.revision === input.viewport.revision
        );
      },
      onDone: () => {
        if (pendingAnchorLayoutRestoreCancelRef.current === cancel) {
          pendingAnchorLayoutRestoreCancelRef.current = null;
        }
        rememberActiveFeedScroll(input.channelId);
      },
      onInvalidated: () => {
        if (pendingAnchorLayoutRestoreCancelRef.current === cancel) {
          pendingAnchorLayoutRestoreCancelRef.current = null;
        }
      },
    });
    pendingAnchorLayoutRestoreCancelRef.current = cancel;
  }, [
    activeChannelIdRef,
    cancelPendingAnchorLayoutRestore,
    messageScrollRef,
    readViewportSnapshot,
    rememberActiveFeedScroll,
    runProgrammaticScroll,
    subscribeLayoutChanges,
  ]);

  const readRestorableFeedPosition = useCallback((channelId: string) => (
    readingPositionFromFeedSnapshot(channelId, feedCacheRef.current.get(channelId)) ??
    readChatFeedReadingPosition(currentUserIdRef.current, channelId)
  ), [currentUserIdRef, feedCacheRef]);

  const bumpViewportLayoutIntentRevision = useCallback(() => {
    setViewportLayoutIntentRevision((value) => value + 1);
  }, []);

  const resolvePendingIntentViewportRevision = useCallback((intent: { viewportRevision?: number }) => {
    if (intent.viewportRevision !== undefined) {
      const current = readViewportSnapshot();
      return current.mode === "browsingHistory" && current.revision === intent.viewportRevision
        ? intent.viewportRevision
        : null;
    }
    setFollowingLatest(false);
    const viewport = readViewportSnapshot();
    intent.viewportRevision = viewport.revision;
    return viewport.revision;
  }, [readViewportSnapshot, setFollowingLatest]);

  // Only a completed positioning intent may resolve history to following; resize and focus never do.
  const settlePosition = useCallback((
    channelId: string,
    options: { allowFollowMergedTail?: boolean; atBottomOverride?: boolean; interrupted?: boolean; isPreview?: boolean } = {},
  ): boolean => {
    if (activeChannelIdRef.current !== channelId) return false;
    const interrupted = Boolean(options.interrupted);
    if (options.isPreview && !interrupted) return false;
    const element = messageScrollRef.current;
    const atBottom = Boolean(
      options.atBottomOverride ||
      (element && element.clientHeight > 0 && isChatFeedAtLatest(element, 1)),
    );
    const shouldFollowLatest = onPositionSettled(channelId, {
      allowFollowMergedTail: Boolean(options.allowFollowMergedTail),
      atBottom,
      interrupted,
    });
    if (interrupted) return false;
    if (shouldFollowLatest) {
      requestScrollToLatest("auto");
      return true;
    }
    rememberActiveFeedScroll(channelId, { persistReadingPosition: true });
    return false;
  }, [activeChannelIdRef, messageScrollRef, onPositionSettled, rememberActiveFeedScroll, requestScrollToLatest]);

  useLayoutEffect(() => {
    const pendingMessageScroll = pendingMessageScrollRef.current;
    if (
      !requestedMessageId ||
      !activeChannelId ||
      !pendingMessageScroll ||
      pendingMessageScroll.channelId !== activeChannelId ||
      pendingMessageScroll.messageId !== requestedMessageId ||
      messagesLoading ||
      !messages.some((message) => message.id === requestedMessageId || message.rootMessageId === requestedMessageId)
    ) return undefined;
    pendingReadingPositionScrollRef.current = null;
    const boundRevision = resolvePendingIntentViewportRevision(pendingMessageScroll);
    if (boundRevision === null) {
      if (pendingMessageScrollRef.current === pendingMessageScroll) {
        pendingMessageScrollRef.current = null;
        settlePosition(activeChannelId, { interrupted: true });
      }
      onRequestedMessageConsumed();
      window.requestAnimationFrame(() => onAfterAnchorSettleRef.current());
      return undefined;
    }
    const isRequestedPositioned = () => isChatFeedMessagePositioned(
      messageScrollRef.current,
      requestedMessageId,
      { block: "center" },
    );
    return runChatViewportLayoutIntent({
      element: messageScrollRef.current,
      restore: () => {
        const restored = runProgrammaticScroll(
          "message",
          () => scrollChatFeedToMessage(messageScrollRef.current, requestedMessageId, { behavior: "auto", block: "center" }),
          "auto",
        );
        if (restored && !pendingMessageScroll.positioned && isRequestedPositioned()) {
          pendingMessageScroll.positioned = true;
          window.requestAnimationFrame(() => onAfterAnchorSettleRef.current());
        }
        return restored;
      },
      settled: isRequestedPositioned,
      subscribeLayoutChanges,
      valid: () => {
        if (pendingMessageScrollRef.current !== pendingMessageScroll) return false;
        const current = readViewportSnapshot();
        return current.mode === "browsingHistory" && current.revision === boundRevision;
      },
      onDone: () => {
        if (pendingMessageScrollRef.current !== pendingMessageScroll) return;
        pendingMessageScrollRef.current = null;
        settlePosition(activeChannelId, {
          allowFollowMergedTail: Boolean(pendingMessageScroll.startedAtLiveTail),
        });
        onRequestedMessageLocated(requestedMessageId);
        onRequestedMessageConsumed();
        window.requestAnimationFrame(() => onAfterAnchorSettleRef.current());
      },
      onInvalidated: () => {
        if (pendingMessageScrollRef.current !== pendingMessageScroll) return;
        pendingMessageScrollRef.current = null;
        settlePosition(activeChannelId, { interrupted: true });
        onRequestedMessageConsumed();
        window.requestAnimationFrame(() => onAfterAnchorSettleRef.current());
      },
    });
  }, [
    activeChannelId,
    messageScrollRef,
    messages,
    messagesLoading,
    onAfterAnchorSettleRef,
    onRequestedMessageConsumed,
    onRequestedMessageLocated,
    pendingMessageScrollRef,
    pendingReadingPositionScrollRef,
    readViewportSnapshot,
    requestedMessageId,
    resolvePendingIntentViewportRevision,
    runProgrammaticScroll,
    settlePosition,
    subscribeLayoutChanges,
  ]);

  useLayoutEffect(() => {
    const position = pendingReadingPositionScrollRef.current;
    if (!position || position.channelId !== activeChannelId || messagesLoading) return undefined;
    const boundRevision = resolvePendingIntentViewportRevision(position);
    if (boundRevision === null) {
      if (pendingReadingPositionScrollRef.current === position) {
        pendingReadingPositionScrollRef.current = null;
        settlePosition(activeChannelId, { interrupted: true });
      }
      window.requestAnimationFrame(() => onAfterAnchorSettleRef.current());
      return undefined;
    }
    return runChatViewportLayoutIntent({
      element: messageScrollRef.current,
      restore: () => {
        const element = messageScrollRef.current;
        if (!element) return false;
        return runProgrammaticScroll("reading-position", () => {
          if (restoreChatFeedScrollAnchor(element, position)) {
            position.positioned = true;
            return true;
          }
          const anchorStillInFeed = messagesRef.current.some((message) => message.id === position.messageId);
          if (anchorStillInFeed) return false;
          setChatFeedScrollTopInstant(element, position.scrollTop);
          position.positioned = true;
          return true;
        }, "auto");
      },
      subscribeLayoutChanges,
      valid: () => {
        if (pendingReadingPositionScrollRef.current !== position) return false;
        const current = readViewportSnapshot();
        return current.mode === "browsingHistory" && current.revision === boundRevision;
      },
      onDone: () => {
        if (pendingReadingPositionScrollRef.current !== position) return;
        pendingReadingPositionScrollRef.current = null;
        settlePosition(position.channelId, {
          allowFollowMergedTail: Boolean(position.startedAtLiveTail),
          isPreview: Boolean(position.isPreview),
        });
        window.requestAnimationFrame(() => onAfterAnchorSettleRef.current());
      },
      onInvalidated: () => {
        if (pendingReadingPositionScrollRef.current !== position) return;
        pendingReadingPositionScrollRef.current = null;
        settlePosition(position.channelId, { interrupted: true });
        window.requestAnimationFrame(() => onAfterAnchorSettleRef.current());
      },
    });
  }, [
    activeChannelId,
    messageScrollRef,
    messages,
    messagesLoading,
    messagesRef,
    onAfterAnchorSettleRef,
    pendingReadingPositionScrollRef,
    readViewportSnapshot,
    resolvePendingIntentViewportRevision,
    runProgrammaticScroll,
    settlePosition,
    subscribeLayoutChanges,
    viewportLayoutIntentRevision,
  ]);

  useLayoutEffect(() => {
    const pendingUnreadScroll = pendingUnreadScrollRef.current;
    if (!pendingUnreadScroll || pendingUnreadScroll.channelId !== activeChannelId || messagesLoading) return undefined;
    pendingReadingPositionScrollRef.current = null;
    const boundRevision = resolvePendingIntentViewportRevision(pendingUnreadScroll);
    if (boundRevision === null) {
      if (pendingUnreadScrollRef.current === pendingUnreadScroll) {
        pendingUnreadScrollRef.current = null;
        settlePosition(activeChannelId, { interrupted: true });
      }
      window.requestAnimationFrame(() => onAfterAnchorSettleRef.current());
      return undefined;
    }
    const targetMessageId = pendingUnreadScroll.lockedMessageId ?? pendingUnreadScroll.messageId ?? null;
    if (targetMessageId && !messages.some((message) => message.id === targetMessageId)) {
      const fallbackUnreadElement =
        messageScrollRef.current?.querySelector<HTMLElement>("[data-chat-unread-message='true']") ??
        messageScrollRef.current?.querySelector<HTMLElement>("#orf-chat-unread-divider");
      const fallbackUnreadId = fallbackUnreadElement?.dataset.chatMessageId ?? null;
      if (fallbackUnreadId) {
        pendingUnreadScroll.lockedMessageId = fallbackUnreadId;
        pendingUnreadScroll.messageId = fallbackUnreadId;
        pendingUnreadScroll.positioned = false;
      } else {
        if (pendingUnreadScrollRef.current === pendingUnreadScroll) {
          pendingUnreadScrollRef.current = null;
        }
        settlePosition(activeChannelId, {
          allowFollowMergedTail: Boolean(pendingUnreadScroll.startedAtLiveTail),
        });
        window.requestAnimationFrame(() => onAfterAnchorSettleRef.current());
        return undefined;
      }
    }
    const resolveLockedMessageId = () => {
      if (pendingUnreadScroll.lockedMessageId) return pendingUnreadScroll.lockedMessageId;
      if (pendingUnreadScroll.messageId) return pendingUnreadScroll.messageId;
      const unreadElement = messageScrollRef.current?.querySelector<HTMLElement>("[data-chat-unread-message='true']");
      return unreadElement?.dataset.chatMessageId ?? null;
    };
    // Position and settle against the exact same target row because the divider shifts on optimistic receipts.
    const isUnreadTargetPositioned = () =>
      isChatFeedUnreadPositioned(messageScrollRef.current, 2, resolveLockedMessageId());
    return runChatViewportLayoutIntent({
      element: messageScrollRef.current,
      restore: () => {
        const lockedMessageId = resolveLockedMessageId();
        const restored = runProgrammaticScroll(
          "unread",
          () => scrollChatFeedToUnread(messageScrollRef.current, { behavior: "auto", messageId: lockedMessageId }),
          "auto",
        );
        if (pendingUnreadScroll.positioned) return restored;
        if (restored && isUnreadTargetPositioned()) {
          pendingUnreadScroll.lockedMessageId = lockedMessageId;
          pendingUnreadScroll.positioned = true;
          window.requestAnimationFrame(() => onAfterAnchorSettleRef.current());
        }
        return restored;
      },
      settled: isUnreadTargetPositioned,
      subscribeLayoutChanges,
      valid: () => {
        if (pendingUnreadScrollRef.current !== pendingUnreadScroll) return false;
        const current = readViewportSnapshot();
        return current.mode === "browsingHistory" && current.revision === boundRevision;
      },
      onDone: () => {
        if (pendingUnreadScrollRef.current !== pendingUnreadScroll) return;
        pendingUnreadScrollRef.current = null;
        settlePosition(activeChannelId, {
          allowFollowMergedTail: Boolean(pendingUnreadScroll.startedAtLiveTail),
        });
        window.requestAnimationFrame(() => onAfterAnchorSettleRef.current());
      },
      onInvalidated: () => {
        if (pendingUnreadScrollRef.current !== pendingUnreadScroll) return;
        pendingUnreadScrollRef.current = null;
        settlePosition(activeChannelId, { interrupted: true });
        window.requestAnimationFrame(() => onAfterAnchorSettleRef.current());
      },
    });
  }, [
    activeChannelId,
    messageScrollRef,
    messages,
    messagesLoading,
    onAfterAnchorSettleRef,
    pendingReadingPositionScrollRef,
    pendingUnreadScrollRef,
    readViewportSnapshot,
    resolvePendingIntentViewportRevision,
    runProgrammaticScroll,
    settlePosition,
    subscribeLayoutChanges,
    viewportLayoutIntentRevision,
  ]);

  return {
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
  };
}
