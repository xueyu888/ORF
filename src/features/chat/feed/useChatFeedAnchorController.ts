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
import { useChatLatestScrollStickiness } from "./useChatLatestScrollStickiness";

export type RememberActiveFeedScrollOptions = {
  persistReadingPosition?: boolean;
};

export type PendingUnreadScroll = {
  channelId: string;
  messageId?: string | null;
  positioned?: boolean;
  source: "channel-open" | "jump";
};

type UseChatFeedAnchorControllerInput = {
  activeChannelId: string | null;
  activeChannelIdRef: MutableRefObject<string | null>;
  appAttentionState: AppAttentionState;
  currentUserIdRef: MutableRefObject<string | undefined>;
  feedCacheRef: MutableRefObject<Map<string, ChatFeedSnapshot>>;
  messageScrollRef: MutableRefObject<HTMLDivElement | null>;
  messages: ChatMessage[];
  messagesLoading: boolean;
  messagesRef: MutableRefObject<ChatMessage[]>;
  onAfterAnchorSettleRef: MutableRefObject<() => void>;
  onRequestedMessageConsumed: () => void;
  onRequestedMessageLocated: (messageId: string) => void;
  pendingReadingPositionScrollRef: MutableRefObject<ChatFeedReadingPosition | null>;
  pendingUnreadScrollRef: MutableRefObject<PendingUnreadScroll | null>;
  requestedMessageId: string | null;
};

