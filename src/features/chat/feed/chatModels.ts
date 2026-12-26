import type {
  ChatAttachment,
  ChatChannel,
  ChatMessage,
  ChatSearchResult,
  ChatThread,
  ChatThreadSummary,
  ChatUser,
} from "../../../types/orf";
import { isChatConversation } from "../../../domain/chatConversation";
import { createClientChatMessageId, type ChatMessageSendRequest } from "../../../domain/chatMessageSend";
import {
  encodeClientStorageSegment,
  listStorageEntries,
  matchesScopedChatDraftKey,
  removeStorageByPrefix,
  resolveClientStorageKey,
} from "../../../utils/clientStorage";
import type { ChatFeedScrollAnchor } from "./chatFeedScroll";
import {
  matchOrfMentionMarkdownTokens,
  orfMentionMarkdown,
  orfRichTextMentionLabel,
} from "../../rich-text/orfRichTextMarkdown";

export type DraftMention = {
  end: number;
  label: string;
  start: number;
  userId: string;
};

export type ChatDraft = {
  mentions: DraftMention[];
  text: string;
};

export type { ChatTextReferenceSummary as ChatFeedbackReference } from "../references/chatReferenceCardProvider";

export type ChatSendInput = {
  attachments: ChatAttachment[];
  channelId: string;
  draft: ChatDraft;
  parentMessageId?: string | null;
  requireAcknowledgement?: boolean;
  rootMessageId?: string | null;
};

export type ChatSendHandler = (input: ChatSendInput) => Promise<void>;
export type ChatMessageSendStatus = "failed" | "sending" | "unconfirmed";
export type ChatMessageSendError = {
  message: string;
  status: "failed" | "unconfirmed";
};
export type ChatPendingSendPayload = ChatMessageSendRequest & {
  attachmentIds: string[];
  messageId: string;
};
export type ChatOptimisticMessage = ChatMessage & {
  deliveryError?: string;
  sendStatus?: ChatMessageSendStatus;
  pendingSend?: ChatPendingSendPayload;
};

export type UnreadAnchor = {
  channelId: string;
  lastReadAt?: string | null;
  lastReadMessageId?: string | null;
  manuallyUnread: boolean;
  mainMentionCount: number;
  mentionCount: number;
  threadMentionCount: number;
  threadUnreadCount: number;
  unreadCount: number;
};

export type ChatUnreadJumpTarget = {
  contextRequired: boolean;
  messageId?: string | null;
  surface: "main" | "threadMention";
};

export type ChatUnreadControlKind = "main" | "threadInbox" | "threadMention";

export type ChatFeedWindowKind = "context" | "latest" | "unread";

export type ChatMessageMutationField =
  | "acknowledgement"
  | "content"
  | "pin"
  | "poll"
  | "reaction"
  | "save"
  | "selfAcknowledgement"
  | "selfReaction";

export type ChatFeedMessageApplyOptions = {
  actorUserId?: string;
  mutationFields?: readonly ChatMessageMutationField[];
  reactionEmojiName?: string;
  source?: "mutation" | "sync";
  updateOnly?: boolean;
};

export type ChatMessageProtectedFieldEntry = {
  emojiName?: string;
  field: ChatMessageMutationField;
  source: ChatMessage;
};

export type ChatMessageProtectedFieldSources = readonly ChatMessageProtectedFieldEntry[];

export const allChatMessageMutationFields: readonly ChatMessageMutationField[] = [
  "content",
  "acknowledgement",
  "pin",
  "poll",
  "reaction",
  "save",
];

export type ChatFeedSnapshot = {
  hasNewerMessages: boolean;
  hasOlderMessages: boolean;
  hasScrollPosition: boolean;
  latestPageSyncedMessageAt?: string | null;
  latestWindowMessages: ChatMessage[];
  messages: ChatMessage[];
  pendingMessages: ChatMessage[];
  scrollAnchor: ChatFeedScrollAnchor | null;
  scrollTop: number;
  syncedAt?: string;
  unverifiedTailNeedsRecovery: boolean;
  visiblePageSyncedThroughAt?: string | null;
  windowKind: ChatFeedWindowKind;
};

export const chatMessagePageSize = 80;
export const chatFeedWindowMessageLimit = chatMessagePageSize * 4;
export const chatFeedFreshSnapshotMs = 5_000;
export const chatFeedPrefetchChannelLimit = 4;
export const emptyDraft: ChatDraft = { mentions: [], text: "" };

export function chatDraftStorageSuffix(userId: string, channelId: string, rootMessageId?: string | null) {
  return `${encodeClientStorageSegment(userId)}.${encodeClientStorageSegment(channelId)}.${encodeClientStorageSegment(rootMessageId ?? "root")}`;
}

export function chatDraftStorageChannelSuffixPrefix(userId: string, channelId: string) {
  return `${encodeClientStorageSegment(userId)}.${encodeClientStorageSegment(channelId)}.`;
}

export function chatDraftStorageKeyPrefix(userId: string, channelId: string) {
  return resolveClientStorageKey("chatDraft", chatDraftStorageChannelSuffixPrefix(userId, channelId));
}

export function chatDraftStorageKey(userId: string, channelId: string, rootMessageId?: string | null) {
  return resolveClientStorageKey("chatDraft", chatDraftStorageSuffix(userId, channelId, rootMessageId));
}

export function hasStoredDraftForChannel(userId: string | null | undefined, channelId: string) {
  const normalizedUserId = userId?.trim();
  if (!normalizedUserId) return false;
  return listStorageEntries("chatDraft", {
    suffixPrefix: chatDraftStorageChannelSuffixPrefix(normalizedUserId, channelId),
  }).some((entry) => (
    matchesScopedChatDraftKey(entry.key, normalizedUserId)
    && Boolean(parseStoredDraft(entry.value).text.trim())
  ));
}

export function storedDraftChannelIds(userId: string | null | undefined, channels: ChatChannel[]) {
  const normalizedUserId = userId?.trim();
  if (!normalizedUserId) return new Set<string>();
  return new Set(
    channels
      .filter((channel) => hasStoredDraftForChannel(normalizedUserId, channel.id))
      .map((channel) => channel.id),
  );
}

export function clearStoredDraftsForChannel(userId: string | null | undefined, channelId: string) {
  const normalizedUserId = userId?.trim();
  if (!normalizedUserId) return 0;
  return removeStorageByPrefix("chatDraft", {
    suffixPrefix: chatDraftStorageChannelSuffixPrefix(normalizedUserId, channelId),
  });
}

export function parseStoredDraft(raw: string | null): ChatDraft {
  if (!raw) return emptyDraft;
  try {
    const draft = JSON.parse(raw) as Partial<ChatDraft>;
    const text = typeof draft.text === "string" ? draft.text.slice(0, 20000) : "";
    const mentions = Array.isArray(draft.mentions)
      ? draft.mentions.filter((mention): mention is DraftMention => (
          typeof mention === "object" &&
          mention !== null &&
          typeof mention.start === "number" &&
          typeof mention.end === "number" &&
          typeof mention.label === "string" &&
          typeof mention.userId === "string" &&
          text.slice(mention.start, mention.end) === `@${mention.label}`
        ))
      : [];
    return { text, mentions };
  } catch {
    return emptyDraft;
  }
}

export function currentMembership(channel: ChatChannel | null, userId: string | undefined) {
  return channel?.members.find((member) => member.userId === userId) ?? null;
}

export function sortChannels(channels: ChatChannel[], currentUserId?: string) {
  return [...channels].sort((left, right) => {
    const leftMember = currentMembership(left, currentUserId);
    const rightMember = currentMembership(right, currentUserId);
    if (Boolean(leftMember?.favorite) !== Boolean(rightMember?.favorite)) return leftMember?.favorite ? -1 : 1;
    return (right.lastMessageAt ?? right.updatedAt).localeCompare(left.lastMessageAt ?? left.updatedAt);
  });
}

function isOlderOrSameMsCountRegression(
  current: ChatChannel,
  next: ChatChannel,
  countRegressed: boolean,
) {
  if (!current.lastMessageAt) return false;
  if (!next.lastMessageAt || next.lastMessageAt < current.lastMessageAt) return true;
  return next.lastMessageAt === current.lastMessageAt && countRegressed;
}

export function isStaleSameVersionMessageActivity(
  current: ChatChannel | null | undefined,
  next: ChatChannel,
  currentUserId?: string,
) {
  if (!current?.lastMessageAt) return false;
  const currentMember = currentMembership(current, currentUserId);
  const nextMember = currentMembership(next, currentUserId);
  const sameMainReadVersion =
    (currentMember?.lastViewedAt ?? null) === (nextMember?.lastViewedAt ?? null) &&
    Boolean(currentMember?.manuallyUnread) === Boolean(nextMember?.manuallyUnread);
  if (!sameMainReadVersion) return false;
  return isOlderOrSameMsCountRegression(
    current,
    next,
    next.unreadCount < current.unreadCount || next.mainMentionCount < current.mainMentionCount,
  );
}

function isStaleSameVersionThreadActivity(
  current: ChatChannel,
  next: ChatChannel,
) {
  const sameThreadReadVersion = (current.threadReadAt ?? null) === (next.threadReadAt ?? null);
  if (!sameThreadReadVersion) return false;
  return isOlderOrSameMsCountRegression(
    current,
    next,
    next.threadUnreadCount < current.threadUnreadCount || next.threadMentionCount < current.threadMentionCount,
  );
}

