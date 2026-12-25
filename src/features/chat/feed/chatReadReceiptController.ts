import {
  getActiveAuthSessionSnapshot,
  isAuthSessionSnapshotCurrent,
  type AuthSessionSnapshot,
} from "../../../state/authSessionGuard";
import { markChatChannelReadRequest, setChatChannelUnreadRequest } from "../../../state/apiClient";
import type { ChatChannel, ChatMessage } from "../../../types/orf";
import { registerChatSessionResetHandler } from "./chatFeedSessionCache";
import { currentMembership, type UnreadAnchor } from "./chatModels";
import {
  type OptimisticChannelReadEntry,
  chatReadReceiptCoalesceMs,
  chatReadReceiptRetryMs,
  isOptimisticReadSupersededByServer,
  isReadTargetNewer,
} from "./chatReadObserver";

export type ReadReceiptClock = {
  clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
  now: () => number;
  setTimeout: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
};

export type ReadReceiptTargetInput = {
  baselineLastViewedAt: string | null;
  baselineMainMentionCount: number;
  baselineUnreadCount: number;
  channelId: string;
  clearsAllMainUnread: boolean;
  clearsThreads: boolean;
  coveredMentionCount?: number;
  coveredUnreadCount?: number;
  remainingMainMentionCount: number;
  remainingMainUnreadCount: number;
  targetCreatedAt: string | null;
  targetMessageId: string | null;
};

export type BoundReadReceiptTarget = Omit<ReadReceiptTargetInput, "coveredMentionCount" | "coveredUnreadCount"> & {
  alreadyAccountedForInRebase: boolean;
  backgroundRetryBudget: number;
  coveredMentionCount: number;
  coveredUnreadCount: number;
  epoch: number;
  sessionSnapshot: AuthSessionSnapshot;
};

export type MainMessageSendReadToken = {
  channelId: string;
  sendEpoch: number;
  sendId: string;
  sessionSnapshot: AuthSessionSnapshot;
};

type PendingSendRecord = {
  baselineLastViewedAt: string | null;
  baselineMainMentionCount: number;
  baselineUnreadCount: number;
  epoch: number;
  sendId: string;
  sessionSnapshot: AuthSessionSnapshot;
  showsOverlay: boolean;
};

type QueuedChannelOperation =
  | {
      baselineLastViewedAt: string | null;
      epoch: number;
      kind: "clear-all";
      sessionSnapshot: AuthSessionSnapshot;
      target: BoundReadReceiptTarget;
    }
  | {
      cancelled: boolean;
      epoch: number;
      kind: "mark-unread";
      messageId?: string;
      sessionSnapshot: AuthSessionSnapshot;
    };

type ActiveUnreadOperation = {
  claimedViewedAt: string | null;
  epoch: number;
  supersededByLocalAction: boolean;
};

type ChannelReadSlot = {
  activeUnreadOp: ActiveUnreadOperation | null;
  coalesceTarget: BoundReadReceiptTarget | null;
  coalesceTimer: ReturnType<typeof setTimeout> | null;
  epoch: number;
  explicitOps: QueuedChannelOperation[];
  inFlightReadTarget: BoundReadReceiptTarget | null;
  lastConfirmedOwnUnreadViewedAt: string | null;
  lastKnownReadAt: string | null;
  lastKnownViewedAt: string | null;
  latestServerChannel: ChatChannel | null;
  manualUnreadSuppressed: boolean;
  pendingSends: Map<string, PendingSendRecord>;
  pendingUnreadMutations: number;
  pumpRunning: boolean;
  queuedReadTarget: BoundReadReceiptTarget | null;
  retryAfter: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
};

export type ChatReadReceiptSubscriber = {
  onChannelUpdate?: (channel: ChatChannel) => void;
  onManualUnreadConfirmed?: (channel: ChatChannel, sessionSnapshot: AuthSessionSnapshot) => void;
  onManualUnreadFailed?: (channelId: string, error: unknown, sessionSnapshot: AuthSessionSnapshot) => void;
  onNotify?: (message: string) => void;
  onOptimisticMapChange?: (entries: ReadonlyMap<string, OptimisticChannelReadEntry>) => void;
  onReadCycleSettled?: (channelId: string, sessionSnapshot: AuthSessionSnapshot) => void;
  onReadResponseConfirmed?: (channel: ChatChannel, sessionSnapshot: AuthSessionSnapshot) => void;
  onRetryReady?: (channelId: string) => void;
  onUnreadSummaryRefresh?: () => Promise<void>;
};

export type ChatReadReceiptControllerDeps = ChatReadReceiptSubscriber & {
  clock?: ReadReceiptClock;
  getAuthSession: () => AuthSessionSnapshot;
  isAuthSessionCurrent: (snapshot: AuthSessionSnapshot) => boolean;
  markChannelRead: (
    channelId: string,
    input: { includeThreads?: boolean; messageId?: string },
  ) => Promise<{ channel: ChatChannel }>;
  setChannelUnread: (input: { channelId: string; messageId?: string }) => Promise<{ channel: ChatChannel }>;
};

const defaultClock: ReadReceiptClock = {
  clearTimeout: (handle) => globalThis.clearTimeout(handle),
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
};

function createChannelReadSlot(): ChannelReadSlot {
  return {
    activeUnreadOp: null,
    coalesceTarget: null,
    coalesceTimer: null,
    epoch: 0,
    explicitOps: [],
    inFlightReadTarget: null,
    lastConfirmedOwnUnreadViewedAt: null,
    lastKnownReadAt: null,
    lastKnownViewedAt: null,
    latestServerChannel: null,
    manualUnreadSuppressed: false,
    pendingSends: new Map(),
    pendingUnreadMutations: 0,
    pumpRunning: false,
    queuedReadTarget: null,
    retryAfter: 0,
    retryTimer: null,
  };
}

function toOptimisticEntry(
  target: BoundReadReceiptTarget,
  phase: "coalescing" | "inFlight",
  aheadInFlight?: BoundReadReceiptTarget | null,
): OptimisticChannelReadEntry {
  const activeAhead =
    aheadInFlight &&
    aheadInFlight !== target &&
    (aheadInFlight.epoch === target.epoch || target.clearsThreads) &&
    !aheadInFlight.alreadyAccountedForInRebase &&
    aheadInFlight.targetCreatedAt !== null
      ? aheadInFlight
      : null;
  return {
    aheadInFlightMentionCount: activeAhead?.coveredMentionCount ?? 0,
    aheadInFlightTargetCreatedAt: activeAhead?.targetCreatedAt ?? null,
    aheadInFlightUnreadCount: activeAhead?.coveredUnreadCount ?? 0,
    baselineLastViewedAt: target.baselineLastViewedAt,
    baselineMainMentionCount: target.baselineMainMentionCount,
    baselineUnreadCount: target.baselineUnreadCount,
    channelId: target.channelId,
    clearsAllMainUnread: target.clearsAllMainUnread,
    clearsThreads: target.clearsThreads,
    coveredMentionCount: target.coveredMentionCount,
    coveredUnreadCount: target.coveredUnreadCount,
    epoch: target.epoch,
    phase,
    remainingMainMentionCount: target.remainingMainMentionCount,
    remainingMainUnreadCount: target.remainingMainUnreadCount,
    targetCreatedAt: target.targetCreatedAt,
    targetMessageId: target.targetMessageId,
  };
}

function toPendingSendOptimisticEntry(channelId: string, record: PendingSendRecord): OptimisticChannelReadEntry {
  return {
    baselineLastViewedAt: record.baselineLastViewedAt,
    baselineMainMentionCount: record.baselineMainMentionCount,
    baselineUnreadCount: record.baselineUnreadCount,
    channelId,
    clearsAllMainUnread: true,
    clearsThreads: false,
    epoch: record.epoch,
    phase: "coalescing",
    remainingMainMentionCount: 0,
    remainingMainUnreadCount: 0,
    targetCreatedAt: null,
    targetMessageId: null,
  };
}