export function useChatFeedAnchorController({
  activeChannelId,
  activeChannelIdRef,
  appAttentionState,
  currentUserIdRef,
  feedCacheRef,
  messageScrollRef,
  messages,
  messagesLoading,
  messagesRef,
  onAfterAnchorSettleRef,
  onRequestedMessageConsumed,
  onRequestedMessageLocated,
  pendingReadingPositionScrollRef,
  pendingUnreadScrollRef,
  requestedMessageId,
}: UseChatFeedAnchorControllerInput) {
  const [attentionRestoreRevision, setAttentionRestoreRevision] = useState(0);
  const [viewportLayoutIntentRevision, setViewportLayoutIntentRevision] = useState(0);
  const inactiveViewportModeRef = useRef<ChatFeedViewportMode | null>(null);
  const lastAttentionActivelyViewedRef = useRef(appAttentionState.activelyViewed);
  const pendingAnchorLayoutRestoreCancelRef = useRef<(() => void) | null>(null);

  const rememberActiveFeedScroll = useCallback((
    channelId = activeChannelIdRef.current,
    options: RememberActiveFeedScrollOptions = {},
  ) => {
    const element = messageScrollRef.current;
    if (!channelId || channelId !== activeChannelIdRef.current || !element) return;
    const scrollAnchor = readChatFeedScrollAnchor(element);
    const snapshot = rememberFeedScroll(feedCacheRef.current.get(channelId), channelId, element.scrollTop, scrollAnchor);
    if (!snapshot) return;
    feedCacheRef.current.set(channelId, snapshot);
    if (options.persistReadingPosition && scrollAnchor) {
      rememberChatFeedReadingPosition({
        channelId,
        scrollAnchor,
        scrollTop: element.scrollTop,
        userId: currentUserIdRef.current,
      });
    }
  }, [activeChannelIdRef, currentUserIdRef, feedCacheRef, messageScrollRef]);

  const rememberLatestFeedScroll = useCallback(() => {
    rememberActiveFeedScroll(activeChannelIdRef.current, { persistReadingPosition: true });
  }, [activeChannelIdRef, rememberActiveFeedScroll]);

  const {
    handleScroll: handleLatestStickinessScroll,
    isLatestScrollPending,
    readViewportSnapshot,
    requestScrollToLatest: requestLatestStickinessScroll,
    runProgrammaticScroll,
    setFollowingLatest,
    subscribeLayoutChanges,
  } = useChatLatestScrollStickiness({
    appAttentionState,
    contentSelector: ".orf-chat-message-list",
    disabled: messagesLoading,
    onAfterScrollToLatest: rememberLatestFeedScroll,
    scrollKey: messages,
    scrollRef: messageScrollRef,
  });

  const requestScrollToLatest = useCallback((behavior: ScrollBehavior = "smooth") => {
    requestLatestStickinessScroll(behavior);
  }, [requestLatestStickinessScroll]);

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

  useEffect(() => {
    const wasActivelyViewed = lastAttentionActivelyViewedRef.current;
    lastAttentionActivelyViewedRef.current = appAttentionState.activelyViewed;
    if (!activeChannelId) {
      inactiveViewportModeRef.current = null;
      return;
    }
    if (wasActivelyViewed === appAttentionState.activelyViewed) return;

    if (!appAttentionState.activelyViewed) {
      inactiveViewportModeRef.current = readViewportSnapshot().mode;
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
    const readingPosition = readRestorableFeedPosition(activeChannelId);
    if (!readingPosition) return;
    pendingReadingPositionScrollRef.current = readingPosition;
    setFollowingLatest(false);
    setAttentionRestoreRevision((revision) => revision + 1);
  }, [
    activeChannelId,
    appAttentionState.activelyViewed,
    pendingReadingPositionScrollRef,
    readRestorableFeedPosition,
    readViewportSnapshot,
    rememberActiveFeedScroll,
    requestScrollToLatest,
    requestedMessageId,
    setFollowingLatest,
  ]);

  useLayoutEffect(() => {
    if (
      !requestedMessageId ||
      messagesLoading ||
      !messages.some((message) => message.id === requestedMessageId || message.rootMessageId === requestedMessageId)
    ) return undefined;
    pendingReadingPositionScrollRef.current = null;
    setFollowingLatest(false);
    const viewport = readViewportSnapshot();
    return runChatViewportLayoutIntent({
      element: messageScrollRef.current,
      restore: () => runProgrammaticScroll(
        "message",
        () => scrollChatFeedToMessage(messageScrollRef.current, requestedMessageId, { behavior: "auto", block: "center" }),
        "auto",
      ),
      settled: () => isChatFeedMessagePositioned(
        messageScrollRef.current,
        requestedMessageId,
        { block: "center" },
      ),
      subscribeLayoutChanges,
      valid: () => {
        const current = readViewportSnapshot();
        return current.mode === "browsingHistory" && current.revision === viewport.revision;
      },
      onDone: () => {
        rememberActiveFeedScroll(activeChannelId, { persistReadingPosition: true });
        onRequestedMessageLocated(requestedMessageId);
        onRequestedMessageConsumed();
      },
      onInvalidated: onRequestedMessageConsumed,
    });
  }, [
    activeChannelId,
    messageScrollRef,
    messages,
    messagesLoading,
    onRequestedMessageConsumed,
    onRequestedMessageLocated,
    pendingReadingPositionScrollRef,
    readViewportSnapshot,
    rememberActiveFeedScroll,
    requestedMessageId,
    runProgrammaticScroll,
    setFollowingLatest,
    subscribeLayoutChanges,
  ]);

  useLayoutEffect(() => {
    const position = pendingReadingPositionScrollRef.current;
    if (!position || messagesLoading) return undefined;
    setFollowingLatest(false);
    const viewport = readViewportSnapshot();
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
        const current = readViewportSnapshot();
        return current.mode === "browsingHistory" && current.revision === viewport.revision;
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
    runProgrammaticScroll,
    setFollowingLatest,
    subscribeLayoutChanges,
  ]);

  useLayoutEffect(() => {
    const pendingUnreadScroll = pendingUnreadScrollRef.current;
    if (!pendingUnreadScroll || messagesLoading) return undefined;
    pendingReadingPositionScrollRef.current = null;
    setFollowingLatest(false);
    const viewport = readViewportSnapshot();
    const isUnreadTargetPositioned = () => (
      isChatFeedUnreadPositioned(messageScrollRef.current) ||
      Boolean(
        pendingUnreadScroll.messageId &&
        isChatFeedMessagePositioned(messageScrollRef.current, pendingUnreadScroll.messageId, {
          block: "start",
          offset: 48,
        }),
      )
    );
    return runChatViewportLayoutIntent({
      element: messageScrollRef.current,
      restore: () => {
        const restored = runProgrammaticScroll(
          "unread",
          () => (
            scrollChatFeedToUnread(messageScrollRef.current, { behavior: "auto" }) ||
            Boolean(
              pendingUnreadScroll.messageId &&
              scrollChatFeedToMessage(messageScrollRef.current, pendingUnreadScroll.messageId, {
                behavior: "auto",
                block: "start",
                offset: 48,
              })
            )
          ),
          "auto",
        );
        if (restored && !pendingUnreadScroll.positioned && isUnreadTargetPositioned()) {
          pendingUnreadScroll.positioned = true;
          window.requestAnimationFrame(() => onAfterAnchorSettleRef.current());
        }
        return restored;
      },
      settled: isUnreadTargetPositioned,
      subscribeLayoutChanges,
      valid: () => {
        const current = readViewportSnapshot();
        return current.mode === "browsingHistory" && current.revision === viewport.revision;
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
    runProgrammaticScroll,
    setFollowingLatest,
    subscribeLayoutChanges,
    viewportLayoutIntentRevision,
  ]);

  return {
    bumpViewportLayoutIntentRevision,
    handleLatestStickinessScroll,
    isLatestScrollPending,
    readRestorableFeedPosition,
    readViewportSnapshot,
    rememberActiveFeedScroll,
    requestScrollToLatest,
    restoreActiveFeedAnchorUntilStable,
    runProgrammaticScroll,
    setFollowingLatest,
    subscribeLayoutChanges,
  };
}
