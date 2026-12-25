import type { ChatChannel, ChatMessage } from "../../../types/orf";
import { isChatFeedAtLatest } from "./chatFeedScroll";
import { chatMessageSendStatus, currentMembership, type UnreadAnchor } from "./chatModels";

export const chatReadReceiptCoalesceMs = 200;
export const chatReadReceiptRetryMs = 3000;
export const chatReadReceiptVisibleRatio = 0.25;

const chatBroadcastMentionPattern = /(^|[^A-Za-z0-9_@.])@(all|channel|here|所有人)(?=$|[^A-Za-z0-9_])/i;

export function doesChatMessageMentionUser(message: ChatMessage, currentUserId?: string) {
  if (!currentUserId || message.authorUserId === currentUserId) return false;
  return (
    message.body.includes(`orf-user:${currentUserId}`) ||
    chatBroadcastMentionPattern.test(message.body)
  );
}

export type ChatReadThroughSelection = {
  candidate: ChatMessage;
  coveredLoadedCount: number;
  coveredLoadedMentionCount: number;
  coversAllMainUnread: boolean;
  remainingMainMentionCount: number;
  remainingMainUnreadCount: number;
};

export type ChatReadTargetWatermark = {
  targetCreatedAt: string | null;
  targetMessageId: string | null;
};

export type OptimisticChannelReadEntry = ChatReadTargetWatermark & {
  aheadInFlightMentionCount?: number;
  aheadInFlightTargetCreatedAt?: string | null;
  aheadInFlightUnreadCount?: number;
  baselineLastViewedAt: string | null;
  baselineMainMentionCount: number;
  baselineUnreadCount: number;
  channelId: string;
  clearsAllMainUnread: boolean;
  clearsThreads: boolean;
  coveredMentionCount?: number;
  coveredUnreadCount?: number;
  epoch: number;
  phase: "coalescing" | "inFlight";
  remainingMainMentionCount: number;
  remainingMainUnreadCount: number;
};

export type ChatComposerInteractionKind = "composer-focus" | "message-send";

export type ChatComposerInteractionReadPlan =
  | { kind: "flush-visible" }
  | {
      kind: "mark-message-read";
      targetCreatedAt: string;
      targetMessageId: string;
    };

type ChatReadThroughCandidateInput = {
  container: HTMLElement | null;
  currentUserId?: string;
  hasNewerMessages?: boolean;
  messages: ChatMessage[];
  minVisibleRatio?: number;
  unreadAnchor: UnreadAnchor | null;
  visiblePageSyncedThroughAt?: string | null;
};

export function isChatMessageUnreadForAnchor(
  message: ChatMessage,
  unreadAnchor: UnreadAnchor | null,
  currentUserId?: string,
) {
  if (!unreadAnchor || message.rootMessageId || message.deletedAt || chatMessageSendStatus(message)) return false;
  if (unreadAnchor.lastReadAt && message.createdAt <= unreadAnchor.lastReadAt) return false;
  return unreadAnchor.manuallyUnread || message.authorUserId !== currentUserId;
}

export function chatMessageVisibleHeight(container: HTMLElement, messageElement: HTMLElement) {
  const containerRect = container.getBoundingClientRect();
  const messageRect = messageElement.getBoundingClientRect();
  if (containerRect.height <= 0 || messageRect.height <= 0) return 0;
  return Math.max(0, Math.min(containerRect.bottom, messageRect.bottom) - Math.max(containerRect.top, messageRect.top));
}

export function chatMessageVisibleRatio(container: HTMLElement, messageElement: HTMLElement) {
  const containerRect = container.getBoundingClientRect();
  const messageRect = messageElement.getBoundingClientRect();
  if (containerRect.height <= 0 || messageRect.height <= 0) return 0;

  const visibleHeight = chatMessageVisibleHeight(container, messageElement);
  if (visibleHeight <= 0) return 0;

  return visibleHeight / Math.min(containerRect.height, messageRect.height);
}

