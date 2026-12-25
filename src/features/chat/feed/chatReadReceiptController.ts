import type { AuthSessionSnapshot } from "../../../state/authSessionGuard";
import type { ChatChannel, ChatMessage } from "../../../types/orf";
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
  remainingMainMentionCount: number;
  remainingMainUnreadCount: number;
  targetCreatedAt: string | null;
  targetMessageId: string | null;
};

export type BoundReadReceiptTarget = ReadReceiptTargetInput & {
  backgroundRetryBudget: number;
  epoch: number;
  sessionSnapshot: AuthSessionSnapshot;
};

type QueuedChannelOperation =
  | {
      epoch: number;
      kind: "clear-all";
      sessionSnapshot: AuthSessionSnapshot;
      target: BoundReadReceiptTarget;
    }
  | {
      epoch: number;
      kind: "mark-unread";
      messageId?: string;
      sessionSnapshot: AuthSessionSnapshot;
    };

type ChannelReadSlot = {
  coalesceTarget: BoundReadReceiptTarget | null;
  coalesceTimer: ReturnType<typeof setTimeout> | null;
  epoch: number;
  explicitOps: QueuedChannelOperation[];
  inFlightReadTarget: BoundReadReceiptTarget | null;
  latestServerChannel: ChatChannel | null;
  pendingSendOverlay: {
    entry: OptimisticChannelReadEntry;
    sessionSnapshot: AuthSessionSnapshot;
  } | null;
  pendingUnreadMutations: number;
  pumpRunning: boolean;
  queuedReadTarget: BoundReadReceiptTarget | null;
  retryAfter: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
};

export type ChatReadReceiptControllerDeps = {
  clock?: ReadReceiptClock;
  getAuthSession: () => AuthSessionSnapshot;
  isAuthSessionCurrent: (snapshot: AuthSessionSnapshot) => boolean;
  markChannelRead: (
    channelId: string,
    input: { includeThreads?: boolean; messageId?: string },
  ) => Promise<{ channel: ChatChannel }>;
  onChannelUpdate: (channel: ChatChannel) => void;
  onManualUnreadConfirmed?: (channel: ChatChannel, sessionSnapshot: AuthSessionSnapshot) => void;
  onManualUnreadFailed?: (channelId: string, error: unknown, sessionSnapshot: AuthSessionSnapshot) => void;
  onNotify: (message: string) => void;
  onOptimisticMapChange: (entries: ReadonlyMap<string, OptimisticChannelReadEntry>) => void;
  onReadCycleSettled?: (channelId: string, sessionSnapshot: AuthSessionSnapshot) => void;
  onReadResponseConfirmed?: (channel: ChatChannel, sessionSnapshot: AuthSessionSnapshot) => void;
  onRetryReady?: (channelId: string) => void;
  onUnreadSummaryRefresh: () => Promise<void>;
  setChannelUnread: (input: { channelId: string; messageId?: string }) => Promise<{ channel: ChatChannel }>;
};

const defaultClock: ReadReceiptClock = {
  clearTimeout: (handle) => globalThis.clearTimeout(handle),
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
};