function isSameOptimisticEntry(
  left: OptimisticChannelReadEntry | undefined,
  right: OptimisticChannelReadEntry,
) {
  if (!left) return false;
  return (
    left.epoch === right.epoch &&
    left.phase === right.phase &&
    left.clearsAllMainUnread === right.clearsAllMainUnread &&
    left.clearsThreads === right.clearsThreads &&
    left.aheadInFlightTargetCreatedAt === right.aheadInFlightTargetCreatedAt &&
    left.aheadInFlightUnreadCount === right.aheadInFlightUnreadCount &&
    left.aheadInFlightMentionCount === right.aheadInFlightMentionCount &&
    left.coveredUnreadCount === right.coveredUnreadCount &&
    left.coveredMentionCount === right.coveredMentionCount &&
    left.targetMessageId === right.targetMessageId &&
    left.targetCreatedAt === right.targetCreatedAt &&
    left.remainingMainUnreadCount === right.remainingMainUnreadCount &&
    left.remainingMainMentionCount === right.remainingMainMentionCount &&
    left.baselineLastViewedAt === right.baselineLastViewedAt &&
    left.baselineUnreadCount === right.baselineUnreadCount &&
    left.baselineMainMentionCount === right.baselineMainMentionCount
  );
}

function isChannelReadStateNewer(
  existing: ChatChannel | null,
  incoming: ChatChannel,
  userId?: string,
) {
  if (!existing) return false;
  const existingViewedAt = currentMembership(existing, userId)?.lastViewedAt ?? null;
  const incomingViewedAt = currentMembership(incoming, userId)?.lastViewedAt ?? null;
  if (!existingViewedAt) return false;
  if (!incomingViewedAt) return true;
  return existingViewedAt > incomingViewedAt;
}

function isViewedAtNewer(previous: string | null, incoming: string | null) {
  if (!incoming) return false;
  if (!previous) return true;
  return incoming > previous;
}

function rebaseTargetOnForwardChannel(
  target: BoundReadReceiptTarget,
  confirmedChannel: ChatChannel,
  deducted: { mentionCount: number; unreadCount: number } | null,
): BoundReadReceiptTarget | null {
  const userId = target.sessionSnapshot.userId ?? undefined;
  const member = currentMembership(confirmedChannel, userId);
  if (!member) return null;

  const incomingViewedAt = member.lastViewedAt ?? null;
  if (!isViewedAtNewer(target.baselineLastViewedAt, incomingViewedAt)) {
    return target;
  }

  // External manual unread or cursor regression always invalidates the target.
  if (member.manuallyUnread) {
    return null;
  }

  // If the server's lastReadAt already covers this target, nothing further needs to be sent.
  if (
    target.targetMessageId !== null &&
    target.targetCreatedAt !== null &&
    member.lastReadAt !== null &&
    member.lastReadAt !== undefined &&
    member.lastReadAt >= target.targetCreatedAt
  ) {
    return null;
  }
  if (target.targetMessageId === null) {
    return null;
  }

  // Preserve any concurrent incoming unread/mention deltas instead of absorbing them into the baseline.
  const deductedUnread = deducted
    ? deducted.unreadCount
    : Math.max(0, target.baselineUnreadCount - confirmedChannel.unreadCount);
  const deductedMention = deducted
    ? deducted.mentionCount
    : Math.max(0, target.baselineMainMentionCount - confirmedChannel.mainMentionCount);

  const nextCoveredUnread = Math.max(0, target.coveredUnreadCount - deductedUnread);
  const nextCoveredMention = Math.max(0, target.coveredMentionCount - deductedMention);
  const nextRemainingUnread = Math.max(0, confirmedChannel.unreadCount - nextCoveredUnread);
  const nextRemainingMention = Math.max(0, confirmedChannel.mainMentionCount - nextCoveredMention);

  return {
    ...target,
    baselineLastViewedAt: incomingViewedAt,
    baselineMainMentionCount: confirmedChannel.mainMentionCount,
    baselineUnreadCount: confirmedChannel.unreadCount,
    coveredMentionCount: nextCoveredMention,
    coveredUnreadCount: nextCoveredUnread,
    remainingMainMentionCount: nextRemainingMention,
    remainingMainUnreadCount: nextRemainingUnread,
  };
}

export class ChatReadReceiptController {
  private readonly clock: ReadReceiptClock;
  private readonly deps: ChatReadReceiptControllerDeps;
  private destroyed = false;
  private nextSendSequence = 0;
  private optimisticEntries = new Map<string, OptimisticChannelReadEntry>();
  private sessionUnreadSummaryRefresh: (() => Promise<void>) | null = null;
  private readonly slots = new Map<string, ChannelReadSlot>();
  private readonly subscribers = new Set<ChatReadReceiptSubscriber>();

  constructor(deps: ChatReadReceiptControllerDeps) {
    this.deps = deps;
    this.clock = deps.clock ?? defaultClock;
  }

  setSessionUnreadSummaryRefresh(refresher: (() => Promise<void>) | null) {
    this.sessionUnreadSummaryRefresh = refresher;
  }

  subscribe(subscriber: ChatReadReceiptSubscriber): () => void {
    this.subscribers.add(subscriber);
    subscriber.onOptimisticMapChange?.(this.optimisticEntries);
    return () => {
      this.subscribers.delete(subscriber);
    };
  }

  getOptimisticEntries(): ReadonlyMap<string, OptimisticChannelReadEntry> {
    return this.optimisticEntries;
  }

  getRetryAfter(channelId: string): number {
    return this.slots.get(channelId)?.retryAfter ?? 0;
  }

  hasPendingUnreadMutation(channelId: string): boolean {
    return (this.slots.get(channelId)?.pendingUnreadMutations ?? 0) > 0;
  }

  isManualUnreadSuppressed(channelId: string | null | undefined): boolean {
    if (!channelId) return false;
    return Boolean(this.slots.get(channelId)?.manualUnreadSuppressed);
  }

  onChannelOpen(channelId: string, channel: ChatChannel | null) {
    if (this.destroyed) return;
    const slot = this.getOrCreateSlot(channelId);
    slot.manualUnreadSuppressed = false;
    if (channel) {
      const userId = this.deps.getAuthSession().userId ?? undefined;
      const member = currentMembership(channel, userId);
      if (!isChannelReadStateNewer(slot.latestServerChannel, channel, userId)) {
        slot.latestServerChannel = channel;
        slot.lastKnownViewedAt = member?.lastViewedAt ?? slot.lastKnownViewedAt;
        slot.lastKnownReadAt = member?.lastReadAt ?? slot.lastKnownReadAt;
      }
    }
  }

  ensureRetryTimer(channelId: string): boolean {
    if (this.destroyed) return false;
    const slot = this.slots.get(channelId);
    if (!slot) return false;
    const now = this.clock.now();
    if (slot.retryAfter <= now) return false;
    if (slot.retryTimer === null) {
      slot.retryTimer = this.clock.setTimeout(() => {
        slot.retryTimer = null;
        if (this.destroyed) return;
        this.notifyRetryReady(channelId);
        void this.pumpChannel(channelId);
      }, slot.retryAfter - now);
    }
    return true;
  }

  reconcileServerChannels(channels: readonly ChatChannel[], activeChannelId?: string | null) {
    for (const channel of channels) {
      this.reconcileServerChannel(channel, channel.id === activeChannelId);
    }
  }

