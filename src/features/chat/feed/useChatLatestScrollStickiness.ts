import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AppAttentionState } from "../../interaction/appAttentionState";
import {
  chatFeedViewportModeAfterScroll,
  type ChatFeedScrollAnchor,
  type ChatFeedViewportMode,
  computeChatFeedScrollTopForAnchor,
  isChatFeedAtLatest,
  isChatFeedNearLatest,
  readChatFeedScrollAnchor,
  resolveChatFeedAnchorForLayoutToggle,
  resolveChatFeedProtectedMessageIdForAnchor,
  resolveChatFeedScrolledAwayFromLatest,
  resolveChatFeedViewportModeAfterLayoutToggle,
  restoreChatFeedScrollAnchor,
  scrollChatFeedToLatest,
} from "./chatFeedScroll";
import {
  chatLayoutBlockAttribute,
  type ChatScrollCommandKind,
  type ChatScrollEventSource,
  chatScrollProgrammaticAutoSettleFrames,
  chatScrollProgrammaticSmoothSettleMs,
  chatScrollUserIntentTrustMs,
  chatScrollUserScrollKeys,
  classifyChatScrollEvent,
  hasRecentChatScrollUserIntent,
  hasUserDisplacedPendingScroll,
  isChatLayoutCollapseToggle,
  isChatLayoutToggleElement,
  resolveClampedPendingScrollBaseline,
  shouldIgnoreChatScrollKeyForTarget,
} from "./chatScrollController";
import { observeChatViewportLayout } from "./chatViewportLayout";

type PendingLatestScroll = {
  behavior: ScrollBehavior;
  token: number;
};

type PendingLayoutToggle = {
  anchor: ChatFeedScrollAnchor;
  intentSeqAtStart: number;
  modeBeforeToggle: ChatFeedViewportMode;
  protectedMessageId: string;
  restoredOnce: boolean;
  viewportRevision: number;
};

export type PendingChatLayoutToggleSnapshot = {
  anchor: ChatFeedScrollAnchor;
  protectedMessageId: string;
};

type PendingProgrammaticScroll = {
  expectedScrollTop?: number;
  firstUserInputScrollTop?: number;
  intentSeqAtStart: number;
  kind: ChatScrollCommandKind;
  token: number;
};

type ProgrammaticScrollOptions = {
  intentSeqAtStart?: number;
};

export type ChatFeedViewportSnapshot = {
  mode: ChatFeedViewportMode;
  revision: number;
};

export type ChatFeedScrollHandleResult = {
  nearLatest: boolean;
  source: ChatScrollEventSource;
};

type UseChatLatestScrollStickinessInput<T extends HTMLElement> = {
  activeChannelId?: string | null;
  appAttentionState?: AppAttentionState;
  contentSelector: string;
  disabled?: boolean;
  hasNewerMessages?: boolean;
  latestScrollKeyRef?: RefObject<unknown>;
  onAfterLayoutAnchorRestore?: () => void;
  onAfterScrollToLatest?: () => void;
  scrollKey: unknown;
  scrollRef: RefObject<T | null>;
};

