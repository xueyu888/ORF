import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { markChatChannelReadRequest, setChatChannelUnreadRequest } from "../../../state/apiClient";
import { getActiveAuthSessionSnapshot, isAuthSessionSnapshotCurrent } from "../../../state/authSessionGuard";
import type { ChatChannel, ChatMessage } from "../../../types/orf";
import type { AppAttentionState } from "../../interaction/appAttentionState";
import type { ChatFeedReadingPosition } from "./chatFeedReadingPosition";
import { buildUnreadAnchor, currentMembership, hasMainFeedUnread, type UnreadAnchor } from "./chatModels";
import {
  type ChatComposerInteractionKind,
  type OptimisticChannelReadEntry,
  chatReadReceiptCoalesceMs,
  chatReadReceiptRetryMs,
  isOptimisticReadSupersededByServer,
  isReadTargetNewer,
  projectUnreadAnchorWithOptimisticRead,
  resolveComposerInteractionReadPlan,
  selectChatReadThroughCandidate,
} from "./chatReadObserver";
import type { PendingUnreadScroll } from "./useChatFeedAnchorController";

type PendingReadTarget = {
  baselineLastViewedAt: string | null;
  baselineMainMentionCount: number;
  baselineUnreadCount: number;
  clearsAllMainUnread: boolean;
  clearsThreads: boolean;
  remainingMainMentionCount: number;
  remainingMainUnreadCount: number;
  targetCreatedAt: string | null;
  targetMessageId: string | null;
};

type ChannelReadMachineState = {
  coalesceTimer: number | null;
  epoch: number;
  inFlightRead: boolean;
  inFlightTarget: PendingReadTarget | null;
  pendingTarget: PendingReadTarget | null;
  pendingUnreadMutations: number;
  queuedTarget: PendingReadTarget | null;
  retryAfter: number;
  retryTimer: number | null;
  tailPromise: Promise<void>;
};

type UseChatFeedReadObserverInput = {
  activeChannel: ChatChannel | null;
  activeChannelId: string | null;
  activeChannelIdRef: MutableRefObject<string | null>;
  appAttentionState: AppAttentionState;
  appAttentionStateRef: MutableRefObject<AppAttentionState>;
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
  pendingReadingPositionScrollRef: MutableRefObject<ChatFeedReadingPosition | null>;
  pendingUnreadScrollRef: MutableRefObject<PendingUnreadScroll | null>;
  subscribeLayoutChanges: (listener: () => void) => () => void;
};

function createChannelReadMachineState(): ChannelReadMachineState {
  return {
    coalesceTimer: null,
    epoch: 0,
    inFlightRead: false,
    inFlightTarget: null,
    pendingTarget: null,
    pendingUnreadMutations: 0,
    queuedTarget: null,
    retryAfter: 0,
    retryTimer: null,
    tailPromise: Promise.resolve(),
  };
}

function clearChannelTimers(state: ChannelReadMachineState) {
  if (state.coalesceTimer !== null) {
    window.clearTimeout(state.coalesceTimer);
    state.coalesceTimer = null;
  }
  if (state.retryTimer !== null) {
    window.clearTimeout(state.retryTimer);
    state.retryTimer = null;
  }
}

