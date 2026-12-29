import type { ChatChannel, ChatMessage } from "../../../types/orf";
import { isChatFeedAtLatest } from "./chatFeedScroll";
import {
  canUseManualUnreadFallback,
  chatMessageRawOrderKey,
  chatMessageSendStatus,
  compareChatMessages,
  compareChatOrderTimestamps,
  compareChatReadPosition,
  compareMessageAgainstSyncedBoundary,
  currentMembership,
  hasMessagesBeyondSyncedVisibleBoundary,
  type ChatOrderPosition,
  type UnreadAnchor,
} from "./chatModels";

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

export type ChatReadThroughCoverage = {
  candidate: ChatMessage;
  coveredLoadedCount: number;
  coveredLoadedMentionCount: number;
  coversAllMainUnread: boolean;
  remainingMainMentionCount: number;
  remainingMainUnreadCount: number;
};

export type ChatReadThroughSelection = ChatReadThroughCoverage & {
  fallbackCandidate?: ChatMessage | null;
  fallbackSelection?: ChatReadThroughCoverage | null;
};

export type ChatReadTargetWatermark = {
  targetCreatedAt: string | null;
  targetMessageId: string | null;
  targetOrderKey?: string | null;
};

export type OptimisticChannelReadEntry = ChatReadTargetWatermark & {
  aheadInFlightMentionCount?: number;
  aheadInFlightTargetCreatedAt?: string | null;
  aheadInFlightTargetMessageId?: string | null;
  aheadInFlightTargetOrderKey?: string | null;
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
      targetOrderKey?: string;
    };

type ChatReadThroughCandidateInput = {
  container: HTMLElement | null;
  currentUserId?: string;
  hasNewerMessages?: boolean;
  hasOlderMessages?: boolean;
  messages: ChatMessage[];
  minVisibleRatio?: number;
  unreadAnchor: UnreadAnchor | null;
  visiblePageSyncedThroughAt?: string | null;
  visiblePageSyncedThroughMessageId?: string | null;
};

function isMessageStrictlyAfterUnreadWatermark(
  message: ChatMessage,
  unreadAnchor: UnreadAnchor,
) {
  if (message.rootMessageId || message.deletedAt || chatMessageSendStatus(message)) return false;
  if (unreadAnchor.lastReadOrderKey || unreadAnchor.lastReadAt) {
    const cmp = compareChatReadPosition(
      { createdAt: message.createdAt, messageId: message.id, orderKey: message.orderKey },
      {
        createdAt: unreadAnchor.lastReadAt,
        messageId: unreadAnchor.lastReadMessageId,
        orderKey: unreadAnchor.lastReadOrderKey,
      },
    );
    if (cmp <= 0) return false;
  }
  return true;
}

export function isChatMessageUnreadForAnchor(
  message: ChatMessage,
  unreadAnchor: UnreadAnchor | null,
  currentUserId?: string,
) {
  if (!unreadAnchor || !isMessageStrictlyAfterUnreadWatermark(message, unreadAnchor)) return false;
  return message.authorUserId !== currentUserId;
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
  visiblePageSyncedThroughMessageId?: string | null,
) {
  const cmp = compareMessageAgainstSyncedBoundary(
    message,
    visiblePageSyncedThroughAt,
    visiblePageSyncedThroughMessageId,
  );
  return cmp !== null && cmp > 0;
}

