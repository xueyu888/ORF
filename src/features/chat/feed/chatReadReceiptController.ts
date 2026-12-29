import {
  getActiveAuthSessionSnapshot,
  isAuthSessionSnapshotCurrent,
  type AuthSessionSnapshot,
} from "../../../state/authSessionGuard";
import {
  ApiError,
  chatChannelReadProof,
  type ChatChannelReadProof,
  getChatBootstrap,
  markChatChannelReadRequest,
  nextChatReadSequence,
  setChatChannelUnreadRequest,
} from "../../../state/apiClient";
import type { ChatChannel, ChatMessage } from "../../../types/orf";
import {
  getActiveChatSyncTeamId,
  getActiveChatSyncTeamSwitchEpoch,
  subscribeActiveChatSyncTeam,
} from "../sync/chatSyncCursor";
import { registerChatSessionResetHandler } from "./chatFeedSessionCache";
import {
  refreshChatMessageForReadRecovery,
  type ChatMessageRefreshOutcome,
} from "./chatMessageRefresh";
import {
  chatMessageRawOrderKey,
  compareChatReadPosition,
  currentMembership,
  isStaleSameVersionMessageActivity,
  type ChatOrderPosition,
  type UnreadAnchor,
} from "./chatModels";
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

export type ReadReceiptMutationResponse = {
  channel: ChatChannel;
  lastReadOrderKey?: string | null;
  readStateVersion?: string | null;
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
  targetOrderKey?: string | null;
};

export type ReadReceiptTeamScope = {
  switchEpoch: number;
  teamId: string | null;
};

export type BoundReadReceiptTarget = Omit<ReadReceiptTargetInput, "coveredMentionCount" | "coveredUnreadCount"> & {
  alreadyAccountedForInRebase: boolean;
  backgroundRetryBudget: number;
  coveredMentionCount: number;
  coveredUnreadCount: number;
  epoch: number;
  originViewedAt: string | null;
  sessionSnapshot: AuthSessionSnapshot;
  teamScope: ReadReceiptTeamScope;
};

export type MainMessageSendReadToken = {
  channelId: string;
  sendEpoch: number;
  sendId: string;
  sessionSnapshot: AuthSessionSnapshot;
  teamScope?: ReadReceiptTeamScope;
};

type PendingSendRecord = {
  baselineLastViewedAt: string | null;
  baselineMainMentionCount: number;
  baselineUnreadCount: number;
  epoch: number;
  originViewedAt: string | null;
  sendId: string;
  sessionSnapshot: AuthSessionSnapshot;
  showsOverlay: boolean;
  teamScope: ReadReceiptTeamScope;
};

type ClearAllOperation = {
  baselineLastViewedAt: string | null;
  epoch: number;
  kind: "clear-all";
  originViewedAt: string | null;
  sessionSnapshot: AuthSessionSnapshot;
  target: BoundReadReceiptTarget;
  teamScope: ReadReceiptTeamScope;
};

type MarkUnreadOperation = {
  cancelled: boolean;
  epoch: number;
  kind: "mark-unread";
  messageId?: string;
  sessionSnapshot: AuthSessionSnapshot;
  teamScope: ReadReceiptTeamScope;
};

type QueuedChannelOperation = ClearAllOperation | MarkUnreadOperation;

type ActiveUnreadOperation = {
  baselineViewedAt: string | null;
  claimedViewedAt: string | null;
  epoch: number;
  supersededByLocalAction: boolean;
};

type PendingReadRecovery = { retryTimer: ReturnType<typeof setTimeout> | null };
type ChannelProbeResult = ({ status: "confirmed" } & ChatChannelReadProof) | { status: "failed" | "forbidden" };

type ChannelReadSlot = {
  activeUnreadOp: ActiveUnreadOperation | null;
  channelProbe: Promise<ChannelProbeResult> | null;
  coalesceTarget: BoundReadReceiptTarget | null;
  coalesceTimer: ReturnType<typeof setTimeout> | null;
  epoch: number;
  explicitOps: QueuedChannelOperation[];
  fallbackReadTargets: BoundReadReceiptTarget[];
  inFlightReadTarget: BoundReadReceiptTarget | null;
  lastConfirmedOwnUnreadViewedAt: string | null;
  lastKnownReadAt: string | null;
  lastKnownReadMessageId: string | null;
  lastKnownReadOrderKey: string | null;
  lastKnownViewedAt: string | null;
  latestServerChannel: ChatChannel | null;
  manualUnreadSuppressed: boolean;
  missingTargetIds: Set<string>;
  pendingSends: Map<string, PendingSendRecord>;
  pendingUnreadMutations: number;
  pumpRunning: boolean;
  queuedReadTarget: BoundReadReceiptTarget | null;
  recoveryGeneration: number;
  readRecovery: PendingReadRecovery | "blocked" | "unverified" | null;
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
  onReconcileChannel?: (channelId: string) => Promise<ChatChannelReadProof>;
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
  ) => Promise<ReadReceiptMutationResponse>;
  onRefreshMissingTarget?: (channelId: string, messageId: string) => Promise<ChatMessageRefreshOutcome>;
  setChannelUnread: (input: { channelId: string; messageId?: string }) => Promise<ReadReceiptMutationResponse>;
};

const maxFallbackReadTargetsPerChannel = 8;

const defaultClock: ReadReceiptClock = {
  clearTimeout: (handle) => globalThis.clearTimeout(handle),
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
};