  reconcileServerChannel(channel: ChatChannel, seedIfMissing = false) {
    if (this.destroyed) return;
    let slot = this.slots.get(channel.id);
    if (!slot) {
      if (!seedIfMissing) return;
      slot = this.getOrCreateSlot(channel.id);
      const activeUserId = this.deps.getAuthSession().userId ?? undefined;
      const member = currentMembership(channel, activeUserId);
      slot.latestServerChannel = channel;
      slot.lastKnownViewedAt = member?.lastViewedAt ?? null;
      slot.lastKnownReadAt = member?.lastReadAt ?? null;
      return;
    }

    const activeUserId = this.deps.getAuthSession().userId ?? undefined;
    if (isChannelReadStateNewer(slot.latestServerChannel, channel, activeUserId)) {
      return;
    }

    const member = currentMembership(channel, activeUserId);
    const incomingViewedAt = member?.lastViewedAt ?? null;
    const incomingReadAt = member?.lastReadAt ?? null;
    const previousViewedAt = slot.lastKnownViewedAt;
    const previousReadAt = slot.lastKnownReadAt;
    const versionAdvanced = isViewedAtNewer(previousViewedAt, incomingViewedAt);
    const readCursorRegressed = Boolean(
      previousReadAt && (!incomingReadAt || incomingReadAt < previousReadAt),
    );
    const isManualUnreadOrRegression = Boolean(
      versionAdvanced && (member?.manuallyUnread || readCursorRegressed),
    );

    // An in-flight local mark-unread operation can claim AT MOST ONE server lastViewedAt version
    // (its own DB write); any second strictly newer manual-unread version (e.g. V7 after V5)
    // is unambiguously an external device action and must never be claimed as our own.
    const activeUnread = slot.activeUnreadOp;
    const isDuplicateConfirmedOwnUnread = Boolean(
      incomingViewedAt !== null &&
      slot.lastConfirmedOwnUnreadViewedAt === incomingViewedAt &&
      member?.manuallyUnread,
    );
    const canClaimForActiveUnread = Boolean(
      isManualUnreadOrRegression &&
      member?.manuallyUnread &&
      activeUnread !== null &&
      incomingViewedAt !== null &&
      (activeUnread.claimedViewedAt === null || activeUnread.claimedViewedAt === incomingViewedAt),
    );

    slot.latestServerChannel = channel;
    slot.lastKnownViewedAt = incomingViewedAt ?? slot.lastKnownViewedAt;
    slot.lastKnownReadAt = incomingReadAt;

    if (isDuplicateConfirmedOwnUnread) {
      this.syncOptimisticEntryForSlot(channel.id, slot);
      return;
    }

    if (canClaimForActiveUnread && activeUnread) {
      activeUnread.claimedViewedAt = incomingViewedAt;
      if (activeUnread.supersededByLocalAction) {
        // Own mark-unread realtime snapshot arrived after a newer local clear-all or valid send
        // already superseded it: preserve newer intent and rebase queued ops onto this version.
        this.rebaseQueuedTargetsOnVersionOnly(slot, channel, incomingViewedAt);
        this.syncOptimisticEntryForSlot(channel.id, slot);
        return;
      }
      // Own active mark-unread confirmed via realtime before HTTP response: keep suppression
      // active and cancel stale pre-unread targets without wiping newer post-unread sends.
      this.clearTimers(slot);
      slot.coalesceTarget = null;
      slot.queuedReadTarget = null;
      slot.manualUnreadSuppressed = true;
      this.syncOptimisticEntryForSlot(channel.id, slot);
      return;
    }

    if (isManualUnreadOrRegression) {
      // External higher-version manual unread or read-cursor regression is a hard invalidation boundary:
      // invalidate pending/queued auto-reads, queued clear-all ops, and in-flight send tokens, and
      // suppress automatic re-sampling until an explicit new reading intent occurs.
      slot.epoch += 1;
      this.clearTimers(slot);
      slot.coalesceTarget = null;
      slot.queuedReadTarget = null;
      slot.pendingSends.clear();
      slot.manualUnreadSuppressed = true;
      this.syncOptimisticEntryForSlot(channel.id, slot);
      return;
    }

    // Forward read-state advance (e.g. our own read.changed realtime refresh arriving before HTTP
    // returns, or another device reading forward): preserve and rebase higher unsent watermarks!
    let deductedFromInFlight: { mentionCount: number; unreadCount: number } | null = null;
    const inFlight = slot.inFlightReadTarget;
    if (
      versionAdvanced &&
      inFlight &&
      inFlight.epoch === slot.epoch &&
      !inFlight.alreadyAccountedForInRebase &&
      inFlight.targetCreatedAt !== null &&
      incomingReadAt !== null &&
      incomingReadAt >= inFlight.targetCreatedAt
    ) {
      inFlight.alreadyAccountedForInRebase = true;
      deductedFromInFlight = {
        mentionCount: inFlight.coveredMentionCount,
        unreadCount: inFlight.coveredUnreadCount,
      };
    }

    if (slot.coalesceTarget && slot.coalesceTarget.epoch === slot.epoch) {
      const rebased = rebaseTargetOnForwardChannel(slot.coalesceTarget, channel, deductedFromInFlight);
      slot.coalesceTarget = rebased;
      if (!rebased) this.clearCoalesceTimer(slot);
    }

    if (slot.queuedReadTarget && slot.queuedReadTarget.epoch === slot.epoch) {
      slot.queuedReadTarget = rebaseTargetOnForwardChannel(slot.queuedReadTarget, channel, deductedFromInFlight);
    }

    if (versionAdvanced) {
      this.rebaseExplicitClearOpsOnForwardChannel(slot, channel, incomingViewedAt);
      this.rebasePendingSendsOnForwardChannel(slot, channel, incomingViewedAt, deductedFromInFlight);
    }

    this.syncOptimisticEntryForSlot(channel.id, slot);
  }

  commitReadTarget(input: ReadReceiptTargetInput, options: { immediate: boolean }) {
    if (this.destroyed) return;
    const sessionSnapshot = this.deps.getAuthSession();
    const slot = this.getOrCreateSlot(input.channelId);
    if (slot.lastKnownViewedAt === null && input.baselineLastViewedAt !== null) {
      slot.lastKnownViewedAt = input.baselineLastViewedAt;
    }

    const coveredUnreadCount = input.coveredUnreadCount ??
      Math.max(0, input.baselineUnreadCount - input.remainingMainUnreadCount);
    const coveredMentionCount = input.coveredMentionCount ??
      Math.max(0, input.baselineMainMentionCount - input.remainingMainMentionCount);

    const target: BoundReadReceiptTarget = {
      ...input,
      alreadyAccountedForInRebase: false,
      backgroundRetryBudget: 1,
      coveredMentionCount,
      coveredUnreadCount,
      epoch: slot.epoch,
      sessionSnapshot,
    };

    if (!this.isTargetExecutable(slot, target)) return;

    const currentEpochHighWater = this.currentEpochHighWater(slot);
    if (currentEpochHighWater && !isReadTargetNewer(currentEpochHighWater, target)) {
      if (options.immediate && slot.coalesceTarget && slot.coalesceTarget.epoch === slot.epoch) {
        this.flushChannel(input.channelId);
      }
      return;
    }

    const sameEpochInFlight = slot.inFlightReadTarget?.epoch === slot.epoch ? slot.inFlightReadTarget : null;
    if (slot.pumpRunning || sameEpochInFlight) {
      this.clearCoalesceTimer(slot);
      slot.coalesceTarget = null;
      slot.queuedReadTarget = target;
      this.syncOptimisticEntryForSlot(input.channelId, slot);
      void this.pumpChannel(input.channelId);
      return;
    }

    if (options.immediate) {
      this.clearCoalesceTimer(slot);
      slot.coalesceTarget = null;
      slot.queuedReadTarget = target;
      this.syncOptimisticEntryForSlot(input.channelId, slot);
      void this.pumpChannel(input.channelId);
      return;
    }

    slot.coalesceTarget = target;
    this.setOptimisticEntry(input.channelId, toOptimisticEntry(target, "coalescing", slot.inFlightReadTarget));
    if (slot.coalesceTimer === null) {
      slot.coalesceTimer = this.clock.setTimeout(() => {
        slot.coalesceTimer = null;
        this.promoteCoalescedTarget(input.channelId);
      }, chatReadReceiptCoalesceMs);
    }
  }

  flushChannel(channelId: string | null | undefined) {
    if (this.destroyed || !channelId) return;
    const slot = this.slots.get(channelId);
    if (!slot) return;
    this.clearCoalesceTimer(slot);
    this.promoteCoalescedTarget(channelId);
  }

  flushAllForPageLeave() {
    if (this.destroyed) return;
    for (const [channelId, slot] of this.slots.entries()) {
      this.clearCoalesceTimer(slot);
      this.promoteCoalescedTarget(channelId);
    }
  }