export function selectChatReadThroughCandidate({
  container,
  currentUserId,
  hasNewerMessages = false,
  hasOlderMessages = false,
  messages,
  minVisibleRatio = chatReadReceiptVisibleRatio,
  unreadAnchor,
  visiblePageSyncedThroughAt,
  visiblePageSyncedThroughMessageId,
}: ChatReadThroughCandidateInput): ChatReadThroughSelection | null {
  if (!container || !unreadAnchor) return null;

  const hasUnverifiedTailMessages = hasMessagesBeyondSyncedVisibleBoundary(
    messages,
    visiblePageSyncedThroughAt,
    visiblePageSyncedThroughMessageId,
  );
  const otherUserUnreadMessages = messages.filter(
    (message) => isMessageStrictlyAfterUnreadWatermark(message, unreadAnchor) && message.authorUserId !== currentUserId,
  );
  let unreadMessages = otherUserUnreadMessages;
  if (
    unreadMessages.length === 0 &&
    canUseManualUnreadFallback({
      hasNewerMessages,
      hasOlderMessages,
      hasUnverifiedTailMessages,
      messages,
      unreadAnchor,
    })
  ) {
    const afterWatermark = messages.filter((message) => isMessageStrictlyAfterUnreadWatermark(message, unreadAnchor));
    if (afterWatermark.length > 0) {
      unreadMessages = afterWatermark;
    } else {
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        const candidate = messages[index];
        if (!candidate.rootMessageId && !candidate.deletedAt && !chatMessageSendStatus(candidate)) {
          unreadMessages = [candidate];
          break;
        }
      }
    }
  }
  if (unreadMessages.length === 0) return null;

  const elementsByMessageId = new Map<string, HTMLElement>();
  for (const element of Array.from(container.querySelectorAll<HTMLElement>("[data-chat-message-id]"))) {
    const messageId = element.dataset.chatMessageId;
    if (messageId) elementsByMessageId.set(messageId, element);
  }

  const atLatest = isChatFeedAtLatest(container);
  let candidate: ChatMessage | null = null;
  let fallbackCandidate: ChatMessage | null = null;
  for (const message of unreadMessages) {
    if (
      isMessageBeyondSyncedVisibleBoundary(
        message,
        visiblePageSyncedThroughAt,
        visiblePageSyncedThroughMessageId,
      )
    ) {
      continue;
    }
    const element = elementsByMessageId.get(message.id);
    if (!element) continue;
    if (isChatMessageVisibleForReadReceipt(container, element, { atLatest, minVisibleRatio })) {
      if (candidate) fallbackCandidate = candidate;
      candidate = message;
    }
  }

  if (!candidate) return null;

  const effectiveHasNewerMessages = hasNewerMessages || hasUnverifiedTailMessages;
  const computeCoverage = (targetCandidate: ChatMessage): ChatReadThroughCoverage => {
    let coveredLoadedCount = 0;
    let coveredLoadedMentionCount = 0;
    let uncoveredLoadedCount = 0;
    let uncoveredLoadedMentionCount = 0;
    for (const message of unreadMessages) {
      const mentionsUser = doesChatMessageMentionUser(message, currentUserId);
      if (compareChatMessages(message, targetCandidate) <= 0) {
        coveredLoadedCount += 1;
        if (mentionsUser) coveredLoadedMentionCount += 1;
      } else {
        uncoveredLoadedCount += 1;
        if (mentionsUser) uncoveredLoadedMentionCount += 1;
      }
    }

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
      candidate: targetCandidate,
      coveredLoadedCount,
      coveredLoadedMentionCount,
      coversAllMainUnread,
      remainingMainMentionCount,
      remainingMainUnreadCount,
    };
  };

  const primaryCoverage = computeCoverage(candidate);
  const fallbackSelection = fallbackCandidate ? computeCoverage(fallbackCandidate) : null;

  return {
    ...primaryCoverage,
    ...(fallbackCandidate ? { fallbackCandidate, fallbackSelection } : {}),
  };
}

function memberReadPosition(member: {
  lastReadAt?: string | null;
  lastReadMessageId?: string | null;
  lastReadOrderKey?: string | null;
} | null | undefined): ChatOrderPosition | null {
  if (!member || (!member.lastReadOrderKey && !member.lastReadAt)) return null;
  return {
    createdAt: member.lastReadAt,
    messageId: member.lastReadMessageId,
    orderKey: member.lastReadOrderKey,
  };
}

function targetReadPosition(target: ChatReadTargetWatermark): ChatOrderPosition | null {
  if (!target.targetOrderKey && !target.targetCreatedAt) return null;
  return {
    createdAt: target.targetCreatedAt,
    messageId: target.targetMessageId,
    orderKey: target.targetOrderKey,
  };
}

