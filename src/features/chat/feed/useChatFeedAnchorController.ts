import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from "react";
import type { ChatMessage } from "../../../types/orf";
import type { AppAttentionState } from "../../interaction/appAttentionState";
import {
  type ChatFeedReadingPosition,
  readChatFeedReadingPosition,
  rememberChatFeedReadingPosition,
} from "./chatFeedReadingPosition";
import {
  type ChatFeedViewportMode,
  computeChatFeedScrollTopForAnchor,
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
  viewportRevision?: number;
};

export type PendingMessageScroll = {
  channelId: string;
  messageId: string;
  positioned: boolean;
  viewportRevision?: number;
};

export type PendingReadingPositionScroll = ChatFeedReadingPosition & {
  viewportRevision?: number;
};

type UseChatFeedAnchorControllerInput = {
  activeChannelId: string | null;
  activeChannelIdRef: MutableRefObject<string | null>;
  appAttentionState: AppAttentionState;
  currentUserIdRef: MutableRefObject<string | undefined>;
  feedCacheRef: MutableRefObject<Map<string, ChatFeedSnapshot>>;
  latestQueuedMessagesRef?: MutableRefObject<ChatMessage[]>;
  messageScrollRef: MutableRefObject<HTMLDivElement | null>;
  messages: ChatMessage[];
  messagesLoading: boolean;
  messagesRef: MutableRefObject<ChatMessage[]>;
  onAfterAnchorSettleRef: MutableRefObject<() => void>;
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
  latestQueuedMessagesRef,
  messageScrollRef,
  messages,
  messagesLoading,
  messagesRef,
  onAfterAnchorSettleRef,
  onRequestedMessageConsumed,
  onRequestedMessageLocated,
  pendingMessageScrollRef,
  pendingReadingPositionScrollRef,
  pendingUnreadScrollRef,
  requestedMessageId,
}: UseChatFeedAnchorControllerInput) {
  const [attentionRestoreRevision, setAttentionRestoreRevision] = useState(0);
  const [viewportLayoutIntentRevision, setViewportLayoutIntentRevision] = useState(0);
  const inactiveViewportModeRef = useRef<ChatFeedViewportMode | null>(null);
  const lastAttentionActivelyViewedRef = useRef(appAttentionState.activelyViewed);
  const pendingAnchorLayoutRestoreCancelRef = useRef<(() => void) | null>(null);
  const readPendingLayoutToggleRef = useRef<() => PendingChatLayoutToggleSnapshot | null>(() => null);

  const rememberActiveFeedScroll = useCallback((
    channelId = activeChannelIdRef.current,
    options: RememberActiveFeedScrollOptions = {},
  ) => {
    const element = messageScrollRef.current;
    if (!channelId || channelId !== activeChannelIdRef.current || !element) return;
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
    latestScrollKeyRef: latestQueuedMessagesRef ?? messagesRef,
    onAfterLayoutAnchorRestore: rememberSettledFeedScroll,
    onAfterScrollToLatest: rememberSettledFeedScroll,
    scrollKey: messages,
    scrollRef: messageScrollRef,
  });
  readPendingLayoutToggleRef.current = readPendingLayoutToggle;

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

  useEffect(() => {
    const wasActivelyViewed = lastAttentionActivelyViewedRef.current;
    lastAttentionActivelyViewedRef.current = appAttentionState.activelyViewed;
    if (!activeChannelId) {
      inactiveViewportModeRef.current = null;
      return;
    }
    if (wasActivelyViewed === appAttentionState.activelyViewed) return;

    if (!appAttentionState.activelyViewed) {
      inactiveViewportModeRef.current = readEffectiveViewportMode();
      rememberActiveFeedScroll(activeChannelId, { persistReadingPosition: true });
      return;
    }

    const inactiveViewportMode = inactiveViewportModeRef.current;
    inactiveViewportModeRef.current = null;
    if (requestedMessageId) return;
    if (inactiveViewportMode === "followingLatest") {
      requestScrollToLatest("auto");
      return;
    }
    if (isLayoutTogglePending()) return;
    const readingPosition = readRestorableFeedPosition(activeChannelId);
    if (!readingPosition) return;
    pendingReadingPositionScrollRef.current = { ...readingPosition };
    setFollowingLatest(false);
    setAttentionRestoreRevision((revision) => revision + 1);
  }, [
    activeChannelId,
    appAttentionState.activelyViewed,
    isLayoutTogglePending,
    pendingReadingPositionScrollRef,
    readEffectiveViewportMode,
    readRestorableFeedPosition,
    rememberActiveFeedScroll,
    requestScrollToLatest,
    requestedMessageId,
    setFollowingLatest,
  ]);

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
        if (pendingMessageScrollRef.current === pendingMessageScroll) {
          pendingMessageScrollRef.current = null;
        }
        rememberActiveFeedScroll(activeChannelId, { persistReadingPosition: true });
        onRequestedMessageLocated(requestedMessageId);
        onRequestedMessageConsumed();
        window.requestAnimationFrame(() => onAfterAnchorSettleRef.current());
      },
      onInvalidated: () => {
        if (pendingMessageScrollRef.current === pendingMessageScroll) {
          pendingMessageScrollRef.current = null;
        }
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
    rememberActiveFeedScroll,
    requestedMessageId,
    resolvePendingIntentViewportRevision,
    runProgrammaticScroll,
    subscribeLayoutChanges,
  ]);

  useLayoutEffect(() => {
    const position = pendingReadingPositionScrollRef.current;
    if (!position || messagesLoading) return undefined;
    const boundRevision = resolvePendingIntentViewportRevision(position);
    if (boundRevision === null) {
      if (pendingReadingPositionScrollRef.current === position) {
        pendingReadingPositionScrollRef.current = null;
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
          if (restoreChatFeedScrollAnchor(element, position)) return true;
          const anchorStillInFeed = messagesRef.current.some((message) => message.id === position.messageId);
          if (anchorStillInFeed) return false;
          setChatFeedScrollTopInstant(element, position.scrollTop);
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
        pendingReadingPositionScrollRef.current = null;
        rememberActiveFeedScroll(position.channelId, { persistReadingPosition: true });
        window.requestAnimationFrame(() => onAfterAnchorSettleRef.current());
      },
      onInvalidated: () => {
        pendingReadingPositionScrollRef.current = null;
        window.requestAnimationFrame(() => onAfterAnchorSettleRef.current());
      },
    });
  }, [
    attentionRestoreRevision,
    messageScrollRef,
    messages,
    messagesLoading,
    messagesRef,
    onAfterAnchorSettleRef,
    pendingReadingPositionScrollRef,
    readViewportSnapshot,
    rememberActiveFeedScroll,
    resolvePendingIntentViewportRevision,
    runProgrammaticScroll,
    subscribeLayoutChanges,
  ]);

  useLayoutEffect(() => {
    const pendingUnreadScroll = pendingUnreadScrollRef.current;
    if (!pendingUnreadScroll || messagesLoading) return undefined;
    pendingReadingPositionScrollRef.current = null;
    const boundRevision = resolvePendingIntentViewportRevision(pendingUnreadScroll);
    if (boundRevision === null) {
      if (pendingUnreadScrollRef.current === pendingUnreadScroll) {
        pendingUnreadScrollRef.current = null;
      }
      window.requestAnimationFrame(() => onAfterAnchorSettleRef.current());
      return undefined;
    }
    const resolveLockedMessageId = () => {
      if (pendingUnreadScroll.lockedMessageId) return pendingUnreadScroll.lockedMessageId;
      if (pendingUnreadScroll.messageId) return pendingUnreadScroll.messageId;
      const unreadElement = messageScrollRef.current?.querySelector<HTMLElement>("[data-chat-unread-message='true']");
      return unreadElement?.dataset.chatMessageId ?? null;
    };
    const isUnreadTargetPositioned = () => {
      const lockedMessageId = resolveLockedMessageId();
      if (pendingUnreadScroll.positioned) {
        return lockedMessageId
          ? isChatFeedMessagePositioned(messageScrollRef.current, lockedMessageId, { block: "start", offset: 48 })
          : true;
      }
      return (
        isChatFeedUnreadPositioned(messageScrollRef.current) ||
        Boolean(
          lockedMessageId &&
          isChatFeedMessagePositioned(messageScrollRef.current, lockedMessageId, {
            block: "start",
            offset: 48,
          }),
        )
      );
    };
    return runChatViewportLayoutIntent({
      element: messageScrollRef.current,
      restore: () => {
        const lockedMessageId = resolveLockedMessageId();
        // Once the initial unread target has positioned, follow ONLY the fixed message ID
        // rather than re-querying #orf-chat-unread-divider, which moves as optimistic read
        // receipts advance and would otherwise drive a programmatic scroll loop.
        if (pendingUnreadScroll.positioned) {
          if (!lockedMessageId) return true;
          return runProgrammaticScroll(
            "unread",
            () => scrollChatFeedToMessage(messageScrollRef.current, lockedMessageId, {
              behavior: "auto",
              block: "start",
              offset: 48,
            }),
            "auto",
          );
        }
        const restored = runProgrammaticScroll(
          "unread",
          () => (
            scrollChatFeedToUnread(messageScrollRef.current, { behavior: "auto" }) ||
            Boolean(
              lockedMessageId &&
              scrollChatFeedToMessage(messageScrollRef.current, lockedMessageId, {
                behavior: "auto",
                block: "start",
                offset: 48,
              }),
            )
          ),
          "auto",
        );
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
        if (pendingUnreadScrollRef.current === pendingUnreadScroll) {
          pendingUnreadScrollRef.current = null;
        }
        rememberActiveFeedScroll(activeChannelId, { persistReadingPosition: true });
        window.requestAnimationFrame(() => onAfterAnchorSettleRef.current());
      },
      onInvalidated: () => {
        if (pendingUnreadScrollRef.current === pendingUnreadScroll) {
          pendingUnreadScrollRef.current = null;
        }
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
    rememberActiveFeedScroll,
    resolvePendingIntentViewportRevision,
    runProgrammaticScroll,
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
    subscribeLayoutChanges,
  };
}