function createChannelReadSlot(): ChannelReadSlot {
  return {
    activeUnreadOp: null,
    channelProbe: null,
    coalesceTarget: null,
    coalesceTimer: null,
    epoch: 0,
    explicitOps: [],
    fallbackReadTargets: [],
    inFlightReadTarget: null,
    lastConfirmedOwnUnreadViewedAt: null,
    lastKnownReadAt: null,
    lastKnownReadMessageId: null,
    lastKnownReadOrderKey: null,
    lastKnownViewedAt: null,
    latestServerChannel: null,
    manualUnreadSuppressed: false,
    missingTargetIds: new Set(),
    pendingSends: new Map(),
    pendingUnreadMutations: 0,
    pumpRunning: false,
    queuedReadTarget: null,
    recoveryGeneration: 0,
    readRecovery: null,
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
    aheadInFlightTargetMessageId: activeAhead?.targetMessageId ?? null,
    aheadInFlightTargetOrderKey: activeAhead?.targetOrderKey ?? activeAhead?.targetCreatedAt ?? null,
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
    targetOrderKey: target.targetOrderKey ?? target.targetCreatedAt,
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

function isSameOptimisticEntry(left: OptimisticChannelReadEntry | undefined, right: OptimisticChannelReadEntry) {
  return Boolean(
    left &&
    left.epoch === right.epoch &&
    left.phase === right.phase &&
    left.clearsAllMainUnread === right.clearsAllMainUnread &&
    left.clearsThreads === right.clearsThreads &&
    left.aheadInFlightTargetCreatedAt === right.aheadInFlightTargetCreatedAt &&
    left.aheadInFlightTargetMessageId === right.aheadInFlightTargetMessageId &&
    left.aheadInFlightTargetOrderKey === right.aheadInFlightTargetOrderKey &&
    left.aheadInFlightUnreadCount === right.aheadInFlightUnreadCount &&
    left.aheadInFlightMentionCount === right.aheadInFlightMentionCount &&
    left.coveredUnreadCount === right.coveredUnreadCount &&
    left.coveredMentionCount === right.coveredMentionCount &&
    left.targetMessageId === right.targetMessageId &&
    left.targetCreatedAt === right.targetCreatedAt &&
    left.targetOrderKey === right.targetOrderKey &&
    left.remainingMainUnreadCount === right.remainingMainUnreadCount &&
    left.remainingMainMentionCount === right.remainingMainMentionCount &&
    left.baselineLastViewedAt === right.baselineLastViewedAt &&
    left.baselineUnreadCount === right.baselineUnreadCount &&
    left.baselineMainMentionCount === right.baselineMainMentionCount,
  );
}

function isViewedAtNewer(previous: string | null, incoming: string | null) {
  if (!incoming) return false;
  if (!previous) return true;
  return incoming > previous;
}

function isChannelReadStateNewer(existing: ChatChannel | null, incoming: ChatChannel, userId?: string) {
  if (!existing) return false;
  const existingViewedAt = currentMembership(existing, userId)?.lastViewedAt ?? null;
  const incomingViewedAt = currentMembership(incoming, userId)?.lastViewedAt ?? null;
  if (!existingViewedAt) return false;
  if (!incomingViewedAt) return true;
  return existingViewedAt > incomingViewedAt;
}

function isDefiniteUnreadRejection(error: unknown) {
  return error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408;
}

function isTargetedReadNotFound(target: BoundReadReceiptTarget, error: unknown) {
  return target.targetMessageId !== null && error instanceof ApiError && error.status === 404;
}

function readPositionFromValues(
  createdAt: string | null | undefined,
  orderKey: string | null | undefined,
  messageId: string | null | undefined,
): ChatOrderPosition | null {
  if (!orderKey && !createdAt) return null;
  return { createdAt: createdAt ?? null, messageId: messageId ?? null, orderKey: orderKey ?? null };
}

function rebaseTargetOnForwardChannel(
  target: BoundReadReceiptTarget,
  confirmedChannel: ChatChannel,
  deducted: { mentionCount: number; unreadCount: number } | null,
): BoundReadReceiptTarget | null {
  const member = currentMembership(confirmedChannel, target.sessionSnapshot.userId ?? undefined);
  if (!member) return null;

  const incomingViewedAt = member.lastViewedAt ?? null;
  if (!isViewedAtNewer(target.baselineLastViewedAt, incomingViewedAt)) return target;
  if (member.manuallyUnread || target.targetMessageId === null) return null;
  const memberReadPos = readPositionFromValues(member.lastReadAt, member.lastReadOrderKey, member.lastReadMessageId);
  const targetReadPos = readPositionFromValues(target.targetCreatedAt, target.targetOrderKey, target.targetMessageId);
  if (targetReadPos && memberReadPos && compareChatReadPosition(memberReadPos, targetReadPos) >= 0) {
    return null;
  }

  const deductedUnread = deducted
    ? deducted.unreadCount
    : Math.max(0, target.baselineUnreadCount - confirmedChannel.unreadCount);
  const deductedMention = deducted
    ? deducted.mentionCount
    : Math.max(0, target.baselineMainMentionCount - confirmedChannel.mainMentionCount);
  const nextCoveredUnread = Math.max(0, target.coveredUnreadCount - deductedUnread);
  const nextCoveredMention = Math.max(0, target.coveredMentionCount - deductedMention);

  return {
    ...target,
    baselineLastViewedAt: incomingViewedAt,
    baselineMainMentionCount: confirmedChannel.mainMentionCount,
    baselineUnreadCount: confirmedChannel.unreadCount,
    coveredMentionCount: nextCoveredMention,
    coveredUnreadCount: nextCoveredUnread,
    remainingMainMentionCount: Math.max(0, confirmedChannel.mainMentionCount - nextCoveredMention),
    remainingMainUnreadCount: Math.max(0, confirmedChannel.unreadCount - nextCoveredUnread),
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
  private unsubscribeTeamSwitch: (() => void) | null = null;

  constructor(deps: ChatReadReceiptControllerDeps) {
    this.deps = deps;
    this.clock = deps.clock ?? defaultClock;
  }

  private captureTeamScope(sessionSnapshot: AuthSessionSnapshot): ReadReceiptTeamScope {
    return {
      switchEpoch: getActiveChatSyncTeamSwitchEpoch(sessionSnapshot.userId),
      teamId: getActiveChatSyncTeamId(sessionSnapshot.userId),
    };
  }

  private isScopeCurrent(sessionSnapshot: AuthSessionSnapshot, teamScope?: ReadReceiptTeamScope): boolean {
    if (!this.deps.isAuthSessionCurrent(sessionSnapshot)) return false;
    if (!teamScope) return true;
    const currentSwitchEpoch = getActiveChatSyncTeamSwitchEpoch(sessionSnapshot.userId);
    if (currentSwitchEpoch !== teamScope.switchEpoch) return false;
    if (teamScope.teamId !== null && getActiveChatSyncTeamId(sessionSnapshot.userId) !== teamScope.teamId) {
      return false;
    }
    return true;
  }

  private ensureTeamSwitchSubscription() {
    if (this.destroyed || this.unsubscribeTeamSwitch) return;
    this.unsubscribeTeamSwitch = subscribeActiveChatSyncTeam(() => {
      if (!this.destroyed) {
        this.resetForUserChange();
      }
    });
  }

  private releaseTeamSwitchSubscription() {
    this.unsubscribeTeamSwitch?.();
    this.unsubscribeTeamSwitch = null;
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
    const slot = this.slots.get(channelId);
    return Boolean(slot && (slot.manualUnreadSuppressed || this.hasActiveUnsupersededUnread(slot)));
  }

  isAutomaticReadBlocked(channelId: string): boolean {
    const slot = this.slots.get(channelId);
    return Boolean(slot?.readRecovery || slot?.activeUnreadOp?.claimedViewedAt || this.isManualUnreadSuppressed(channelId));
  }

  onChannelOpen(channelId: string, channel: ChatChannel | null) {
    if (this.destroyed) return;
    const slot = this.getOrCreateSlot(channelId);
    slot.manualUnreadSuppressed = false;
    // Reopening the view does not cancel a session-owned probe or its retry.
    if (slot.readRecovery === "blocked" || !slot.readRecovery) {
      slot.missingTargetIds.clear();
      slot.readRecovery = null;
    }
    if (!channel) return;
    const userId = this.deps.getAuthSession().userId ?? undefined;
    if (!isChannelReadStateNewer(slot.latestServerChannel, channel, userId)) {
      this.recordServerChannelSnapshot(slot, channel, userId);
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
        this.emit((sub) => sub.onRetryReady?.(channelId));
        void this.pumpChannel(channelId);
      }, slot.retryAfter - now);
    }
    return true;
  }

  reconcileServerChannels(channels: readonly ChatChannel[], activeChannelId?: string | null) {
    for (const channel of channels) {
      this.reconcileServerChannel(channel, channel.id === activeChannelId, "projection");
    }
  }

  confirmAuthoritativeChannelReadable(channelId: string, startedAt: number, channel?: ChatChannel) {
    const slot = this.slots.get(channelId);
    if (this.destroyed || slot?.readRecovery !== "unverified" || !(startedAt > slot.recoveryGeneration)) return;
    // Apply a newer manual-unread boundary before releasing any retained observations.
    if (channel) this.reconcileServerChannel(channel);
    if (slot.readRecovery === "unverified") this.finishReadRecovery(channelId, slot, "readable");
  }

  reconcileServerChannel(channel: ChatChannel, seedIfMissing = false, source: "projection" | "server" = "server") {
    if (this.destroyed) return;
    const activeUserId = this.deps.getAuthSession().userId ?? undefined;
    let slot = this.slots.get(channel.id);
    if (!slot) {
      if (!seedIfMissing) return;
      slot = this.getOrCreateSlot(channel.id);
      this.recordServerChannelSnapshot(slot, channel, activeUserId);
      return;
    }
    if (isChannelReadStateNewer(slot.latestServerChannel, channel, activeUserId)) return;

    const member = currentMembership(channel, activeUserId);
    const incomingViewedAt = member?.lastViewedAt ?? null;
    const incomingReadPos = readPositionFromValues(member?.lastReadAt, member?.lastReadOrderKey, member?.lastReadMessageId);
    const lastKnownReadPos = readPositionFromValues(slot.lastKnownReadAt, slot.lastKnownReadOrderKey, slot.lastKnownReadMessageId);
    const versionAdvanced = isViewedAtNewer(slot.lastKnownViewedAt, incomingViewedAt);
    const readCursorRegressed = Boolean(
      lastKnownReadPos && (!incomingReadPos || compareChatReadPosition(incomingReadPos, lastKnownReadPos) < 0),
    );
    const isManualUnreadOrRegression = Boolean(
      versionAdvanced && (member?.manuallyUnread || readCursorRegressed),
    );

    const activeUnread = slot.activeUnreadOp;
    const isDuplicateConfirmedOwnUnread = Boolean(
      incomingViewedAt !== null &&
      slot.lastConfirmedOwnUnreadViewedAt === incomingViewedAt &&
      member?.manuallyUnread,
    );
    // An in-flight local mark-unread can tentatively claim at most ONE manual-unread realtime
    // version before HTTP returns the authoritative write version; any second strictly newer
    // version is immediately proven external, and a wrong first claim is revoked upon HTTP return.
    const canClaimForActiveUnread = Boolean(
      isManualUnreadOrRegression &&
      member?.manuallyUnread &&
      activeUnread !== null &&
      incomingViewedAt !== null &&
      (activeUnread.claimedViewedAt === null || activeUnread.claimedViewedAt === incomingViewedAt),
    );

    const previousLastMessageAt = slot.latestServerChannel?.lastMessageAt ?? null;
    const activityAdvanced = Boolean(
      channel.lastMessageAt && (!previousLastMessageAt || channel.lastMessageAt > previousLastMessageAt),
    );
    this.recordServerChannelSnapshot(slot, channel, activeUserId);

    if (isDuplicateConfirmedOwnUnread) {
      this.syncOptimisticEntryForSlot(channel.id, slot);
      return;
    }

    if (canClaimForActiveUnread && activeUnread) {
      if (activeUnread.claimedViewedAt === null) {
        activeUnread.claimedViewedAt = incomingViewedAt;
      }
      if (activeUnread.supersededByLocalAction) {
        this.rebaseQueuedTargetsOnVersionOnly(slot, channel, incomingViewedAt);
      } else {
        this.clearTimers(slot);
        slot.coalesceTarget = null;
        slot.queuedReadTarget = null;
        slot.manualUnreadSuppressed = true;
      }
      this.syncOptimisticEntryForSlot(channel.id, slot);
      return;
    }

    if (isManualUnreadOrRegression) {
      this.applyExternalManualUnreadBoundary(channel.id, slot);
      return;
    }

    // Forward read-state advance: preserve and rebase higher unsent watermarks, queued clears, and pending sends.
    let deductedFromInFlight: { mentionCount: number; unreadCount: number } | null = null;
    const inFlight = slot.inFlightReadTarget;
    const inFlightReadPos = inFlight
      ? readPositionFromValues(inFlight.targetCreatedAt, inFlight.targetOrderKey, inFlight.targetMessageId)
      : null;
    if (
      versionAdvanced &&
      inFlight &&
      inFlight.epoch === slot.epoch &&
      !inFlight.alreadyAccountedForInRebase &&
      inFlightReadPos !== null &&
      incomingReadPos !== null &&
      compareChatReadPosition(incomingReadPos, inFlightReadPos) >= 0
    ) {
      inFlight.alreadyAccountedForInRebase = true;
      deductedFromInFlight = {
        mentionCount: inFlight.coveredMentionCount,
        unreadCount: inFlight.coveredUnreadCount,
      };
    }

    this.rebaseSlotForward(slot, channel, incomingViewedAt, deductedFromInFlight, versionAdvanced);
    if (source === "server" && slot.readRecovery === "blocked" && (versionAdvanced || activityAdvanced)) {
      this.finishReadRecovery(channel.id, slot, "readable");
      return;
    }
    this.syncOptimisticEntryForSlot(channel.id, slot);
  }

  commitReadTarget(
    input: ReadReceiptTargetInput,
    options: { fallbackTarget?: ReadReceiptTargetInput | null; immediate: boolean },
  ) {
    if (this.destroyed) return;
    const sessionSnapshot = this.deps.getAuthSession();
    const teamScope = this.captureTeamScope(sessionSnapshot);
    const slot = this.getOrCreateSlot(input.channelId);
    // Never accept passive auto-read samples while manual unread is suppressed OR while an
    // in-flight mark-unread holds a tentatively claimed manual-unread version whose origin
    // has not yet been confirmed by the server.
    if (this.isAutomaticReadBlocked(input.channelId)) {
      return;
    }
    if (slot.lastKnownViewedAt === null && input.baselineLastViewedAt !== null) {
      slot.lastKnownViewedAt = input.baselineLastViewedAt;
    }

    const bindTarget = (raw: ReadReceiptTargetInput): BoundReadReceiptTarget => ({
      ...raw,
      alreadyAccountedForInRebase: false,
      backgroundRetryBudget: 1,
      coveredMentionCount: raw.coveredMentionCount ?? Math.max(0, raw.baselineMainMentionCount - raw.remainingMainMentionCount),
      coveredUnreadCount: raw.coveredUnreadCount ?? Math.max(0, raw.baselineUnreadCount - raw.remainingMainUnreadCount),
      epoch: slot.epoch,
      originViewedAt: raw.baselineLastViewedAt,
      sessionSnapshot,
      teamScope,
    });
    const target = bindTarget(input);

    if (!this.isTargetExecutable(slot, target)) return;

    if (options.fallbackTarget) {
      const boundFallback = bindTarget(options.fallbackTarget);
      if (this.isTargetExecutable(slot, boundFallback)) {
        this.recordSupersededFallbackTarget(slot, boundFallback, target);
      }
    }

    const currentEpochHighWater = this.currentEpochHighWater(slot);
    if (currentEpochHighWater && !isReadTargetNewer(currentEpochHighWater, target)) {
      if (options.immediate && slot.coalesceTarget && slot.coalesceTarget.epoch === slot.epoch) {
        this.flushChannel(input.channelId);
      }
      return;
    }

    this.recordSupersededFallbackTarget(slot, slot.coalesceTarget, target);
    this.recordSupersededFallbackTarget(slot, slot.queuedReadTarget, target);

    const sameEpochInFlight = slot.inFlightReadTarget?.epoch === slot.epoch ? slot.inFlightReadTarget : null;
    if (options.immediate || slot.pumpRunning || sameEpochInFlight) {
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
    const teamScope = this.captureTeamScope(sessionSnapshot);
    const slot = this.getOrCreateSlot(input.channelId);
    const sendId = input.sendId ?? `send-${++this.nextSendSequence}`;
    const sendEpoch = slot.epoch;
    if (this.destroyed) {
      return { channelId: input.channelId, sendEpoch, sendId, sessionSnapshot, teamScope };
    }

    const baseline = this.readBaseline(
      input.channel ?? slot.latestServerChannel,
      input.anchor,
      sessionSnapshot.userId ?? undefined,
    );
    if (slot.lastKnownViewedAt === null && baseline.baselineLastViewedAt !== null) {
      slot.lastKnownViewedAt = baseline.baselineLastViewedAt;
    }

    const hasUnread = Boolean(input.anchor && (input.anchor.unreadCount > 0 || input.anchor.manuallyUnread));
    const showsOverlay = Boolean((input.showsOverlay ?? true) && (hasUnread || slot.pendingUnreadMutations > 0));

    slot.pendingSends.set(sendId, {
      ...baseline,
      epoch: sendEpoch,
      originViewedAt: baseline.baselineLastViewedAt,
      sendId,
      sessionSnapshot,
      showsOverlay,
      teamScope,
    });

    if (showsOverlay) {
      // Preserve retryAfter/retryTimer until the send persists on server so a failed send never strands backoff.
      this.syncOptimisticEntryForSlot(input.channelId, slot);
    }
    return { channelId: input.channelId, sendEpoch, sendId, sessionSnapshot, teamScope };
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
    if (
      input.token.channelId !== input.channelId ||
      !this.isScopeCurrent(input.token.sessionSnapshot, input.token.teamScope)
    ) {
      return false;
    }
    const slot = this.slots.get(input.channelId);
    if (!slot) return false;

    // Ingest responseChannel before checking token validity so any external manual unread invalidates stale sends first,
    // while preserving newer observed message activity when the read-state version is identical.
    if (
      input.responseChannel &&
      !isStaleSameVersionMessageActivity(
        slot.latestServerChannel,
        input.responseChannel,
        input.token.sessionSnapshot.userId ?? undefined,
      )
    ) {
      this.reconcileServerChannel(input.responseChannel);
    }

    const record = slot.pendingSends.get(input.token.sendId);
    slot.pendingSends.delete(input.token.sendId);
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

    // Valid post-unread send clears local suppression and marks older pending mark-unread ops
    // superseded without bumping slot.epoch so sibling sends stay valid and converge to highest.
    slot.manualUnreadSuppressed = false;
    if (hadPendingUnread) {
      this.supersedePendingMarkUnreadOps(slot, slot.epoch, true);
      this.clearCoalesceTimer(slot);
      slot.coalesceTarget = null;
    }

    const currentBaseline = this.readBaseline(currentChannel, input.anchor, userId);
    let observedUnreadCount = currentBaseline.baselineUnreadCount;
    let observedMainMentionCount = currentBaseline.baselineMainMentionCount;
    for (const candidate of [input.channel, responseChannel, slot.latestServerChannel]) {
      if (!candidate) continue;
      if ((currentMembership(candidate, userId)?.lastViewedAt ?? null) === currentBaseline.baselineLastViewedAt) {
        observedUnreadCount = Math.max(observedUnreadCount, candidate.unreadCount);
        observedMainMentionCount = Math.max(observedMainMentionCount, candidate.mainMentionCount);
      }
    }

    const extraUnread = Math.max(0, observedUnreadCount - record.baselineUnreadCount);
    const extraMention = Math.max(0, observedMainMentionCount - record.baselineMainMentionCount);
    const target: BoundReadReceiptTarget = {
      alreadyAccountedForInRebase: false,
      backgroundRetryBudget: 1,
      baselineLastViewedAt: currentBaseline.baselineLastViewedAt,
      baselineMainMentionCount: observedMainMentionCount,
      baselineUnreadCount: observedUnreadCount,
      channelId: input.channelId,
      clearsAllMainUnread: extraUnread === 0,
      clearsThreads: false,
      coveredMentionCount: Math.max(0, observedMainMentionCount - extraMention),
      coveredUnreadCount: Math.max(0, observedUnreadCount - extraUnread),
      epoch: slot.epoch,
      originViewedAt: record.originViewedAt,
      remainingMainMentionCount: extraMention,
      remainingMainUnreadCount: extraUnread,
      sessionSnapshot: input.token.sessionSnapshot,
      targetCreatedAt: input.sentMessage.createdAt,
      targetMessageId: input.sentMessage.id,
      targetOrderKey: chatMessageRawOrderKey(input.sentMessage),
      teamScope: record.teamScope,
    };

    const currentEpochHighWater = this.currentEpochHighWater(slot);
    if (currentEpochHighWater && !isReadTargetNewer(currentEpochHighWater, target)) {
      // Preserve higher queued watermark's backoff timer when a lower-watermark send completes.
      this.syncOptimisticEntryForSlot(input.channelId, slot);
      this.resumeExecutableQueuedTarget(input.channelId, slot);
      return true;
    }

    slot.retryAfter = 0;
    if (typeof slot.readRecovery === "string") slot.readRecovery = null;
    this.clearTimers(slot);
    slot.coalesceTarget = null;
    slot.queuedReadTarget = target;
    this.syncOptimisticEntryForSlot(input.channelId, slot);
    void this.pumpChannel(input.channelId);
    return true;
  }

  failMainMessageSend(channelId: string, token: MainMessageSendReadToken) {
    if (
      this.destroyed ||
      token.channelId !== channelId ||
      !this.isScopeCurrent(token.sessionSnapshot, token.teamScope)
    ) {
      return;
    }
    const slot = this.slots.get(channelId);
    if (!slot || !slot.pendingSends.delete(token.sendId)) return;
    this.syncOptimisticEntryForSlot(channelId, slot);
    this.resumeExecutableQueuedTarget(channelId, slot);
  }

  clearChannelUnread(input: {
    anchor: UnreadAnchor | null;
    channel: ChatChannel | null;
    channelId: string;
  }): Promise<void> {
    if (this.destroyed) return Promise.resolve();
    const sessionSnapshot = this.deps.getAuthSession();
    const teamScope = this.captureTeamScope(sessionSnapshot);
    const slot = this.getOrCreateSlot(input.channelId);
    slot.epoch += 1;
    const capturedEpoch = slot.epoch;
    this.supersedePendingMarkUnreadOps(slot, capturedEpoch, false);
    this.clearTimers(slot);
    this.resetMissingTargetState(slot);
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
      originViewedAt: baseline.baselineLastViewedAt,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 0,
      sessionSnapshot,
      targetCreatedAt: null,
      targetMessageId: null,
      teamScope,
    };

    slot.explicitOps.push({
      baselineLastViewedAt: baseline.baselineLastViewedAt,
      epoch: capturedEpoch,
      kind: "clear-all",
      originViewedAt: baseline.baselineLastViewedAt,
      sessionSnapshot,
      target,
      teamScope,
    });
    this.syncOptimisticEntryForSlot(input.channelId, slot);
    return this.pumpChannel(input.channelId);
  }

  markUnread(channelId: string, messageId?: string): Promise<void> {
    if (this.destroyed) return Promise.resolve();
    const sessionSnapshot = this.deps.getAuthSession();
    const teamScope = this.captureTeamScope(sessionSnapshot);
    const slot = this.getOrCreateSlot(channelId);
    slot.epoch += 1;
    this.clearTimers(slot);
    this.resetMissingTargetState(slot);
    slot.coalesceTarget = null;
    slot.queuedReadTarget = null;
    slot.pendingSends.clear();
    slot.retryAfter = 0;
    slot.pendingUnreadMutations += 1;
    this.setOptimisticEntry(channelId, null);

    slot.explicitOps.push({
      cancelled: false,
      epoch: slot.epoch,
      kind: "mark-unread",
      messageId,
      sessionSnapshot,
      teamScope,
    });
    return this.pumpChannel(channelId);
  }

  resetForUserChange() {
    this.releaseTeamSwitchSubscription();
    for (const slot of this.slots.values()) {
      slot.epoch += 1;
      this.clearTimers(slot);
      this.resetMissingTargetState(slot);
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
      this.emit((sub) => sub.onOptimisticMapChange?.(this.optimisticEntries));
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

  private emit(notify: (subscriber: ChatReadReceiptSubscriber) => void) {
    notify(this.deps);
    for (const subscriber of this.subscribers) {
      notify(subscriber);
    }
  }

  private recordServerChannelSnapshot(slot: ChannelReadSlot, channel: ChatChannel, userId?: string) {
    const member = currentMembership(channel, userId);
    slot.latestServerChannel = channel;
    slot.lastKnownViewedAt = member?.lastViewedAt ?? slot.lastKnownViewedAt;
    slot.lastKnownReadAt = member?.lastReadAt ?? null;
    slot.lastKnownReadOrderKey = member?.lastReadOrderKey ?? null;
    slot.lastKnownReadMessageId = member?.lastReadMessageId ?? null;
  }

  private hasActiveUnsupersededUnread(slot: ChannelReadSlot): boolean {
    return Boolean(
      (slot.activeUnreadOp && !slot.activeUnreadOp.supersededByLocalAction) ||
      slot.explicitOps.some((op) => op.kind === "mark-unread" && !op.cancelled),
    );
  }

  private applyExternalManualUnreadBoundary(channelId: string, slot: ChannelReadSlot) {
    slot.epoch += 1;
    this.clearTimers(slot);
    this.resetMissingTargetState(slot);
    slot.coalesceTarget = null;
    slot.queuedReadTarget = null;
    slot.pendingSends.clear();
    slot.manualUnreadSuppressed = true;
    this.syncOptimisticEntryForSlot(channelId, slot);
  }

  /**
   * Shared causal adjudication rule for late mark-unread completions (HTTP success, HTTP failure,
   * and async reconciliation): revoke ONLY local intents created before observing externalChannel,
   * while preserving newer user actions initiated after externalChannel was already visible.
   */
  private revokeLocalIntentsOlderThanManualUnread(
    channelId: string,
    slot: ChannelReadSlot,
    externalChannel: ChatChannel,
    sessionSnapshot: AuthSessionSnapshot,
  ) {
    const externalViewedAt = currentMembership(externalChannel, sessionSnapshot.userId ?? undefined)?.lastViewedAt ?? null;
    if (!externalViewedAt) return;
    const isOlderThanExternal = (originViewedAt: string | null) => isViewedAtNewer(originViewedAt, externalViewedAt);

    if (slot.coalesceTarget && isOlderThanExternal(slot.coalesceTarget.originViewedAt)) {
      this.clearCoalesceTimer(slot);
      slot.coalesceTarget = null;
    }
    if (slot.queuedReadTarget && isOlderThanExternal(slot.queuedReadTarget.originViewedAt)) {
      slot.queuedReadTarget = null;
    }
    slot.fallbackReadTargets = slot.fallbackReadTargets.filter(
      (candidate) => !isOlderThanExternal(candidate.originViewedAt),
    );
    slot.explicitOps = slot.explicitOps.filter(
      (op) => op.kind !== "clear-all" || !isOlderThanExternal(op.originViewedAt),
    );
    for (const [sendId, record] of slot.pendingSends.entries()) {
      if (isOlderThanExternal(record.originViewedAt)) {
        slot.pendingSends.delete(sendId);
      }
    }

    const hasCommittedNewerReadIntent = Boolean(
      slot.queuedReadTarget ||
      slot.coalesceTarget ||
      slot.explicitOps.some((op) => op.kind === "clear-all"),
    );
    const hasNewerPendingSendOrUnread = Boolean(
      slot.pendingSends.size > 0 ||
      slot.explicitOps.some((op) => op.kind === "mark-unread" && !op.cancelled),
    );
    if (hasCommittedNewerReadIntent) {
      slot.manualUnreadSuppressed = false;
      this.syncOptimisticEntryForSlot(channelId, slot);
      return;
    }
    if (!hasNewerPendingSendOrUnread) {
      slot.epoch += 1;
      this.clearTimers(slot);
      this.resetMissingTargetState(slot);
    }
    slot.manualUnreadSuppressed = true;
    this.syncOptimisticEntryForSlot(channelId, slot);
    this.notifyConfirmedManualUnread(externalChannel, sessionSnapshot);
  }

  private supersedePendingMarkUnreadOps(slot: ChannelReadSlot, upToEpoch: number, inclusive: boolean) {
    const matches = (epoch: number) => (inclusive ? epoch <= upToEpoch : epoch < upToEpoch);
    if (slot.activeUnreadOp && matches(slot.activeUnreadOp.epoch)) {
      slot.activeUnreadOp.supersededByLocalAction = true;
    }
    for (const op of slot.explicitOps) {
      if (op.kind === "mark-unread" && matches(op.epoch)) {
        op.cancelled = true;
      }
    }
  }

  private notifyConfirmedManualUnread(channel: ChatChannel, sessionSnapshot: AuthSessionSnapshot) {
    this.triggerUnreadSummaryRefresh();
    this.emit((sub) => sub.onChannelUpdate?.(channel));
    this.emit((sub) => sub.onManualUnreadConfirmed?.(channel, sessionSnapshot));
  }

  private ingestStaleResponseChannel(slot: ChannelReadSlot, channel: ChatChannel, sessionSnapshot: AuthSessionSnapshot) {
    const userId = sessionSnapshot.userId ?? undefined;
    if (isChannelReadStateNewer(slot.latestServerChannel, channel, userId)) return;
    this.reconcileServerChannel(channel);
    this.emit((sub) => sub.onChannelUpdate?.(channel));
    if (currentMembership(channel, userId)?.manuallyUnread) {
      this.emit((sub) => sub.onManualUnreadConfirmed?.(channel, sessionSnapshot));
    }
  }

  private resumeExecutableQueuedTarget(channelId: string, slot: ChannelReadSlot) {
    if (!slot.readRecovery && slot.queuedReadTarget && this.isTargetExecutable(slot, slot.queuedReadTarget)) {
      if (!this.ensureRetryTimer(channelId) && !slot.pumpRunning) {
        void this.pumpChannel(channelId);
      }
    }
  }

  private rebaseSlotForward(
    slot: ChannelReadSlot,
    channel: ChatChannel,
    incomingViewedAt: string | null,
    deducted: { mentionCount: number; unreadCount: number } | null,
    includeQueuedOpsAndSends: boolean,
  ) {
    if (slot.coalesceTarget && slot.coalesceTarget.epoch === slot.epoch) {
      const rebased = rebaseTargetOnForwardChannel(slot.coalesceTarget, channel, deducted);
      slot.coalesceTarget = rebased;
      if (!rebased) this.clearCoalesceTimer(slot);
    }
    if (slot.queuedReadTarget && slot.queuedReadTarget.epoch === slot.epoch) {
      slot.queuedReadTarget = rebaseTargetOnForwardChannel(slot.queuedReadTarget, channel, deducted);
    }
    if (slot.fallbackReadTargets.length > 0) {
      const nextFallbacks: BoundReadReceiptTarget[] = [];
      for (const candidate of slot.fallbackReadTargets) {
        if (candidate.epoch !== slot.epoch) continue;
        const rebased = rebaseTargetOnForwardChannel(candidate, channel, deducted);
        if (rebased) nextFallbacks.push(rebased);
      }
      slot.fallbackReadTargets = nextFallbacks;
    }
    if (!includeQueuedOpsAndSends) return;
    this.rebaseExplicitClearOpsOnForwardChannel(slot, channel, incomingViewedAt);
    this.rebasePendingSendsOnForwardChannel(slot, channel, incomingViewedAt, deducted);
  }

  private rebaseExplicitClearOpsOnForwardChannel(slot: ChannelReadSlot, channel: ChatChannel, incomingViewedAt: string | null) {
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

  private rebaseQueuedTargetsOnVersionOnly(slot: ChannelReadSlot, channel: ChatChannel, incomingViewedAt: string | null) {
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
    for (const [sendId, record] of slot.pendingSends.entries()) {
      if (!this.isScopeCurrent(record.sessionSnapshot, record.teamScope) || record.epoch !== slot.epoch) {
        slot.pendingSends.delete(sendId);
        continue;
      }
      if (!isViewedAtNewer(record.baselineLastViewedAt, incomingViewedAt)) continue;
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

  private getOrCreateSlot(channelId: string): ChannelReadSlot {
    this.ensureTeamSwitchSubscription();
    let slot = this.slots.get(channelId);
    if (!slot) {
      slot = createChannelReadSlot();
      this.slots.set(channelId, slot);
    }
    return slot;
  }

  private readBaseline(channel: ChatChannel | null, anchor: UnreadAnchor | null, userId?: string) {
    return {
      baselineLastViewedAt: currentMembership(channel, userId)?.lastViewedAt ?? null,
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

  private resetMissingTargetState(slot: ChannelReadSlot) {
    const recovery = slot.readRecovery;
    if (recovery && typeof recovery !== "string" && recovery.retryTimer !== null) {
      this.clock.clearTimeout(recovery.retryTimer);
    }
    slot.readRecovery = null;
    slot.missingTargetIds.clear();
    slot.fallbackReadTargets = [];
  }

  private recordSupersededFallbackTarget(
    slot: ChannelReadSlot,
    previous: BoundReadReceiptTarget | null,
    replacement: BoundReadReceiptTarget,
  ) {
    if (
      !previous ||
      previous.epoch !== slot.epoch ||
      previous.targetMessageId === null ||
      slot.missingTargetIds.has(previous.targetMessageId) ||
      !isReadTargetNewer(previous, replacement)
    ) {
      return;
    }
    const filtered = slot.fallbackReadTargets.filter(
      (item) => item.epoch === slot.epoch && item.targetMessageId !== previous.targetMessageId,
    );
    filtered.push(previous);
    filtered.sort((left, right) => (
      isReadTargetNewer(left, right) ? -1 : isReadTargetNewer(right, left) ? 1 : 0
    ));
    slot.fallbackReadTargets = filtered.slice(-maxFallbackReadTargetsPerChannel);
  }

  private resumeObservedProgress(channelId: string, slot: ChannelReadSlot) {
    if (this.isAutomaticReadBlocked(channelId)) return;
    if (!this.currentEpochHighWater(slot)) {
      while (slot.fallbackReadTargets.length > 0) {
        const candidate = slot.fallbackReadTargets.pop()!;
        if (!this.isTargetExecutable(slot, candidate)) continue;
        slot.queuedReadTarget = { ...candidate, backgroundRetryBudget: 0 };
        break;
      }
    }
    this.syncOptimisticEntryForSlot(channelId, slot);
    this.resumeExecutableQueuedTarget(channelId, slot);
  }

  private finishReadRecovery(channelId: string, slot: ChannelReadSlot, outcome: "readable" | "lookupFailed") {
    slot.readRecovery = null;
    slot.retryAfter = 0;
    if (outcome === "readable") this.resumeObservedProgress(channelId, slot);
    else this.resumeExecutableQueuedTarget(channelId, slot);
    this.emit((sub) => sub.onReadCycleSettled?.(channelId, this.deps.getAuthSession()));
  }

  private recoverMissingReadTarget(slot: ChannelReadSlot, target: BoundReadReceiptTarget) {
    const { channelId, sessionSnapshot, teamScope, targetMessageId: messageId } = target;
    if (!messageId) return;
    // Install the gate before notifying React or evicting the message from any view.
    const recovery: PendingReadRecovery = { retryTimer: null };
    slot.recoveryGeneration = nextChatReadSequence();
    slot.readRecovery = recovery;
    this.syncOptimisticEntryForSlot(channelId, slot);
    const current = () => slot.readRecovery === recovery && slot.epoch === target.epoch &&
      !this.destroyed && this.isScopeCurrent(sessionSnapshot, teamScope);

    const retry = (run: () => Promise<void>) => {
      recovery.retryTimer = this.clock.setTimeout(() => {
        recovery.retryTimer = null;
        if (current()) void run();
      }, chatReadReceiptRetryMs);
    };
    const block = () => {
      slot.readRecovery = "blocked";
      slot.fallbackReadTargets = [];
      slot.queuedReadTarget = null;
      this.syncOptimisticEntryForSlot(channelId, slot);
    };
    const resume = () => {
      this.finishReadRecovery(channelId, slot, "readable");
      this.emit((sub) => sub.onRetryReady?.(channelId));
    };

    const probe = async (canRetry: boolean): Promise<void> => {
      const result = await this.probeChannelAccessibility(channelId, slot);
      if (!current()) return;
      if (result.status === "forbidden") return block();
      if (result.status !== "confirmed" || !(result.startedAt > slot.recoveryGeneration)) {
        if (canRetry) return retry(() => probe(false));
        // Retain observations until a fresh channel or window response confirms access.
        slot.recoveryGeneration = nextChatReadSequence();
        slot.readRecovery = "unverified";
        return;
      }
      const { channel } = result;
      if (!channel) return block();
      this.reconcileServerChannel(channel);
      this.emit((sub) => sub.onChannelUpdate?.(channel));
      if (!current()) return;
      resume();
      this.triggerUnreadSummaryRefresh();
    };

    const refresh = async (canRetry: boolean): Promise<void> => {
      const refreshMessage = this.deps.onRefreshMissingTarget;
      if (!refreshMessage) return probe(true);
      let outcome: ChatMessageRefreshOutcome;
      try {
        outcome = await refreshMessage(channelId, messageId);
      } catch {
        outcome = "failed";
      }
      if (!current()) return;
      if (outcome === "forbidden") return block();
      if (outcome === "unavailable") return probe(true);
      if (outcome === "failed" || outcome === "skipped") {
        if (canRetry) return retry(() => refresh(false));
        // A failed message lookup only suppresses this ID. Never promote a predecessor on failure.
        this.finishReadRecovery(channelId, slot, "lookupFailed");
        return;
      }
      // Both a tombstone and a fresh active message establish channel access.
      resume();
      if (outcome !== "deleted") return;
      this.triggerUnreadSummaryRefresh();
      if (this.currentEpochHighWater(slot)) return;
      const reconciled = await this.resolveReconciledChannel(channelId, slot);
      if (reconciled && !this.destroyed && slot.epoch === target.epoch && this.isScopeCurrent(sessionSnapshot, teamScope)) {
        this.reconcileServerChannel(reconciled);
        this.emit((sub) => sub.onChannelUpdate?.(reconciled));
      }
    };
    void refresh(true);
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
    if (this.destroyed || target.epoch !== slot.epoch) return false;
    if (!this.isScopeCurrent(target.sessionSnapshot, target.teamScope)) return false;
    if (
      target.targetMessageId !== null &&
      (slot.readRecovery === "blocked" || slot.missingTargetIds.has(target.targetMessageId))
    ) {
      return false;
    }
    return !(slot.latestServerChannel && this.isSupersededByChannel(slot.latestServerChannel, target));
  }

  private currentEpochHighWater(slot: ChannelReadSlot): BoundReadReceiptTarget | null {
    if (slot.queuedReadTarget?.epoch === slot.epoch) return slot.queuedReadTarget;
    if (slot.coalesceTarget?.epoch === slot.epoch) return slot.coalesceTarget;
    if (slot.inFlightReadTarget?.epoch === slot.epoch) return slot.inFlightReadTarget;
    return null;
  }

  private promoteCoalescedTarget(channelId: string) {
    const slot = this.slots.get(channelId);
    const pending = slot?.coalesceTarget ?? null;
    if (!slot || !pending) return;
    slot.coalesceTarget = null;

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

  private probeChannelAccessibility(channelId: string, slot: ChannelReadSlot): Promise<ChannelProbeResult> {
    if (slot.channelProbe) return slot.channelProbe;
    const reconcile = Array.from(this.subscribers).find((sub) => sub.onReconcileChannel)?.onReconcileChannel
      ?? this.deps.onReconcileChannel;
    slot.channelProbe = Promise.resolve().then(async (): Promise<ChannelProbeResult> => {
      if (!reconcile || this.slots.get(channelId) !== slot) return { status: "failed" };
      try {
        return { status: "confirmed", ...await reconcile(channelId) };
      } catch (error) {
        return error instanceof ApiError && [403, 404, 410].includes(error.status)
          ? { status: "forbidden" }
          : { status: "failed" };
      }
    }).finally(() => {
      slot.channelProbe = null;
    });
    return slot.channelProbe;
  }

  private async resolveReconciledChannel(channelId: string, slot: ChannelReadSlot): Promise<ChatChannel | null> {
    const result = await this.probeChannelAccessibility(channelId, slot);
    return result.status === "confirmed" ? result.channel : null;
  }

  private setOptimisticEntry(channelId: string, entry: OptimisticChannelReadEntry | null) {
    if (this.destroyed) return;
    const existing = this.optimisticEntries.get(channelId);
    if (entry === null) {
      if (!existing) return;
      const next = new Map(this.optimisticEntries);
      next.delete(channelId);
      this.optimisticEntries = next;
      this.emit((sub) => sub.onOptimisticMapChange?.(next));
      return;
    }
    if (isSameOptimisticEntry(existing, entry)) return;
    const next = new Map(this.optimisticEntries);
    next.set(channelId, entry);
    this.optimisticEntries = next;
    this.emit((sub) => sub.onOptimisticMapChange?.(next));
  }

  private latestOverlayPendingSend(slot: ChannelReadSlot): PendingSendRecord | null {
    let chosen: PendingSendRecord | null = null;
    for (const [sendId, record] of slot.pendingSends.entries()) {
      if (!this.isScopeCurrent(record.sessionSnapshot, record.teamScope) || record.epoch !== slot.epoch) {
        slot.pendingSends.delete(sendId);
        continue;
      }
      if (record.showsOverlay) chosen = record;
    }
    return chosen;
  }

  private syncOptimisticEntryForSlot(channelId: string, slot: ChannelReadSlot) {
    // Queued explicit clear-all takes highest display priority (including behind an earlier partial read).
    const queuedClearAll = slot.explicitOps.find(
      (op): op is ClearAllOperation =>
        op.kind === "clear-all" && op.epoch === slot.epoch && this.isTargetExecutable(slot, op.target),
    );
    if (queuedClearAll) {
      this.setOptimisticEntry(channelId, toOptimisticEntry(queuedClearAll.target, "inFlight", slot.inFlightReadTarget));
      return;
    }

    const inBackoff = slot.readRecovery !== null || slot.retryAfter > this.clock.now();
    if (!inBackoff && slot.queuedReadTarget && this.isTargetExecutable(slot, slot.queuedReadTarget)) {
      this.setOptimisticEntry(channelId, toOptimisticEntry(slot.queuedReadTarget, "inFlight", slot.inFlightReadTarget));
      return;
    }
    if (!inBackoff && slot.coalesceTarget && this.isTargetExecutable(slot, slot.coalesceTarget)) {
      this.setOptimisticEntry(channelId, toOptimisticEntry(slot.coalesceTarget, "coalescing", slot.inFlightReadTarget));
      return;
    }
    if (slot.inFlightReadTarget && this.isTargetExecutable(slot, slot.inFlightReadTarget)) {
      this.setOptimisticEntry(channelId, toOptimisticEntry(slot.inFlightReadTarget, "inFlight"));
      return;
    }
    const activeSend = this.latestOverlayPendingSend(slot);
    if (activeSend) {
      const entry = toPendingSendOptimisticEntry(channelId, activeSend);
      const superseded = Boolean(
        slot.latestServerChannel &&
        isOptimisticReadSupersededByServer(slot.latestServerChannel, entry, activeSend.sessionSnapshot.userId ?? undefined),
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
          if (op.kind === "mark-unread") {
            await this.executeMarkUnreadOp(channelId, slot, op);
          } else {
            await this.executeClearAllOp(channelId, slot, op);
          }
          continue;
        }

        const target = slot.queuedReadTarget;
        if (!target || slot.readRecovery) break;
        if (!this.isTargetExecutable(slot, target)) {
          slot.queuedReadTarget = null;
          this.syncOptimisticEntryForSlot(channelId, slot);
          continue;
        }
        if (slot.retryAfter > this.clock.now()) {
          this.ensureRetryTimer(channelId);
          break;
        }

        slot.queuedReadTarget = null;
        await this.executeReadTarget(channelId, slot, target);
      }
    } finally {
      slot.pumpRunning = false;
      if (!this.destroyed) {
        if (slot.explicitOps.length > 0) {
          void this.pumpChannel(channelId);
        } else {
          this.resumeExecutableQueuedTarget(channelId, slot);
        }
      }
    }
  }

  private async executeMarkUnreadOp(channelId: string, slot: ChannelReadSlot, op: MarkUnreadOperation): Promise<void> {
    const activeUnread: ActiveUnreadOperation = {
      baselineViewedAt: slot.lastKnownViewedAt,
      claimedViewedAt: null,
      epoch: op.epoch,
      supersededByLocalAction: false,
    };
    const userId = op.sessionSnapshot.userId ?? undefined;
    // Before HTTP starts, skip if superseded by ANY newer op (including a newer mark-unread).
    // Once HTTP has run, distinguish read/clear supersession from a queued follow-up mark-unread
    // so an overlapping 1st mark-unread's confirmed server write still protects against a 2nd 404.
    const supersededBeforeStart = () => op.cancelled || activeUnread.supersededByLocalAction || op.epoch !== slot.epoch;
    const supersededByReadOrClear = () => op.cancelled || activeUnread.supersededByLocalAction;
    const hasPendingLocalReadIntent = () => supersededByReadOrClear() || slot.pendingSends.size > 0;
    const isConfirmedManualUnreadOnServer = () => {
      const latestMember = currentMembership(slot.latestServerChannel, userId);
      return Boolean(
        slot.latestServerChannel &&
        latestMember?.manuallyUnread &&
        isViewedAtNewer(activeUnread.baselineViewedAt, latestMember.lastViewedAt ?? null),
      );
    };
    const adjudicateConfirmedServerManualUnread = (allowOwnClaim: boolean) => {
      const latestChannel = slot.latestServerChannel!;
      const latestViewedAt = currentMembership(latestChannel, userId)?.lastViewedAt ?? null;
      if (allowOwnClaim && latestViewedAt && activeUnread.claimedViewedAt === latestViewedAt) {
        slot.lastConfirmedOwnUnreadViewedAt = latestViewedAt;
      }
      this.revokeLocalIntentsOlderThanManualUnread(channelId, slot, latestChannel, op.sessionSnapshot);
    };
    let shouldNotifySettled = false;

    try {
      if (this.destroyed || supersededBeforeStart() || !this.isScopeCurrent(op.sessionSnapshot, op.teamScope)) {
        return;
      }
      slot.activeUnreadOp = activeUnread;
      const response = await this.deps.setChannelUnread(
        op.messageId ? { channelId, messageId: op.messageId } : { channelId },
      );
      if (this.destroyed || !this.isScopeCurrent(op.sessionSnapshot, op.teamScope)) {
        return;
      }

      const responseViewedAt = currentMembership(response.channel, userId)?.lastViewedAt ?? null;
      const ownWrittenVersion = response.readStateVersion !== undefined ? response.readStateVersion : responseViewedAt;
      const responseNotStale = !isChannelReadStateNewer(slot.latestServerChannel, response.channel, userId);
      const superseded = supersededByReadOrClear();

      if (responseNotStale) {
        this.recordServerChannelSnapshot(slot, response.channel, userId);
      }
      if (ownWrittenVersion !== null) {
        slot.lastConfirmedOwnUnreadViewedAt = ownWrittenVersion;
      }

      const newestChannel = slot.latestServerChannel ?? response.channel;
      const newestMember = currentMembership(newestChannel, userId);
      const newestViewedAt = newestMember?.lastViewedAt ?? null;
      const newerServerStateExists = ownWrittenVersion === null
        ? isViewedAtNewer(activeUnread.baselineViewedAt, newestViewedAt)
        : isViewedAtNewer(ownWrittenVersion, newestViewedAt);

      if (newerServerStateExists) {
        // Server state moved past our own write (either direct V7 realtime skipped V5 and was
        // tentatively claimed, or response.channel already reflects a post-write mutation).
        const needsExternalHandling = activeUnread.claimedViewedAt === newestViewedAt || responseNotStale;
        if (!needsExternalHandling) return;
        if (newestMember?.manuallyUnread) {
          this.revokeLocalIntentsOlderThanManualUnread(channelId, slot, newestChannel, op.sessionSnapshot);
          return;
        }
        if (!superseded) slot.manualUnreadSuppressed = false;
        this.rebaseSlotForward(slot, newestChannel, newestViewedAt, null, true);
        this.syncOptimisticEntryForSlot(channelId, slot);
        this.triggerUnreadSummaryRefresh();
        this.emit((sub) => sub.onChannelUpdate?.(newestChannel));
        return;
      }

      if (ownWrittenVersion === null) {
        if (!superseded) slot.manualUnreadSuppressed = false;
        this.syncOptimisticEntryForSlot(channelId, slot);
        this.emit((sub) => sub.onChannelUpdate?.(response.channel));
        return;
      }

      if (superseded) {
        this.rebaseQueuedTargetsOnVersionOnly(slot, newestChannel, newestViewedAt);
        this.syncOptimisticEntryForSlot(channelId, slot);
        shouldNotifySettled = !slot.manualUnreadSuppressed;
        return;
      }

      slot.manualUnreadSuppressed = true;
      this.syncOptimisticEntryForSlot(channelId, slot);
      this.notifyConfirmedManualUnread(response.channel, op.sessionSnapshot);
    } catch (error) {
      if (this.destroyed || !this.isScopeCurrent(op.sessionSnapshot, op.teamScope)) return;

      // 1. Definite 4xx (excluding 408 timeout): confirmed our write did not take effect.
      //    Skip network reconcile, but still causally adjudicate any newer external manual unread already observed.
      if (isDefiniteUnreadRejection(error)) {
        if (isConfirmedManualUnreadOnServer()) {
          adjudicateConfirmedServerManualUnread(false);
          return;
        }
        if (supersededByReadOrClear()) return;
        this.emit((sub) => sub.onManualUnreadFailed?.(channelId, error, op.sessionSnapshot));
        shouldNotifySettled = !slot.manualUnreadSuppressed;
        return;
      }

      // 2. Unsuperseded ambiguous failure with no pending sends and realtime already confirmed:
      //    keep suppression without redundant bootstrap fetch.
      if (!hasPendingLocalReadIntent() && isConfirmedManualUnreadOnServer()) {
        adjudicateConfirmedServerManualUnread(true);
        return;
      }

      // 3. Ambiguous transport / 408 / 5xx failure: ALWAYS reconcile fresh server truth before
      //    allowing any queued clear/read or in-flight send token to proceed.
      // An older accessibility probe cannot confirm this write. Serialize the fresh lookup behind it.
      if (slot.channelProbe) {
        await slot.channelProbe;
        if (this.destroyed || !this.isScopeCurrent(op.sessionSnapshot, op.teamScope)) return;
      }
      const reconciledChannel = await this.resolveReconciledChannel(channelId, slot);
      if (this.destroyed || !this.isScopeCurrent(op.sessionSnapshot, op.teamScope)) {
        return;
      }

      // 3a. Reconciliation failed / unavailable: cannot prove server has no newer manual unread.
      //     Conservatively revoke queued read/clear/send intents & clear optimistic overlay.
      if (!reconciledChannel) {
        if (!slot.explicitOps.some((pending) => pending.kind === "mark-unread" && !pending.cancelled)) {
          this.applyExternalManualUnreadBoundary(channelId, slot);
        } else {
          slot.manualUnreadSuppressed = true;
        }
        this.triggerUnreadSummaryRefresh();
        if (!supersededByReadOrClear()) {
          this.emit((sub) => sub.onManualUnreadFailed?.(channelId, error, op.sessionSnapshot));
        }
        return;
      }

      // 3b. Authoritative server snapshot obtained: ingest and adjudicate causally.
      this.reconcileServerChannel(reconciledChannel);
      if (isConfirmedManualUnreadOnServer()) {
        adjudicateConfirmedServerManualUnread(!hasPendingLocalReadIntent());
        return;
      }
      if (supersededByReadOrClear()) return;

      const reconciledMember = currentMembership(reconciledChannel, userId);
      if (reconciledMember && !reconciledMember.manuallyUnread) {
        slot.manualUnreadSuppressed = false;
        this.emit((sub) => sub.onChannelUpdate?.(reconciledChannel));
        this.emit((sub) => sub.onManualUnreadFailed?.(channelId, error, op.sessionSnapshot));
        shouldNotifySettled = true;
        return;
      }
      // Server still manuallyUnread (e.g. prior markUnread): keep suppression active.
      slot.manualUnreadSuppressed = true;
      this.triggerUnreadSummaryRefresh();
      this.emit((sub) => sub.onManualUnreadFailed?.(channelId, error, op.sessionSnapshot));
    } finally {
      if (slot.activeUnreadOp === activeUnread) {
        slot.activeUnreadOp = null;
      }
      slot.pendingUnreadMutations = Math.max(0, slot.pendingUnreadMutations - 1);
      if (shouldNotifySettled && !this.destroyed && this.isScopeCurrent(op.sessionSnapshot, op.teamScope)) {
        this.emit((sub) => sub.onReadCycleSettled?.(channelId, op.sessionSnapshot));
      }
    }
  }

  private async executeClearAllOp(channelId: string, slot: ChannelReadSlot, op: ClearAllOperation): Promise<void> {
    if (this.destroyed || op.epoch !== slot.epoch || !this.isScopeCurrent(op.sessionSnapshot, op.teamScope)) {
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
      if (this.destroyed || !this.isScopeCurrent(op.sessionSnapshot, op.teamScope)) return;
      if (op.epoch !== slot.epoch) {
        this.ingestStaleResponseChannel(slot, response.channel, op.sessionSnapshot);
        return;
      }

      const userId = op.sessionSnapshot.userId ?? undefined;
      const member = currentMembership(response.channel, userId);
      const responseViewedAt = member?.lastViewedAt ?? null;
      const responseNotStale = !isChannelReadStateNewer(slot.latestServerChannel, response.channel, userId);
      const concurrentExternalManualUnread = Boolean(
        responseNotStale &&
        member?.manuallyUnread &&
        (
          isViewedAtNewer(op.baselineLastViewedAt, responseViewedAt) ||
          isViewedAtNewer(response.readStateVersion ?? null, responseViewedAt)
        ),
      );
      if (responseNotStale) {
        this.recordServerChannelSnapshot(slot, response.channel, userId);
      }
      if (concurrentExternalManualUnread) {
        if (slot.inFlightReadTarget === op.target) slot.inFlightReadTarget = null;
        this.applyExternalManualUnreadBoundary(channelId, slot);
        this.notifyConfirmedManualUnread(response.channel, op.sessionSnapshot);
        return;
      }
      this.triggerUnreadSummaryRefresh();
      this.emit((sub) => sub.onChannelUpdate?.(response.channel));
      this.emit((sub) => sub.onReadResponseConfirmed?.(response.channel, op.sessionSnapshot));
    } catch (error) {
      if (this.destroyed || op.epoch !== slot.epoch || !this.isScopeCurrent(op.sessionSnapshot, op.teamScope)) {
        return;
      }
      this.emit((sub) => sub.onNotify?.(error instanceof Error ? error.message : "标记已读失败"));
    } finally {
      if (slot.inFlightReadTarget === op.target) slot.inFlightReadTarget = null;
      this.syncOptimisticEntryForSlot(channelId, slot);
      if (!this.destroyed && this.isScopeCurrent(op.sessionSnapshot, op.teamScope)) {
        this.emit((sub) => sub.onReadCycleSettled?.(channelId, op.sessionSnapshot));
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
      if (this.destroyed || !this.isScopeCurrent(target.sessionSnapshot, target.teamScope)) return;
      if (target.epoch !== slot.epoch) {
        this.ingestStaleResponseChannel(slot, response.channel, target.sessionSnapshot);
        return;
      }

      slot.retryAfter = 0;
      const userId = target.sessionSnapshot.userId ?? undefined;
      const member = currentMembership(response.channel, userId);
      const responseViewedAt = member?.lastViewedAt ?? null;
      const responseReadPos = readPositionFromValues(
        member?.lastReadAt,
        member?.lastReadOrderKey ?? response.lastReadOrderKey,
        member?.lastReadMessageId,
      );
      const targetReadPos = readPositionFromValues(target.targetCreatedAt, target.targetOrderKey, target.targetMessageId);
      const responseNotStale = !isChannelReadStateNewer(slot.latestServerChannel, response.channel, userId);
      const concurrentExternalManualUnread = Boolean(
        responseNotStale &&
        (
          member?.manuallyUnread ||
          (
            targetReadPos !== null &&
            (!responseReadPos || compareChatReadPosition(responseReadPos, targetReadPos) < 0) &&
            (
              isViewedAtNewer(target.baselineLastViewedAt, responseViewedAt) ||
              isViewedAtNewer(response.readStateVersion ?? null, responseViewedAt)
            )
          )
        ),
      );
      if (responseNotStale) {
        this.recordServerChannelSnapshot(slot, response.channel, userId);
      }

      if (concurrentExternalManualUnread) {
        if (slot.inFlightReadTarget === target) slot.inFlightReadTarget = null;
        this.applyExternalManualUnreadBoundary(channelId, slot);
        this.notifyConfirmedManualUnread(response.channel, target.sessionSnapshot);
        return;
      }

      const deducted = target.alreadyAccountedForInRebase
        ? { mentionCount: 0, unreadCount: 0 }
        : { mentionCount: target.coveredMentionCount, unreadCount: target.coveredUnreadCount };
      target.alreadyAccountedForInRebase = true;

      if (responseNotStale) {
        this.rebaseSlotForward(slot, response.channel, responseViewedAt, deducted, true);
      }
      if (slot.inFlightReadTarget === target) slot.inFlightReadTarget = null;

      this.syncOptimisticEntryForSlot(channelId, slot);
      this.emit((sub) => sub.onChannelUpdate?.(response.channel));
      this.emit((sub) => sub.onReadResponseConfirmed?.(response.channel, target.sessionSnapshot));
      this.triggerUnreadSummaryRefresh();
    } catch (error) {
      if (this.destroyed || target.epoch !== slot.epoch || !this.isScopeCurrent(target.sessionSnapshot, target.teamScope)) {
        return;
      }

      if (slot.inFlightReadTarget === target) slot.inFlightReadTarget = null;

      const candidateQueued = slot.queuedReadTarget?.epoch === slot.epoch ? slot.queuedReadTarget : null;
      const candidateCoalesce = slot.coalesceTarget?.epoch === slot.epoch ? slot.coalesceTarget : null;
      this.clearCoalesceTimer(slot);
      slot.coalesceTarget = null;

      let preservedHigher: BoundReadReceiptTarget | null = null;
      for (const candidate of [candidateQueued, candidateCoalesce]) {
        if (!candidate || !isReadTargetNewer(target, candidate)) continue;
        if (!preservedHigher || isReadTargetNewer(preservedHigher, candidate)) {
          preservedHigher = candidate;
        }
      }

      if (isTargetedReadNotFound(target, error)) {
        const missingId = target.targetMessageId!;
        slot.missingTargetIds.add(missingId);
        slot.fallbackReadTargets = slot.fallbackReadTargets.filter((item) => item.targetMessageId !== missingId);
        if (preservedHigher && this.isTargetExecutable(slot, preservedHigher)) {
          slot.queuedReadTarget = preservedHigher;
        } else {
          slot.queuedReadTarget = null;
        }
        this.recoverMissingReadTarget(slot, target);
        return;
      }

      slot.retryAfter = this.clock.now() + chatReadReceiptRetryMs;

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
      if (slot.inFlightReadTarget === target) slot.inFlightReadTarget = null;
      if (!this.destroyed && this.isScopeCurrent(target.sessionSnapshot, target.teamScope)) {
        this.emit((sub) => sub.onReadCycleSettled?.(channelId, target.sessionSnapshot));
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
    onReconcileChannel: async channelId => chatChannelReadProof(await getChatBootstrap({ fresh: true }), channelId),
    onRefreshMissingTarget: refreshChatMessageForReadRecovery,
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