function aheadInFlightReadPosition(entry: OptimisticChannelReadEntry): ChatOrderPosition | null {
  if (!entry.aheadInFlightTargetOrderKey && !entry.aheadInFlightTargetCreatedAt) return null;
  return {
    createdAt: entry.aheadInFlightTargetCreatedAt,
    messageId: entry.aheadInFlightTargetMessageId,
    orderKey: entry.aheadInFlightTargetOrderKey,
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
  const previousPos = targetReadPosition(previous);
  const nextPos = targetReadPosition(next);
  if (!previousPos || !nextPos) {
    return true;
  }
  return compareChatReadPosition(nextPos, previousPos) > 0;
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

  const memberPos = memberReadPosition(member);
  if (entry.clearsThreads) {
    // Explicit clear-all queued behind an earlier in-flight partial read stays active when
    // that earlier read's realtime snapshot arrives before clear-all executes.
    const hasRemainingUnread = channel.unreadCount > 0 || channel.threadUnreadCount > 0;
    const aheadPos = aheadInFlightReadPosition(entry);
    const matchesAheadPartialRead = Boolean(
      aheadPos &&
      memberPos &&
      compareChatReadPosition(memberPos, aheadPos) <= 0,
    );
    return hasRemainingUnread && matchesAheadPartialRead;
  }

  const targetPos = targetReadPosition(entry);
  if (!entry.targetMessageId || !targetPos) return false;
  return !memberPos || compareChatReadPosition(memberPos, targetPos) < 0;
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

function advanceCursorTimestamp(current: string | null | undefined, next: string | null | undefined) {
  const normalizedCurrent = current ?? null;
  const normalizedNext = next ?? null;
  if (!normalizedNext) return normalizedCurrent;
  if (!normalizedCurrent || compareChatOrderTimestamps(normalizedNext, normalizedCurrent) > 0) return normalizedNext;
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
    const aheadPos = aheadInFlightReadPosition(entry);
    const memberPos = memberReadPosition(member);
    const aheadCovered = Boolean(
      aheadPos &&
      memberPos &&
      compareChatReadPosition(memberPos, aheadPos) >= 0,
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

  const targetPos = targetReadPosition(entry);
  const members = channel.members.map((member) => {
    if (member.userId !== currentUserId) return member;
    const memberPos = memberReadPosition(member);
    const nextLastReadAt = advanceCursorTimestamp(member.lastReadAt, entry.targetCreatedAt);
    const nextLastReadOrderKey = advanceCursorTimestamp(
      member.lastReadOrderKey ?? member.lastReadAt,
      entry.targetOrderKey ?? entry.targetCreatedAt,
    );
    const shouldUpdateMessageId = Boolean(
      entry.targetMessageId &&
      targetPos &&
      (!memberPos || compareChatReadPosition(targetPos, memberPos) >= 0),
    );
    return {
      ...member,
      lastReadAt: nextLastReadAt,
      lastReadMessageId: shouldUpdateMessageId ? entry.targetMessageId : member.lastReadMessageId,
      ...(member.lastReadOrderKey !== undefined || entry.targetOrderKey !== undefined
        ? { lastReadOrderKey: nextLastReadOrderKey }
        : {}),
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

  const anchorPos = memberReadPosition(unreadAnchor);
  const targetPos = targetReadPosition(entry);
  const aheadPos = aheadInFlightReadPosition(entry);
  let unreadCount: number;
  let mainMentionCount: number;
  const isPartialForwardAnchor = Boolean(
    !entry.clearsThreads &&
    !unreadAnchor.manuallyUnread &&
    entry.targetMessageId &&
    targetPos &&
    aheadPos &&
    anchorPos &&
    compareChatReadPosition(anchorPos, aheadPos) >= 0 &&
    compareChatReadPosition(anchorPos, targetPos) < 0,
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
  const nextLastReadOrderKey = advanceCursorTimestamp(
    unreadAnchor.lastReadOrderKey ?? unreadAnchor.lastReadAt,
    entry.targetOrderKey ?? entry.targetCreatedAt,
  );
  const shouldUpdateMessageId = Boolean(
    entry.targetMessageId &&
    targetPos &&
    (!anchorPos || compareChatReadPosition(targetPos, anchorPos) >= 0),
  );

  return {
    ...unreadAnchor,
    lastReadAt: nextLastReadAt,
    lastReadMessageId: shouldUpdateMessageId ? entry.targetMessageId : unreadAnchor.lastReadMessageId,
    ...(unreadAnchor.lastReadOrderKey !== undefined || entry.targetOrderKey !== undefined
      ? { lastReadOrderKey: nextLastReadOrderKey }
      : {}),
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
  visiblePageSyncedThroughMessageId?: string | null;
}): ChatComposerInteractionReadPlan {
  if (input.hasNewerMessages || input.visiblePageSyncedThroughAt === null) {
    return { kind: "flush-visible" };
  }

  const latestMain = findLatestLoadedMainMessage(input.messages);
  if (
    !latestMain ||
    isMessageBeyondSyncedVisibleBoundary(
      latestMain,
      input.visiblePageSyncedThroughAt,
      input.visiblePageSyncedThroughMessageId,
    )
  ) {
    return { kind: "flush-visible" };
  }

  return {
    kind: "mark-message-read",
    targetCreatedAt: latestMain.createdAt,
    targetMessageId: latestMain.id,
    ...(latestMain.orderKey ? { targetOrderKey: latestMain.orderKey } : {}),
  };
}