export function isChatMessageVisibleForReadReceipt(
  container: HTMLElement,
  messageElement: HTMLElement,
  options: { atLatest?: boolean; minVisibleRatio?: number } = {},
) {
  const minVisibleRatio = options.minVisibleRatio ?? chatReadReceiptVisibleRatio;
  if (chatMessageVisibleRatio(container, messageElement) >= minVisibleRatio) return true;
  if (options.atLatest && chatMessageVisibleHeight(container, messageElement) > 0) return true;
  return false;
}

function isMessageBeyondSyncedVisibleBoundary(
  message: ChatMessage,
  visiblePageSyncedThroughAt?: string | null,
) {
  if (visiblePageSyncedThroughAt === undefined || visiblePageSyncedThroughAt === null) return false;
  return visiblePageSyncedThroughAt === "" || message.createdAt > visiblePageSyncedThroughAt;
}

export function selectChatReadThroughCandidate({
  container,
  currentUserId,
  hasNewerMessages = false,
  messages,
  minVisibleRatio = chatReadReceiptVisibleRatio,
  unreadAnchor,
  visiblePageSyncedThroughAt,
}: ChatReadThroughCandidateInput): ChatReadThroughSelection | null {
  if (!container || !unreadAnchor) return null;

  const hasUnverifiedTailMessages = messages.some(
    (message) => !message.rootMessageId && !chatMessageSendStatus(message) && isMessageBeyondSyncedVisibleBoundary(message, visiblePageSyncedThroughAt),
  );
  const unreadMessages = messages.filter((message) => isChatMessageUnreadForAnchor(message, unreadAnchor, currentUserId));
  if (unreadMessages.length === 0) return null;

  const elementsByMessageId = new Map<string, HTMLElement>();
  for (const element of Array.from(container.querySelectorAll<HTMLElement>("[data-chat-message-id]"))) {
    const messageId = element.dataset.chatMessageId;
    if (messageId) elementsByMessageId.set(messageId, element);
  }

  const atLatest = isChatFeedAtLatest(container);
  let candidate: ChatMessage | null = null;
  for (const message of unreadMessages) {
    if (isMessageBeyondSyncedVisibleBoundary(message, visiblePageSyncedThroughAt)) continue;
    const element = elementsByMessageId.get(message.id);
    if (!element) continue;
    if (isChatMessageVisibleForReadReceipt(container, element, { atLatest, minVisibleRatio })) {
      candidate = message;
    }
  }

  if (!candidate) return null;

  let coveredLoadedCount = 0;
  let coveredLoadedMentionCount = 0;
  let uncoveredLoadedCount = 0;
  let uncoveredLoadedMentionCount = 0;
  for (const message of unreadMessages) {
    const mentionsUser = doesChatMessageMentionUser(message, currentUserId);
    if (message.createdAt <= candidate.createdAt) {
      coveredLoadedCount += 1;
      if (mentionsUser) coveredLoadedMentionCount += 1;
    } else {
      uncoveredLoadedCount += 1;
      if (mentionsUser) uncoveredLoadedMentionCount += 1;
    }
  }

  const effectiveHasNewerMessages = hasNewerMessages || hasUnverifiedTailMessages;
  const coversAllMainUnread = !effectiveHasNewerMessages && uncoveredLoadedCount === 0;
  const remainingMainUnreadCount = coversAllMainUnread
    ? 0
    : !effectiveHasNewerMessages
      ? uncoveredLoadedCount
      : Math.max(1, Math.max(uncoveredLoadedCount, unreadAnchor.unreadCount - coveredLoadedCount));
  const remainingMainMentionCount = coversAllMainUnread
    ? 0
    : !effectiveHasNewerMessages
      ? uncoveredLoadedMentionCount
      : Math.max(uncoveredLoadedMentionCount, unreadAnchor.mainMentionCount - coveredLoadedMentionCount);

  return {
    candidate,
    coveredLoadedCount,
    coveredLoadedMentionCount,
    coversAllMainUnread,
    remainingMainMentionCount,
    remainingMainUnreadCount,
  };
}