  beginMainMessageSend(input: {
    anchor: UnreadAnchor | null;
    channel: ChatChannel | null;
    channelId: string;
    sendId?: string;
    showsOverlay?: boolean;
  }): MainMessageSendReadToken {
    const sessionSnapshot = this.deps.getAuthSession();
    const slot = this.getOrCreateSlot(input.channelId);
    const sendId = input.sendId ?? `send-${++this.nextSendSequence}`;
    const sendEpoch = slot.epoch;
    if (this.destroyed) {
      return { channelId: input.channelId, sendEpoch, sendId, sessionSnapshot };
    }

    const baseline = this.readBaseline(
      input.channel ?? slot.latestServerChannel,
      input.anchor,
      sessionSnapshot.userId ?? undefined,
    );
    if (slot.lastKnownViewedAt === null && baseline.baselineLastViewedAt !== null) {
      slot.lastKnownViewedAt = baseline.baselineLastViewedAt;
    }

    const hadPendingUnread = slot.pendingUnreadMutations > 0;
    const hasUnread = Boolean(input.anchor && (input.anchor.unreadCount > 0 || input.anchor.manuallyUnread));
    const showsOverlay = Boolean((input.showsOverlay ?? true) && (hasUnread || hadPendingUnread));

    const record: PendingSendRecord = {
      baselineLastViewedAt: baseline.baselineLastViewedAt,
      baselineMainMentionCount: baseline.baselineMainMentionCount,
      baselineUnreadCount: baseline.baselineUnreadCount,
      epoch: sendEpoch,
      sendId,
      sessionSnapshot,
      showsOverlay,
    };
    slot.pendingSends.set(sendId, record);

    if (showsOverlay) {
      // Do NOT clear slot.retryAfter or slot.retryTimer before the send actually succeeds on
      // server, otherwise a failed send would strand a backoff-waiting queued watermark.
      this.syncOptimisticEntryForSlot(input.channelId, slot);
    }

    return { channelId: input.channelId, sendEpoch, sendId, sessionSnapshot };
  }

  completeMainMessageSend(input: {
    anchor: UnreadAnchor | null;
    channel: ChatChannel | null;
    channelId: string;
    responseChannel?: ChatChannel | null;
    sentMessage: ChatMessage;
    token: MainMessageSendReadToken;
  }): boolean {
    if (this.destroyed || input.sentMessage.rootMessageId) return false;
    if (input.token.channelId !== input.channelId) return false;
    if (!this.deps.isAuthSessionCurrent(input.token.sessionSnapshot)) return false;

    const slot = this.slots.get(input.channelId);
    if (!slot) return false;

    // Ingest responseChannel BEFORE validating the token so any external higher-version
    // manual unread carried by the send response invalidates this stale send first!
    if (input.responseChannel) {
      this.reconcileServerChannel(input.responseChannel);
    }

    const record = slot.pendingSends.get(input.token.sendId);
    slot.pendingSends.delete(input.token.sendId);

    // Reject stale send completions that were invalidated by a later manual unread,
    // external higher-version manual unread, or clear-all operation.
    if (!record || record.epoch !== slot.epoch || input.token.sendEpoch !== slot.epoch) {
      this.syncOptimisticEntryForSlot(input.channelId, slot);
      return false;
    }

    const userId = input.token.sessionSnapshot.userId ?? undefined;
    const responseChannel = input.responseChannel ?? null;
    const currentChannel = responseChannel && !isChannelReadStateNewer(slot.latestServerChannel, responseChannel, userId)
      ? responseChannel
      : (input.channel ?? slot.latestServerChannel);
    const hadPendingUnread = slot.pendingUnreadMutations > 0;
    const hasUnread = Boolean(
      (input.anchor && (input.anchor.unreadCount > 0 || input.anchor.manuallyUnread)) ||
      (currentChannel && (currentChannel.unreadCount > 0 || currentMembership(currentChannel, userId)?.manuallyUnread)),
    );
    if (!hasUnread && !hadPendingUnread && !record.showsOverlay) {
      this.syncOptimisticEntryForSlot(input.channelId, slot);
      return false;
    }

    // Valid, accepted main message send clears manual-unread suppression for this channel and
    // marks older pending mark-unread operations superseded WITHOUT bumping slot.epoch (so
    // sibling sends created after the same mark-unread remain valid and converge to highest).
    slot.manualUnreadSuppressed = false;
    if (hadPendingUnread) {
      if (slot.activeUnreadOp && slot.activeUnreadOp.epoch <= slot.epoch) {
        slot.activeUnreadOp.supersededByLocalAction = true;
      }
      for (const op of slot.explicitOps) {
        if (op.kind === "mark-unread" && op.epoch <= slot.epoch) {
          op.cancelled = true;
        }
      }
      this.clearCoalesceTimer(slot);
      slot.coalesceTarget = null;
    }

    const currentBaseline = this.readBaseline(currentChannel, input.anchor, userId);
    // When multiple snapshots share the same lastViewedAt (e.g. realtime bootstrap + send response),
    // use the highest unread/mention counts so concurrent incoming messages are never hidden.
    let observedUnreadCount = currentBaseline.baselineUnreadCount;
    let observedMainMentionCount = currentBaseline.baselineMainMentionCount;
    for (const candidateChannel of [input.channel, responseChannel, slot.latestServerChannel]) {
      if (!candidateChannel) continue;
      const candidateViewedAt = currentMembership(candidateChannel, userId)?.lastViewedAt ?? null;
      if (candidateViewedAt === currentBaseline.baselineLastViewedAt) {
        observedUnreadCount = Math.max(observedUnreadCount, candidateChannel.unreadCount);
        observedMainMentionCount = Math.max(observedMainMentionCount, candidateChannel.mainMentionCount);
      }
    }

    const extraSinceSendStart = Math.max(0, observedUnreadCount - record.baselineUnreadCount);
    const extraMentionSinceSendStart = Math.max(0, observedMainMentionCount - record.baselineMainMentionCount);
    const coveredUnreadCount = Math.max(0, observedUnreadCount - extraSinceSendStart);
    const coveredMentionCount = Math.max(0, observedMainMentionCount - extraMentionSinceSendStart);

    const target: BoundReadReceiptTarget = {
      alreadyAccountedForInRebase: false,
      backgroundRetryBudget: 1,
      baselineLastViewedAt: currentBaseline.baselineLastViewedAt,
      baselineMainMentionCount: observedMainMentionCount,
      baselineUnreadCount: observedUnreadCount,
      channelId: input.channelId,
      clearsAllMainUnread: extraSinceSendStart === 0,
      clearsThreads: false,
      coveredMentionCount,
      coveredUnreadCount,
      epoch: slot.epoch,
      remainingMainMentionCount: extraMentionSinceSendStart,
      remainingMainUnreadCount: extraSinceSendStart,
      sessionSnapshot: input.token.sessionSnapshot,
      targetCreatedAt: input.sentMessage.createdAt,
      targetMessageId: input.sentMessage.id,
    };

    const currentEpochHighWater = this.currentEpochHighWater(slot);
    if (currentEpochHighWater && !isReadTargetNewer(currentEpochHighWater, target)) {
      // Do NOT clear slot.retryAfter / slot.retryTimer when a higher watermark already owns
      // the channel; preserve its backoff timer and ensure it still has an active executor!
      this.syncOptimisticEntryForSlot(input.channelId, slot);
      if (slot.queuedReadTarget && this.isTargetExecutable(slot, slot.queuedReadTarget)) {
        if (!this.ensureRetryTimer(input.channelId) && !slot.pumpRunning) {
          void this.pumpChannel(input.channelId);
        }
      }
      return true;
    }

    slot.retryAfter = 0;
    this.clearRetryTimer(slot);
    this.clearCoalesceTimer(slot);
    slot.coalesceTarget = null;
    slot.queuedReadTarget = target;
    this.syncOptimisticEntryForSlot(input.channelId, slot);
    void this.pumpChannel(input.channelId);
    return true;
  }

  failMainMessageSend(channelId: string, token: MainMessageSendReadToken) {
    if (this.destroyed || token.channelId !== channelId) return;
    if (!this.deps.isAuthSessionCurrent(token.sessionSnapshot)) return;
    const slot = this.slots.get(channelId);
    if (!slot) return;
    if (!slot.pendingSends.delete(token.sendId)) return;
    this.syncOptimisticEntryForSlot(channelId, slot);
    // Guarantee any remaining executable queued watermark still has either a retry timer or active pump.
    if (slot.queuedReadTarget && this.isTargetExecutable(slot, slot.queuedReadTarget)) {
      if (!this.ensureRetryTimer(channelId) && !slot.pumpRunning) {
        void this.pumpChannel(channelId);
      }
    }
  }

