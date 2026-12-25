import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AppAttentionState } from "../../interaction/appAttentionState";
import {
  chatFeedViewportModeAfterScroll,
  type ChatFeedScrollAnchor,
  type ChatFeedViewportMode,
  isChatFeedAtLatest,
  isChatFeedNearLatest,
  readChatFeedScrollAnchor,
  restoreChatFeedScrollAnchor,
  scrollChatFeedToLatest,
} from "./chatFeedScroll";
import {
  type ChatScrollCommandKind,
  type ChatScrollEventSource,
  chatScrollProgrammaticAutoSettleFrames,
  chatScrollProgrammaticSmoothSettleMs,
  chatScrollUserIntentTrustMs,
  chatScrollUserScrollKeys,
  classifyChatScrollEvent,
  hasRecentChatScrollUserIntent,
} from "./chatScrollController";
import { observeChatViewportLayout } from "./chatViewportLayout";

type PendingLatestScroll = {
  behavior: ScrollBehavior;
  token: number;
};

type PendingProgrammaticScroll = {
  expectedScrollTop?: number;
  intentSeqAtStart: number;
  kind: ChatScrollCommandKind;
  token: number;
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
  appAttentionState?: AppAttentionState;
  contentSelector: string;
  disabled?: boolean;
  onAfterScrollToLatest?: () => void;
  scrollKey: unknown;
  scrollRef: RefObject<T | null>;
};