export function useChatLatestScrollStickiness<T extends HTMLElement>({
  activeChannelId,
  appAttentionState,
  contentSelector,
  disabled,
  hasNewerMessages = false,
  latestScrollKeyRef,
  onAfterLayoutAnchorRestore,
  onAfterScrollToLatest,
  scrollKey,
  scrollRef,
}: UseChatLatestScrollStickinessInput<T>) {
  const [scrolledAwayFromLatest, setScrolledAwayFromLatest] = useState(false);
  const [scrollElement, setScrollElement] = useState<T | null>(() => scrollRef.current);
  const appAttentionStateRef = useRef(appAttentionState);
  const committedScrollKeyRef = useRef<unknown>(scrollKey);
  const disabledRef = useRef(Boolean(disabled));
  const latestScrollFrameRef = useRef<number | null>(null);
  const latestScrollSettleTimerRef = useRef<number | null>(null);
  const latestScrollTokenRef = useRef(0);
  const layoutAnchorRef = useRef<ChatFeedScrollAnchor | null>(null);
  const layoutListenersRef = useRef(new Set<() => void>());
  const layoutToggleRestoreFrameRef = useRef<number | null>(null);
  const onAfterLayoutAnchorRestoreRef = useRef(onAfterLayoutAnchorRestore);
  const pendingLatestScrollRef = useRef<PendingLatestScroll | null>(null);
  const pendingLayoutToggleRef = useRef<PendingLayoutToggle | null>(null);
  const pendingProgrammaticScrollRef = useRef<PendingProgrammaticScroll | null>(null);
  const previousScrollTopRef = useRef(0);
  const programmaticClearFrameRef = useRef<number | null>(null);
  const programmaticClearTimerRef = useRef<number | null>(null);
  const programmaticScrollTokenRef = useRef(0);
  const restorePendingLayoutToggleRef = useRef<(element: HTMLElement) => boolean>(() => false);
  const userScrollIntentSeqRef = useRef(0);
  const userScrollIntentUntilRef = useRef(0);
  const viewportModeRef = useRef<ChatFeedViewportMode>("followingLatest");
  const viewportRevisionRef = useRef(0);
  appAttentionStateRef.current = appAttentionState;
  disabledRef.current = Boolean(disabled);
  onAfterLayoutAnchorRestoreRef.current = onAfterLayoutAnchorRestore;

  // Follow the actual mounted DOM element across conditional mounts (e.g., mobile list <-> channel
  // or cold bootstrap load) even though scrollRef itself is a stable ref object.
  useLayoutEffect(() => {
    const current = scrollRef.current;
    if (current !== scrollElement) {
      setScrollElement(current);
    }
  });

  const cancelLatestScrollTimers = useCallback(() => {
    if (latestScrollFrameRef.current !== null) {
      window.cancelAnimationFrame(latestScrollFrameRef.current);
      latestScrollFrameRef.current = null;
    }
    if (latestScrollSettleTimerRef.current !== null) {
      window.clearTimeout(latestScrollSettleTimerRef.current);
      latestScrollSettleTimerRef.current = null;
    }
  }, []);

  const cancelLayoutToggleRestoreFrame = useCallback(() => {
    if (layoutToggleRestoreFrameRef.current !== null) {
      window.cancelAnimationFrame(layoutToggleRestoreFrameRef.current);
      layoutToggleRestoreFrameRef.current = null;
    }
  }, []);

  const clearPendingLayoutToggle = useCallback(() => {
    pendingLayoutToggleRef.current = null;
    cancelLayoutToggleRestoreFrame();
  }, [cancelLayoutToggleRestoreFrame]);

  useLayoutEffect(() => {
    layoutAnchorRef.current = null;
    previousScrollTopRef.current = 0;
    userScrollIntentUntilRef.current = 0;
    pendingProgrammaticScrollRef.current = null;
    pendingLatestScrollRef.current = null;
    clearPendingLayoutToggle();
    cancelLatestScrollTimers();
    setScrolledAwayFromLatest(false);
  }, [activeChannelId, cancelLatestScrollTimers, clearPendingLayoutToggle]);

  const updateLatestDistance = useCallback((element: HTMLElement) => {
    if (!activeChannelId) return;
    const mode = viewportModeRef.current;
    const latestScrollPending = Boolean(pendingLatestScrollRef.current);
    const distanceFromBottom = element.scrollHeight - element.scrollTop - element.clientHeight;
    setScrolledAwayFromLatest((previouslyAway) => resolveChatFeedScrolledAwayFromLatest({
      distanceFromBottom, latestScrollPending, mode, previouslyAway,
    }));
  }, [activeChannelId]);

  const setViewportMode = useCallback((mode: ChatFeedViewportMode) => {
    viewportModeRef.current = mode;
    if (mode === "followingLatest") setScrolledAwayFromLatest(false);
    viewportRevisionRef.current += 1;
  }, []);

  const clearProgrammaticClearTimer = useCallback(() => {
    if (programmaticClearTimerRef.current !== null) window.clearTimeout(programmaticClearTimerRef.current);
    programmaticClearTimerRef.current = null;
  }, []);

  const clearProgrammaticClearFrame = useCallback(() => {
    if (programmaticClearFrameRef.current !== null) window.cancelAnimationFrame(programmaticClearFrameRef.current);
    programmaticClearFrameRef.current = null;
  }, []);

  const settlePendingLayoutToggle = useCallback((settledProgrammatic: PendingProgrammaticScroll) => {
    const pendingToggle = pendingLayoutToggleRef.current;
    if (!pendingToggle || !pendingToggle.restoredOnce) return;
    if (
      viewportModeRef.current !== "browsingHistory" ||
      viewportRevisionRef.current !== pendingToggle.viewportRevision
    ) {
      clearPendingLayoutToggle();
      return;
    }
    const element = scrollRef.current;
    if (!element) {
      clearPendingLayoutToggle();
      return;
    }
    if (
      userScrollIntentSeqRef.current > pendingToggle.intentSeqAtStart &&
      hasRecentChatScrollUserIntent(Date.now(), userScrollIntentUntilRef.current) &&
      hasUserDisplacedPendingScroll({
        clientHeight: element.clientHeight,
        expectedScrollTop: settledProgrammatic.expectedScrollTop,
        firstUserInputScrollTop: settledProgrammatic.firstUserInputScrollTop,
        previousScrollTop: previousScrollTopRef.current,
        scrollHeight: element.scrollHeight,
        scrollTop: element.scrollTop,
      })
    ) {
      clearPendingLayoutToggle();
      return;
    }
    if (
      latestScrollKeyRef &&
      !Object.is(committedScrollKeyRef.current, latestScrollKeyRef.current)
    ) {
      return;
    }
    const expectedScrollTop = computeChatFeedScrollTopForAnchor(element, pendingToggle.anchor);
    if (expectedScrollTop === null) {
      clearPendingLayoutToggle();
      layoutAnchorRef.current = readChatFeedScrollAnchor(element);
      return;
    }
    if (Math.abs(element.scrollTop - expectedScrollTop) > 2) {
      if (restorePendingLayoutToggleRef.current(element)) {
        const postRestoreExpected = computeChatFeedScrollTopForAnchor(element, pendingToggle.anchor);
        if (postRestoreExpected !== null && Math.abs(element.scrollTop - postRestoreExpected) <= 2) {
          return;
        }
      }
      clearPendingLayoutToggle();
      layoutAnchorRef.current = readChatFeedScrollAnchor(element);
      return;
    }
    clearPendingLayoutToggle();
    layoutAnchorRef.current = readChatFeedScrollAnchor(element);
    const nextMode = resolveChatFeedViewportModeAfterLayoutToggle({
      clientHeight: element.clientHeight,
      modeBeforeToggle: pendingToggle.modeBeforeToggle,
      scrollHeight: element.scrollHeight,
    });
    if (nextMode !== viewportModeRef.current) {
      setViewportMode(nextMode);
    }
    onAfterLayoutAnchorRestoreRef.current?.();
  }, [clearPendingLayoutToggle, latestScrollKeyRef, scrollRef, setViewportMode]);

  const clearPendingProgrammaticScroll = useCallback((token: number) => {
    const pending = pendingProgrammaticScrollRef.current;
    if (pending?.token !== token) return;
    pendingProgrammaticScrollRef.current = null;
    if (pending.kind === "layout-correction") {
      settlePendingLayoutToggle(pending);
    }
  }, [settlePendingLayoutToggle]);

  const scheduleProgrammaticScrollClear = useCallback((token: number, behavior: ScrollBehavior) => {
    clearProgrammaticClearFrame();
    clearProgrammaticClearTimer();
    if (behavior === "smooth") {
      programmaticClearTimerRef.current = window.setTimeout(
        () => clearPendingProgrammaticScroll(token),
        chatScrollProgrammaticSmoothSettleMs,
      );
      return;
    }

    let remainingFrames = chatScrollProgrammaticAutoSettleFrames;
    const clearAfterFrame = () => {
      remainingFrames -= 1;
      if (remainingFrames <= 0) {
        programmaticClearFrameRef.current = null;
        clearPendingProgrammaticScroll(token);
        return;
      }
      programmaticClearFrameRef.current = window.requestAnimationFrame(clearAfterFrame);
    };
    programmaticClearFrameRef.current = window.requestAnimationFrame(clearAfterFrame);
  }, [clearPendingProgrammaticScroll, clearProgrammaticClearFrame, clearProgrammaticClearTimer]);

  const markProgrammaticScroll = useCallback((
    kind: ChatScrollCommandKind,
    behavior: ScrollBehavior = "auto",
    options: ProgrammaticScrollOptions = {},
  ) => {
    const token = programmaticScrollTokenRef.current + 1;
    programmaticScrollTokenRef.current = token;
    pendingProgrammaticScrollRef.current = {
      intentSeqAtStart: options.intentSeqAtStart ?? userScrollIntentSeqRef.current,
      kind,
      token,
    };
    scheduleProgrammaticScrollClear(token, behavior);
    return token;
  }, [scheduleProgrammaticScrollClear]);

  const runProgrammaticScroll = useCallback(<Result,>(
    kind: ChatScrollCommandKind,
    run: () => Result,
    behavior: ScrollBehavior = "auto",
    options: ProgrammaticScrollOptions = {},
  ) => {
    if (kind !== "layout-correction") {
      clearPendingLayoutToggle();
    }
    const token = markProgrammaticScroll(kind, behavior, options);
    const result = run();
    if (scrollRef.current && pendingProgrammaticScrollRef.current?.token === token) {
      if (behavior === "auto") {
        const settledScrollTop = scrollRef.current.scrollTop;
        pendingProgrammaticScrollRef.current.expectedScrollTop = settledScrollTop;
        previousScrollTopRef.current = settledScrollTop;
      }
      if (kind !== "layout-correction") {
        layoutAnchorRef.current = result ? readChatFeedScrollAnchor(scrollRef.current) : null;
      }
    }
    return result;
  }, [clearPendingLayoutToggle, markProgrammaticScroll, scrollRef]);

  const restorePendingLayoutToggle = useCallback((element: HTMLElement) => {
    cancelLayoutToggleRestoreFrame();
    const pendingToggle = pendingLayoutToggleRef.current;
    if (!pendingToggle) return false;
    if (
      viewportModeRef.current !== "browsingHistory" ||
      viewportRevisionRef.current !== pendingToggle.viewportRevision
    ) {
      clearPendingLayoutToggle();
      return false;
    }
    const pendingProgrammatic = pendingProgrammaticScrollRef.current;
    if (
      pendingToggle.restoredOnce &&
      pendingProgrammatic &&
      userScrollIntentSeqRef.current > pendingToggle.intentSeqAtStart &&
      hasRecentChatScrollUserIntent(Date.now(), userScrollIntentUntilRef.current) &&
      hasUserDisplacedPendingScroll({
        clientHeight: element.clientHeight,
        expectedScrollTop: pendingProgrammatic.expectedScrollTop,
        firstUserInputScrollTop: pendingProgrammatic.firstUserInputScrollTop,
        previousScrollTop: previousScrollTopRef.current,
        scrollHeight: element.scrollHeight,
        scrollTop: element.scrollTop,
      })
    ) {
      clearPendingLayoutToggle();
      return false;
    }
    const restored = runProgrammaticScroll(
      "layout-correction",
      () => restoreChatFeedScrollAnchor(element, pendingToggle.anchor),
      "auto",
      { intentSeqAtStart: pendingToggle.intentSeqAtStart },
    );
    previousScrollTopRef.current = element.scrollTop;
    if (!restored) {
      clearPendingLayoutToggle();
      layoutAnchorRef.current = readChatFeedScrollAnchor(element);
      return false;
    }
    pendingToggle.restoredOnce = true;
    return true;
  }, [cancelLayoutToggleRestoreFrame, clearPendingLayoutToggle, runProgrammaticScroll]);
  restorePendingLayoutToggleRef.current = restorePendingLayoutToggle;

  const markUserScrollIntent = useCallback(() => {
    if (appAttentionStateRef.current && !appAttentionStateRef.current.activelyViewed) return;
    userScrollIntentSeqRef.current += 1;
    userScrollIntentUntilRef.current = Date.now() + chatScrollUserIntentTrustMs;
    const currentScrollTop = scrollRef.current?.scrollTop;
    if (
      currentScrollTop !== undefined &&
      pendingProgrammaticScrollRef.current &&
      pendingProgrammaticScrollRef.current.firstUserInputScrollTop === undefined
    ) {
      pendingProgrammaticScrollRef.current.firstUserInputScrollTop = currentScrollTop;
    }
  }, [scrollRef]);

  const classifyCurrentScrollEvent = useCallback((): ChatScrollEventSource => classifyChatScrollEvent({
    activelyViewed: appAttentionStateRef.current?.activelyViewed ?? true,
    now: Date.now(),
    programmatic: Boolean(pendingLatestScrollRef.current || pendingProgrammaticScrollRef.current),
    userIntentUntil: userScrollIntentUntilRef.current,
  }), []);

  const scrollToLatest = useCallback((behavior: ScrollBehavior) => {
    return runProgrammaticScroll("latest", () => {
      if (scrollChatFeedToLatest(scrollRef.current, behavior)) {
        previousScrollTopRef.current = scrollRef.current?.scrollTop ?? previousScrollTopRef.current;
        layoutAnchorRef.current = readChatFeedScrollAnchor(scrollRef.current);
        onAfterScrollToLatest?.();
        return true;
      }
      return false;
    }, behavior);
  }, [onAfterScrollToLatest, runProgrammaticScroll, scrollRef]);

  const settlePendingLatestScroll = useCallback((token: number) => {
    if (pendingLatestScrollRef.current?.token !== token) return;
    pendingLatestScrollRef.current = null;
    if (pendingProgrammaticScrollRef.current?.kind === "latest") {
      programmaticScrollTokenRef.current += 1;
      pendingProgrammaticScrollRef.current = null;
      clearProgrammaticClearFrame();
      clearProgrammaticClearTimer();
    }
    onAfterScrollToLatest?.();
  }, [clearProgrammaticClearFrame, clearProgrammaticClearTimer, onAfterScrollToLatest]);

  const armSmoothLatestIdleFallback = useCallback((token: number) => {
    if (latestScrollSettleTimerRef.current !== null) {
      window.clearTimeout(latestScrollSettleTimerRef.current);
    }
    latestScrollSettleTimerRef.current = window.setTimeout(() => {
      latestScrollSettleTimerRef.current = null;
      settlePendingLatestScroll(token);
    }, chatScrollProgrammaticSmoothSettleMs);
  }, [settlePendingLatestScroll]);

  const schedulePendingLatestScrollExecution = useCallback((token: number, behavior: ScrollBehavior) => {
    cancelLatestScrollTimers();
    let remainingAttempts = behavior === "auto" ? 3 : 1;
    const runAttempt = () => {
      latestScrollFrameRef.current = null;
      if (disabledRef.current || pendingLatestScrollRef.current?.token !== token) return;
      scrollToLatest(behavior);
      remainingAttempts -= 1;
      if (remainingAttempts > 0) {
        latestScrollFrameRef.current = window.requestAnimationFrame(runAttempt);
        return;
      }
      if (behavior === "smooth" && !isChatFeedAtLatest(scrollRef.current)) {
        armSmoothLatestIdleFallback(token);
      } else {
        settlePendingLatestScroll(token);
      }
    };
    latestScrollFrameRef.current = window.requestAnimationFrame(runAttempt);
  }, [armSmoothLatestIdleFallback, cancelLatestScrollTimers, scrollRef, scrollToLatest, settlePendingLatestScroll]);

  const requestScrollToLatest = useCallback((behavior: ScrollBehavior = "smooth") => {
    clearPendingLayoutToggle();
    const token = latestScrollTokenRef.current + 1;
    latestScrollTokenRef.current = token;
    setViewportMode("followingLatest");
    pendingLatestScrollRef.current = { behavior, token };
    if (!disabledRef.current && scrollRef.current) {
      schedulePendingLatestScrollExecution(token, behavior);
    }
  }, [clearPendingLayoutToggle, schedulePendingLatestScrollExecution, scrollRef, setViewportMode]);

  const setFollowingLatest = useCallback((following: boolean) => {
    clearPendingLayoutToggle();
    setViewportMode(following ? "followingLatest" : "browsingHistory");
    if (!following) {
      latestScrollTokenRef.current += 1;
      pendingLatestScrollRef.current = null;
      cancelLatestScrollTimers();
    }
  }, [cancelLatestScrollTimers, clearPendingLayoutToggle, setViewportMode]);

  const isFollowingLatest = useCallback(() => viewportModeRef.current === "followingLatest", []);

  const readViewportSnapshot = useCallback((): ChatFeedViewportSnapshot => ({
    mode: viewportModeRef.current,
    revision: viewportRevisionRef.current,
  }), []);

  const readEffectiveViewportMode = useCallback((): ChatFeedViewportMode => {
    const pendingToggle = pendingLayoutToggleRef.current;
    const element = scrollRef.current;
    if (pendingToggle && element) {
      return resolveChatFeedViewportModeAfterLayoutToggle({
        clientHeight: element.clientHeight,
        modeBeforeToggle: pendingToggle.modeBeforeToggle,
        scrollHeight: element.scrollHeight,
      });
    }
    return viewportModeRef.current;
  }, [scrollRef]);

  const isLatestScrollPending = useCallback(() => Boolean(pendingLatestScrollRef.current), []);

  const isLayoutTogglePending = useCallback(() => Boolean(pendingLayoutToggleRef.current), []);

  const readPendingLayoutToggle = useCallback((): PendingChatLayoutToggleSnapshot | null => {
    const pending = pendingLayoutToggleRef.current;
    if (!pending) return null;
    return {
      anchor: pending.anchor,
      protectedMessageId: pending.protectedMessageId,
    };
  }, []);

  const subscribeLayoutChanges = useCallback((listener: () => void) => {
    layoutListenersRef.current.add(listener);
    return () => layoutListenersRef.current.delete(listener);
  }, []);

  const handleScroll = useCallback((): ChatFeedScrollHandleResult => {
    const element = scrollRef.current;
    const nearLatest = isChatFeedNearLatest(element);
    if (!element) return { nearLatest, source: "ambient" };

    const previousScrollTop = previousScrollTopRef.current;
    const scrollTop = element.scrollTop;
    const atLatest = isChatFeedAtLatest(element);
    const movingAwayFromLatest = scrollTop < previousScrollTop;
    const hasTrustedUserIntent =
      (appAttentionStateRef.current?.activelyViewed ?? true) &&
      hasRecentChatScrollUserIntent(Date.now(), userScrollIntentUntilRef.current);
    const pendingProgrammatic = pendingProgrammaticScrollRef.current;
    const clampedInputBaseline = resolveClampedPendingScrollBaseline(
      pendingProgrammatic?.firstUserInputScrollTop,
      element.scrollHeight,
      element.clientHeight,
    );
    const clampedExpectedScrollTop = resolveClampedPendingScrollBaseline(
      pendingProgrammatic?.expectedScrollTop,
      element.scrollHeight,
      element.clientHeight,
    );
    const hasTrustedDisplacementForLatest =
      pendingProgrammatic?.kind === "layout-correction" && clampedExpectedScrollTop === undefined
        ? clampedInputBaseline !== undefined && scrollTop < clampedInputBaseline
        : pendingProgrammatic?.kind === "layout-correction" && clampedExpectedScrollTop !== undefined
          ? scrollTop < clampedExpectedScrollTop - 2
          : movingAwayFromLatest;
    const userInterruptedLatestScroll = Boolean(
      hasTrustedUserIntent &&
      hasTrustedDisplacementForLatest &&
      !atLatest &&
      (
        pendingLatestScrollRef.current ||
        pendingProgrammatic?.kind === "latest" ||
        pendingProgrammatic?.kind === "layout-correction"
      ),
    );
    const userInterruptedPositioningScroll = Boolean(
      hasTrustedUserIntent &&
      pendingProgrammatic &&
      (
        pendingProgrammatic.kind === "message" ||
        pendingProgrammatic.kind === "unread" ||
        pendingProgrammatic.kind === "reading-position" ||
        pendingProgrammatic.kind === "layout-correction"
      ) &&
      userScrollIntentSeqRef.current > pendingProgrammatic.intentSeqAtStart &&
      hasUserDisplacedPendingScroll({
        clientHeight: element.clientHeight,
        expectedScrollTop: pendingProgrammatic.expectedScrollTop,
        firstUserInputScrollTop: pendingProgrammatic.firstUserInputScrollTop,
        previousScrollTop,
        scrollHeight: element.scrollHeight,
        scrollTop,
      }),
    );
    if (
      !userInterruptedLatestScroll &&
      !userInterruptedPositioningScroll &&
      pendingProgrammatic?.firstUserInputScrollTop !== undefined &&
      clampedInputBaseline !== undefined &&
      clampedInputBaseline < pendingProgrammatic.firstUserInputScrollTop
    ) {
      pendingProgrammatic.firstUserInputScrollTop = clampedInputBaseline;
    }
    if (userInterruptedLatestScroll || userInterruptedPositioningScroll) {
      if (userInterruptedLatestScroll) {
        latestScrollTokenRef.current += 1;
        pendingLatestScrollRef.current = null;
        cancelLatestScrollTimers();
      }
      clearPendingLayoutToggle();
      programmaticScrollTokenRef.current += 1;
      pendingProgrammaticScrollRef.current = null;
      clearProgrammaticClearFrame();
      clearProgrammaticClearTimer();
    }

    const source = classifyCurrentScrollEvent();
    if (source === "ambient") {
      updateLatestDistance(element);
      return { nearLatest, source };
    }

    const nextMode = chatFeedViewportModeAfterScroll({
      atLatest: atLatest && !hasNewerMessages,
      currentMode: viewportModeRef.current,
      previousScrollTop,
      programmatic: source !== "user",
      scrollTop,
    });
    if (source === "user" && scrollTop !== previousScrollTop) {
      clearPendingLayoutToggle();
      setViewportMode(nextMode);
    }
    previousScrollTopRef.current = scrollTop;
    if (!pendingLayoutToggleRef.current || source === "user") {
      layoutAnchorRef.current = readChatFeedScrollAnchor(element);
    }
    if (pendingLatestScrollRef.current?.behavior === "smooth") {
      const pendingToken = pendingLatestScrollRef.current.token;
      if (atLatest) {
        cancelLatestScrollTimers();
        settlePendingLatestScroll(pendingToken);
      } else if (scrollTop > previousScrollTop) {
        // Defer idle fallback monotonically while smooth animation is actively progressing toward bottom.
        armSmoothLatestIdleFallback(pendingToken);
        if (pendingProgrammaticScrollRef.current?.kind === "latest") {
          scheduleProgrammaticScrollClear(pendingProgrammaticScrollRef.current.token, "smooth");
        }
      }
    }
    updateLatestDistance(element);
    return { nearLatest, source };
  }, [
    armSmoothLatestIdleFallback,
    cancelLatestScrollTimers,
    classifyCurrentScrollEvent,
    clearPendingLayoutToggle,
    clearProgrammaticClearFrame,
    clearProgrammaticClearTimer,
    hasNewerMessages,
    scheduleProgrammaticScrollClear,
    scrollRef,
    setViewportMode,
    settlePendingLatestScroll,
    updateLatestDistance,
  ]);

  useEffect(() => {
    const element = scrollElement;
    if (!element) return undefined;
    previousScrollTopRef.current = element.scrollTop;
    layoutAnchorRef.current = readChatFeedScrollAnchor(element);

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !chatScrollUserScrollKeys.has(event.key)) return;
      if (shouldIgnoreChatScrollKeyForTarget(event.key, event.target)) return;
      markUserScrollIntent();
    };
    const handlePointerDown = (event: PointerEvent) => {
      if (isChatLayoutToggleElement(event.target)) return;
      markUserScrollIntent();
    };
    const handleTouchStart = (event: TouchEvent) => {
      if (isChatLayoutToggleElement(event.target)) return;
      markUserScrollIntent();
    };
    const handlePointerMove = (event: PointerEvent) => {
      if (event.buttons > 0) markUserScrollIntent();
    };
    const handleLayoutToggleClickCapture = (event: MouseEvent) => {
      const toggle = isChatLayoutToggleElement(event.target);
      if (!toggle) return;
      const messageElement = toggle.closest<HTMLElement>("[data-chat-message-id]");
      const messageId = messageElement?.dataset.chatMessageId;
      if (!messageElement || !messageId) return;

      const previousPending = pendingLayoutToggleRef.current;
      const modeBeforeToggle = previousPending?.modeBeforeToggle ?? viewportModeRef.current;
      if (previousPending) {
        restoreChatFeedScrollAnchor(element, previousPending.anchor);
        previousScrollTopRef.current = element.scrollTop;
      }

      const elementRect = element.getBoundingClientRect();
      const messageRect = messageElement.getBoundingClientRect();
      const blockElement = toggle.closest<HTMLElement>(`[${chatLayoutBlockAttribute}="true"]`);
      const blockOffsetTop = blockElement
        ? blockElement.getBoundingClientRect().top - elementRect.top
        : messageRect.top - elementRect.top;
      const wasExpanded = isChatLayoutCollapseToggle(toggle);
      const anchor = resolveChatFeedAnchorForLayoutToggle({
        blockOffsetTop,
        messageId,
        offsetTop: messageRect.top - elementRect.top,
        wasExpanded,
      });
      const protectedMessageId = resolveChatFeedProtectedMessageIdForAnchor(element, anchor) ?? messageId;

      setFollowingLatest(false);
      userScrollIntentUntilRef.current = 0;
      const intentSeqAtStart = userScrollIntentSeqRef.current;
      const viewportRevision = viewportRevisionRef.current;
      layoutAnchorRef.current = null;
      pendingLayoutToggleRef.current = {
        anchor,
        intentSeqAtStart,
        modeBeforeToggle,
        protectedMessageId,
        restoredOnce: false,
        viewportRevision,
      };
      markProgrammaticScroll("layout-correction", "auto", { intentSeqAtStart });

      layoutToggleRestoreFrameRef.current = window.requestAnimationFrame(() => {
        layoutToggleRestoreFrameRef.current = null;
        restorePendingLayoutToggle(element);
      });
    };
    const handleScrollEnd = () => {
      if (
        pendingLatestScrollRef.current?.behavior === "smooth" &&
        latestScrollFrameRef.current === null &&
        isChatFeedAtLatest(element)
      ) {
        const settledToken = pendingLatestScrollRef.current.token;
        cancelLatestScrollTimers();
        settlePendingLatestScroll(settledToken);
      }
    };

    element.addEventListener("wheel", markUserScrollIntent, { capture: true, passive: true });
    element.addEventListener("touchstart", handleTouchStart, { capture: true, passive: true });
    element.addEventListener("touchmove", markUserScrollIntent, { capture: true, passive: true });
    element.addEventListener("pointerdown", handlePointerDown, { capture: true });
    element.addEventListener("pointermove", handlePointerMove, { capture: true, passive: true });
    element.addEventListener("click", handleLayoutToggleClickCapture, { capture: true });
    element.addEventListener("scrollend", handleScrollEnd, { passive: true });
    window.addEventListener("keydown", handleKeyDown, { capture: true });

    return () => {
      clearPendingLayoutToggle();
      element.removeEventListener("wheel", markUserScrollIntent, { capture: true });
      element.removeEventListener("touchstart", handleTouchStart, { capture: true });
      element.removeEventListener("touchmove", markUserScrollIntent, { capture: true });
      element.removeEventListener("pointerdown", handlePointerDown, { capture: true });
      element.removeEventListener("pointermove", handlePointerMove, { capture: true });
      element.removeEventListener("click", handleLayoutToggleClickCapture, { capture: true });
      element.removeEventListener("scrollend", handleScrollEnd);
      window.removeEventListener("keydown", handleKeyDown, { capture: true });
    };
  }, [
    cancelLatestScrollTimers,
    clearPendingLayoutToggle,
    markProgrammaticScroll,
    markUserScrollIntent,
    restorePendingLayoutToggle,
    scrollElement,
    setFollowingLatest,
    settlePendingLatestScroll,
  ]);

  useEffect(() => () => {
    cancelLatestScrollTimers();
    clearPendingLayoutToggle();
    clearProgrammaticClearFrame();
    clearProgrammaticClearTimer();
    layoutListenersRef.current.clear();
    layoutAnchorRef.current = null;
  }, [cancelLatestScrollTimers, clearPendingLayoutToggle, clearProgrammaticClearFrame, clearProgrammaticClearTimer]);

  useLayoutEffect(() => {
    const previousCommittedScrollKey = committedScrollKeyRef.current;
    committedScrollKeyRef.current = scrollKey;
    const pendingToggle = pendingLayoutToggleRef.current;
    if (!pendingToggle || Object.is(previousCommittedScrollKey, scrollKey)) return;
    if (pendingToggle.restoredOnce) {
      if (scrollElement) {
        restorePendingLayoutToggle(scrollElement);
      } else {
        clearPendingLayoutToggle();
      }
    }
  }, [clearPendingLayoutToggle, restorePendingLayoutToggle, scrollElement, scrollKey]);

  useLayoutEffect(() => {
    const pending = pendingLatestScrollRef.current;
    if (!pending || disabled || !scrollElement) return undefined;
    schedulePendingLatestScrollExecution(pending.token, pending.behavior);
    return cancelLatestScrollTimers;
  }, [cancelLatestScrollTimers, disabled, schedulePendingLatestScrollExecution, scrollElement, scrollKey]);

  useEffect(() => {
    const element = scrollElement;
    if (!element) return undefined;
    let frame: number | null = null;
    const handleLayoutChanged = () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        frame = null;
        if (
          !disabled &&
          document.visibilityState !== "hidden" &&
          viewportModeRef.current === "browsingHistory"
        ) {
          if (pendingLayoutToggleRef.current) {
            restorePendingLayoutToggle(element);
          } else if (layoutAnchorRef.current) {
            runProgrammaticScroll(
              "layout-correction",
              () => restoreChatFeedScrollAnchor(element, layoutAnchorRef.current),
              "auto",
            );
            previousScrollTopRef.current = element.scrollTop;
          }
        }
        for (const listener of layoutListenersRef.current) listener();
        updateLatestDistance(element);
        if (disabled || document.visibilityState === "hidden") return;
        if (!pendingLatestScrollRef.current && viewportModeRef.current !== "followingLatest") return;
        if (runProgrammaticScroll("layout-correction", () => scrollChatFeedToLatest(element, "auto"), "auto")) {
          previousScrollTopRef.current = element.scrollTop;
          if (pendingLatestScrollRef.current?.behavior === "smooth" && isChatFeedAtLatest(element)) {
            const settledToken = pendingLatestScrollRef.current.token;
            cancelLatestScrollTimers();
            settlePendingLatestScroll(settledToken);
          } else {
            onAfterScrollToLatest?.();
          }
        }
        layoutAnchorRef.current = readChatFeedScrollAnchor(element);
      });
    };
    document.addEventListener("visibilitychange", handleLayoutChanged);
    const cleanupLayoutObserver = observeChatViewportLayout(element, contentSelector, handleLayoutChanged);
    return () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      document.removeEventListener("visibilitychange", handleLayoutChanged);
      cleanupLayoutObserver();
    };
  }, [cancelLatestScrollTimers, contentSelector, disabled, onAfterScrollToLatest, restorePendingLayoutToggle, runProgrammaticScroll, scrollElement, settlePendingLatestScroll, updateLatestDistance]);

  return {
    handleScroll,
    isFollowingLatest,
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
  };
}