export function isReadTargetNewer(
  previous: ChatReadTargetWatermark | null | undefined,
  next: ChatReadTargetWatermark,
) {
  if (!previous) return true;
  if (next.targetMessageId === null) {
    return previous.targetMessageId !== null;
  }
  if (previous.targetMessageId === null) {
    return false;
  }
  if (previous.targetMessageId === next.targetMessageId) {
    return false;
  }
  if (!previous.targetCreatedAt || !next.targetCreatedAt) {
    return true;
  }
  return next.targetCreatedAt > previous.targetCreatedAt;
}

function isPartialForwardAdvanceUnderTarget(
  channel: ChatChannel,
  entry: OptimisticChannelReadEntry,
  currentUserId?: string,
) {
  const member = currentMembership(channel, currentUserId);
  if (!member || member.manuallyUnread) return false;
  const memberLastViewedAt = member.lastViewedAt ?? null;
  const versionAdvanced = entry.baselineLastViewedAt === null
    ? memberLastViewedAt !== null
    : memberLastViewedAt !== null && memberLastViewedAt > entry.baselineLastViewedAt;
  if (!versionAdvanced) return false;

  if (entry.clearsThreads) {
    // Explicit clear-all queued behind an earlier in-flight partial read stays active when
    // that earlier read's realtime snapshot arrives before clear-all executes.
    const hasRemainingUnread = channel.unreadCount > 0 || channel.threadUnreadCount > 0;
    const matchesAheadPartialRead = Boolean(
      entry.aheadInFlightTargetCreatedAt &&
      member.lastReadAt &&
      member.lastReadAt <= entry.aheadInFlightTargetCreatedAt,
    );
    return hasRemainingUnread && matchesAheadPartialRead;
  }

  if (!entry.targetMessageId || !entry.targetCreatedAt) return false;
  return !member.lastReadAt || member.lastReadAt < entry.targetCreatedAt;
}

export function isOptimisticReadSupersededByServer(
  channel: ChatChannel,
  entry: OptimisticChannelReadEntry,
  currentUserId?: string,
) {
  const member = currentMembership(channel, currentUserId);
  if (!member) return true;
  if (isPartialForwardAdvanceUnderTarget(channel, entry, currentUserId)) {
    return false;
  }
  const memberLastViewedAt = member.lastViewedAt ?? null;
  if (entry.baselineLastViewedAt === null) {
    return memberLastViewedAt !== null;
  }
  return memberLastViewedAt !== null && memberLastViewedAt > entry.baselineLastViewedAt;
}

function advanceCursorTimestamp(current: string | null | undefined, next: string | null) {
  const normalizedCurrent = current ?? null;
  if (!next) return normalizedCurrent;
  if (!normalizedCurrent || next > normalizedCurrent) return next;
  return normalizedCurrent;
}