export function upsertChannel(
  channels: ChatChannel[],
  next: ChatChannel,
  currentUserId?: string,
  options: { preserveNewerMessageActivity?: boolean } = {},
) {
  const current = channels.find((channel) => channel.id === next.id);
  if (!current) return sortChannels([next, ...channels], currentUserId);

  const currentMember = currentMembership(current, currentUserId);
  const nextMember = currentMembership(next, currentUserId);
  const mainReadRegressed = Boolean(
    currentMember?.lastViewedAt && (!nextMember?.lastViewedAt || nextMember.lastViewedAt < currentMember.lastViewedAt),
  );
  const staleMainActivity = Boolean(
    options.preserveNewerMessageActivity &&
    isStaleSameVersionMessageActivity(current, next, currentUserId),
  );
  const staleThreadActivity = Boolean(
    options.preserveNewerMessageActivity &&
    isStaleSameVersionThreadActivity(current, next),
  );
  const preserveMainUnreadFacts = mainReadRegressed || staleMainActivity;
  const threadReadRegressed = Boolean(
    current.threadReadAt && (!next.threadReadAt || next.threadReadAt < current.threadReadAt),
  );
  const preserveThreadUnreadFacts = threadReadRegressed || staleThreadActivity;
  const preserveLastMessagePreview = staleMainActivity || staleThreadActivity;
  const members = mainReadRegressed && currentMember
    ? next.members.map((member) => member.userId === currentMember.userId ? currentMember : member)
    : next.members;
  const merged = {
    ...next,
    lastMessageAt: preserveLastMessagePreview ? current.lastMessageAt : next.lastMessageAt,
    lastMessagePreview: preserveLastMessagePreview ? current.lastMessagePreview : next.lastMessagePreview,
    members,
    mainMentionCount: preserveMainUnreadFacts ? current.mainMentionCount : next.mainMentionCount,
    threadMentionCount: preserveThreadUnreadFacts ? current.threadMentionCount : next.threadMentionCount,
    threadReadAt: threadReadRegressed ? current.threadReadAt : next.threadReadAt,
    threadUnreadCount: preserveThreadUnreadFacts ? current.threadUnreadCount : next.threadUnreadCount,
    unreadCount: preserveMainUnreadFacts ? current.unreadCount : next.unreadCount,
  };
  merged.mentionCount = merged.mainMentionCount + merged.threadMentionCount;
  return sortChannels(channels.map((channel) => channel.id === next.id ? merged : channel), currentUserId);
}

export function isUnreadChannel(channel: ChatChannel, currentUserId?: string) {
  const membership = currentMembership(channel, currentUserId);
  return channel.unreadCount > 0 || channel.mentionCount > 0 || channel.threadUnreadCount > 0 || Boolean(membership?.manuallyUnread);
}

export function selectChatFeedPrefetchChannelIds({
  activeChannelId,
  channels,
  currentUserId,
  limit = chatFeedPrefetchChannelLimit,
}: {
  activeChannelId?: string | null;
  channels: ChatChannel[];
  currentUserId?: string;
  limit?: number;
}) {
  return [...channels]
    .filter((channel) => (
      channel.id !== activeChannelId &&
      !hasMainFeedUnread(buildUnreadAnchor(channel, currentUserId))
    ))
    .sort((left, right) => {
      if (isUnreadChannel(left, currentUserId) !== isUnreadChannel(right, currentUserId)) {
        return isUnreadChannel(left, currentUserId) ? -1 : 1;
      }
      const leftFavorite = Boolean(currentMembership(left, currentUserId)?.favorite);
      const rightFavorite = Boolean(currentMembership(right, currentUserId)?.favorite);
      if (leftFavorite !== rightFavorite) return leftFavorite ? -1 : 1;
      if (isChatConversation(left) !== isChatConversation(right)) {
        return isChatConversation(left) ? -1 : 1;
      }
      return (right.lastMessageAt ?? right.updatedAt).localeCompare(left.lastMessageAt ?? left.updatedAt);
    })
    .slice(0, Math.max(0, limit))
    .map((channel) => channel.id);
}

export function upsertMessage(messages: ChatMessage[], next: ChatMessage) {
  const found = messages.some((message) => message.id === next.id);
  const updated = found ? messages.map((message) => (message.id === next.id ? next : message)) : [...messages, next];
  return updated.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

export function chatMessageSendStatus(message: ChatMessage): ChatMessageSendStatus | null {
  return (message as ChatOptimisticMessage).sendStatus ?? null;
}

export function chatMessagePendingSend(message: ChatMessage): ChatPendingSendPayload | null {
  return (message as ChatOptimisticMessage).pendingSend ?? null;
}

export function createPendingChatMessage(input: {
  attachments: ChatAttachment[];
  author: ChatUser;
  body: string;
  channelId: string;
  parentMessageId?: string | null;
  pendingSend: Omit<ChatPendingSendPayload, "messageId">;
  rootMessageId?: string | null;
}): ChatOptimisticMessage {
  const createdAt = new Date().toISOString();
  const messageId = createClientChatMessageId();
  return {
    id: messageId,
    channelId: input.channelId,
    authorUserId: input.author.id,
    authorName: input.author.name,
    authorAvatarUrl: input.author.avatarUrl,
    source: "user",
    system: null,
    body: input.body,
    rootMessageId: input.rootMessageId ?? null,
    parentMessageId: input.parentMessageId ?? null,
    createdAt,
    updatedAt: createdAt,
    editedAt: null,
    deletedAt: null,
    deletedBy: null,
    pinnedAt: null,
    pinnedBy: null,
    replyCount: 0,
    lastReplyAt: null,
    savedByCurrentUser: false,
    attachments: input.attachments,
    reactions: [],
    sendStatus: "sending",
    pendingSend: { ...input.pendingSend, messageId },
  };
}

export function markPendingChatMessageSending(message: ChatMessage): ChatOptimisticMessage {
  if (!chatMessagePendingSend(message)) return message;
  return {
    ...(message as ChatOptimisticMessage),
    deliveryError: undefined,
    sendStatus: "sending",
  };
}

export function markPendingChatMessageSendError(message: ChatMessage, error: ChatMessageSendError): ChatOptimisticMessage {
  if (!chatMessagePendingSend(message)) return message;
  return {
    ...(message as ChatOptimisticMessage),
    deliveryError: error.message,
    sendStatus: error.status,
  };
}

export function mergeThreadCandidateMessages(
  threadMessages: readonly ChatMessage[],
  protectedConfirmedReplies: readonly ChatMessage[],
): ChatMessage[] {
  if (protectedConfirmedReplies.length === 0) return [...threadMessages];
  const byId = new Map<string, ChatMessage>();
  for (const message of threadMessages) byId.set(message.id, message);
  for (const reply of protectedConfirmedReplies) {
    if (!byId.has(reply.id)) byId.set(reply.id, reply);
  }
  return Array.from(byId.values());
}

export function deriveThreadRootReplySummary(rootMessage: ChatMessage, replies: ChatMessage[]): ChatMessage {
  const activeReplies = replies.filter((reply) => !reply.deletedAt);
  const replyCount = activeReplies.length;
  const lastReplyAt = activeReplies.length > 0 ? activeReplies[activeReplies.length - 1]!.createdAt : null;
  if (rootMessage.replyCount === replyCount && rootMessage.lastReplyAt === lastReplyAt) {
    return rootMessage;
  }
  return {
    ...rootMessage,
    lastReplyAt,
    replyCount,
  };
}

export function reconcileChatThread(
  current: ChatThread | null,
  confirmed: ChatThread,
  options: {
    actorUserId?: string;
    pendingReplies?: readonly ChatMessage[];
    protectedConfirmedReplies?: readonly ChatMessage[];
    protectedFieldsByMessageId?: ReadonlyMap<string, ChatMessageProtectedFieldSources>;
  } = {},
): ChatThread {
  const applyProtected = (message: ChatMessage) => {
    const entries = options.protectedFieldsByMessageId?.get(message.id);
    return entries?.length ? applyProtectedFieldEntries(message, entries, options.actorUserId) : message;
  };
  const rootId = confirmed.rootMessage.id;
  const sameRoot = current?.rootMessage.id === rootId;
  const confirmedById = new Map<string, ChatMessage>();
  if (sameRoot && current) {
    for (const reply of current.replies) {
      if (!chatMessagePendingSend(reply) && reply.rootMessageId === rootId) {
        confirmedById.set(reply.id, reply);
      }
    }
  }
  for (const reply of confirmed.replies) {
    if (reply.rootMessageId !== rootId) continue;
    const existing = confirmedById.get(reply.id);
    const merged = existing ? mergeConfirmedChatMessage(existing, reply) : reply;
    confirmedById.set(reply.id, applyProtected(merged));
  }
  if (options.protectedConfirmedReplies?.length) {
    for (const reply of options.protectedConfirmedReplies) {
      if (chatMessagePendingSend(reply) || reply.rootMessageId !== rootId) continue;
      const existing = confirmedById.get(reply.id);
      const merged = existing ? mergeConfirmedChatMessage(existing, reply, ["content"]) : reply;
      confirmedById.set(reply.id, applyProtected(merged));
    }
  }
  const pendingById = new Map<string, ChatMessage>();
  const pendingSources = options.pendingReplies !== undefined
    ? options.pendingReplies
    : (sameRoot && current ? current.replies : []);
  for (const message of pendingSources) {
    if (
      chatMessagePendingSend(message) &&
      message.rootMessageId === rootId &&
      !confirmedById.has(message.id)
    ) {
      pendingById.set(message.id, message);
    }
  }
  const replies = [...confirmedById.values(), ...pendingById.values()].sort((left, right) =>
    left.createdAt.localeCompare(right.createdAt),
  );
  const mergedRoot = applyProtected(
    sameRoot && current
      ? mergeConfirmedChatMessage(current.rootMessage, confirmed.rootMessage)
      : confirmed.rootMessage,
  );
  return {
    ...confirmed,
    rootMessage: deriveThreadRootReplySummary(mergedRoot, replies),
    replies,
  };
}

export function removeMessageById(messages: ChatMessage[], messageId: string) {
  return messages.filter((message) => message.id !== messageId);
}

export function replacePendingMessage(messages: ChatMessage[], pendingMessageId: string, message: ChatMessage) {
  const withoutPending = messages.filter(
    (item) => !(chatMessagePendingSend(item) && (item.id === pendingMessageId || item.id === message.id)),
  );
  const existingConfirmed = withoutPending.find((item) => item.id === message.id && !chatMessagePendingSend(item));
  if (existingConfirmed) {
    const merged = mergeConfirmedChatMessage(existingConfirmed, message, ["content"]);
    return merged === existingConfirmed
      ? withoutPending
      : withoutPending
          .map((item) => (item.id === message.id ? merged : item))
          .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }
  return upsertMessage(withoutPending, message);
}

export function updatePendingMessageDelivery(
  messages: ChatMessage[],
  pendingMessageId: string,
  updater: (message: ChatMessage) => ChatMessage,
) {
  let changed = false;
  const next = messages.map((message) => {
    if (message.id !== pendingMessageId) return message;
    const updated = updater(message);
    if (updated !== message) changed = true;
    return updated;
  });
  return changed ? next : messages;
}

export function upsertChannelMessage(messages: ChatMessage[], next: ChatMessage) {
  return !next.rootMessageId || messages.some((message) => message.id === next.id) ? upsertMessage(messages, next) : messages;
}

export function applyThreadReplyToRootMessage(messages: ChatMessage[], reply: ChatMessage) {
  if (!reply.rootMessageId || reply.deletedAt) return messages;
  let changed = false;
  const nextMessages = messages.map((message) => {
    if (message.id !== reply.rootMessageId) return message;
    const isNewerReply = !message.lastReplyAt || message.lastReplyAt < reply.createdAt;
    if (!isNewerReply) return message;
    changed = true;
    return {
      ...message,
      lastReplyAt: reply.createdAt,
      replyCount: message.replyCount + 1,
    };
  });
  return changed ? nextMessages : messages;
}

function trimFeedWindow(messages: ChatMessage[], direction: "older" | "newer", limit = chatFeedWindowMessageLimit) {
  if (messages.length <= limit) {
    return { droppedNewer: false, droppedOlder: false, messages };
  }

  if (direction === "older") {
    return {
      droppedNewer: true,
      droppedOlder: false,
      messages: messages.slice(0, limit),
    };
  }

  return {
    droppedNewer: false,
    droppedOlder: true,
    messages: messages.slice(-limit),
  };
}

export function createFeedSnapshot(input?: Partial<ChatFeedSnapshot>): ChatFeedSnapshot {
  return {
    hasNewerMessages: input?.hasNewerMessages ?? false,
    hasOlderMessages: input?.hasOlderMessages ?? false,
    hasScrollPosition: input?.hasScrollPosition ?? false,
    latestPageSyncedMessageAt: input?.latestPageSyncedMessageAt ?? null,
    latestWindowMessages: input?.latestWindowMessages ?? [],
    messages: input?.messages ?? [],
    pendingMessages: input?.pendingMessages ?? [],
    scrollAnchor: input?.scrollAnchor ?? null,
    scrollTop: input?.scrollTop ?? 0,
    syncedAt: input?.syncedAt,
    unverifiedTailNeedsRecovery: input?.unverifiedTailNeedsRecovery ?? false,
    visiblePageSyncedThroughAt: input?.visiblePageSyncedThroughAt ?? null,
    windowKind: input?.windowKind ?? "latest",
  };
}

function latestConfirmedMessage(messages: ChatMessage[]) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message.rootMessageId && !chatMessagePendingSend(message)) return message;
  }
  return null;
}