  clearChannelUnread(input: {
    anchor: UnreadAnchor | null;
    channel: ChatChannel | null;
    channelId: string;
  }): Promise<void> {
    if (this.destroyed) return Promise.resolve();
    const sessionSnapshot = this.deps.getAuthSession();
    const slot = this.getOrCreateSlot(input.channelId);
    slot.epoch += 1;
    const capturedEpoch = slot.epoch;
    if (slot.activeUnreadOp && slot.activeUnreadOp.epoch < capturedEpoch) {
      slot.activeUnreadOp.supersededByLocalAction = true;
    }
    for (const op of slot.explicitOps) {
      if (op.kind === "mark-unread" && op.epoch < capturedEpoch) {
        op.cancelled = true;
      }
    }
    this.clearTimers(slot);
    slot.coalesceTarget = null;
    slot.queuedReadTarget = null;
    slot.pendingSends.clear();
    slot.manualUnreadSuppressed = false;
    slot.retryAfter = 0;

    const baseline = this.readBaseline(
      input.channel ?? slot.latestServerChannel,
      input.anchor,
      sessionSnapshot.userId ?? undefined,
    );
    if (slot.lastKnownViewedAt === null && baseline.baselineLastViewedAt !== null) {
      slot.lastKnownViewedAt = baseline.baselineLastViewedAt;
    }
    const target: BoundReadReceiptTarget = {
      ...baseline,
      alreadyAccountedForInRebase: false,
      backgroundRetryBudget: 0,
      channelId: input.channelId,
      clearsAllMainUnread: true,
      clearsThreads: true,
      coveredMentionCount: baseline.baselineMainMentionCount,
      coveredUnreadCount: baseline.baselineUnreadCount,
      epoch: capturedEpoch,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 0,
      sessionSnapshot,
      targetCreatedAt: null,
      targetMessageId: null,
    };

    slot.explicitOps.push({
      baselineLastViewedAt: baseline.baselineLastViewedAt,
      epoch: capturedEpoch,
      kind: "clear-all",
      sessionSnapshot,
      target,
    });
    this.syncOptimisticEntryForSlot(input.channelId, slot);
    return this.pumpChannel(input.channelId);
  }

  markUnread(channelId: string, messageId?: string): Promise<void> {
    if (this.destroyed) return Promise.resolve();
    const sessionSnapshot = this.deps.getAuthSession();
    const slot = this.getOrCreateSlot(channelId);
    slot.epoch += 1;
    const capturedEpoch = slot.epoch;
    this.clearTimers(slot);
    slot.coalesceTarget = null;
    slot.queuedReadTarget = null;
    slot.pendingSends.clear();
    slot.manualUnreadSuppressed = true;
    slot.retryAfter = 0;
    slot.pendingUnreadMutations += 1;
    this.setOptimisticEntry(channelId, null);

    slot.explicitOps.push({
      cancelled: false,
      epoch: capturedEpoch,
      kind: "mark-unread",
      messageId,
      sessionSnapshot,
    });
    return this.pumpChannel(channelId);
  }

  resetForUserChange() {
    for (const slot of this.slots.values()) {
      slot.epoch += 1;
      this.clearTimers(slot);
      slot.activeUnreadOp = null;
      slot.coalesceTarget = null;
      slot.queuedReadTarget = null;
      slot.pendingSends.clear();
      slot.manualUnreadSuppressed = false;
      slot.explicitOps = [];
      slot.pendingUnreadMutations = 0;
      slot.inFlightReadTarget = null;
    }
    this.slots.clear();
    if (this.optimisticEntries.size > 0) {
      this.optimisticEntries = new Map();
      this.notifyOptimisticMapChange(this.optimisticEntries);
    }
  }

  destroyForSessionEnd() {
    this.destroyed = true;
    this.sessionUnreadSummaryRefresh = null;
    this.resetForUserChange();
    this.subscribers.clear();
  }

  /**
   * Page-leave helper for standalone controller instances used directly in tests:
   * flushes same-session observed progress while keeping bounded background retry alive
   * until the auth session changes or destroyForSessionEnd() is called.
   */
  dispose() {
    this.flushAllForPageLeave();
  }

  private rebaseExplicitClearOpsOnForwardChannel(
    slot: ChannelReadSlot,
    channel: ChatChannel,
    incomingViewedAt: string | null,
  ) {
    for (const op of slot.explicitOps) {
      if (op.kind !== "clear-all" || op.epoch !== slot.epoch) continue;
      if (isViewedAtNewer(op.baselineLastViewedAt, incomingViewedAt)) {
        op.baselineLastViewedAt = incomingViewedAt;
        op.target = {
          ...op.target,
          baselineLastViewedAt: incomingViewedAt,
          baselineMainMentionCount: channel.mainMentionCount,
          baselineUnreadCount: channel.unreadCount,
        };
      }
    }
  }

  private rebaseQueuedTargetsOnVersionOnly(
    slot: ChannelReadSlot,
    channel: ChatChannel,
    incomingViewedAt: string | null,
  ) {
    if (slot.queuedReadTarget && slot.queuedReadTarget.epoch === slot.epoch) {
      slot.queuedReadTarget = {
        ...slot.queuedReadTarget,
        baselineLastViewedAt: incomingViewedAt,
        baselineMainMentionCount: channel.mainMentionCount,
        baselineUnreadCount: channel.unreadCount,
      };
    }
    this.rebaseExplicitClearOpsOnForwardChannel(slot, channel, incomingViewedAt);
    this.rebasePendingSendsOnForwardChannel(slot, channel, incomingViewedAt, { mentionCount: 0, unreadCount: 0 });
  }

  private rebasePendingSendsOnForwardChannel(
    slot: ChannelReadSlot,
    channel: ChatChannel,
    incomingViewedAt: string | null,
    deducted: { mentionCount: number; unreadCount: number } | null,
  ) {
    if (slot.pendingSends.size === 0) return;
    for (const [sendId, record] of slot.pendingSends.entries()) {
      if (!this.deps.isAuthSessionCurrent(record.sessionSnapshot) || record.epoch !== slot.epoch) {
        slot.pendingSends.delete(sendId);
        continue;
      }
      if (isViewedAtNewer(record.baselineLastViewedAt, incomingViewedAt)) {
        const deductedUnread = deducted
          ? deducted.unreadCount
          : Math.max(0, record.baselineUnreadCount - channel.unreadCount);
        const deductedMention = deducted
          ? deducted.mentionCount
          : Math.max(0, record.baselineMainMentionCount - channel.mainMentionCount);
        slot.pendingSends.set(sendId, {
          ...record,
          baselineLastViewedAt: incomingViewedAt,
          baselineMainMentionCount: Math.max(0, record.baselineMainMentionCount - deductedMention),
          baselineUnreadCount: Math.max(0, record.baselineUnreadCount - deductedUnread),
        });
      }
    }
  }

  private getOrCreateSlot(channelId: string): ChannelReadSlot {
    let slot = this.slots.get(channelId);
    if (!slot) {
      slot = createChannelReadSlot();
      this.slots.set(channelId, slot);
    }
    return slot;
  }

  private readBaseline(
    channel: ChatChannel | null,
    anchor: UnreadAnchor | null,
    userId?: string,
  ) {
    const member = currentMembership(channel, userId);
    return {
      baselineLastViewedAt: member?.lastViewedAt ?? null,
      baselineMainMentionCount: anchor?.mainMentionCount ?? channel?.mainMentionCount ?? 0,
      baselineUnreadCount: anchor?.unreadCount ?? channel?.unreadCount ?? 0,
    };
  }

  private clearCoalesceTimer(slot: ChannelReadSlot) {
    if (slot.coalesceTimer !== null) {
      this.clock.clearTimeout(slot.coalesceTimer);
      slot.coalesceTimer = null;
    }
  }

  private clearRetryTimer(slot: ChannelReadSlot) {
    if (slot.retryTimer !== null) {
      this.clock.clearTimeout(slot.retryTimer);
      slot.retryTimer = null;
    }
  }

  private clearTimers(slot: ChannelReadSlot) {
    this.clearCoalesceTimer(slot);
    this.clearRetryTimer(slot);
  }