function computeProjectedCountsForChannel(
  channel: ChatChannel,
  entry: OptimisticChannelReadEntry,
  currentUserId?: string,
) {
  if (entry.clearsThreads) {
    return {
      mainMentionCount: 0,
      unreadCount: 0,
    };
  }
  if (isPartialForwardAdvanceUnderTarget(channel, entry, currentUserId)) {
    const member = currentMembership(channel, currentUserId);
    const totalCoveredUnread = entry.coveredUnreadCount ??
      Math.max(0, entry.baselineUnreadCount - entry.remainingMainUnreadCount);
    const totalCoveredMention = entry.coveredMentionCount ??
      Math.max(0, entry.baselineMainMentionCount - entry.remainingMainMentionCount);
    const aheadCovered = Boolean(
      entry.aheadInFlightTargetCreatedAt &&
      member?.lastReadAt &&
      member.lastReadAt >= entry.aheadInFlightTargetCreatedAt,
    );
    const deductedUnread = aheadCovered
      ? (entry.aheadInFlightUnreadCount ?? 0)
      : Math.max(0, entry.baselineUnreadCount - channel.unreadCount);
    const deductedMention = aheadCovered
      ? (entry.aheadInFlightMentionCount ?? 0)
      : Math.max(0, entry.baselineMainMentionCount - channel.mainMentionCount);
    const remainingCoveredUnread = Math.max(0, totalCoveredUnread - deductedUnread);
    const remainingCoveredMention = Math.max(0, totalCoveredMention - deductedMention);
    return {
      mainMentionCount: Math.max(0, channel.mainMentionCount - remainingCoveredMention),
      unreadCount: Math.max(0, channel.unreadCount - remainingCoveredUnread),
    };
  }

  const extraUnreadDelta = entry.clearsThreads
    ? 0
    : Math.max(0, channel.unreadCount - entry.baselineUnreadCount);
  const extraMentionDelta = entry.clearsThreads
    ? 0
    : Math.max(0, channel.mainMentionCount - entry.baselineMainMentionCount);
  return {
    mainMentionCount: entry.remainingMainMentionCount + extraMentionDelta,
    unreadCount: entry.remainingMainUnreadCount + extraUnreadDelta,
  };
}

export function projectChannelWithOptimisticRead(
  channel: ChatChannel,
  entry: OptimisticChannelReadEntry | undefined,
  currentUserId?: string,
): ChatChannel {
  if (!entry || entry.channelId !== channel.id || !currentUserId) return channel;
  if (isOptimisticReadSupersededByServer(channel, entry, currentUserId)) return channel;

  const { mainMentionCount, unreadCount } = computeProjectedCountsForChannel(channel, entry, currentUserId);
  const threadUnreadCount = entry.clearsThreads ? 0 : channel.threadUnreadCount;
  const threadMentionCount = entry.clearsThreads ? 0 : channel.threadMentionCount;
  const mentionCount = mainMentionCount + threadMentionCount;

  const members = channel.members.map((member) => {
    if (member.userId !== currentUserId) return member;
    const nextLastReadAt = advanceCursorTimestamp(member.lastReadAt, entry.targetCreatedAt);
    const shouldUpdateMessageId = Boolean(
      entry.targetMessageId &&
      (!member.lastReadAt || (entry.targetCreatedAt !== null && entry.targetCreatedAt >= member.lastReadAt)),
    );
    return {
      ...member,
      lastReadAt: nextLastReadAt,
      lastReadMessageId: shouldUpdateMessageId ? entry.targetMessageId : member.lastReadMessageId,
      manuallyUnread: false,
    };
  });

  return {
    ...channel,
    mainMentionCount,
    members,
    mentionCount,
    threadMentionCount,
    threadUnreadCount,
    unreadCount,
  };
}

export function projectChannelsWithOptimisticRead(
  channels: ChatChannel[],
  optimisticByChannelId: ReadonlyMap<string, OptimisticChannelReadEntry>,
  currentUserId?: string,
): ChatChannel[] {
  if (optimisticByChannelId.size === 0 || !currentUserId) return channels;
  let changed = false;
  const next = channels.map((channel) => {
    const projected = projectChannelWithOptimisticRead(channel, optimisticByChannelId.get(channel.id), currentUserId);
    if (projected !== channel) changed = true;
    return projected;
  });
  return changed ? next : channels;
}