export function useChatFeedReadObserver({
  activeChannel,
  activeChannelId,
  activeChannelIdRef,
  appAttentionState,
  appAttentionStateRef,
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
  pendingReadingPositionScrollRef,
  pendingUnreadScrollRef,
  subscribeLayoutChanges,
}: UseChatFeedReadObserverInput) {
  const [serverUnreadAnchor, setServerUnreadAnchor] = useState<UnreadAnchor | null>(null);
  const [optimisticReadByChannelId, setOptimisticReadByChannelId] = useState<ReadonlyMap<string, OptimisticChannelReadEntry>>(
    () => new Map(),
  );
  const [readReceiptRevision, setReadReceiptRevision] = useState(0);
  const activeChannelRef = useRef<ChatChannel | null>(activeChannel);
  activeChannelRef.current = activeChannel;
  const channelStatesRef = useRef<Map<string, ChannelReadMachineState>>(new Map());
  const manualUnreadAutoReadSuppressedRef = useRef(false);
  const mountedRef = useRef(true);
  const serverUnreadAnchorRef = useRef<UnreadAnchor | null>(null);
  serverUnreadAnchorRef.current = serverUnreadAnchor;

  const getChannelState = useCallback((channelId: string) => {
    let state = channelStatesRef.current.get(channelId);
    if (!state) {
      state = createChannelReadMachineState();
      channelStatesRef.current.set(channelId, state);
    }
    return state;
  }, []);

  const setOptimisticEntry = useCallback((channelId: string, entry: OptimisticChannelReadEntry | null) => {
    if (!mountedRef.current) return;
    setOptimisticReadByChannelId((current) => {
      const existing = current.get(channelId);
      if (entry === null) {
        if (!existing) return current;
        const next = new Map(current);
        next.delete(channelId);
        return next;
      }
      if (
        existing &&
        existing.epoch === entry.epoch &&
        existing.phase === entry.phase &&
        existing.clearsThreads === entry.clearsThreads &&
        existing.targetMessageId === entry.targetMessageId &&
        existing.targetCreatedAt === entry.targetCreatedAt &&
        existing.remainingMainUnreadCount === entry.remainingMainUnreadCount &&
        existing.remainingMainMentionCount === entry.remainingMainMentionCount &&
        existing.baselineLastViewedAt === entry.baselineLastViewedAt &&
        existing.baselineUnreadCount === entry.baselineUnreadCount &&
        existing.baselineMainMentionCount === entry.baselineMainMentionCount
      ) {
        return current;
      }
      const next = new Map(current);
      next.set(channelId, entry);
      return next;
    });
  }, []);

  const toOptimisticEntry = useCallback(
    (channelId: string, epoch: number, phase: "coalescing" | "inFlight", target: PendingReadTarget): OptimisticChannelReadEntry => ({
      baselineLastViewedAt: target.baselineLastViewedAt,
      baselineMainMentionCount: target.baselineMainMentionCount,
      baselineUnreadCount: target.baselineUnreadCount,
      channelId,
      clearsAllMainUnread: target.clearsAllMainUnread,
      clearsThreads: target.clearsThreads,
      epoch,
      phase,
      remainingMainMentionCount: target.remainingMainMentionCount,
      remainingMainUnreadCount: target.remainingMainUnreadCount,
      targetCreatedAt: target.targetCreatedAt,
      targetMessageId: target.targetMessageId,
    }),
    [],
  );

  const enqueueChannelMutation = useCallback((channelId: string, task: () => Promise<void>) => {
    const state = getChannelState(channelId);
    const nextPromise = state.tailPromise.then(task, task);
    state.tailPromise = nextPromise.catch(() => undefined);
    return nextPromise;
  }, [getChannelState]);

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

  const dispatchReadTarget = useCallback((channelId: string, target: PendingReadTarget) => {
    const state = getChannelState(channelId);
    const capturedEpoch = state.epoch;
    const sessionSnapshot = getActiveAuthSessionSnapshot();
    const requestInput = target.targetMessageId !== null
      ? { messageId: target.targetMessageId }
      : { includeThreads: false };

    state.inFlightRead = true;
    state.inFlightTarget = target;
    setOptimisticEntry(channelId, toOptimisticEntry(channelId, capturedEpoch, "inFlight", target));

    void enqueueChannelMutation(channelId, async () => {
      if (!isAuthSessionSnapshotCurrent(sessionSnapshot) || state.epoch !== capturedEpoch) {
        if (state.inFlightTarget === target) {
          state.inFlightRead = false;
          state.inFlightTarget = null;
        }
        return;
      }

      let nextQueuedToDispatch: PendingReadTarget | null = null;
      try {
        const response = await markChatChannelReadRequest(channelId, requestInput);
        if (!isAuthSessionSnapshotCurrent(sessionSnapshot) || state.epoch !== capturedEpoch) {
          return;
        }

        state.retryAfter = 0;
        if (mountedRef.current) {
          onChannelUpdate(response.channel);
          applyServerAnchorIfCurrent(channelId, response.channel);
        }
        void onUnreadSummaryRefresh().catch(() => undefined);

        const nextQueued = state.queuedTarget;
        state.queuedTarget = null;
        if (nextQueued && isReadTargetNewer(target, nextQueued) && state.epoch === capturedEpoch) {
          nextQueuedToDispatch = nextQueued;
        } else if (!state.pendingTarget && state.epoch === capturedEpoch) {
          setOptimisticEntry(channelId, null);
        }
      } catch {
        if (!isAuthSessionSnapshotCurrent(sessionSnapshot) || state.epoch !== capturedEpoch) {
          return;
        }

        state.queuedTarget = null;
        state.pendingTarget = null;
        clearChannelTimers(state);
        state.retryAfter = Date.now() + chatReadReceiptRetryMs;
        setOptimisticEntry(channelId, null);
      } finally {
        if (state.inFlightTarget === target) {
          state.inFlightRead = false;
          state.inFlightTarget = null;
        }
        if (nextQueuedToDispatch && isAuthSessionSnapshotCurrent(sessionSnapshot) && state.epoch === capturedEpoch) {
          dispatchReadTarget(channelId, nextQueuedToDispatch);
        }
        if (mountedRef.current && isAuthSessionSnapshotCurrent(sessionSnapshot)) {
          setReadReceiptRevision((revision) => revision + 1);
        }
      }
    });
  }, [
    applyServerAnchorIfCurrent,
    enqueueChannelMutation,
    getChannelState,
    onChannelUpdate,
    onUnreadSummaryRefresh,
    setOptimisticEntry,
    toOptimisticEntry,
  ]);

  const flushPendingReadReceipt = useCallback((channelId = activeChannelIdRef.current) => {
    if (!channelId) return;
    const state = channelStatesRef.current.get(channelId);
    if (!state) return;
    if (state.coalesceTimer !== null) {
      window.clearTimeout(state.coalesceTimer);
      state.coalesceTimer = null;
    }
    const pending = state.pendingTarget;
    if (!pending) return;
    state.pendingTarget = null;
    if (state.inFlightRead) {
      if (!state.queuedTarget || isReadTargetNewer(state.queuedTarget, pending)) {
        state.queuedTarget = pending;
      }
      return;
    }
    dispatchReadTarget(channelId, pending);
  }, [activeChannelIdRef, dispatchReadTarget]);

  const resetForChannelOpen = useCallback((anchor: UnreadAnchor | null) => {
    manualUnreadAutoReadSuppressedRef.current = false;
    setServerUnreadAnchor(anchor);
  }, []);

  const readBaselineForChannel = useCallback((channelId: string, anchor: UnreadAnchor | null) => {
    const channel = activeChannelRef.current?.id === channelId ? activeChannelRef.current : null;
    const member = currentMembership(channel, currentUserIdRef.current);
    return {
      baselineLastViewedAt: member?.lastViewedAt ?? null,
      baselineMainMentionCount: anchor?.mainMentionCount ?? channel?.mainMentionCount ?? 0,
      baselineUnreadCount: anchor?.unreadCount ?? channel?.unreadCount ?? 0,
    };
  }, [currentUserIdRef]);

  const commitOrCoalesceTarget = useCallback((channelId: string, target: PendingReadTarget, immediate: boolean) => {
    const state = getChannelState(channelId);
    const highWater = state.queuedTarget ?? state.pendingTarget ?? state.inFlightTarget;
    if (highWater && !isReadTargetNewer(highWater, target)) {
      if (immediate && state.pendingTarget && !state.inFlightRead) {
        flushPendingReadReceipt(channelId);
      }
      return;
    }

    if (state.inFlightRead) {
      state.queuedTarget = target;
      state.pendingTarget = null;
      if (state.coalesceTimer !== null) {
        window.clearTimeout(state.coalesceTimer);
        state.coalesceTimer = null;
      }
      setOptimisticEntry(channelId, toOptimisticEntry(channelId, state.epoch, "inFlight", target));
      return;
    }

    if (immediate) {
      if (state.coalesceTimer !== null) {
        window.clearTimeout(state.coalesceTimer);
        state.coalesceTimer = null;
      }
      state.pendingTarget = null;
      dispatchReadTarget(channelId, target);
      return;
    }

    state.pendingTarget = target;
    setOptimisticEntry(channelId, toOptimisticEntry(channelId, state.epoch, "coalescing", target));
    if (state.coalesceTimer === null) {
      state.coalesceTimer = window.setTimeout(() => {
        state.coalesceTimer = null;
        const latest = state.pendingTarget;
        state.pendingTarget = null;
        if (!latest) return;
        if (state.inFlightRead) {
          if (!state.queuedTarget || isReadTargetNewer(state.queuedTarget, latest)) {
            state.queuedTarget = latest;
          }
          return;
        }
        dispatchReadTarget(channelId, latest);
      }, chatReadReceiptCoalesceMs);
    }
  }, [dispatchReadTarget, flushPendingReadReceipt, getChannelState, setOptimisticEntry, toOptimisticEntry]);

  const scheduleVisibleReadReceipt = useCallback(() => {
    const channelId = activeChannelIdRef.current;
    const anchor = serverUnreadAnchorRef.current;
    const pendingUnreadScroll = pendingUnreadScrollRef.current;
    const unreadScrollBlocking = Boolean(pendingUnreadScroll?.channelId === channelId && !pendingUnreadScroll.positioned);
    if (
      !channelId ||
      !anchor ||
      !hasMainFeedUnread(anchor) ||
      messagesLoadingRef.current ||
      !appAttentionStateRef.current.activelyViewed ||
      manualUnreadAutoReadSuppressedRef.current ||
      unreadScrollBlocking ||
      pendingReadingPositionScrollRef.current?.channelId === channelId
    ) {
      return;
    }

    const state = getChannelState(channelId);
    const now = Date.now();
    if (state.retryAfter > now) {
      if (state.retryTimer === null) {
        state.retryTimer = window.setTimeout(() => {
          state.retryTimer = null;
          if (mountedRef.current) scheduleVisibleReadReceipt();
        }, state.retryAfter - now);
      }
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

    const baseline = readBaselineForChannel(channelId, anchor);
    const target: PendingReadTarget = {
      ...baseline,
      clearsAllMainUnread: selection.coversAllMainUnread,
      clearsThreads: false,
      remainingMainMentionCount: selection.remainingMainMentionCount,
      remainingMainUnreadCount: selection.remainingMainUnreadCount,
      targetCreatedAt: selection.candidate.createdAt,
      targetMessageId: selection.candidate.id,
    };

    commitOrCoalesceTarget(channelId, target, selection.coversAllMainUnread);
  }, [
    activeChannelIdRef,
    appAttentionStateRef,
    commitOrCoalesceTarget,
    currentUserIdRef,
    getChannelState,
    hasNewerMessagesRef,
    messageScrollRef,
    messagesLoadingRef,
    messagesRef,
    pendingReadingPositionScrollRef,
    pendingUnreadScrollRef,
    readBaselineForChannel,
  ]);

  const markChannelReadOnInteraction = useCallback((interaction: ChatComposerInteractionKind, targetChannelId?: string) => {
    const channelId = targetChannelId ?? activeChannelIdRef.current;
    if (!channelId || channelId !== activeChannelIdRef.current) return;
    const anchor = serverUnreadAnchorRef.current;
    const existingState = channelStatesRef.current.get(channelId);
    const hasPendingUnreadMutation = Boolean(existingState && existingState.pendingUnreadMutations > 0);
    if (!hasMainFeedUnread(anchor) && !(interaction === "message-send" && hasPendingUnreadMutation)) {
      return;
    }

    if (interaction === "composer-focus") {
      if (
        messagesLoadingRef.current ||
        !appAttentionStateRef.current.activelyViewed ||
        manualUnreadAutoReadSuppressedRef.current
      ) {
        return;
      }
    } else {
      manualUnreadAutoReadSuppressedRef.current = false;
    }

    const plan = interaction === "message-send" && hasPendingUnreadMutation
      ? { kind: "mark-channel-main-read" as const, targetCreatedAt: null, targetMessageId: null }
      : resolveComposerInteractionReadPlan({
          hasNewerMessages: hasNewerMessagesRef.current,
          interaction,
          messages: messagesRef.current,
        });
    if (plan.kind === "flush-visible") {
      scheduleVisibleReadReceipt();
      flushPendingReadReceipt(channelId);
      return;
    }

    const state = getChannelState(channelId);
    if (interaction === "message-send" && state.pendingUnreadMutations > 0) {
      state.epoch += 1;
      clearChannelTimers(state);
      state.pendingTarget = null;
      state.queuedTarget = null;
    }
    state.retryAfter = 0;
    if (state.retryTimer !== null) {
      window.clearTimeout(state.retryTimer);
      state.retryTimer = null;
    }

    const baseline = readBaselineForChannel(channelId, anchor);
    const target: PendingReadTarget = {
      ...baseline,
      clearsAllMainUnread: true,
      clearsThreads: false,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 0,
      targetCreatedAt: plan.targetCreatedAt,
      targetMessageId: plan.targetMessageId,
    };
    commitOrCoalesceTarget(channelId, target, true);
  }, [
    activeChannelIdRef,
    appAttentionStateRef,
    commitOrCoalesceTarget,
    flushPendingReadReceipt,
    getChannelState,
    hasNewerMessagesRef,
    messagesLoadingRef,
    messagesRef,
    readBaselineForChannel,
    scheduleVisibleReadReceipt,
  ]);

  const dispatchReadTargetRef = useRef(dispatchReadTarget);
  dispatchReadTargetRef.current = dispatchReadTarget;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const [channelId, state] of channelStatesRef.current.entries()) {
        if (state.retryTimer !== null) {
          window.clearTimeout(state.retryTimer);
          state.retryTimer = null;
        }
        if (state.coalesceTimer !== null) {
          window.clearTimeout(state.coalesceTimer);
          state.coalesceTimer = null;
        }
        const pending = state.pendingTarget;
        state.pendingTarget = null;
        if (pending) {
          if (state.inFlightRead) {
            if (!state.queuedTarget || isReadTargetNewer(state.queuedTarget, pending)) {
              state.queuedTarget = pending;
            }
          } else {
            dispatchReadTargetRef.current(channelId, pending);
          }
        }
      }
    };
  }, []);

  useEffect(() => {
    for (const state of channelStatesRef.current.values()) {
      state.epoch += 1;
      clearChannelTimers(state);
      state.pendingTarget = null;
      state.queuedTarget = null;
      state.inFlightRead = false;
      state.inFlightTarget = null;
    }
    channelStatesRef.current.clear();
    manualUnreadAutoReadSuppressedRef.current = false;
    setOptimisticReadByChannelId(new Map());
  }, [currentUserId]);

  useEffect(() => {
    setServerUnreadAnchor(activeChannel ? buildUnreadAnchor(activeChannel, currentUserId) : null);
  }, [activeChannel, currentUserId]);

  useEffect(() => {
    if (!activeChannel) return;
    const state = channelStatesRef.current.get(activeChannel.id);
    if (state && (state.inFlightRead || state.pendingTarget || state.queuedTarget)) return;
    setOptimisticReadByChannelId((current) => {
      const existing = current.get(activeChannel.id);
      if (!existing || !isOptimisticReadSupersededByServer(activeChannel, existing, currentUserId)) {
        return current;
      }
      const next = new Map(current);
      next.delete(activeChannel.id);
      return next;
    });
  }, [activeChannel, currentUserId]);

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

  const markUnreadTarget = useCallback(async (channelId: string, messageId?: string) => {
    const state = getChannelState(channelId);
    state.epoch += 1;
    const capturedEpoch = state.epoch;
    const sessionSnapshot = getActiveAuthSessionSnapshot();
    clearChannelTimers(state);
    state.pendingTarget = null;
    state.queuedTarget = null;
    state.retryAfter = 0;
    state.pendingUnreadMutations += 1;
    setOptimisticEntry(channelId, null);
    if (channelId === activeChannelIdRef.current) {
      manualUnreadAutoReadSuppressedRef.current = true;
    }

    await enqueueChannelMutation(channelId, async () => {
      try {
        if (!isAuthSessionSnapshotCurrent(sessionSnapshot) || state.epoch !== capturedEpoch) return;
        const response = await setChatChannelUnreadRequest(messageId ? { channelId, messageId } : { channelId });
        if (!isAuthSessionSnapshotCurrent(sessionSnapshot) || state.epoch !== capturedEpoch) return;
        void onUnreadSummaryRefresh().catch(() => undefined);
        if (!mountedRef.current) return;
        onChannelUpdate(response.channel);
        if (activeChannelIdRef.current !== channelId) return;
        const member = currentMembership(response.channel, currentUserIdRef.current);
        setServerUnreadAnchor({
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
      } catch (error) {
        if (!isAuthSessionSnapshotCurrent(sessionSnapshot) || state.epoch !== capturedEpoch) return;
        if (mountedRef.current && activeChannelIdRef.current === channelId) {
          manualUnreadAutoReadSuppressedRef.current = false;
          notify(error instanceof Error ? error.message : "标记未读失败");
        }
      } finally {
        state.pendingUnreadMutations = Math.max(0, state.pendingUnreadMutations - 1);
      }
    });
  }, [
    activeChannelIdRef,
    currentUserIdRef,
    enqueueChannelMutation,
    getChannelState,
    notify,
    onChannelUpdate,
    onUnreadSummaryRefresh,
    setOptimisticEntry,
  ]);

  const markActiveChannelUnread = useCallback(async () => {
    if (!activeChannelId) return;
    await markUnreadTarget(activeChannelId);
  }, [activeChannelId, markUnreadTarget]);

  const clearActiveChannelUnread = useCallback(async () => {
    const channelId = activeChannelIdRef.current;
    if (!channelId) return;
    const state = getChannelState(channelId);
    state.epoch += 1;
    const capturedEpoch = state.epoch;
    const sessionSnapshot = getActiveAuthSessionSnapshot();
    clearChannelTimers(state);
    state.pendingTarget = null;
    state.queuedTarget = null;
    state.retryAfter = 0;
    manualUnreadAutoReadSuppressedRef.current = false;

    const baseline = readBaselineForChannel(channelId, serverUnreadAnchorRef.current);
    const clearTarget: PendingReadTarget = {
      ...baseline,
      clearsAllMainUnread: true,
      clearsThreads: true,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 0,
      targetCreatedAt: null,
      targetMessageId: null,
    };
    state.inFlightRead = true;
    state.inFlightTarget = clearTarget;
    setOptimisticEntry(channelId, toOptimisticEntry(channelId, capturedEpoch, "inFlight", clearTarget));

    await enqueueChannelMutation(channelId, async () => {
      if (!isAuthSessionSnapshotCurrent(sessionSnapshot) || state.epoch !== capturedEpoch) {
        if (state.inFlightTarget === clearTarget) {
          state.inFlightRead = false;
          state.inFlightTarget = null;
        }
        return;
      }
      try {
        const response = await markChatChannelReadRequest(channelId, { includeThreads: true });
        if (!isAuthSessionSnapshotCurrent(sessionSnapshot) || state.epoch !== capturedEpoch) return;
        void onUnreadSummaryRefresh().catch(() => undefined);
        if (!mountedRef.current) return;
        onChannelUpdate(response.channel);
        setOptimisticEntry(channelId, null);
        if (activeChannelIdRef.current === channelId) {
          manualUnreadAutoReadSuppressedRef.current = false;
          applyServerAnchorIfCurrent(channelId, response.channel);
        }
      } catch (error) {
        if (!isAuthSessionSnapshotCurrent(sessionSnapshot) || state.epoch !== capturedEpoch) return;
        setOptimisticEntry(channelId, null);
        if (mountedRef.current && activeChannelIdRef.current === channelId) {
          notify(error instanceof Error ? error.message : "标记已读失败");
        }
      } finally {
        if (state.inFlightTarget === clearTarget) {
          state.inFlightRead = false;
          state.inFlightTarget = null;
        }
        if (mountedRef.current && isAuthSessionSnapshotCurrent(sessionSnapshot)) {
          setReadReceiptRevision((revision) => revision + 1);
        }
      }
    });
  }, [
    activeChannelIdRef,
    applyServerAnchorIfCurrent,
    enqueueChannelMutation,
    getChannelState,
    notify,
    onChannelUpdate,
    onUnreadSummaryRefresh,
    readBaselineForChannel,
    setOptimisticEntry,
    toOptimisticEntry,
  ]);

  const markMessageUnread = useCallback(async (message: ChatMessage) => {
    await markUnreadTarget(message.channelId, message.id);
  }, [markUnreadTarget]);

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
    clearActiveChannelUnread,
    flushPendingReadReceipt,
    markActiveChannelUnread,
    markChannelReadOnInteraction,
    markMessageUnread,
    optimisticReadByChannelId,
    resetForChannelOpen,
    scheduleVisibleReadReceipt,
    unreadAnchor,
  };
}