  private isSupersededByChannel(channel: ChatChannel, target: BoundReadReceiptTarget): boolean {
    return isOptimisticReadSupersededByServer(
      channel,
      toOptimisticEntry(target, "inFlight"),
      target.sessionSnapshot.userId ?? undefined,
    );
  }

  private isTargetExecutable(slot: ChannelReadSlot, target: BoundReadReceiptTarget): boolean {
    if (this.destroyed) return false;
    if (target.epoch !== slot.epoch) return false;
    if (!this.deps.isAuthSessionCurrent(target.sessionSnapshot)) return false;
    if (slot.latestServerChannel && this.isSupersededByChannel(slot.latestServerChannel, target)) {
      return false;
    }
    return true;
  }

  private currentEpochHighWater(slot: ChannelReadSlot): BoundReadReceiptTarget | null {
    if (slot.queuedReadTarget && slot.queuedReadTarget.epoch === slot.epoch) {
      return slot.queuedReadTarget;
    }
    if (slot.coalesceTarget && slot.coalesceTarget.epoch === slot.epoch) {
      return slot.coalesceTarget;
    }
    if (slot.inFlightReadTarget && slot.inFlightReadTarget.epoch === slot.epoch) {
      return slot.inFlightReadTarget;
    }
    return null;
  }

  private promoteCoalescedTarget(channelId: string) {
    const slot = this.slots.get(channelId);
    if (!slot) return;
    const pending = slot.coalesceTarget;
    slot.coalesceTarget = null;
    if (!pending) return;

    if (!this.isTargetExecutable(slot, pending)) {
      this.syncOptimisticEntryForSlot(channelId, slot);
      return;
    }

    const existingQueued = slot.queuedReadTarget?.epoch === slot.epoch ? slot.queuedReadTarget : null;
    if (!existingQueued || isReadTargetNewer(existingQueued, pending)) {
      slot.queuedReadTarget = pending;
    }
    this.syncOptimisticEntryForSlot(channelId, slot);
    void this.pumpChannel(channelId);
  }

  private notifyOptimisticMapChange(entries: ReadonlyMap<string, OptimisticChannelReadEntry>) {
    this.deps.onOptimisticMapChange?.(entries);
    for (const subscriber of this.subscribers) {
      subscriber.onOptimisticMapChange?.(entries);
    }
  }

  private notifyChannelUpdate(channel: ChatChannel) {
    this.deps.onChannelUpdate?.(channel);
    for (const subscriber of this.subscribers) {
      subscriber.onChannelUpdate?.(channel);
    }
  }

  private notifyManualUnreadConfirmed(channel: ChatChannel, sessionSnapshot: AuthSessionSnapshot) {
    this.deps.onManualUnreadConfirmed?.(channel, sessionSnapshot);
    for (const subscriber of this.subscribers) {
      subscriber.onManualUnreadConfirmed?.(channel, sessionSnapshot);
    }
  }

  private notifyManualUnreadFailed(channelId: string, error: unknown, sessionSnapshot: AuthSessionSnapshot) {
    this.deps.onManualUnreadFailed?.(channelId, error, sessionSnapshot);
    for (const subscriber of this.subscribers) {
      subscriber.onManualUnreadFailed?.(channelId, error, sessionSnapshot);
    }
  }

  private notifyMessage(message: string) {
    this.deps.onNotify?.(message);
    for (const subscriber of this.subscribers) {
      subscriber.onNotify?.(message);
    }
  }

  private notifyReadCycleSettled(channelId: string, sessionSnapshot: AuthSessionSnapshot) {
    this.deps.onReadCycleSettled?.(channelId, sessionSnapshot);
    for (const subscriber of this.subscribers) {
      subscriber.onReadCycleSettled?.(channelId, sessionSnapshot);
    }
  }

  private notifyReadResponseConfirmed(channel: ChatChannel, sessionSnapshot: AuthSessionSnapshot) {
    this.deps.onReadResponseConfirmed?.(channel, sessionSnapshot);
    for (const subscriber of this.subscribers) {
      subscriber.onReadResponseConfirmed?.(channel, sessionSnapshot);
    }
  }

  private notifyRetryReady(channelId: string) {
    this.deps.onRetryReady?.(channelId);
    for (const subscriber of this.subscribers) {
      subscriber.onRetryReady?.(channelId);
    }
  }

  private triggerUnreadSummaryRefresh() {
    const tasks: Array<Promise<void>> = [];
    if (this.deps.onUnreadSummaryRefresh) {
      tasks.push(this.deps.onUnreadSummaryRefresh().catch(() => undefined));
    }
    let subscriberRefreshed = false;
    for (const subscriber of this.subscribers) {
      if (subscriber.onUnreadSummaryRefresh) {
        subscriberRefreshed = true;
        tasks.push(subscriber.onUnreadSummaryRefresh().catch(() => undefined));
      }
    }
    if (!subscriberRefreshed && this.sessionUnreadSummaryRefresh) {
      tasks.push(this.sessionUnreadSummaryRefresh().catch(() => undefined));
    }
    void Promise.all(tasks);
  }

  private setOptimisticEntry(channelId: string, entry: OptimisticChannelReadEntry | null) {
    if (this.destroyed) return;
    const existing = this.optimisticEntries.get(channelId);
    if (entry === null) {
      if (!existing) return;
      const next = new Map(this.optimisticEntries);
      next.delete(channelId);
      this.optimisticEntries = next;
      this.notifyOptimisticMapChange(next);
      return;
    }
    if (isSameOptimisticEntry(existing, entry)) return;
    const next = new Map(this.optimisticEntries);
    next.set(channelId, entry);
    this.optimisticEntries = next;
    this.notifyOptimisticMapChange(next);
  }

  private latestOverlayPendingSend(slot: ChannelReadSlot): PendingSendRecord | null {
    let chosen: PendingSendRecord | null = null;
    for (const [sendId, record] of slot.pendingSends.entries()) {
      if (!this.deps.isAuthSessionCurrent(record.sessionSnapshot) || record.epoch !== slot.epoch) {
        slot.pendingSends.delete(sendId);
        continue;
      }
      if (!record.showsOverlay) continue;
      chosen = record;
    }
    return chosen;
  }

  private syncOptimisticEntryForSlot(channelId: string, slot: ChannelReadSlot) {
    // Active queued explicit clear-all takes highest display priority (including while
    // waiting behind an earlier in-flight partial read whose realtime snapshot already arrived).
    const queuedClearAll = slot.explicitOps.find(
      (op): op is Extract<QueuedChannelOperation, { kind: "clear-all" }> =>
        op.kind === "clear-all" && op.epoch === slot.epoch && this.isTargetExecutable(slot, op.target),
    );
    if (queuedClearAll) {
      this.setOptimisticEntry(
        channelId,
        toOptimisticEntry(queuedClearAll.target, "inFlight", slot.inFlightReadTarget),
      );
      return;
    }

    const inBackoff = slot.retryAfter > this.clock.now();
    const queued = !inBackoff && slot.queuedReadTarget && this.isTargetExecutable(slot, slot.queuedReadTarget)
      ? slot.queuedReadTarget
      : null;
    if (queued) {
      this.setOptimisticEntry(channelId, toOptimisticEntry(queued, "inFlight", slot.inFlightReadTarget));
      return;
    }
    const coalescing = !inBackoff && slot.coalesceTarget && this.isTargetExecutable(slot, slot.coalesceTarget)
      ? slot.coalesceTarget
      : null;
    if (coalescing) {
      this.setOptimisticEntry(channelId, toOptimisticEntry(coalescing, "coalescing", slot.inFlightReadTarget));
      return;
    }
    const inFlight = slot.inFlightReadTarget && this.isTargetExecutable(slot, slot.inFlightReadTarget)
      ? slot.inFlightReadTarget
      : null;
    if (inFlight) {
      this.setOptimisticEntry(channelId, toOptimisticEntry(inFlight, "inFlight"));
      return;
    }
    const activeSend = this.latestOverlayPendingSend(slot);
    if (activeSend) {
      const entry = toPendingSendOptimisticEntry(channelId, activeSend);
      const serverChannel = slot.latestServerChannel;
      const superseded = Boolean(
        serverChannel &&
        isOptimisticReadSupersededByServer(
          serverChannel,
          entry,
          activeSend.sessionSnapshot.userId ?? undefined,
        ),
      );
      if (!superseded) {
        this.setOptimisticEntry(channelId, entry);
        return;
      }
    }
    this.setOptimisticEntry(channelId, null);
  }