export function projectUnreadAnchorWithOptimisticRead(
  unreadAnchor: UnreadAnchor | null,
  entry: OptimisticChannelReadEntry | undefined,
): UnreadAnchor | null {
  if (!unreadAnchor || !entry || entry.channelId !== unreadAnchor.channelId) return unreadAnchor;

  let unreadCount: number;
  let mainMentionCount: number;
  const isPartialForwardAnchor = Boolean(
    !entry.clearsThreads &&
    !unreadAnchor.manuallyUnread &&
    entry.targetMessageId &&
    entry.targetCreatedAt &&
    entry.aheadInFlightTargetCreatedAt &&
    unreadAnchor.lastReadAt &&
    unreadAnchor.lastReadAt >= entry.aheadInFlightTargetCreatedAt &&
    unreadAnchor.lastReadAt < entry.targetCreatedAt,
  );
  if (isPartialForwardAnchor) {
    const totalCoveredUnread = entry.coveredUnreadCount ??
      Math.max(0, entry.baselineUnreadCount - entry.remainingMainUnreadCount);
    const totalCoveredMention = entry.coveredMentionCount ??
      Math.max(0, entry.baselineMainMentionCount - entry.remainingMainMentionCount);
    const remainingCoveredUnread = Math.max(0, totalCoveredUnread - (entry.aheadInFlightUnreadCount ?? 0));
    const remainingCoveredMention = Math.max(0, totalCoveredMention - (entry.aheadInFlightMentionCount ?? 0));
    unreadCount = Math.max(0, unreadAnchor.unreadCount - remainingCoveredUnread);
    mainMentionCount = Math.max(0, unreadAnchor.mainMentionCount - remainingCoveredMention);
  } else {
    const extraUnreadDelta = entry.clearsThreads
      ? 0
      : Math.max(0, unreadAnchor.unreadCount - entry.baselineUnreadCount);
    const extraMentionDelta = entry.clearsThreads
      ? 0
      : Math.max(0, unreadAnchor.mainMentionCount - entry.baselineMainMentionCount);
    unreadCount = entry.remainingMainUnreadCount + extraUnreadDelta;
    mainMentionCount = entry.remainingMainMentionCount + extraMentionDelta;
  }
  const threadUnreadCount = entry.clearsThreads ? 0 : unreadAnchor.threadUnreadCount;
  const threadMentionCount = entry.clearsThreads ? 0 : unreadAnchor.threadMentionCount;
  const mentionCount = mainMentionCount + threadMentionCount;

  if (
    unreadCount === 0 &&
    mainMentionCount === 0 &&
    threadUnreadCount === 0 &&
    threadMentionCount === 0
  ) {
    return null;
  }

  const nextLastReadAt = advanceCursorTimestamp(unreadAnchor.lastReadAt, entry.targetCreatedAt);
  const shouldUpdateMessageId = Boolean(
    entry.targetMessageId &&
    (!unreadAnchor.lastReadAt || (entry.targetCreatedAt !== null && entry.targetCreatedAt >= unreadAnchor.lastReadAt)),
  );

  return {
    ...unreadAnchor,
    lastReadAt: nextLastReadAt,
    lastReadMessageId: shouldUpdateMessageId ? entry.targetMessageId : unreadAnchor.lastReadMessageId,
    mainMentionCount,
    manuallyUnread: false,
    mentionCount,
    threadMentionCount,
    threadUnreadCount,
    unreadCount,
  };
}

export function findLatestLoadedMainMessage(messages: readonly ChatMessage[]): ChatMessage | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.rootMessageId || message.deletedAt || chatMessageSendStatus(message)) continue;
    return message;
  }
  return null;
}

export function resolveComposerInteractionReadPlan(input: {
  hasNewerMessages: boolean;
  interaction: ChatComposerInteractionKind;
  messages: ChatMessage[];
  visiblePageSyncedThroughAt?: string | null;
}): ChatComposerInteractionReadPlan {
  if (input.hasNewerMessages) {
    return { kind: "flush-visible" };
  }

  const latestMain = findLatestLoadedMainMessage(input.messages);
  if (!latestMain || isMessageBeyondSyncedVisibleBoundary(latestMain, input.visiblePageSyncedThroughAt)) {
    return { kind: "flush-visible" };
  }

  return {
    kind: "mark-message-read",
    targetCreatedAt: latestMain.createdAt,
    targetMessageId: latestMain.id,
  };
}