function hasNewerConfirmedMessageThan(candidateMessages: ChatMessage[], referenceMessages: ChatMessage[]) {
  const candidateLatest = latestConfirmedMessage(candidateMessages);
  if (!candidateLatest) return false;
  const referenceIds = new Set(
    referenceMessages
      .filter((message) => !message.rootMessageId && !chatMessagePendingSend(message))
      .map((message) => message.id),
  );
  if (referenceIds.has(candidateLatest.id)) return false;
  const referenceLatest = latestConfirmedMessage(referenceMessages);
  return !referenceLatest || candidateLatest.createdAt >= referenceLatest.createdAt;
}

function protectedTailMessagesFromSnapshot(snapshot: ChatFeedSnapshot | undefined) {
  if (!snapshot) return [];
  const visibleAtTail = !snapshot.hasNewerMessages
    ? snapshot.messages.filter((message) => !message.rootMessageId && !chatMessagePendingSend(message))
    : [];
  const backgroundTail = snapshot.latestWindowMessages.filter(
    (message) => !message.rootMessageId && !chatMessagePendingSend(message),
  );
  if (visibleAtTail.length === 0) return backgroundTail;
  if (backgroundTail.length === 0) return visibleAtTail;
  const byId = new Map<string, ChatMessage>();
  for (const message of [...visibleAtTail, ...backgroundTail]) byId.set(message.id, message);
  return Array.from(byId.values()).sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

export function syncedLatestPageFromSnapshot(snapshot: ChatFeedSnapshot | undefined) {
  if (!snapshot?.latestPageSyncedMessageAt) return [];
  const source = snapshot.latestWindowMessages.length > 0
    ? snapshot.latestWindowMessages
    : !snapshot.hasNewerMessages && snapshot.windowKind === "latest"
      ? snapshot.messages
      : [];
  return source.filter(
    (message) =>
      !message.rootMessageId &&
      !chatMessagePendingSend(message) &&
      message.createdAt <= snapshot.latestPageSyncedMessageAt!,
  );
}

function hasMissingConfirmedTailMessages(candidate: ChatMessage[], reference: ChatMessage[]) {
  if (candidate.length === 0) return false;
  const refConfirmed = reference.filter((message) => !message.rootMessageId && !chatMessagePendingSend(message));
  const refIds = new Set(refConfirmed.map((message) => message.id));
  const refEarliestAt = refConfirmed[0]?.createdAt ?? null;
  return candidate.some(
    (message) =>
      !message.rootMessageId &&
      !chatMessagePendingSend(message) &&
      !refIds.has(message.id) &&
      (!refEarliestAt || message.createdAt >= refEarliestAt),
  );
}

function canPromoteReconciledLatestWindow(snapshot: ChatFeedSnapshot | undefined) {
  if (!snapshot?.latestWindowMessages.length || !snapshot.latestPageSyncedMessageAt) return false;
  const tailLatest = latestConfirmedMessage(snapshot.latestWindowMessages);
  return Boolean(tailLatest && tailLatest.createdAt <= snapshot.latestPageSyncedMessageAt);
}

export function hasUnverifiedConfirmedTail(snapshot: ChatFeedSnapshot | undefined) {
  if (!snapshot || snapshot.visiblePageSyncedThroughAt == null) return false;
  const tailLatest = latestConfirmedMessage(snapshot.messages);
  return Boolean(tailLatest && tailLatest.createdAt > snapshot.visiblePageSyncedThroughAt);
}

export function canLoadLatestFeedWindow(snapshot: ChatFeedSnapshot | undefined) {
  return Boolean(snapshot && (snapshot.hasNewerMessages || hasUnverifiedConfirmedTail(snapshot)));
}

function isConfirmedMessageNewerThan(candidate: ChatMessage, baseline: ChatMessage) {
  if (chatMessagePendingSend(candidate) || chatMessagePendingSend(baseline)) return false;
  if (candidate.deletedAt && !baseline.deletedAt) return true;
  if (!candidate.deletedAt && baseline.deletedAt) return false;
  if (candidate.deletedAt && baseline.deletedAt && candidate.deletedAt !== baseline.deletedAt) {
    return candidate.deletedAt > baseline.deletedAt;
  }
  if (candidate.editedAt !== baseline.editedAt) {
    if (candidate.editedAt && (!baseline.editedAt || candidate.editedAt > baseline.editedAt)) return true;
    if (baseline.editedAt && (!candidate.editedAt || baseline.editedAt > candidate.editedAt)) return false;
  }
  return Boolean(candidate.updatedAt && baseline.updatedAt && candidate.updatedAt > baseline.updatedAt);
}

function buildConfirmedVersionIndex(snapshot: ChatFeedSnapshot | undefined, extraMessages: ChatMessage[] = []) {
  const byId = new Map<string, ChatMessage>();
  const sources = [
    ...(snapshot?.messages ?? []),
    ...(snapshot?.latestWindowMessages ?? []),
    ...extraMessages,
  ];
  for (const message of sources) {
    if (chatMessagePendingSend(message)) continue;
    const current = byId.get(message.id);
    if (!current || isConfirmedMessageNewerThan(message, current)) {
      byId.set(message.id, message);
    }
  }
  return byId;
}

function applyNewerConfirmedVersions(messages: ChatMessage[], versionIndex: Map<string, ChatMessage>) {
  if (versionIndex.size === 0) return messages;
  let changed = false;
  const next = messages.map((message) => {
    if (chatMessagePendingSend(message)) return message;
    const fresher = versionIndex.get(message.id);
    if (fresher && isConfirmedMessageNewerThan(fresher, message)) {
      changed = true;
      return fresher;
    }
    return message;
  });
  return changed ? next : messages;
}

export type ChatLatestSelection = {
  messages: ChatMessage[];
  syncedPageThroughAt: string;
  versionIndex: Map<string, ChatMessage>;
};

export type SelectFresherLatestMessagesOptions = {
  actorUserId?: string;
  isStaleRequest?: boolean;
  pageSize?: number;
  protectedFieldsByMessageId?: ReadonlyMap<string, ChatMessageProtectedFieldSources>;
};

function applySelfAcknowledgement(
  target: ChatMessage,
  source: ChatMessage,
  actorUserId?: string,
): ChatMessage {
  const sourceAck = source.acknowledgement;
  if (!actorUserId || !sourceAck || !sourceAck.recipientUserIds.includes(actorUserId)) return target;
  const hasActiveSelfReaction = target.reactions.some(
    (reaction) => reaction.reactedByCurrentUser || reaction.userIds.includes(actorUserId),
  );
  const targetAck = target.acknowledgement;
  const selfAcknowledged = sourceAck.currentUserAcknowledged || hasActiveSelfReaction;
  if (!targetAck) {
    if (selfAcknowledged === sourceAck.currentUserAcknowledged) {
      return { ...target, acknowledgement: sourceAck };
    }
    const acknowledgedUserIds = selfAcknowledged
      ? (sourceAck.acknowledgedUserIds.includes(actorUserId)
        ? sourceAck.acknowledgedUserIds
        : [...sourceAck.acknowledgedUserIds, actorUserId])
      : sourceAck.acknowledgedUserIds.filter((userId) => userId !== actorUserId);
    const pendingUserIds = selfAcknowledged
      ? sourceAck.pendingUserIds.filter((userId) => userId !== actorUserId)
      : (sourceAck.pendingUserIds.includes(actorUserId)
        ? sourceAck.pendingUserIds
        : [...sourceAck.pendingUserIds, actorUserId]);
    return {
      ...target,
      acknowledgement: {
        ...sourceAck,
        acknowledgedUserIds,
        currentUserAcknowledged: selfAcknowledged,
        currentUserPending: !selfAcknowledged,
        pendingUserIds,
      },
    };
  }
  if (!targetAck.recipientUserIds.includes(actorUserId)) return target;
  const alreadyMatches =
    targetAck.currentUserAcknowledged === selfAcknowledged &&
    targetAck.currentUserPending === !selfAcknowledged &&
    targetAck.acknowledgedUserIds.includes(actorUserId) === selfAcknowledged &&
    targetAck.pendingUserIds.includes(actorUserId) === !selfAcknowledged;
  if (alreadyMatches) return target;
  const acknowledgedUserIds = selfAcknowledged
    ? (targetAck.acknowledgedUserIds.includes(actorUserId)
      ? targetAck.acknowledgedUserIds
      : [...targetAck.acknowledgedUserIds, actorUserId])
    : targetAck.acknowledgedUserIds.filter((userId) => userId !== actorUserId);
  const pendingUserIds = selfAcknowledged
    ? targetAck.pendingUserIds.filter((userId) => userId !== actorUserId)
    : (targetAck.pendingUserIds.includes(actorUserId)
      ? targetAck.pendingUserIds
      : [...targetAck.pendingUserIds, actorUserId]);
  return {
    ...target,
    acknowledgement: {
      ...targetAck,
      acknowledgedUserIds,
      currentUserAcknowledged: selfAcknowledged,
      currentUserPending: !selfAcknowledged,
      pendingUserIds,
    },
  };
}

function applySelfReaction(
  target: ChatMessage,
  source: ChatMessage,
  actorUserId?: string,
  emojiName?: string,
): ChatMessage {
  if (!emojiName) return target;
  const sourceReaction = source.reactions.find((reaction) => reaction.emojiName === emojiName);
  const selfReacted = Boolean(sourceReaction?.reactedByCurrentUser);
  const targetReaction = target.reactions.find((reaction) => reaction.emojiName === emojiName);
  if (selfReacted) {
    if (!targetReaction) {
      return {
        ...target,
        reactions: [
          ...target.reactions,
          {
            count: 1,
            emojiName,
            reactedByCurrentUser: true,
            userIds: actorUserId ? [actorUserId] : [],
          },
        ],
      };
    }
    const alreadyHasUser = !actorUserId || targetReaction.userIds.includes(actorUserId);
    if (targetReaction.reactedByCurrentUser && alreadyHasUser) return target;
    const userIds = actorUserId
      ? (targetReaction.userIds.includes(actorUserId) ? targetReaction.userIds : [...targetReaction.userIds, actorUserId])
      : targetReaction.userIds;
    const count = actorUserId
      ? Math.max(userIds.length, targetReaction.count + (targetReaction.reactedByCurrentUser ? 0 : 1))
      : targetReaction.count + (targetReaction.reactedByCurrentUser ? 0 : 1);
    return {
      ...target,
      reactions: target.reactions.map((reaction) => (
        reaction.emojiName === emojiName
          ? { ...reaction, count, reactedByCurrentUser: true, userIds }
          : reaction
      )),
    };
  }
  if (!targetReaction) return target;
  const hasUser = Boolean(actorUserId && targetReaction.userIds.includes(actorUserId));
  if (!targetReaction.reactedByCurrentUser && !hasUser) return target;
  const userIds = actorUserId
    ? targetReaction.userIds.filter((userId) => userId !== actorUserId)
    : targetReaction.userIds;
  const count = actorUserId
    ? userIds.length
    : Math.max(0, targetReaction.count - (targetReaction.reactedByCurrentUser ? 1 : 0));
  return {
    ...target,
    reactions: target.reactions.flatMap((reaction) => {
      if (reaction.emojiName !== emojiName) return [reaction];
      if (count <= 0) return [];
      return [{ ...reaction, count, reactedByCurrentUser: false, userIds }];
    }),
  };
}

export function applyMessageMutationField(
  target: ChatMessage,
  source: ChatMessage,
  field: ChatMessageMutationField,
  actorUserId?: string,
  reactionEmojiName?: string,
): ChatMessage {
  if (target === source || field === "content") return target;
  if (field === "save") {
    return target.savedByCurrentUser === source.savedByCurrentUser
      ? target
      : { ...target, savedByCurrentUser: source.savedByCurrentUser };
  }
  if (field === "pin") {
    return target.pinnedAt === source.pinnedAt && target.pinnedBy === source.pinnedBy
      ? target
      : { ...target, pinnedAt: source.pinnedAt, pinnedBy: source.pinnedBy };
  }
  if (target.deletedAt) return target;
  if (field === "reaction") {
    return target.reactions === source.reactions
      ? target
      : { ...target, reactions: source.reactions };
  }
  if (field === "selfReaction") {
    return applySelfReaction(target, source, actorUserId, reactionEmojiName);
  }
  if (field === "acknowledgement") {
    return target.acknowledgement === source.acknowledgement
      ? target
      : { ...target, acknowledgement: source.acknowledgement };
  }
  if (field === "selfAcknowledgement") {
    return applySelfAcknowledgement(target, source, actorUserId);
  }
  if (field === "poll" && source.poll && (!target.poll?.closedAt || source.poll.closedAt)) {
    return target.poll === source.poll ? target : { ...target, poll: source.poll };
  }
  return target;
}

export function mergeConfirmedChatMessage(
  existing: ChatMessage,
  incoming: ChatMessage,
  mutationFields?: readonly ChatMessageMutationField[],
  actorUserId?: string,
  reactionEmojiName?: string,
): ChatMessage {
  if (existing === incoming) return existing;
  if (chatMessagePendingSend(existing) || chatMessagePendingSend(incoming)) {
    return incoming;
  }
  if (!mutationFields?.length) {
    return isConfirmedMessageNewerThan(existing, incoming) ? existing : incoming;
  }

  let base = existing;
  if (incoming.deletedAt && (!existing.deletedAt || incoming.deletedAt > existing.deletedAt)) {
    base = {
      ...incoming,
      pinnedAt: existing.pinnedAt,
      pinnedBy: existing.pinnedBy,
      savedByCurrentUser: existing.savedByCurrentUser,
    };
  } else if (!existing.deletedAt && isConfirmedMessageNewerThan(incoming, existing)) {
    base = {
      ...existing,
      attachments: incoming.attachments,
      body: incoming.body,
      editedAt: incoming.editedAt,
      system: incoming.system,
      updatedAt: incoming.updatedAt,
    };
  }

  let merged = base;
  for (const field of mutationFields) {
    merged = applyMessageMutationField(merged, incoming, field, actorUserId, reactionEmojiName);
  }
  return merged;
}

export function applyProtectedFieldEntries(
  message: ChatMessage,
  fieldSources: ChatMessageProtectedFieldSources,
  actorUserId?: string,
) {
  let merged = message;
  let deferredSelfAck: ChatMessageProtectedFieldEntry[] | undefined;
  for (const entry of fieldSources) {
    if (entry.field === "content") {
      merged = mergeConfirmedChatMessage(merged, entry.source, ["content"], actorUserId);
    }
  }
  for (const entry of fieldSources) {
    if (entry.field === "content") continue;
    if (entry.field === "selfAcknowledgement") {
      if (!deferredSelfAck) deferredSelfAck = [];
      deferredSelfAck.push(entry);
      continue;
    }
    merged = mergeConfirmedChatMessage(merged, entry.source, [entry.field], actorUserId, entry.emojiName);
  }
  if (deferredSelfAck) {
    for (const entry of deferredSelfAck) {
      merged = mergeConfirmedChatMessage(merged, entry.source, [entry.field], actorUserId, entry.emojiName);
    }
  }
  return merged;
}

function preserveProtectedMessageAuxiliaryState(
  messages: ChatMessage[],
  protectedFieldsByMessageId: ReadonlyMap<string, ChatMessageProtectedFieldSources>,
  versionIndex: Map<string, ChatMessage>,
  actorUserId?: string,
) {
  if (protectedFieldsByMessageId.size === 0) return messages;
  let changed = false;
  const next = messages.map((message) => {
    if (chatMessagePendingSend(message)) return message;
    const fieldSources = protectedFieldsByMessageId.get(message.id);
    if (!fieldSources?.length) return message;
    const merged = applyProtectedFieldEntries(message, fieldSources, actorUserId);
    if (merged === message) return message;
    versionIndex.set(merged.id, merged);
    changed = true;
    return merged;
  });
  return changed ? next : messages;
}

export function acknowledgeConfirmedMessagesInSnapshot(
  snapshot: ChatFeedSnapshot | undefined,
  serverMessages: ChatMessage[],
) {
  if (!snapshot) return snapshot;
  const confirmedById = new Map<string, ChatMessage>();
  for (const message of serverMessages) {
    if (!chatMessagePendingSend(message)) {
      confirmedById.set(message.id, message);
    }
  }
  if (confirmedById.size === 0) return snapshot;
  const confirmedIds = new Set(confirmedById.keys());
  const nextPending = stripPendingMessagesByIds(snapshot.pendingMessages, confirmedIds);
  const nextLatest = stripPendingMessagesByIds(snapshot.latestWindowMessages, confirmedIds);
  let nextMessages = snapshot.messages;
  if (snapshot.hasNewerMessages) {
    nextMessages = stripPendingMessagesByIds(snapshot.messages, confirmedIds);
  } else if (snapshot.messages.some((message) => Boolean(chatMessagePendingSend(message)) && confirmedById.has(message.id))) {
    const visibleConfirmedIds = new Set(
      snapshot.messages
        .filter((message) => !chatMessagePendingSend(message))
        .map((message) => message.id),
    );
    nextMessages = snapshot.messages
      .flatMap((message) => {
        if (!chatMessagePendingSend(message)) return [message];
        const confirmed = confirmedById.get(message.id);
        if (!confirmed) return [message];
        if (confirmed.rootMessageId || visibleConfirmedIds.has(message.id)) return [];
        visibleConfirmedIds.add(message.id);
        return [confirmed];
      })
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }
  if (
    nextPending === snapshot.pendingMessages &&
    nextMessages === snapshot.messages &&
    nextLatest === snapshot.latestWindowMessages
  ) {
    return snapshot;
  }
  return {
    ...snapshot,
    latestWindowMessages: nextLatest,
    messages: nextMessages,
    pendingMessages: nextPending,
  };
}

export function selectFresherLatestMessages(
  snapshot: ChatFeedSnapshot | undefined,
  incomingMessages: ChatMessage[],
  options: SelectFresherLatestMessagesOptions = {},
): ChatLatestSelection {
  const pageSize = options.pageSize ?? chatMessagePageSize;
  const versionIndex = buildConfirmedVersionIndex(snapshot, incomingMessages);
  const incomingConfirmed = incomingMessages.filter((message) => !message.rootMessageId && !chatMessagePendingSend(message));
  const existingSyncedPage = syncedLatestPageFromSnapshot(snapshot);
  const protectedExistingConfirmed = protectedTailMessagesFromSnapshot(snapshot);
  const incomingIsNewer = hasNewerConfirmedMessageThan(incomingConfirmed, existingSyncedPage);
  const existingPageIsNewer =
    existingSyncedPage.length > 0 && (
      hasNewerConfirmedMessageThan(existingSyncedPage, incomingConfirmed) ||
      (!incomingIsNewer && Boolean(options.isStaleRequest))
    );

  const basePage = existingPageIsNewer ? existingSyncedPage : incomingConfirmed;
  const baseLatestAt = latestConfirmedMessage(basePage)?.createdAt ?? "";
  const baseHasOlderCutoff =
    basePage.length >= pageSize ||
    (existingPageIsNewer && (Boolean(snapshot?.hasOlderMessages) || incomingConfirmed.length >= pageSize));
  const effectiveBaseEarliestAt = baseHasOlderCutoff ? (basePage[0]?.createdAt ?? null) : null;
  const baseIds = new Set(basePage.map((message) => message.id));
  const missingConfirmedById = new Map<string, ChatMessage>();
  for (const message of [...protectedExistingConfirmed, ...incomingConfirmed]) {
    if (baseIds.has(message.id) || missingConfirmedById.has(message.id)) continue;
    if (!effectiveBaseEarliestAt || message.createdAt >= effectiveBaseEarliestAt) {
      missingConfirmedById.set(message.id, message);
    }
  }
  const combined = missingConfirmedById.size > 0
    ? trimFeedWindow(
        [...basePage, ...missingConfirmedById.values()].sort((left, right) => left.createdAt.localeCompare(right.createdAt)),
        "newer",
      ).messages
    : basePage;
  const versionedCombined = applyNewerConfirmedVersions(combined, versionIndex);
  let protectedFields = options.protectedFieldsByMessageId;
  if (options.isStaleRequest && !existingPageIsNewer && existingSyncedPage.length > 0) {
    const mergedFields = new Map<string, ChatMessageProtectedFieldSources>();
    for (const message of existingSyncedPage) {
      mergedFields.set(
        message.id,
        allChatMessageMutationFields.map((field) => ({ field, source: message })),
      );
    }
    if (protectedFields) {
      for (const [messageId, fieldSources] of protectedFields) {
        mergedFields.set(messageId, [...(mergedFields.get(messageId) ?? []), ...fieldSources]);
      }
    }
    protectedFields = mergedFields;
  }
  const finalMessages = protectedFields && protectedFields.size > 0
    ? preserveProtectedMessageAuxiliaryState(versionedCombined, protectedFields, versionIndex, options.actorUserId)
    : versionedCombined;

  return {
    messages: finalMessages,
    syncedPageThroughAt: baseLatestAt,
    versionIndex,
  };
}

function collectUnconfirmedPendingMessages(
  snapshot: ChatFeedSnapshot | undefined,
  confirmedIds: Set<string>,
) {
  if (!snapshot) return [];
  const pendingById = new Map<string, ChatMessage>();
  for (const message of [...snapshot.pendingMessages, ...snapshot.messages, ...snapshot.latestWindowMessages]) {
    if (chatMessagePendingSend(message) && !confirmedIds.has(message.id)) {
      pendingById.set(message.id, message);
    }
  }
  return Array.from(pendingById.values()).sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

function stripPendingMessagesByIds(messages: ChatMessage[], confirmedIds: Set<string>) {
  if (!messages.some((message) => Boolean(chatMessagePendingSend(message)) && confirmedIds.has(message.id))) {
    return messages;
  }
  return messages.filter((message) => !(chatMessagePendingSend(message) && confirmedIds.has(message.id)));
}

export function replaceFeedMessages(
  snapshot: ChatFeedSnapshot | undefined,
  messages: ChatMessage[],
  pageSize = chatMessagePageSize,
  flags?: Partial<Pick<ChatFeedSnapshot, "hasNewerMessages" | "hasOlderMessages" | "latestPageSyncedMessageAt" | "windowKind">> & {
    actorUserId?: string;
    protectedFieldsByMessageId?: ReadonlyMap<string, ChatMessageProtectedFieldSources>;
    requireTailVerification?: boolean;
    versionIndex?: Map<string, ChatMessage>;
  },
) {
  const windowKind = flags?.windowKind ?? "latest";
  const versionIndex = flags?.versionIndex ?? buildConfirmedVersionIndex(snapshot, messages);
  const versionedMessages = flags?.versionIndex ? messages : applyNewerConfirmedVersions(messages, versionIndex);
  const protectedMessages = flags?.protectedFieldsByMessageId?.size
    ? preserveProtectedMessageAuxiliaryState(
        versionedMessages,
        flags.protectedFieldsByMessageId,
        versionIndex,
        flags.actorUserId,
      )
    : versionedMessages;
  const existingBackgroundTail = windowKind !== "latest" ? (snapshot?.latestWindowMessages ?? []) : [];
  const preserveBackgroundTail =
    existingBackgroundTail.length > 0 && hasMissingConfirmedTailMessages(existingBackgroundTail, protectedMessages);
  const visibleAtTailConfirmed =
    windowKind !== "latest" && !preserveBackgroundTail && snapshot && !snapshot.hasNewerMessages
      ? snapshot.messages.filter((message) => !message.rootMessageId && !chatMessagePendingSend(message))
      : [];
  const preserveUnverifiedVisibleTail =
    visibleAtTailConfirmed.length > 0 && hasMissingConfirmedTailMessages(visibleAtTailConfirmed, protectedMessages);
  const preservedLatestTail = preserveBackgroundTail
    ? applyNewerConfirmedVersions(existingBackgroundTail, versionIndex)
    : preserveUnverifiedVisibleTail
      ? applyNewerConfirmedVersions(visibleAtTailConfirmed.slice(-pageSize), versionIndex)
      : [];
  const hasNewerMessages = Boolean(flags?.hasNewerMessages) || preservedLatestTail.length > 0;
  const confirmedIds = new Set(
    [...protectedMessages, ...preservedLatestTail]
      .filter((message) => !chatMessagePendingSend(message))
      .map((message) => message.id),
  );
  const pendingMessages = collectUnconfirmedPendingMessages(snapshot, confirmedIds);
  const nextMessages = !hasNewerMessages && pendingMessages.length > 0
    ? [...protectedMessages, ...pendingMessages].sort((left, right) => left.createdAt.localeCompare(right.createdAt))
    : protectedMessages;
  const latestPageSyncedMessageAt =
    flags?.latestPageSyncedMessageAt !== undefined
      ? flags.latestPageSyncedMessageAt
      : windowKind === "latest" && !hasNewerMessages
        ? (latestConfirmedMessage(protectedMessages)?.createdAt ?? "")
        : preserveBackgroundTail
          ? (snapshot?.latestPageSyncedMessageAt ?? null)
          : null;
  const visiblePageSyncedThroughAt =
    windowKind === "latest" && !hasNewerMessages
      ? latestPageSyncedMessageAt
      : (latestConfirmedMessage(protectedMessages)?.createdAt ?? "");
  const next = createFeedSnapshot({
    hasNewerMessages,
    hasOlderMessages: flags?.hasOlderMessages ?? protectedMessages.length >= pageSize,
    hasScrollPosition: snapshot?.hasScrollPosition ?? false,
    latestPageSyncedMessageAt,
    latestWindowMessages: preservedLatestTail,
    messages: nextMessages,
    pendingMessages,
    scrollAnchor: snapshot?.scrollAnchor ?? null,
    scrollTop: snapshot?.scrollTop ?? 0,
    syncedAt: new Date().toISOString(),
    visiblePageSyncedThroughAt,
    windowKind,
  });
  // A background page can lag a live confirmation on an already synced latest window.
  const requireTailVerification =
    flags?.requireTailVerification ||
    snapshot?.windowKind !== "latest" ||
    snapshot.visiblePageSyncedThroughAt == null ||
    snapshot.hasNewerMessages ||
    snapshot.unverifiedTailNeedsRecovery;
  next.unverifiedTailNeedsRecovery = requireTailVerification && hasUnverifiedConfirmedTail(next);
  return next;
}

export function isFreshFeedSnapshot(snapshot: ChatFeedSnapshot | undefined, now = Date.now()) {
  if (!snapshot?.syncedAt) return false;
  const syncedAt = Date.parse(snapshot.syncedAt);
  return Number.isFinite(syncedAt) && now - syncedAt <= chatFeedFreshSnapshotMs;
}

export function shouldPreserveFeedWindow(snapshot: ChatFeedSnapshot | undefined) {
  return Boolean(snapshot && (snapshot.windowKind !== "latest" || snapshot.hasScrollPosition));
}

function upsertVersionedChannelMessage(messages: ChatMessage[], message: ChatMessage) {
  if (!chatMessagePendingSend(message)) {
    const existing = messages.find((item) => item.id === message.id && !chatMessagePendingSend(item));
    if (existing && isConfirmedMessageNewerThan(existing, message)) {
      return messages;
    }
  }
  return upsertChannelMessage(messages, message);
}

function updateConfirmedMessageInList(
  messages: ChatMessage[],
  message: ChatMessage,
  mutationFields?: readonly ChatMessageMutationField[],
  actorUserId?: string,
  reactionEmojiName?: string,
) {
  if (!mutationFields?.length) return upsertVersionedChannelMessage(messages, message);
  let changed = false;
  const next = messages.map((item) => {
    if (item.id !== message.id || chatMessagePendingSend(item)) return item;
    const updated = mergeConfirmedChatMessage(item, message, mutationFields, actorUserId, reactionEmojiName);
    if (updated !== item) changed = true;
    return updated;
  });
  return changed ? next : messages;
}

export function applyFeedMessage(
  snapshot: ChatFeedSnapshot | undefined,
  message: ChatMessage,
  options: ChatFeedMessageApplyOptions = {},
) {
  if (!snapshot && (message.rootMessageId || options.updateOnly)) return undefined;
  const rawCurrent = snapshot ?? createFeedSnapshot({ messages: [] });
  if (message.rootMessageId) {
    if (options.updateOnly || options.source === "sync") return rawCurrent;
    const messages = applyThreadReplyToRootMessage(rawCurrent.messages, message);
    return messages === rawCurrent.messages ? rawCurrent : { ...rawCurrent, messages };
  }
  const current = !chatMessagePendingSend(message)
    ? (acknowledgeConfirmedMessagesInSnapshot(rawCurrent, [message]) ?? rawCurrent)
    : rawCurrent;
  const confirmedMessageExists = current.messages.some(
    (item) => item.id === message.id && !chatMessagePendingSend(item),
  );
  if (options.updateOnly) {
    const messages = confirmedMessageExists
      ? updateConfirmedMessageInList(
          current.messages,
          message,
          options.mutationFields,
          options.actorUserId,
          options.reactionEmojiName,
        )
      : current.messages;
    const latestWindowMessages =
      !chatMessagePendingSend(message) && current.latestWindowMessages.some((item) => item.id === message.id)
        ? updateConfirmedMessageInList(
            current.latestWindowMessages,
            message,
            options.mutationFields,
            options.actorUserId,
            options.reactionEmojiName,
          )
        : current.latestWindowMessages;
    return messages === current.messages &&
      latestWindowMessages === current.latestWindowMessages &&
      current === rawCurrent
      ? rawCurrent
      : {
          ...current,
          latestWindowMessages,
          messages,
        };
  }
  if (!confirmedMessageExists && current.hasNewerMessages) {
    if (chatMessagePendingSend(message)) return current;
    const existsInLatestWindow = current.latestWindowMessages.some((item) => item.id === message.id);
    if (existsInLatestWindow) {
      const latestWindowMessages = updateConfirmedMessageInList(
        current.latestWindowMessages,
        message,
        options.mutationFields,
        options.actorUserId,
        options.reactionEmojiName,
      );
      return latestWindowMessages === current.latestWindowMessages && current === rawCurrent
        ? rawCurrent
        : {
            ...current,
            latestWindowMessages,
          };
    }
    const existingSyncedPage = syncedLatestPageFromSnapshot(current);
    const earliestSyncedAt =
      existingSyncedPage.length >= chatMessagePageSize ? (existingSyncedPage[0]?.createdAt ?? null) : null;
    if (earliestSyncedAt && message.createdAt < earliestSyncedAt) {
      return current === rawCurrent ? rawCurrent : current;
    }
    // Preserve latestPageSyncedMessageAt so fresher full-page selection still recognizes the
    // already-synced tail; canPromoteReconciledLatestWindow rejects direct promotion whenever
    // the appended tail exceeds latestPageSyncedMessageAt.
    const latestWindowMessages = trimFeedWindow(
      upsertVersionedChannelMessage(current.latestWindowMessages, message),
      "newer",
    ).messages;
    return {
      ...current,
      latestWindowMessages,
    };
  }
  const messages = confirmedMessageExists && options.mutationFields?.length
    ? updateConfirmedMessageInList(
        current.messages,
        message,
        options.mutationFields,
        options.actorUserId,
        options.reactionEmojiName,
      )
    : upsertVersionedChannelMessage(current.messages, message);
  const latestWindowMessages =
    !chatMessagePendingSend(message) && current.latestWindowMessages.some((item) => item.id === message.id)
      ? updateConfirmedMessageInList(
          current.latestWindowMessages,
          message,
          options.mutationFields,
          options.actorUserId,
          options.reactionEmojiName,
        )
      : current.latestWindowMessages;
  if (
    messages === current.messages &&
    latestWindowMessages === current.latestWindowMessages &&
    current === rawCurrent
  ) {
    return rawCurrent;
  }
  const trimmed = trimFeedWindow(messages, "newer");
  return {
    ...current,
    hasOlderMessages: current.hasOlderMessages || trimmed.droppedOlder,
    latestWindowMessages,
    messages: trimmed.messages,
  };
}

export function applyFeedSyncMessages(
  snapshot: ChatFeedSnapshot | undefined,
  messagesById: ReadonlyMap<string, ChatMessage>,
  actorUserId?: string,
  mutationFields: readonly ChatMessageMutationField[] = allChatMessageMutationFields,
  reactionEmojiName?: string,
): ChatFeedSnapshot | undefined {
  if (!snapshot || messagesById.size === 0) return snapshot;
  const acknowledged = acknowledgeConfirmedMessagesInSnapshot(snapshot, Array.from(messagesById.values())) ?? snapshot;
  const updateList = (list: ChatMessage[]) => {
    let changed = false;
    const next = list.map((item) => {
      if (chatMessagePendingSend(item)) return item;
      const incoming = messagesById.get(item.id);
      if (!incoming) return item;
      const merged = mergeConfirmedChatMessage(item, incoming, mutationFields, actorUserId, reactionEmojiName);
      if (merged !== item) changed = true;
      return merged;
    });
    return changed ? next : list;
  };
  const messages = updateList(acknowledged.messages);
  const latestWindowMessages = updateList(acknowledged.latestWindowMessages);
  if (
    acknowledged === snapshot &&
    messages === acknowledged.messages &&
    latestWindowMessages === acknowledged.latestWindowMessages
  ) {
    return snapshot;
  }
  return {
    ...acknowledged,
    latestWindowMessages,
    messages,
  };
}

export type ChatFeedLatestReconciliation = {
  mergedIntoVisibleWindow: boolean;
  snapshot: ChatFeedSnapshot;
};

export function reconcileFeedLatestWindow(
  snapshot: ChatFeedSnapshot | undefined,
  latestMessages: ChatMessage[],
  pageSize = chatMessagePageSize,
  options: {
    latestPageSyncedMessageAt?: string | null;
    preserveVisibleWindow?: boolean;
    protectedMessageId?: string | null;
    versionIndex?: Map<string, ChatMessage>;
  } = {},
): ChatFeedLatestReconciliation {
  const current = snapshot ?? createFeedSnapshot();
  const versionIndex = options.versionIndex ?? buildConfirmedVersionIndex(current, latestMessages);
  const versionedLatestMessages = options.versionIndex
    ? latestMessages
    : applyNewerConfirmedVersions(latestMessages, versionIndex);
  const currentConfirmed = current.messages.filter((message) => !chatMessagePendingSend(message));
  const visibleSyncedThroughAt = current.visiblePageSyncedThroughAt ?? null;
  const overlapBaseMessages =
    visibleSyncedThroughAt !== null
      ? visibleSyncedThroughAt === ""
        ? []
        : currentConfirmed.filter((message) => message.createdAt <= visibleSyncedThroughAt)
      : currentConfirmed;
  const overlapIds = new Set(overlapBaseMessages.map((message) => message.id));
  const latestRootMessages = versionedLatestMessages.filter((message) => !message.rootMessageId);
  const confirmedLatestIds = new Set(
    latestRootMessages
      .filter((message) => !chatMessagePendingSend(message))
      .map((message) => message.id),
  );
  const windowsOverlap =
    latestRootMessages.some((message) => overlapIds.has(message.id)) ||
    (latestRootMessages.length < pageSize && currentConfirmed.some((message) => confirmedLatestIds.has(message.id)));
  const canMergeVisibleWindow =
    !options.preserveVisibleWindow && (
      currentConfirmed.length === 0 ||
      windowsOverlap
    );

  const pendingMessages = stripPendingMessagesByIds(current.pendingMessages, confirmedLatestIds);
  const latestPageSyncedMessageAt =
    options.latestPageSyncedMessageAt !== undefined
      ? options.latestPageSyncedMessageAt
      : (latestConfirmedMessage(latestRootMessages)?.createdAt ?? "");

  const strippedCurrentMessages = stripPendingMessagesByIds(current.messages, confirmedLatestIds);
  const preserveVisibleReconciliation = (
    preserveOnlyWhenUnshown: boolean,
    visibleMessages: ChatMessage[] = strippedCurrentMessages,
  ): ChatFeedLatestReconciliation => {
    const remainingMessages = applyNewerConfirmedVersions(visibleMessages, versionIndex);
    const tailHasUnshownMessages =
      hasNewerConfirmedMessageThan(latestRootMessages, remainingMessages) ||
      hasMissingConfirmedTailMessages(latestRootMessages, remainingMessages);
    return {
      mergedIntoVisibleWindow: false,
      snapshot: createFeedSnapshot({
        ...current,
        hasNewerMessages: preserveOnlyWhenUnshown
          ? current.hasNewerMessages || tailHasUnshownMessages
          : true,
        latestPageSyncedMessageAt,
        latestWindowMessages: versionedLatestMessages,
        messages: remainingMessages,
        pendingMessages,
        syncedAt: new Date().toISOString(),
        visiblePageSyncedThroughAt: current.visiblePageSyncedThroughAt ?? null,
      }),
    };
  };

  if (!canMergeVisibleWindow) {
    return preserveVisibleReconciliation(Boolean(options.preserveVisibleWindow));
  }

  const byId = new Map<string, ChatMessage>();
  for (const message of [...current.messages, ...pendingMessages]) byId.set(message.id, message);
  for (const message of versionedLatestMessages) {
    const existing = byId.get(message.id);
    if (!existing || !isConfirmedMessageNewerThan(existing, message)) {
      byId.set(message.id, message);
    }
  }
  const merged = Array.from(byId.values()).sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  const trimmed = trimFeedWindow(merged, "newer");
  if (
    options.protectedMessageId &&
    current.messages.some((message) => message.id === options.protectedMessageId) &&
    !trimmed.messages.some((message) => message.id === options.protectedMessageId)
  ) {
    const preservedVisibleMessages = strippedCurrentMessages.map((message) => byId.get(message.id) ?? message);
    return preserveVisibleReconciliation(true, preservedVisibleMessages);
  }
  const next = createFeedSnapshot({
    ...current,
    hasNewerMessages: false,
    hasOlderMessages: current.hasOlderMessages || versionedLatestMessages.length >= pageSize || trimmed.droppedOlder,
    latestPageSyncedMessageAt,
    latestWindowMessages: [],
    messages: trimmed.messages,
    pendingMessages,
    syncedAt: new Date().toISOString(),
    visiblePageSyncedThroughAt: latestPageSyncedMessageAt,
    windowKind: "latest",
  });
  next.unverifiedTailNeedsRecovery = current.unverifiedTailNeedsRecovery && hasUnverifiedConfirmedTail(next);
  return { mergedIntoVisibleWindow: true, snapshot: next };
}

export function promoteReconciledLatestWindow(snapshot: ChatFeedSnapshot | undefined) {
  if (!canPromoteReconciledLatestWindow(snapshot)) return snapshot;
  return replaceFeedMessages(snapshot, snapshot!.latestWindowMessages, chatMessagePageSize, {
    latestPageSyncedMessageAt: snapshot!.latestPageSyncedMessageAt,
    windowKind: "latest",
  });
}

export function optimisticToggleChatReaction(message: ChatMessage, emojiName: string, currentUserId?: string): ChatMessage {
  const currentReaction = message.reactions.find((reaction) => reaction.emojiName === emojiName);
  const reacting = !currentReaction?.reactedByCurrentUser;
  const optimisticAcknowledgement =
    reacting && currentUserId && message.acknowledgement?.currentUserPending
      ? {
          ...message.acknowledgement,
          acknowledgedUserIds: Array.from(new Set([...message.acknowledgement.acknowledgedUserIds, currentUserId])),
          currentUserAcknowledged: true,
          currentUserPending: false,
          pendingUserIds: message.acknowledgement.pendingUserIds.filter((userId) => userId !== currentUserId),
        }
      : message.acknowledgement;
  if (!currentReaction) {
    return {
      ...message,
      acknowledgement: optimisticAcknowledgement,
      reactions: [
        ...message.reactions,
        {
          emojiName,
          count: 1,
          reactedByCurrentUser: true,
          userIds: currentUserId ? [currentUserId] : [],
        },
      ],
    };
  }

  const nextCount = Math.max(0, currentReaction.count + (reacting ? 1 : -1));
  return {
    ...message,
    acknowledgement: optimisticAcknowledgement,
    reactions: message.reactions.flatMap((reaction) => {
      if (reaction.emojiName !== emojiName) return [reaction];
      if (nextCount === 0) return [];
      const userIds = currentUserId
        ? reacting
          ? Array.from(new Set([...reaction.userIds, currentUserId]))
          : reaction.userIds.filter((userId) => userId !== currentUserId)
        : reaction.userIds;
      return [{
        ...reaction,
        count: nextCount,
        reactedByCurrentUser: reacting,
        userIds,
      }];
    }),
  };
}

export function optimisticSetChatMessagePinned(message: ChatMessage, pinned: boolean, currentUserId?: string): ChatMessage {
  const now = new Date().toISOString();
  return {
    ...message,
    pinnedAt: pinned ? message.pinnedAt ?? now : null,
    pinnedBy: pinned ? message.pinnedBy ?? currentUserId ?? null : null,
  };
}

export function optimisticSetChatMessageSaved(message: ChatMessage, saved: boolean): ChatMessage {
  return {
    ...message,
    savedByCurrentUser: saved,
  };
}

export function prependOlderFeedMessages(
  snapshot: ChatFeedSnapshot | undefined,
  olderMessages: ChatMessage[],
  pageSize = chatMessagePageSize,
  options: {
    actorUserId?: string;
    protectedFieldsByMessageId?: ReadonlyMap<string, ChatMessageProtectedFieldSources>;
  } = {},
) {
  const current = snapshot ?? createFeedSnapshot();
  const versionIndex = buildConfirmedVersionIndex(current, olderMessages);
  const versionedOlder = applyNewerConfirmedVersions(olderMessages, versionIndex);
  const protectedOlder = options.protectedFieldsByMessageId?.size
    ? preserveProtectedMessageAuxiliaryState(
        versionedOlder,
        options.protectedFieldsByMessageId,
        versionIndex,
        options.actorUserId,
      )
    : versionedOlder;
  const currentVersioned = applyNewerConfirmedVersions(current.messages, versionIndex);
  const byId = new Map<string, ChatMessage>();
  for (const message of [...protectedOlder, ...currentVersioned]) byId.set(message.id, message);
  const trimmed = trimFeedWindow(
    Array.from(byId.values()).sort((left, right) => left.createdAt.localeCompare(right.createdAt)),
    "older",
  );
  return {
    ...current,
    hasOlderMessages: protectedOlder.length >= pageSize,
    hasNewerMessages: current.hasNewerMessages || trimmed.droppedNewer,
    latestPageSyncedMessageAt: trimmed.droppedNewer ? null : current.latestPageSyncedMessageAt,
    messages: trimmed.messages,
    visiblePageSyncedThroughAt: trimmed.droppedNewer
      ? (latestConfirmedMessage(trimmed.messages)?.createdAt ?? "")
      : current.visiblePageSyncedThroughAt,
    windowKind: trimmed.droppedNewer ? "context" : current.windowKind,
  };
}

export function rememberFeedScroll(
  snapshot: ChatFeedSnapshot | undefined,
  channelId: string,
  scrollTop: number,
  scrollAnchor: ChatFeedScrollAnchor | null,
): ChatFeedSnapshot | null {
  if (!snapshot || !scrollAnchor) return null;
  const message = snapshot.messages.find((item) => item.id === scrollAnchor.messageId);
  if (!message || message.channelId !== channelId || chatMessagePendingSend(message)) return null;
  return { ...snapshot, hasScrollPosition: true, scrollAnchor, scrollTop: Math.max(0, scrollTop) };
}

export function buildUnreadAnchor(channel: ChatChannel, currentUserId?: string): UnreadAnchor | null {
  const member = currentMembership(channel, currentUserId);
  const hasUnreadState =
    channel.unreadCount > 0 ||
    channel.mainMentionCount > 0 ||
    channel.mentionCount > 0 ||
    channel.threadMentionCount > 0 ||
    channel.threadUnreadCount > 0 ||
    Boolean(member?.manuallyUnread);
  return hasUnreadState ? {
    channelId: channel.id,
    lastReadAt: member?.lastReadAt ?? null,
    lastReadMessageId: member?.lastReadMessageId ?? null,
    manuallyUnread: Boolean(member?.manuallyUnread),
    mainMentionCount: channel.mainMentionCount,
    mentionCount: channel.mentionCount,
    threadMentionCount: channel.threadMentionCount,
    threadUnreadCount: channel.threadUnreadCount,
    unreadCount: channel.unreadCount,
  } : null;
}

export function hasMainFeedUnread(unreadAnchor: UnreadAnchor | null): unreadAnchor is UnreadAnchor {
  return Boolean(
    unreadAnchor &&
    (unreadAnchor.unreadCount > 0 || unreadAnchor.mainMentionCount > 0 || unreadAnchor.manuallyUnread),
  );
}

export function chatUnreadControlKind(input: {
  hasMainTarget: boolean;
  threadMentionCount: number;
  threadUnreadCount: number;
}): ChatUnreadControlKind | null {
  if (input.hasMainTarget) return "main";
  if (input.threadMentionCount > 0) return "threadMention";
  if (input.threadUnreadCount > 0) return "threadInbox";
  return null;
}

export function resolveUnreadJumpTarget(input: {
  currentUserId?: string;
  hasOlderMessages: boolean;
  messages: ChatMessage[];
  unreadAnchor: UnreadAnchor | null;
}): { dividerIndex: number; jumpTarget: ChatUnreadJumpTarget; messageId: string | null } | null {
  const { currentUserId, hasOlderMessages, messages, unreadAnchor } = input;
  if (!hasMainFeedUnread(unreadAnchor) || messages.length === 0) return null;

  const firstUnreadIndex = messages.findIndex((message) => {
    if (message.deletedAt) return false;
    if (unreadAnchor.lastReadAt && message.createdAt <= unreadAnchor.lastReadAt) return false;
    return message.authorUserId !== currentUserId || unreadAnchor.manuallyUnread;
  });

  if (firstUnreadIndex < 0) {
    return { dividerIndex: -1, jumpTarget: { contextRequired: true, surface: "main" }, messageId: null };
  }

  const message = messages[firstUnreadIndex];
  const boundaryMayBeOlder =
    hasOlderMessages &&
    firstUnreadIndex === 0 &&
    (!unreadAnchor.lastReadAt || message.createdAt > unreadAnchor.lastReadAt);

  if (boundaryMayBeOlder) {
    return { dividerIndex: -1, jumpTarget: { contextRequired: true, surface: "main" }, messageId: null };
  }

  return {
    dividerIndex: firstUnreadIndex,
    jumpTarget: { contextRequired: false, messageId: message.id, surface: "main" },
    messageId: message.id,
  };
}

export type ChatSearchResultMembershipOptions = {
  excludeDeleted?: boolean;
  isFieldUnconfirmed?: (messageId: string, field: "pin" | "save") => boolean;
  requirePinned?: boolean;
  requireSaved?: boolean;
};

export function matchesChatSearchResultMembership(
  message: ChatMessage,
  options: ChatSearchResultMembershipOptions = {},
) {
  if (options.excludeDeleted && message.deletedAt) return false;
  if (options.requireSaved && !message.savedByCurrentUser && !options.isFieldUnconfirmed?.(message.id, "save")) {
    return false;
  }
  if (options.requirePinned && !message.pinnedAt && !options.isFieldUnconfirmed?.(message.id, "pin")) {
    return false;
  }
  return true;
}

export function applySearchResultsMessages(
  results: ChatSearchResult[],
  messagesById: ReadonlyMap<string, ChatMessage>,
  options: ChatSearchResultMembershipOptions & {
    actorUserId?: string;
    mutationFields?: readonly ChatMessageMutationField[];
    reactionEmojiName?: string;
  } = {},
): ChatSearchResult[] {
  if (results.length === 0 || messagesById.size === 0) return results;
  let changed = false;
  const next: ChatSearchResult[] = [];
  for (const result of results) {
    const incoming = messagesById.get(result.message.id);
    if (!incoming) {
      next.push(result);
      continue;
    }
    const merged = mergeConfirmedChatMessage(
      result.message,
      incoming,
      options.mutationFields,
      options.actorUserId,
      options.reactionEmojiName,
    );
    if (!matchesChatSearchResultMembership(merged, options)) {
      changed = true;
      continue;
    }
    if (merged !== result.message) {
      changed = true;
      next.push({ ...result, message: merged });
    } else {
      next.push(result);
    }
  }
  return changed ? next : results;
}

export function reconcileChatSearchResults(
  current: ChatSearchResult[],
  incoming: ChatSearchResult[],
  options: ChatSearchResultMembershipOptions & {
    actorUserId?: string;
    protectedFieldsByMessageId?: ReadonlyMap<string, ChatMessageProtectedFieldSources>;
  } = {},
): ChatSearchResult[] {
  const versionById = new Map<string, ChatMessage>();
  for (const result of current) {
    if (!chatMessagePendingSend(result.message)) versionById.set(result.message.id, result.message);
  }
  return incoming.flatMap((result) => {
    const existing = versionById.get(result.message.id);
    const base = existing ? mergeConfirmedChatMessage(existing, result.message) : result.message;
    const entries = options.protectedFieldsByMessageId?.get(result.message.id);
    const merged = entries?.length ? applyProtectedFieldEntries(base, entries, options.actorUserId) : base;
    if (!matchesChatSearchResultMembership(merged, options)) return [];
    return [merged === result.message ? result : { ...result, message: merged }];
  });
}

export function reconcileChatThreadSummaries(
  current: ChatThreadSummary[],
  incoming: ChatThreadSummary[],
  options: {
    actorUserId?: string;
    protectedFieldsByMessageId?: ReadonlyMap<string, ChatMessageProtectedFieldSources>;
    requireFollowing?: boolean;
    resolveFollowing?: (rootMessageId: string, incomingFollowing: boolean) => boolean;
  } = {},
): ChatThreadSummary[] {
  const versionById = new Map<string, ChatMessage>();
  for (const summary of current) {
    if (!chatMessagePendingSend(summary.rootMessage)) versionById.set(summary.rootMessage.id, summary.rootMessage);
  }
  return incoming.flatMap((summary) => {
    const following = options.resolveFollowing
      ? options.resolveFollowing(summary.rootMessage.id, summary.following)
      : summary.following;
    if (options.requireFollowing && !following) return [];
    const existing = versionById.get(summary.rootMessage.id);
    const base = existing ? mergeConfirmedChatMessage(existing, summary.rootMessage) : summary.rootMessage;
    const entries = options.protectedFieldsByMessageId?.get(summary.rootMessage.id);
    const rootMessage = entries?.length ? applyProtectedFieldEntries(base, entries, options.actorUserId) : base;
    return [
      rootMessage === summary.rootMessage && following === summary.following
        ? summary
        : { ...summary, following, rootMessage },
    ];
  });
}

export function applyThreadSummariesSyncMessages(
  summaries: ChatThreadSummary[],
  messagesById: ReadonlyMap<string, ChatMessage>,
  options: {
    actorUserId?: string;
    mutationFields?: readonly ChatMessageMutationField[];
    reactionEmojiName?: string;
  } = {},
): ChatThreadSummary[] {
  if (summaries.length === 0 || messagesById.size === 0) return summaries;
  const fields = options.mutationFields ?? allChatMessageMutationFields;
  let changed = false;
  const next = summaries.map((summary) => {
    const incoming = messagesById.get(summary.rootMessage.id);
    if (!incoming) return summary;
    const rootMessage = mergeConfirmedChatMessage(
      summary.rootMessage,
      incoming,
      fields,
      options.actorUserId,
      options.reactionEmojiName,
    );
    if (rootMessage === summary.rootMessage) return summary;
    changed = true;
    return { ...summary, rootMessage };
  });
  return changed ? next : summaries;
}

export function applyThreadSummaryMessage(
  summaries: ChatThreadSummary[],
  message: ChatMessage,
  currentUserId: string | undefined,
  activeRootMessageId?: string | null,
  mutationFields?: readonly ChatMessageMutationField[],
  reactionEmojiName?: string,
  options?: Pick<ChatFeedMessageApplyOptions, "source" | "updateOnly">,
) {
  let changed = false;
  const next = summaries.map((summary) => {
    if (summary.rootMessage.id === message.id) {
      const rootMessage = mergeConfirmedChatMessage(
        summary.rootMessage,
        message,
        mutationFields,
        currentUserId,
        reactionEmojiName,
      );
      if (rootMessage !== summary.rootMessage) changed = true;
      return rootMessage === summary.rootMessage ? summary : { ...summary, rootMessage };
    }
    if (
      summary.rootMessage.id !== message.rootMessageId ||
      message.deletedAt ||
      options?.updateOnly ||
      options?.source === "sync"
    ) {
      return summary;
    }
    const alreadyViewingThread = activeRootMessageId === summary.rootMessage.id;
    const fromCurrentUser = message.authorUserId === currentUserId;
    const isNewerReply = !summary.rootMessage.lastReplyAt || summary.rootMessage.lastReplyAt < message.createdAt;
    if (!isNewerReply) return summary;
    changed = true;
    return {
      ...summary,
      rootMessage: {
        ...summary.rootMessage,
        lastReplyAt: message.createdAt,
        replyCount: summary.rootMessage.replyCount + 1,
      },
      unreadCount: !fromCurrentUser && !alreadyViewingThread ? summary.unreadCount + 1 : summary.unreadCount,
    };
  });
  return changed ? next : summaries;
}

export function mentionLabel(value: string) {
  return orfRichTextMentionLabel(value);
}

export function mentionToken(mention: Pick<DraftMention, "label" | "userId">) {
  return orfMentionMarkdown({ label: mention.label, userId: mention.userId });
}

export function serializeDraft(draft: ChatDraft) {
  const validMentions = draft.mentions
    .filter((mention) => draft.text.slice(mention.start, mention.end) === `@${mention.label}`)
    .sort((left, right) => left.start - right.start);
  let output = "";
  let index = 0;
  for (const mention of validMentions) {
    if (mention.start < index) continue;
    output += draft.text.slice(index, mention.start);
    output += mentionToken(mention);
    index = mention.end;
  }
  return output + draft.text.slice(index);
}

export function draftFromStoredBody(body: string, usersById: Map<string, ChatUser>): ChatDraft {
  const mentions: DraftMention[] = [];
  let text = "";
  let index = 0;
  for (const match of matchOrfMentionMarkdownTokens(body)) {
    text += body.slice(index, match.index);
    const userId = match.reference.userId;
    const label = orfRichTextMentionLabel(usersById.get(userId)?.name ?? match.reference.label);
    const start = text.length;
    text += `@${label}`;
    mentions.push({ start, end: text.length, label, userId });
    index = match.index + match.token.length;
  }
  text += body.slice(index);
  return { text, mentions };
}

export function mentionRangeFor(value: string, cursor: number, mentions: DraftMention[]) {
  if (mentions.some((mention) => cursor > mention.start && cursor <= mention.end)) return null;
  const prefix = value.slice(0, cursor);
  const match = /(^|\s)@([^\s@]{0,32})$/.exec(prefix);
  if (!match || match.index === undefined) return null;
  const atIndex = prefix.lastIndexOf("@");
  return { start: atIndex, end: cursor, query: match[2] ?? "" };
}

export function reconcileMentions(previousText: string, nextText: string, mentions: DraftMention[]) {
  if (mentions.length === 0) return mentions;
  let prefixLength = 0;
  while (prefixLength < previousText.length && prefixLength < nextText.length && previousText[prefixLength] === nextText[prefixLength]) {
    prefixLength += 1;
  }
  let previousSuffix = previousText.length;
  let nextSuffix = nextText.length;
  while (previousSuffix > prefixLength && nextSuffix > prefixLength && previousText[previousSuffix - 1] === nextText[nextSuffix - 1]) {
    previousSuffix -= 1;
    nextSuffix -= 1;
  }
  const delta = nextText.length - previousText.length;
  return mentions
    .flatMap((mention) => {
      if (mention.end <= prefixLength) return [mention];
      if (mention.start >= previousSuffix) return [{ ...mention, start: mention.start + delta, end: mention.end + delta }];
      return [];
    })
    .filter((mention) => nextText.slice(mention.start, mention.end) === `@${mention.label}`);
}