  private async pumpChannel(channelId: string): Promise<void> {
    if (this.destroyed) return;
    const slot = this.slots.get(channelId);
    if (!slot || slot.pumpRunning) return;
    slot.pumpRunning = true;

    try {
      while (!this.destroyed) {
        if (slot.explicitOps.length > 0) {
          const op = slot.explicitOps.shift()!;
          await this.executeExplicitOp(channelId, slot, op);
          continue;
        }

        const target = slot.queuedReadTarget;
        if (!target) break;

        if (!this.isTargetExecutable(slot, target)) {
          slot.queuedReadTarget = null;
          this.syncOptimisticEntryForSlot(channelId, slot);
          continue;
        }

        const now = this.clock.now();
        if (slot.retryAfter > now) {
          this.ensureRetryTimer(channelId);
          break;
        }

        slot.queuedReadTarget = null;
        await this.executeReadTarget(channelId, slot, target);
      }
    } finally {
      slot.pumpRunning = false;
      if (!this.destroyed) {
        const hasMoreWork =
          slot.explicitOps.length > 0 ||
          Boolean(slot.queuedReadTarget && this.isTargetExecutable(slot, slot.queuedReadTarget) && slot.retryAfter <= this.clock.now());
        if (hasMoreWork) {
          void this.pumpChannel(channelId);
        }
      }
    }
  }

  private async executeExplicitOp(
    channelId: string,
    slot: ChannelReadSlot,
    op: QueuedChannelOperation,
  ): Promise<void> {
    if (op.kind === "mark-unread") {
      const activeUnread: ActiveUnreadOperation = {
        claimedViewedAt: null,
        epoch: op.epoch,
        supersededByLocalAction: false,
      };
      try {
        if (
          this.destroyed ||
          op.cancelled ||
          op.epoch !== slot.epoch ||
          !this.deps.isAuthSessionCurrent(op.sessionSnapshot)
        ) {
          return;
        }
        slot.activeUnreadOp = activeUnread;
        const response = await this.deps.setChannelUnread(
          op.messageId ? { channelId, messageId: op.messageId } : { channelId },
        );
        if (this.destroyed || !this.deps.isAuthSessionCurrent(op.sessionSnapshot)) {
          return;
        }

        const userId = op.sessionSnapshot.userId ?? undefined;
        const member = currentMembership(response.channel, userId);
        const responseViewedAt = member?.lastViewedAt ?? null;
        const responseNotStale = !isChannelReadStateNewer(slot.latestServerChannel, response.channel, userId);

        // Even when a newer local send or clear-all superseded this mark-unread while it was
        // awaiting HTTP, record the confirmed own version so a late duplicate realtime snapshot
        // of the same V5 is never misclassified as a brand-new external manual unread!
        const superseded = op.cancelled || activeUnread.supersededByLocalAction || op.epoch !== slot.epoch;
        if (superseded) {
          if (member?.manuallyUnread && responseViewedAt) {
            if (activeUnread.claimedViewedAt === null || activeUnread.claimedViewedAt === responseViewedAt) {
              activeUnread.claimedViewedAt = responseViewedAt;
              slot.lastConfirmedOwnUnreadViewedAt = responseViewedAt;
              if (responseNotStale) {
                slot.latestServerChannel = response.channel;
                slot.lastKnownViewedAt = responseViewedAt;
                slot.lastKnownReadAt = member.lastReadAt ?? null;
                this.rebaseQueuedTargetsOnVersionOnly(slot, response.channel, responseViewedAt);
                this.syncOptimisticEntryForSlot(channelId, slot);
              }
            } else if (responseNotStale) {
              // Response carries a DIFFERENT newer manual-unread version than our already-claimed V5!
              slot.activeUnreadOp = null;
              this.reconcileServerChannel(response.channel);
              this.notifyChannelUpdate(response.channel);
              this.notifyManualUnreadConfirmed(response.channel, op.sessionSnapshot);
            }
          }
          return;
        }

        if (member?.manuallyUnread && responseViewedAt) {
          if (activeUnread.claimedViewedAt === null || activeUnread.claimedViewedAt === responseViewedAt) {
            activeUnread.claimedViewedAt = responseViewedAt;
            slot.lastConfirmedOwnUnreadViewedAt = responseViewedAt;
          }
        }
        if (responseNotStale) {
          slot.latestServerChannel = response.channel;
          slot.lastKnownViewedAt = responseViewedAt ?? slot.lastKnownViewedAt;
          slot.lastKnownReadAt = member?.lastReadAt ?? null;
        }
        this.triggerUnreadSummaryRefresh();
        this.notifyChannelUpdate(response.channel);
        this.notifyManualUnreadConfirmed(response.channel, op.sessionSnapshot);
      } catch (error) {
        if (
          this.destroyed ||
          op.cancelled ||
          activeUnread.supersededByLocalAction ||
          op.epoch !== slot.epoch ||
          !this.deps.isAuthSessionCurrent(op.sessionSnapshot)
        ) {
          return;
        }
        slot.manualUnreadSuppressed = false;
        this.notifyManualUnreadFailed(channelId, error, op.sessionSnapshot);
      } finally {
        if (slot.activeUnreadOp === activeUnread) {
          slot.activeUnreadOp = null;
        }
        slot.pendingUnreadMutations = Math.max(0, slot.pendingUnreadMutations - 1);
      }
      return;
    }

    // op.kind === "clear-all"
    if (this.destroyed || op.epoch !== slot.epoch || !this.deps.isAuthSessionCurrent(op.sessionSnapshot)) {
      return;
    }
    if (slot.latestServerChannel && this.isSupersededByChannel(slot.latestServerChannel, op.target)) {
      this.syncOptimisticEntryForSlot(channelId, slot);
      return;
    }
    slot.inFlightReadTarget = op.target;
    this.setOptimisticEntry(channelId, toOptimisticEntry(op.target, "inFlight"));
    try {
      const response = await this.deps.markChannelRead(channelId, { includeThreads: true });
      if (this.destroyed || !this.deps.isAuthSessionCurrent(op.sessionSnapshot)) {
        return;
      }
      const userId = op.sessionSnapshot.userId ?? undefined;
      const member = currentMembership(response.channel, userId);
      const responseNotStale = !isChannelReadStateNewer(slot.latestServerChannel, response.channel, userId);
      if (op.epoch !== slot.epoch) {
        // Stale op cannot commit its own completion, but still ingest any newer server fact
        // (such as an external manual unread carried by response.channel).
        if (responseNotStale) {
          this.reconcileServerChannel(response.channel);
          this.notifyChannelUpdate(response.channel);
          if (member?.manuallyUnread) {
            this.notifyManualUnreadConfirmed(response.channel, op.sessionSnapshot);
          }
        }
        return;
      }
      const concurrentExternalManualUnread = Boolean(
        responseNotStale &&
        member?.manuallyUnread &&
        isViewedAtNewer(op.baselineLastViewedAt, member.lastViewedAt ?? null),
      );
      if (responseNotStale) {
        slot.latestServerChannel = response.channel;
        slot.lastKnownViewedAt = member?.lastViewedAt ?? slot.lastKnownViewedAt;
        slot.lastKnownReadAt = member?.lastReadAt ?? slot.lastKnownReadAt;
      }
      if (concurrentExternalManualUnread) {
        slot.epoch += 1;
        this.clearTimers(slot);
        slot.coalesceTarget = null;
        slot.queuedReadTarget = null;
        slot.pendingSends.clear();
        slot.manualUnreadSuppressed = true;
        if (slot.inFlightReadTarget === op.target) slot.inFlightReadTarget = null;
        this.syncOptimisticEntryForSlot(channelId, slot);
        this.triggerUnreadSummaryRefresh();
        this.notifyChannelUpdate(response.channel);
        this.notifyManualUnreadConfirmed(response.channel, op.sessionSnapshot);
        return;
      }
      this.triggerUnreadSummaryRefresh();
      this.notifyChannelUpdate(response.channel);
      this.notifyReadResponseConfirmed(response.channel, op.sessionSnapshot);
    } catch (error) {
      if (this.destroyed || op.epoch !== slot.epoch || !this.deps.isAuthSessionCurrent(op.sessionSnapshot)) {
        return;
      }
      this.notifyMessage(error instanceof Error ? error.message : "标记已读失败");
    } finally {
      if (slot.inFlightReadTarget === op.target) {
        slot.inFlightReadTarget = null;
      }
      this.syncOptimisticEntryForSlot(channelId, slot);
      if (!this.destroyed && this.deps.isAuthSessionCurrent(op.sessionSnapshot)) {
        this.notifyReadCycleSettled(channelId, op.sessionSnapshot);
      }
    }
  }