export function useChatLatestScrollStickiness<T extends HTMLElement>({
  appAttentionState,
  contentSelector,
  disabled,
  onAfterScrollToLatest,
  scrollKey,
  scrollRef,
}: UseChatLatestScrollStickinessInput<T>) {
  const [scrollElement, setScrollElement] = useState<T | null>(() => scrollRef.current);
  const appAttentionStateRef = useRef(appAttentionState);
  const disabledRef = useRef(Boolean(disabled));
  const latestScrollFrameRef = useRef<number | null>(null);
  const latestScrollSettleTimerRef = useRef<number | null>(null);
  const latestScrollTokenRef = useRef(0);
  const layoutAnchorRef = useRef<ChatFeedScrollAnchor | null>(null);
  const layoutListenersRef = useRef(new Set<() => void>());
  const pendingLatestScrollRef = useRef<PendingLatestScroll | null>(null);
  const pendingProgrammaticScrollRef = useRef<PendingProgrammaticScroll | null>(null);
  const previousScrollTopRef = useRef(0);
  const programmaticClearFrameRef = useRef<number | null>(null);
  const programmaticClearTimerRef = useRef<number | null>(null);
  const programmaticScrollTokenRef = useRef(0);
  const userScrollIntentSeqRef = useRef(0);
  const userScrollIntentUntilRef = useRef(0);
  const viewportModeRef = useRef<ChatFeedViewportMode>("followingLatest");
  const viewportRevisionRef = useRef(0);
  appAttentionStateRef.current = appAttentionState;
  disabledRef.current = Boolean(disabled);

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

  const clearProgrammaticClearTimer = useCallback(() => {
    if (programmaticClearTimerRef.current !== null) window.clearTimeout(programmaticClearTimerRef.current);
    programmaticClearTimerRef.current = null;
  }, []);

  const clearProgrammaticClearFrame = useCallback(() => {
    if (programmaticClearFrameRef.current !== null) window.cancelAnimationFrame(programmaticClearFrameRef.current);
    programmaticClearFrameRef.current = null;
  }, []);

  const clearPendingProgrammaticScroll = useCallback((token: number) => {
    if (pendingProgrammaticScrollRef.current?.token === token) {
      pendingProgrammaticScrollRef.current = null;
    }
  }, []);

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

  const markProgrammaticScroll = useCallback((kind: ChatScrollCommandKind, behavior: ScrollBehavior = "auto") => {
    const token = programmaticScrollTokenRef.current + 1;
    programmaticScrollTokenRef.current = token;
    pendingProgrammaticScrollRef.current = {
      intentSeqAtStart: userScrollIntentSeqRef.current,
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
  ) => {
    const token = markProgrammaticScroll(kind, behavior);
    const result = run();
    if (behavior === "auto" && scrollRef.current && pendingProgrammaticScrollRef.current?.token === token) {
      const settledScrollTop = scrollRef.current.scrollTop;
      pendingProgrammaticScrollRef.current.expectedScrollTop = settledScrollTop;
      previousScrollTopRef.current = settledScrollTop;
    }
    return result;
  }, [markProgrammaticScroll, scrollRef]);

  const markUserScrollIntent = useCallback(() => {
    if (appAttentionStateRef.current && !appAttentionStateRef.current.activelyViewed) return;
    userScrollIntentSeqRef.current += 1;
    userScrollIntentUntilRef.current = Date.now() + chatScrollUserIntentTrustMs;
  }, []);

  const classifyCurrentScrollEvent = useCallback((): ChatScrollEventSource => classifyChatScrollEvent({
    activelyViewed: appAttentionStateRef.current?.activelyViewed ?? true,
    now: Date.now(),
    programmatic: Boolean(pendingLatestScrollRef.current || pendingProgrammaticScrollRef.current),
    userIntentUntil: userScrollIntentUntilRef.current,
  }), []);

  const setViewportMode = useCallback((mode: ChatFeedViewportMode, recordIntent = true) => {
    viewportModeRef.current = mode;
    if (recordIntent) viewportRevisionRef.current += 1;
  }, []);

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
    const token = latestScrollTokenRef.current + 1;
    latestScrollTokenRef.current = token;
    setViewportMode("followingLatest");
    pendingLatestScrollRef.current = { behavior, token };
    if (!disabledRef.current && scrollRef.current) {
      schedulePendingLatestScrollExecution(token, behavior);
    }
  }, [schedulePendingLatestScrollExecution, scrollRef, setViewportMode]);

  const setFollowingLatest = useCallback((following: boolean) => {
    setViewportMode(following ? "followingLatest" : "browsingHistory");
    if (!following) {
      latestScrollTokenRef.current += 1;
      pendingLatestScrollRef.current = null;
      cancelLatestScrollTimers();
    }
  }, [cancelLatestScrollTimers, setViewportMode]);

  const isFollowingLatest = useCallback(() => viewportModeRef.current === "followingLatest", []);

  const readViewportSnapshot = useCallback((): ChatFeedViewportSnapshot => ({
    mode: viewportModeRef.current,
    revision: viewportRevisionRef.current,
  }), []);

  const isLatestScrollPending = useCallback(() => Boolean(pendingLatestScrollRef.current), []);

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
    const userInterruptedLatestScroll = Boolean(
      hasTrustedUserIntent &&
      movingAwayFromLatest &&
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
        pendingProgrammatic.kind === "reading-position"
      ) &&
      userScrollIntentSeqRef.current > pendingProgrammatic.intentSeqAtStart &&
      scrollTop !== previousScrollTop &&
      (pendingProgrammatic.expectedScrollTop === undefined || Math.abs(scrollTop - pendingProgrammatic.expectedScrollTop) > 2),
    );
    if (userInterruptedLatestScroll || userInterruptedPositioningScroll) {
      if (userInterruptedLatestScroll) {
        latestScrollTokenRef.current += 1;
        pendingLatestScrollRef.current = null;
        cancelLatestScrollTimers();
      }
      programmaticScrollTokenRef.current += 1;
      pendingProgrammaticScrollRef.current = null;
      clearProgrammaticClearFrame();
      clearProgrammaticClearTimer();
    }

    const source = classifyCurrentScrollEvent();
    if (source === "ambient") return { nearLatest, source };

    const nextMode = chatFeedViewportModeAfterScroll({
      atLatest,
      currentMode: viewportModeRef.current,
      previousScrollTop,
      programmatic: source !== "user",
      scrollTop,
    });
    if (source === "user" && scrollTop !== previousScrollTop) {
      setViewportMode(nextMode);
    }
    previousScrollTopRef.current = scrollTop;
    layoutAnchorRef.current = readChatFeedScrollAnchor(element);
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
    return { nearLatest, source };
  }, [
    armSmoothLatestIdleFallback,
    cancelLatestScrollTimers,
    classifyCurrentScrollEvent,
    clearProgrammaticClearFrame,
    clearProgrammaticClearTimer,
    scheduleProgrammaticScrollClear,
    scrollRef,
    setViewportMode,
    settlePendingLatestScroll,
  ]);

  useEffect(() => {
    const element = scrollElement;
    if (!element) return undefined;
    previousScrollTopRef.current = element.scrollTop;
    layoutAnchorRef.current = readChatFeedScrollAnchor(element);

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !chatScrollUserScrollKeys.has(event.key)) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
      markUserScrollIntent();
    };
    const handlePointerMove = (event: PointerEvent) => {
      if (event.buttons > 0) markUserScrollIntent();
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
    element.addEventListener("touchstart", markUserScrollIntent, { capture: true, passive: true });
    element.addEventListener("touchmove", markUserScrollIntent, { capture: true, passive: true });
    element.addEventListener("pointerdown", markUserScrollIntent, { capture: true });
    element.addEventListener("pointermove", handlePointerMove, { capture: true, passive: true });
    element.addEventListener("scrollend", handleScrollEnd, { passive: true });
    window.addEventListener("keydown", handleKeyDown, { capture: true });

    return () => {
      element.removeEventListener("wheel", markUserScrollIntent, { capture: true });
      element.removeEventListener("touchstart", markUserScrollIntent, { capture: true });
      element.removeEventListener("touchmove", markUserScrollIntent, { capture: true });
      element.removeEventListener("pointerdown", markUserScrollIntent, { capture: true });
      element.removeEventListener("pointermove", handlePointerMove, { capture: true });
      element.removeEventListener("scrollend", handleScrollEnd);
      window.removeEventListener("keydown", handleKeyDown, { capture: true });
    };
  }, [cancelLatestScrollTimers, markUserScrollIntent, scrollElement, settlePendingLatestScroll]);

  useEffect(() => () => {
    cancelLatestScrollTimers();
    clearProgrammaticClearFrame();
    clearProgrammaticClearTimer();
    layoutListenersRef.current.clear();
    layoutAnchorRef.current = null;
  }, [cancelLatestScrollTimers, clearProgrammaticClearFrame, clearProgrammaticClearTimer]);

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
          appAttentionStateRef.current?.activelyViewed !== false &&
          viewportModeRef.current === "browsingHistory" &&
          layoutAnchorRef.current
        ) {
          runProgrammaticScroll(
            "layout-correction",
            () => restoreChatFeedScrollAnchor(element, layoutAnchorRef.current),
            "auto",
          );
          previousScrollTopRef.current = element.scrollTop;
        }
        for (const listener of layoutListenersRef.current) listener();
        if (disabled || appAttentionStateRef.current?.activelyViewed === false) return;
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
    const cleanupLayoutObserver = observeChatViewportLayout(element, contentSelector, handleLayoutChanged);
    return () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      cleanupLayoutObserver();
    };
  }, [cancelLatestScrollTimers, contentSelector, disabled, onAfterScrollToLatest, runProgrammaticScroll, scrollElement, settlePendingLatestScroll]);

  return {
    handleScroll,
    isFollowingLatest,
    isLatestScrollPending,
    readViewportSnapshot,
    requestScrollToLatest,
    runProgrammaticScroll,
    setFollowingLatest,
    subscribeLayoutChanges,
  };
}