function createChannelReadSlot(): ChannelReadSlot {
  return {
    coalesceTarget: null,
    coalesceTimer: null,
    epoch: 0,
    explicitOps: [],
    inFlightReadTarget: null,
    latestServerChannel: null,
    pendingSendOverlay: null,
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
): OptimisticChannelReadEntry {
  return {
    baselineLastViewedAt: target.baselineLastViewedAt,
    baselineMainMentionCount: target.baselineMainMentionCount,
    baselineUnreadCount: target.baselineUnreadCount,
    channelId: target.channelId,
    clearsAllMainUnread: target.clearsAllMainUnread,
    clearsThreads: target.clearsThreads,
    epoch: target.epoch,
    phase,
    remainingMainMentionCount: target.remainingMainMentionCount,
    remainingMainUnreadCount: target.remainingMainUnreadCount,
    targetCreatedAt: target.targetCreatedAt,
    targetMessageId: target.targetMessageId,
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

function rebaseTargetOnConfirmedChannel(
  target: BoundReadReceiptTarget,
  confirmedChannel: ChatChannel,
): BoundReadReceiptTarget | null {
  const userId = target.sessionSnapshot.userId ?? undefined;
  const member = currentMembership(confirmedChannel, userId);
  if (!member) return null;

  if (
    target.targetMessageId !== null &&
    target.targetCreatedAt !== null &&
    !member.manuallyUnread &&
    member.lastReadAt !== null &&
    member.lastReadAt !== undefined &&
    member.lastReadAt >= target.targetCreatedAt
  ) {
    return null;
  }

  return {
    ...target,
    baselineLastViewedAt: member.lastViewedAt ?? null,
    baselineMainMentionCount: confirmedChannel.mainMentionCount,
    baselineUnreadCount: confirmedChannel.unreadCount,
  };
}

export class ChatReadReceiptController {
  private readonly clock: ReadReceiptClock;
  private readonly deps: ChatReadReceiptControllerDeps;
  private disposed = false;
  private optimisticEntries = new Map<string, OptimisticChannelReadEntry>();
  private readonly slots = new Map<string, ChannelReadSlot>();

  constructor(deps: ChatReadReceiptControllerDeps) {
    this.deps = deps;
    this.clock = deps.clock ?? defaultClock;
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

  hasPendingSendOverlay(channelId: string): boolean {
    return Boolean(this.slots.get(channelId)?.pendingSendOverlay);
  }

  ensureRetryTimer(channelId: string): boolean {
    const slot = this.slots.get(channelId);
    if (!slot) return false;
    const now = this.clock.now();
    if (slot.retryAfter <= now) return false;
    if (slot.retryTimer === null) {
      slot.retryTimer = this.clock.setTimeout(() => {
        slot.retryTimer = null;
        if (this.disposed) return;
        this.deps.onRetryReady?.(channelId);
        void this.pumpChannel(channelId);
      }, slot.retryAfter - now);
    }
    return true;
  }

  reconcileServerChannels(channels: readonly ChatChannel[]) {
    for (const channel of channels) {
      this.reconcileServerChannel(channel);
    }
  }

  reconcileServerChannel(channel: ChatChannel) {
    const slot = this.slots.get(channel.id);
    if (!slot) return;
    const activeUserId = this.deps.getAuthSession().userId ?? undefined;
    if (!isChannelReadStateNewer(slot.latestServerChannel, channel, activeUserId)) {
      slot.latestServerChannel = channel;
    }

    if (slot.coalesceTarget && this.isSupersededByChannel(channel, slot.coalesceTarget)) {
      this.clearCoalesceTimer(slot);
      slot.coalesceTarget = null;
    }

    if (slot.queuedReadTarget && this.isSupersededByChannel(channel, slot.queuedReadTarget)) {
      slot.queuedReadTarget = null;
    }

    if (
      slot.pendingSendOverlay &&
      (
        !this.deps.isAuthSessionCurrent(slot.pendingSendOverlay.sessionSnapshot) ||
        isOptimisticReadSupersededByServer(
          channel,
          slot.pendingSendOverlay.entry,
          slot.pendingSendOverlay.sessionSnapshot.userId ?? undefined,
        )
      )
    ) {
      slot.pendingSendOverlay = null;
    }

    const existing = this.optimisticEntries.get(channel.id);
    if (
      existing &&
      isOptimisticReadSupersededByServer(channel, existing, activeUserId)
    ) {
      this.syncOptimisticEntryForSlot(channel.id, slot);
    }
  }

  commitReadTarget(input: ReadReceiptTargetInput, options: { immediate: boolean }) {
    const sessionSnapshot = this.deps.getAuthSession();
    const slot = this.getOrCreateSlot(input.channelId);
    const target: BoundReadReceiptTarget = {
      ...input,
      backgroundRetryBudget: 1,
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

    slot.pendingSendOverlay = null;

    const sameEpochInFlight = slot.inFlightReadTarget?.epoch === slot.epoch ? slot.inFlightReadTarget : null;
    if (slot.pumpRunning || sameEpochInFlight) {
      this.clearCoalesceTimer(slot);
      slot.coalesceTarget = null;
      slot.queuedReadTarget = target;
      this.setOptimisticEntry(input.channelId, toOptimisticEntry(target, "inFlight"));
      void this.pumpChannel(input.channelId);
      return;
    }

    if (options.immediate) {
      this.clearCoalesceTimer(slot);
      slot.coalesceTarget = null;
      slot.queuedReadTarget = target;
      this.setOptimisticEntry(input.channelId, toOptimisticEntry(target, "inFlight"));
      void this.pumpChannel(input.channelId);
      return;
    }

    slot.coalesceTarget = target;
    this.setOptimisticEntry(input.channelId, toOptimisticEntry(target, "coalescing"));
    if (slot.coalesceTimer === null) {
      slot.coalesceTimer = this.clock.setTimeout(() => {
        slot.coalesceTimer = null;
        this.promoteCoalescedTarget(input.channelId);
      }, chatReadReceiptCoalesceMs);
    }
  }

  flushChannel(channelId: string | null | undefined) {
    if (!channelId) return;
    const slot = this.slots.get(channelId);
    if (!slot) return;
    this.clearCoalesceTimer(slot);
    this.promoteCoalescedTarget(channelId);
  }

  beginMainMessageSend(input: {
    anchor: UnreadAnchor | null;
    channel: ChatChannel | null;
    channelId: string;
  }): { sendEpoch: number; sessionSnapshot: AuthSessionSnapshot } {
    const sessionSnapshot = this.deps.getAuthSession();
    const slot = this.getOrCreateSlot(input.channelId);
    const sendEpoch = slot.epoch;
    const hadPendingUnread = slot.pendingUnreadMutations > 0;
    const hasUnread = Boolean(input.anchor && (input.anchor.unreadCount > 0 || input.anchor.manuallyUnread));
    if (!hasUnread && !hadPendingUnread) {
      return { sendEpoch, sessionSnapshot };
    }

    slot.retryAfter = 0;
    this.clearRetryTimer(slot);

    const baseline = this.readBaseline(input.channel, input.anchor, sessionSnapshot.userId ?? undefined);
    // Show an ephemeral send-clear overlay at 0ms (preserving concurrent incoming deltas)
    // and wait for the persisted response.message.id in completeMainMessageSend so the
    // server write always carries a concrete bounded message watermark.
    const overlay: OptimisticChannelReadEntry = {
      ...baseline,
      channelId: input.channelId,
      clearsAllMainUnread: true,
      clearsThreads: false,
      epoch: slot.epoch,
      phase: "coalescing",
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 0,
      targetCreatedAt: null,
      targetMessageId: null,
    };
    slot.pendingSendOverlay = { entry: overlay, sessionSnapshot };
    this.setOptimisticEntry(input.channelId, overlay);
    return { sendEpoch, sessionSnapshot };
  }

  completeMainMessageSend(input: {
    anchor: UnreadAnchor | null;
    channel: ChatChannel | null;
    channelId: string;
    sendEpoch?: number;
    sentMessage: ChatMessage;
    sessionSnapshot: AuthSessionSnapshot;
  }) {
    if (input.sentMessage.rootMessageId) return;
    if (!this.deps.isAuthSessionCurrent(input.sessionSnapshot)) return;

    const slot = this.getOrCreateSlot(input.channelId);
    if (input.sendEpoch !== undefined && slot.epoch !== input.sendEpoch) {
      return;
    }

    const hadPendingUnread = slot.pendingUnreadMutations > 0;
    const hadPendingSendOverlay = Boolean(slot.pendingSendOverlay);
    const hasUnread = Boolean(input.anchor && (input.anchor.unreadCount > 0 || input.anchor.manuallyUnread));
    if (!hasUnread && !hadPendingUnread && !hadPendingSendOverlay) {
      return;
    }

    if (hadPendingUnread) {
      slot.epoch += 1;
      this.clearTimers(slot);
      slot.coalesceTarget = null;
      slot.queuedReadTarget = null;
    }
    slot.pendingSendOverlay = null;
    slot.retryAfter = 0;
    this.clearRetryTimer(slot);

    const baseline = this.readBaseline(
      input.channel ?? slot.latestServerChannel,
      input.anchor,
      input.sessionSnapshot.userId ?? undefined,
    );
    const target: BoundReadReceiptTarget = {
      ...baseline,
      backgroundRetryBudget: 1,
      channelId: input.channelId,
      clearsAllMainUnread: true,
      clearsThreads: false,
      epoch: slot.epoch,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 0,
      sessionSnapshot: input.sessionSnapshot,
      targetCreatedAt: input.sentMessage.createdAt,
      targetMessageId: input.sentMessage.id,
    };

    const currentEpochHighWater = this.currentEpochHighWater(slot);
    if (currentEpochHighWater && !isReadTargetNewer(currentEpochHighWater, target)) {
      this.syncOptimisticEntryForSlot(input.channelId, slot);
      return;
    }

    this.clearCoalesceTimer(slot);
    slot.coalesceTarget = null;
    slot.queuedReadTarget = target;
    this.setOptimisticEntry(input.channelId, toOptimisticEntry(target, "inFlight"));
    void this.pumpChannel(input.channelId);
  }

  failMainMessageSend(channelId: string, sessionSnapshot: AuthSessionSnapshot) {
    if (!this.deps.isAuthSessionCurrent(sessionSnapshot)) return;
    const slot = this.slots.get(channelId);
    if (!slot || !slot.pendingSendOverlay) return;
    slot.pendingSendOverlay = null;
    this.syncOptimisticEntryForSlot(channelId, slot);
  }

  clearChannelUnread(input: {
    anchor: UnreadAnchor | null;
    channel: ChatChannel | null;
    channelId: string;
  }): Promise<void> {
    const sessionSnapshot = this.deps.getAuthSession();
    const slot = this.getOrCreateSlot(input.channelId);
    slot.epoch += 1;
    const capturedEpoch = slot.epoch;
    this.clearTimers(slot);
    slot.coalesceTarget = null;
    slot.queuedReadTarget = null;
    slot.pendingSendOverlay = null;
    slot.retryAfter = 0;

    const baseline = this.readBaseline(input.channel, input.anchor, sessionSnapshot.userId ?? undefined);
    const target: BoundReadReceiptTarget = {
      ...baseline,
      backgroundRetryBudget: 0,
      channelId: input.channelId,
      clearsAllMainUnread: true,
      clearsThreads: true,
      epoch: capturedEpoch,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 0,
      sessionSnapshot,
      targetCreatedAt: null,
      targetMessageId: null,
    };

    slot.explicitOps.push({
      epoch: capturedEpoch,
      kind: "clear-all",
      sessionSnapshot,
      target,
    });
    this.setOptimisticEntry(input.channelId, toOptimisticEntry(target, "inFlight"));
    return this.pumpChannel(input.channelId);
  }

  markUnread(channelId: string, messageId?: string): Promise<void> {
    const sessionSnapshot = this.deps.getAuthSession();
    const slot = this.getOrCreateSlot(channelId);
    slot.epoch += 1;
    const capturedEpoch = slot.epoch;
    this.clearTimers(slot);
    slot.coalesceTarget = null;
    slot.queuedReadTarget = null;
    slot.pendingSendOverlay = null;
    slot.retryAfter = 0;
    slot.pendingUnreadMutations += 1;
    this.setOptimisticEntry(channelId, null);

    slot.explicitOps.push({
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
      slot.coalesceTarget = null;
      slot.queuedReadTarget = null;
      slot.pendingSendOverlay = null;
      slot.explicitOps = [];
      slot.pendingUnreadMutations = 0;
      slot.inFlightReadTarget = null;
    }
    this.slots.clear();
    if (this.optimisticEntries.size > 0) {
      this.optimisticEntries = new Map();
      this.deps.onOptimisticMapChange(this.optimisticEntries);
    }
  }

  dispose() {
    this.disposed = true;
    for (const [channelId, slot] of this.slots.entries()) {
      this.clearTimers(slot);
      slot.pendingSendOverlay = null;
      const pending = slot.coalesceTarget;
      slot.coalesceTarget = null;
      if (!pending) continue;
      if (!this.isTargetExecutable(slot, pending)) continue;
      const existingQueued = slot.queuedReadTarget?.epoch === slot.epoch ? slot.queuedReadTarget : null;
      if (!existingQueued || isReadTargetNewer(existingQueued, pending)) {
        slot.queuedReadTarget = pending;
      }
      void this.pumpChannel(channelId);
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
    this.setOptimisticEntry(channelId, toOptimisticEntry(slot.queuedReadTarget ?? pending, "inFlight"));
    void this.pumpChannel(channelId);
  }

  private setOptimisticEntry(channelId: string, entry: OptimisticChannelReadEntry | null) {
    if (this.disposed) return;
    const existing = this.optimisticEntries.get(channelId);
    if (entry === null) {
      if (!existing) return;
      const next = new Map(this.optimisticEntries);
      next.delete(channelId);
      this.optimisticEntries = next;
      this.deps.onOptimisticMapChange(next);
      return;
    }
    if (isSameOptimisticEntry(existing, entry)) return;
    const next = new Map(this.optimisticEntries);
    next.set(channelId, entry);
    this.optimisticEntries = next;
    this.deps.onOptimisticMapChange(next);
  }

  private syncOptimisticEntryForSlot(channelId: string, slot: ChannelReadSlot) {
    const queued = slot.queuedReadTarget && this.isTargetExecutable(slot, slot.queuedReadTarget)
      ? slot.queuedReadTarget
      : null;
    if (queued) {
      this.setOptimisticEntry(channelId, toOptimisticEntry(queued, "inFlight"));
      return;
    }
    const coalescing = slot.coalesceTarget && this.isTargetExecutable(slot, slot.coalesceTarget)
      ? slot.coalesceTarget
      : null;
    if (coalescing) {
      this.setOptimisticEntry(channelId, toOptimisticEntry(coalescing, "coalescing"));
      return;
    }
    const inFlight = slot.inFlightReadTarget && this.isTargetExecutable(slot, slot.inFlightReadTarget)
      ? slot.inFlightReadTarget
      : null;
    if (inFlight) {
      this.setOptimisticEntry(channelId, toOptimisticEntry(inFlight, "inFlight"));
      return;
    }
    if (slot.pendingSendOverlay && slot.pendingSendOverlay.entry.epoch === slot.epoch) {
      const serverChannel = slot.latestServerChannel;
      const validSession = this.deps.isAuthSessionCurrent(slot.pendingSendOverlay.sessionSnapshot);
      const superseded = Boolean(
        !validSession ||
        (serverChannel &&
          isOptimisticReadSupersededByServer(
            serverChannel,
            slot.pendingSendOverlay.entry,
            slot.pendingSendOverlay.sessionSnapshot.userId ?? undefined,
          )),
      );
      if (!superseded) {
        this.setOptimisticEntry(channelId, slot.pendingSendOverlay.entry);
        return;
      }
      slot.pendingSendOverlay = null;
    }
    this.setOptimisticEntry(channelId, null);
  }

  private async pumpChannel(channelId: string): Promise<void> {
    const slot = this.slots.get(channelId);
    if (!slot || slot.pumpRunning) return;
    slot.pumpRunning = true;

    try {
      while (true) {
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
      const hasMoreWork =
        slot.explicitOps.length > 0 ||
        Boolean(slot.queuedReadTarget && this.isTargetExecutable(slot, slot.queuedReadTarget) && slot.retryAfter <= this.clock.now());
      if (hasMoreWork) {
        void this.pumpChannel(channelId);
      }
    }
  }

  private async executeExplicitOp(
    channelId: string,
    slot: ChannelReadSlot,
    op: QueuedChannelOperation,
  ): Promise<void> {
    if (op.kind === "mark-unread") {
      try {
        if (op.epoch !== slot.epoch || !this.deps.isAuthSessionCurrent(op.sessionSnapshot)) {
          return;
        }
        const response = await this.deps.setChannelUnread(
          op.messageId ? { channelId, messageId: op.messageId } : { channelId },
        );
        if (op.epoch !== slot.epoch || !this.deps.isAuthSessionCurrent(op.sessionSnapshot)) {
          return;
        }
        slot.latestServerChannel = response.channel;
        void this.deps.onUnreadSummaryRefresh().catch(() => undefined);
        if (!this.disposed) {
          this.deps.onChannelUpdate(response.channel);
          this.deps.onManualUnreadConfirmed?.(response.channel, op.sessionSnapshot);
        }
      } catch (error) {
        if (op.epoch !== slot.epoch || !this.deps.isAuthSessionCurrent(op.sessionSnapshot)) {
          return;
        }
        if (!this.disposed) {
          this.deps.onManualUnreadFailed?.(channelId, error, op.sessionSnapshot);
        }
      } finally {
        slot.pendingUnreadMutations = Math.max(0, slot.pendingUnreadMutations - 1);
      }
      return;
    }

    // op.kind === "clear-all"
    if (op.epoch !== slot.epoch || !this.deps.isAuthSessionCurrent(op.sessionSnapshot)) {
      return;
    }
    slot.inFlightReadTarget = op.target;
    this.setOptimisticEntry(channelId, toOptimisticEntry(op.target, "inFlight"));
    try {
      const response = await this.deps.markChannelRead(channelId, { includeThreads: true });
      if (op.epoch !== slot.epoch || !this.deps.isAuthSessionCurrent(op.sessionSnapshot)) {
        return;
      }
      slot.latestServerChannel = response.channel;
      void this.deps.onUnreadSummaryRefresh().catch(() => undefined);
      if (!this.disposed) {
        this.deps.onChannelUpdate(response.channel);
        this.deps.onReadResponseConfirmed?.(response.channel, op.sessionSnapshot);
      }
    } catch (error) {
      if (op.epoch !== slot.epoch || !this.deps.isAuthSessionCurrent(op.sessionSnapshot)) {
        return;
      }
      if (!this.disposed) {
        this.deps.onNotify(error instanceof Error ? error.message : "标记已读失败");
      }
    } finally {
      if (slot.inFlightReadTarget === op.target) {
        slot.inFlightReadTarget = null;
      }
      this.syncOptimisticEntryForSlot(channelId, slot);
      if (!this.disposed && this.deps.isAuthSessionCurrent(op.sessionSnapshot)) {
        this.deps.onReadCycleSettled?.(channelId, op.sessionSnapshot);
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
      if (target.epoch !== slot.epoch || !this.deps.isAuthSessionCurrent(target.sessionSnapshot)) {
        return;
      }

      slot.retryAfter = 0;
      const responseUserId = target.sessionSnapshot.userId ?? undefined;
      if (!isChannelReadStateNewer(slot.latestServerChannel, response.channel, responseUserId)) {
        slot.latestServerChannel = response.channel;
      }

      // Rebase any same-epoch queued or coalescing higher watermark onto this confirmed
      // server response BEFORE publishing onChannelUpdate so the UI never flashes back to
      // the intermediate unread count while the newer watermark is still pending.
      if (slot.queuedReadTarget && slot.queuedReadTarget.epoch === slot.epoch) {
        slot.queuedReadTarget = rebaseTargetOnConfirmedChannel(slot.queuedReadTarget, response.channel);
      }
      if (slot.coalesceTarget && slot.coalesceTarget.epoch === slot.epoch) {
        const rebased = rebaseTargetOnConfirmedChannel(slot.coalesceTarget, response.channel);
        slot.coalesceTarget = rebased;
        if (!rebased) this.clearCoalesceTimer(slot);
      }
      if (slot.inFlightReadTarget === target) {
        slot.inFlightReadTarget = null;
      }

      this.syncOptimisticEntryForSlot(channelId, slot);
      if (!this.disposed) {
        this.deps.onChannelUpdate(response.channel);
        this.deps.onReadResponseConfirmed?.(response.channel, target.sessionSnapshot);
      }
      void this.deps.onUnreadSummaryRefresh().catch(() => undefined);
    } catch {
      if (target.epoch !== slot.epoch || !this.deps.isAuthSessionCurrent(target.sessionSnapshot)) {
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
      if (!this.disposed && this.deps.isAuthSessionCurrent(target.sessionSnapshot)) {
        this.deps.onReadCycleSettled?.(channelId, target.sessionSnapshot);
      }
    }
  }
}