  private async executeReadTarget(
    channelId: string,
    slot: ChannelReadSlot,
    target: BoundReadReceiptTarget,
  ): Promise<void> {
    slot.inFlightReadTarget = target;
    this.setOptimisticEntry(channelId, toOptimisticEntry(target, "inFlight"));

    const requestInput = target.targetMessageId !== null
      ? { messageId: target.targetMessageId }
      : { includeThreads: false };

    try {
      const response = await this.deps.markChannelRead(channelId, requestInput);
      if (this.destroyed || !this.deps.isAuthSessionCurrent(target.sessionSnapshot)) {
        return;
      }

      const responseUserId = target.sessionSnapshot.userId ?? undefined;
      const responseMember = currentMembership(response.channel, responseUserId);
      const responseNotStale = !isChannelReadStateNewer(slot.latestServerChannel, response.channel, responseUserId);
      if (target.epoch !== slot.epoch) {
        // Stale epoch read cannot commit its own completion, but still ingest any newer server
        // fact (e.g. a concurrent external manual unread that must cancel queued clear-all).
        if (responseNotStale) {
          this.reconcileServerChannel(response.channel);
          this.notifyChannelUpdate(response.channel);
          if (responseMember?.manuallyUnread) {
            this.notifyManualUnreadConfirmed(response.channel, target.sessionSnapshot);
          }
        }
        return;
      }

      slot.retryAfter = 0;
      const responseViewedAt = responseMember?.lastViewedAt ?? null;
      const responseReadAt = responseMember?.lastReadAt ?? null;
      const concurrentExternalManualUnread = Boolean(
        responseNotStale &&
        (
          responseMember?.manuallyUnread ||
          (
            target.targetCreatedAt !== null &&
            (!responseReadAt || responseReadAt < target.targetCreatedAt) &&
            isViewedAtNewer(target.baselineLastViewedAt, responseViewedAt)
          )
        ),
      );

      if (responseNotStale) {
        slot.latestServerChannel = response.channel;
        slot.lastKnownViewedAt = responseViewedAt ?? slot.lastKnownViewedAt;
        slot.lastKnownReadAt = responseReadAt;
      }

      if (concurrentExternalManualUnread) {
        // Another device marked this channel unread between our read commit and readVisibleChannel:
        // treat response.channel as a hard external manual-unread boundary and suppress auto-read!
        slot.epoch += 1;
        this.clearTimers(slot);
        slot.coalesceTarget = null;
        slot.queuedReadTarget = null;
        slot.pendingSends.clear();
        slot.manualUnreadSuppressed = true;
        if (slot.inFlightReadTarget === target) {
          slot.inFlightReadTarget = null;
        }
        this.syncOptimisticEntryForSlot(channelId, slot);
        this.notifyChannelUpdate(response.channel);
        this.notifyManualUnreadConfirmed(response.channel, target.sessionSnapshot);
        this.triggerUnreadSummaryRefresh();
        return;
      }

      // Rebase any same-epoch queued or coalescing higher watermark, explicit clear-all ops,
      // and pending sends onto this confirmed server response BEFORE publishing onChannelUpdate.
      const deducted = target.alreadyAccountedForInRebase
        ? { mentionCount: 0, unreadCount: 0 }
        : { mentionCount: target.coveredMentionCount, unreadCount: target.coveredUnreadCount };
      target.alreadyAccountedForInRebase = true;

      if (responseNotStale && slot.queuedReadTarget && slot.queuedReadTarget.epoch === slot.epoch) {
        slot.queuedReadTarget = rebaseTargetOnForwardChannel(slot.queuedReadTarget, response.channel, deducted);
      }
      if (responseNotStale && slot.coalesceTarget && slot.coalesceTarget.epoch === slot.epoch) {
        const rebased = rebaseTargetOnForwardChannel(slot.coalesceTarget, response.channel, deducted);
        slot.coalesceTarget = rebased;
        if (!rebased) this.clearCoalesceTimer(slot);
      }
      if (responseNotStale) {
        this.rebaseExplicitClearOpsOnForwardChannel(slot, response.channel, responseViewedAt);
        this.rebasePendingSendsOnForwardChannel(slot, response.channel, responseViewedAt, deducted);
      }
      if (slot.inFlightReadTarget === target) {
        slot.inFlightReadTarget = null;
      }

      this.syncOptimisticEntryForSlot(channelId, slot);
      this.notifyChannelUpdate(response.channel);
      this.notifyReadResponseConfirmed(response.channel, target.sessionSnapshot);
      this.triggerUnreadSummaryRefresh();
    } catch {
      if (this.destroyed || target.epoch !== slot.epoch || !this.deps.isAuthSessionCurrent(target.sessionSnapshot)) {
        return;
      }

      slot.retryAfter = this.clock.now() + chatReadReceiptRetryMs;
      if (slot.inFlightReadTarget === target) {
        slot.inFlightReadTarget = null;
      }

      // Preserve a higher unsent watermark observed before failure/channel-leave (subject to
      // a bounded retry budget) while immediately rolling back optimistic UI state.
      const candidateQueued = slot.queuedReadTarget?.epoch === slot.epoch ? slot.queuedReadTarget : null;
      const candidateCoalesce = slot.coalesceTarget?.epoch === slot.epoch ? slot.coalesceTarget : null;
      this.clearCoalesceTimer(slot);
      slot.coalesceTarget = null;

      let preservedHigher: BoundReadReceiptTarget | null = null;
      for (const candidate of [candidateQueued, candidateCoalesce]) {
        if (!candidate) continue;
        if (!isReadTargetNewer(target, candidate)) continue;
        if (!preservedHigher || isReadTargetNewer(preservedHigher, candidate)) {
          preservedHigher = candidate;
        }
      }

      if (preservedHigher && preservedHigher.backgroundRetryBudget > 0 && this.isTargetExecutable(slot, preservedHigher)) {
        slot.queuedReadTarget = {
          ...preservedHigher,
          backgroundRetryBudget: preservedHigher.backgroundRetryBudget - 1,
        };
        this.ensureRetryTimer(channelId);
      } else {
        slot.queuedReadTarget = null;
      }

      this.setOptimisticEntry(channelId, null);
    } finally {
      if (slot.inFlightReadTarget === target) {
        slot.inFlightReadTarget = null;
      }
      if (!this.destroyed && this.deps.isAuthSessionCurrent(target.sessionSnapshot)) {
        this.notifyReadCycleSettled(channelId, target.sessionSnapshot);
      }
    }
  }
}

let sessionControllerEntry: {
  controller: ChatReadReceiptController;
  sessionSnapshot: AuthSessionSnapshot;
} | null = null;

export function getSessionChatReadReceiptController(): ChatReadReceiptController {
  const activeSession = getActiveAuthSessionSnapshot();
  if (
    sessionControllerEntry &&
    isAuthSessionSnapshotCurrent(sessionControllerEntry.sessionSnapshot, activeSession)
  ) {
    return sessionControllerEntry.controller;
  }

  sessionControllerEntry?.controller.destroyForSessionEnd();
  const controller = new ChatReadReceiptController({
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: markChatChannelReadRequest,
    setChannelUnread: setChatChannelUnreadRequest,
  });
  sessionControllerEntry = {
    controller,
    sessionSnapshot: activeSession,
  };
  return controller;
}

export function resetSessionChatReadReceiptController() {
  sessionControllerEntry?.controller.destroyForSessionEnd();
  sessionControllerEntry = null;
}

registerChatSessionResetHandler(resetSessionChatReadReceiptController);
