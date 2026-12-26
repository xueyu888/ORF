import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  chatThreadReadThroughAt,
  resolveThreadMentionRecipientIds,
} from "../server/repositories/chatRepositoryModel";
import {
  acknowledgeConfirmedSessionMessages,
  beginChatFieldMutation,
  beginChatMessageSyncRequest,
  beginChatReactionMutation,
  collectChatMessageProtectedFields,
  collectProtectedThreadReplies,
  createChatMessageSyncScope,
  finishChatMessageSyncRequest,
  hasPendingChatFieldCollectionRetention,
  observeChatAuthoritativeMessages,
  recordChatMessageMutation,
  recordChatThreadFollow,
  recordConfirmedThreadReply,
  resetChatMessageSyncTracker,
  resolveChatReactionRevert,
  resolveChatReactionSettlement,
  resolveChatThreadFollowing,
} from "../src/features/chat/feed/chatMessageSyncTracker";
import {
  acknowledgeConfirmedMessagesInSnapshot,
  applyFeedMessage,
  applyMessageMutationField,
  applySearchResultsMessages,
  applyThreadSummariesSyncMessages,
  applyThreadSummaryMessage,
  buildUnreadAnchor,
  canLoadLatestFeedWindow,
  chatMessagePendingSend,
  chatUnreadControlKind,
  createPendingChatMessage,
  hasMainFeedUnread,
  hasUnverifiedConfirmedTail,
  mergeConfirmedChatMessage,
  prependOlderFeedMessages,
  promoteReconciledLatestWindow,
  reconcileChatSearchResults,
  reconcileChatThread,
  reconcileChatThreadSummaries,
  reconcileFeedLatestWindow,
  replaceFeedMessages,
  replacePendingMessage,
  resolveUnreadJumpTarget,
  selectChatFeedPrefetchChannelIds,
  selectFresherLatestMessages,
  updatePendingMessageDelivery,
  upsertChannel,
} from "../src/features/chat/chatModels";
import { buildChatSidebarNavigation } from "../src/features/chat/chatSidebarModel";
import { resolveChatFeedOpenIntent } from "../src/features/chat/chatFeedOpenIntent";
import {
  chatReadReceiptCoalesceMs,
  chatReadReceiptRetryMs,
  chatReadReceiptVisibleRatio,
  doesChatMessageMentionUser,
  isChatMessageVisibleForReadReceipt,
  isOptimisticReadSupersededByServer,
  isReadTargetNewer,
  projectChannelsWithOptimisticRead,
  projectChannelWithOptimisticRead,
  projectUnreadAnchorWithOptimisticRead,
  resolveComposerInteractionReadPlan,
  selectChatReadThroughCandidate,
  type OptimisticChannelReadEntry,
} from "../src/features/chat/feed/chatReadObserver";
import {
  ChatReadReceiptController,
  getSessionChatReadReceiptController,
  resetSessionChatReadReceiptController,
  type ReadReceiptClock,
} from "../src/features/chat/feed/chatReadReceiptController";
import { clearChatFeedSessionCache } from "../src/features/chat/feed/chatFeedSessionCache";
import {
  scrollChatFeedToMessage,
  scrollChatFeedToUnread,
} from "../src/features/chat/feed/chatFeedScroll";
import {
  getActiveAuthSessionSnapshot,
  isAuthSessionSnapshotCurrent,
  setActiveAuthSessionUser,
} from "../src/state/authSessionGuard";
import { ApiError, getChatUnreadTarget } from "../src/state/apiClient";
import { chatMessageTargetPath } from "../src/domain/chatNavigation";
import type { ChatChannel, ChatMessage, ChatUser } from "../src/types/orf";

const currentUserId = "00000000-0000-4000-8000-000000000001";
const authorUserId = "00000000-0000-4000-8000-000000000002";
const otherUserId = "00000000-0000-4000-8000-000000000003";

function channel(overrides: Partial<ChatChannel> = {}): ChatChannel {
  return {
    archivedAt: null,
    createdAt: "2026-07-11T00:00:00.000Z",
    createdBy: authorUserId,
    displayName: "回归验证频道",
    header: "",
    id: "channel-1",
    lastMessageAt: "2026-07-11T00:01:00.000Z",
    lastMessagePreview: "消息",
    mainMentionCount: 0,
    memberCount: 3,
    members: [currentUserId, authorUserId, otherUserId].map((userId) => ({
      favorite: false,
      joinedAt: "2026-07-11T00:00:00.000Z",
      lastReadAt: "2026-07-11T00:00:00.000Z",
      lastReadMessageId: "message-0",
      lastViewedAt: "2026-07-11T00:00:00.000Z",
      manuallyUnread: false,
      muted: false,
      role: "member",
      userId,
    })),
    mentionCount: 0,
    name: "regression",
    purpose: "",
    threadMentionCount: 0,
    threadReadAt: null,
    threadUnreadCount: 0,
    type: "private",
    unreadCount: 0,
    updatedAt: "2026-07-11T00:01:00.000Z",
    ...overrides,
  };
}

function message(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    attachments: [],
    authorName: "发送人",
    authorUserId,
    body: "消息",
    channelId: "channel-1",
    createdAt: "2026-07-11T00:01:00.000Z",
    deletedAt: null,
    deletedBy: null,
    editedAt: null,
    id: "message-1",
    lastReplyAt: null,
    parentMessageId: null,
    pinnedAt: null,
    pinnedBy: null,
    reactions: [],
    replyCount: 0,
    rootMessageId: null,
    savedByCurrentUser: false,
    source: "user",
    updatedAt: "2026-07-11T00:01:00.000Z",
    ...overrides,
  };
}

function user(overrides: Partial<ChatUser> = {}): ChatUser {
  return {
    avatarUrl: null,
    email: "member@example.com",
    id: authorUserId,
    lastOnlineAt: "2026-07-11T00:00:00.000Z",
    name: "成员",
    presence: {
      active: false,
      connected: false,
      lastActiveAt: "2026-07-11T00:00:00.000Z",
      online: false,
      state: "offline",
    },
    role: "member",
    status: "active",
    ...overrides,
  };
}

test("a send confirmation or live delta awaits page verification without advertising recovery", () => {
  const latest = replaceFeedMessages(undefined, [message()]);
  const pending = createPendingChatMessage({
    attachments: [],
    author: user({ id: currentUserId }),
    body: "1",
    channelId: "channel-1",
    pendingSend: { attachmentIds: [], body: "1", channelId: "channel-1", requireAcknowledgement: false },
  });
  const own = message({ id: pending.id, authorUserId: currentUserId, createdAt: "2026-07-11T00:02:00.000Z" });
  const live = message({ id: "live", createdAt: "2026-07-11T00:03:00.000Z" });
  const sending = { ...latest, messages: [...latest.messages, pending], pendingMessages: [pending] };
  assert.equal(sending.unverifiedTailNeedsRecovery, false);
  for (const snapshot of [applyFeedMessage(sending, own), applyFeedMessage(latest, live)]) {
    assert.ok(snapshot);
    assert.equal(snapshot.pendingMessages.length, 0);
    assert.equal(snapshot.visiblePageSyncedThroughAt, latest.visiblePageSyncedThroughAt);
    assert.equal(hasUnverifiedConfirmedTail(snapshot), true);
    assert.equal(canLoadLatestFeedWindow(snapshot), true);
    assert.equal(snapshot.hasNewerMessages, false);
    assert.equal(snapshot.unverifiedTailNeedsRecovery, false);
  }
});

test("an in-flight background page between two sends keeps the second confirmation without flashing recovery", () => {
  const m0 = message({ id: "m0" });
  const m1 = message({ id: "m1", authorUserId: currentUserId, createdAt: "2026-07-11T00:01:01.000Z" });
  const m2 = message({ id: "m2", authorUserId: currentUserId, createdAt: "2026-07-11T00:01:02.000Z" });
  const first = applyFeedMessage(replaceFeedMessages(undefined, [m0]), m1)!;
  const inFlightPage = [m0, m1];
  const second = applyFeedMessage(first, m2)!;
  const selection = selectFresherLatestMessages(second, inFlightPage);
  const flags = { latestPageSyncedMessageAt: selection.syncedPageThroughAt, versionIndex: selection.versionIndex };
  const background = replaceFeedMessages(second, selection.messages, 80, flags);
  assert.deepEqual(background.messages.map((item) => item.id), ["m0", "m1", "m2"]);
  assert.equal(background.visiblePageSyncedThroughAt, m1.createdAt);
  assert.equal(background.hasNewerMessages, false);
  assert.equal(background.unverifiedTailNeedsRecovery, false);
  assert.equal(hasUnverifiedConfirmedTail(background), true);
  assert.equal(canLoadLatestFeedWindow(background), true);
  assert.deepEqual(resolveComposerInteractionReadPlan({ ...background, interaction: "composer-focus" }), { kind: "flush-visible" });

  const browsing = reconcileFeedLatestWindow(second, selection.messages, 80, flags);
  assert.equal(browsing.mergedIntoVisibleWindow, true);
  assert.equal(hasUnverifiedConfirmedTail(browsing.snapshot), true);
  assert.equal(browsing.snapshot.unverifiedTailNeedsRecovery, false);

  const caughtUp = replaceFeedMessages(background, [m0, m1, m2]);
  assert.equal(caughtUp.unverifiedTailNeedsRecovery, false);
  assert.equal(canLoadLatestFeedWindow(caughtUp), false);
});

test("opening or explicitly reloading latest requires coverage even on an otherwise current window", () => {
  const initial = message();
  const delta = message({ id: "delta", createdAt: "2026-07-11T00:01:01.000Z" });
  const current = applyFeedMessage(replaceFeedMessages(undefined, [initial]), delta)!;
  const flags = { latestPageSyncedMessageAt: initial.createdAt };
  const requested = replaceFeedMessages(current, current.messages, 80, { ...flags, requireTailVerification: true });
  assert.equal(requested.unverifiedTailNeedsRecovery, true);
  const stale = replaceFeedMessages(requested, current.messages, 80, flags);
  assert.equal(stale.unverifiedTailNeedsRecovery, true);
  assert.equal(replaceFeedMessages(stale, current.messages).unverifiedTailNeedsRecovery, false);
  const empty = replaceFeedMessages(undefined, []);
  const firstDelta = applyFeedMessage(empty, delta)!;
  assert.equal(replaceFeedMessages(firstDelta, [delta], 80, { latestPageSyncedMessageAt: "" }).unverifiedTailNeedsRecovery, false);
});

test("named thread mentions auto-follow only active channel members other than the author", () => {
  assert.deepEqual(resolveThreadMentionRecipientIds({
    authorUserId,
    body: `请看 @[当前用户](orf-user:${currentUserId}) @[外部用户](orf-user:00000000-0000-4000-8000-999999999999)`,
    channelMemberUserIds: [currentUserId, authorUserId, otherUserId],
  }), [currentUserId]);
});

test("broadcast thread mentions auto-follow every other channel member", () => {
  assert.deepEqual(new Set(resolveThreadMentionRecipientIds({
    authorUserId,
    body: "@所有人 请处理这个话题",
    channelMemberUserIds: [currentUserId, authorUserId, otherUserId],
  })), new Set([currentUserId, otherUserId]));
});

test("all chat message entry points share one thread-aware target path", () => {
  assert.equal(chatMessageTargetPath({ channelId: "channel /一", messageId: "message ?1" }), "/chat/channel%20%2F%E4%B8%80?message=message%20%3F1");
  assert.equal(
    chatMessageTargetPath({ channelId: "channel-1", messageId: "reply-1", threadRootMessageId: "root-1" }),
    "/chat/channel-1?thread=root-1&message=reply-1",
  );
});

test("opening a thread advances only through messages returned to the reader", () => {
  const returnedMessages = [
    { createdAt: "2026-07-11T00:01:00.000Z" },
    { createdAt: "2026-07-11T00:03:00.000Z" },
    { createdAt: "2026-07-11T00:02:00.000Z" },
  ];

  const readThroughAt = chatThreadReadThroughAt(returnedMessages);
  assert.equal(readThroughAt, "2026-07-11T00:03:00.000Z");
  assert.ok("2026-07-11T00:04:00.000Z" > (readThroughAt ?? ""));
});

test("thread mentions remain outside the main feed unread contract", () => {
  const anchor = buildUnreadAnchor(channel({
    mentionCount: 2,
    threadMentionCount: 2,
    threadUnreadCount: 1,
  }), currentUserId);

  assert.ok(anchor);
  assert.equal(hasMainFeedUnread(anchor), false);
  assert.equal(resolveUnreadJumpTarget({
    currentUserId,
    hasOlderMessages: false,
    messages: [message()],
    unreadAnchor: anchor,
  }), null);
});

test("unread controls keep main, thread mention and ordinary thread entry points mutually exclusive", () => {
  assert.equal(chatUnreadControlKind({ hasMainTarget: true, threadMentionCount: 3, threadUnreadCount: 4 }), "main");
  assert.equal(chatUnreadControlKind({ hasMainTarget: false, threadMentionCount: 3, threadUnreadCount: 4 }), "threadMention");
  assert.equal(chatUnreadControlKind({ hasMainTarget: false, threadMentionCount: 0, threadUnreadCount: 4 }), "threadInbox");
  assert.equal(chatUnreadControlKind({ hasMainTarget: false, threadMentionCount: 0, threadUnreadCount: 0 }), null);
});

test("main feed unread resolves only to a named main-surface jump target", () => {
  const anchor = buildUnreadAnchor(channel({ mainMentionCount: 1, mentionCount: 1, unreadCount: 1 }), currentUserId);
  const target = resolveUnreadJumpTarget({
    currentUserId,
    hasOlderMessages: false,
    messages: [message()],
    unreadAnchor: anchor,
  });

  assert.equal(target?.messageId, "message-1");
  assert.deepEqual(target?.jumpTarget, {
    contextRequired: false,
    messageId: "message-1",
    surface: "main",
  });
});

test("chat feed open intent prioritizes message links, main unread, local restore and latest", () => {
  const readingPosition = {
    capturedAt: "2026-07-11T00:02:00.000Z",
    channelId: "channel-1",
    messageId: "message-restore",
    offsetTop: 24,
    scrollTop: 480,
  };
  const anchor = buildUnreadAnchor(channel({ unreadCount: 2 }), currentUserId);

  assert.deepEqual(resolveChatFeedOpenIntent({
    readingPosition,
    requestedMessageId: "message-linked",
    unreadAnchor: anchor,
  }), { kind: "message", messageId: "message-linked" });
  assert.equal(resolveChatFeedOpenIntent({
    readingPosition,
    requestedMessageId: null,
    unreadAnchor: anchor,
  }).kind, "unread");
  assert.deepEqual(resolveChatFeedOpenIntent({
    readingPosition,
    requestedMessageId: null,
    unreadAnchor: null,
  }), { kind: "restore", position: readingPosition });
  assert.deepEqual(resolveChatFeedOpenIntent({
    readingPosition: null,
    requestedMessageId: null,
    unreadAnchor: null,
  }), { kind: "latest" });
});

test("chat feed latest prefetch skips channels whose opening target is first main unread", () => {
  const channelRead = channel({ id: "channel-read", unreadCount: 0 });
  const channelMainUnread = channel({ id: "channel-main-unread", unreadCount: 3 });
  const channelThreadUnread = channel({ id: "channel-thread-unread", threadUnreadCount: 2 });

  assert.deepEqual(selectChatFeedPrefetchChannelIds({
    activeChannelId: null,
    channels: [channelMainUnread, channelThreadUnread, channelRead],
    currentUserId,
    limit: 4,
  }), ["channel-thread-unread", "channel-read"]);
});

test("chat latest catch-up keeps unread numbers owned by server read state", () => {
  const feedStateSource = [
    readFileSync(new URL("../src/features/chat/feed/useChatFeedState.ts", import.meta.url), "utf8"),
    readFileSync(new URL("../src/features/chat/feed/useChatFeedMessageMutations.ts", import.meta.url), "utf8"),
    readFileSync(new URL("../src/features/chat/feed/useChatFeedAnchorController.ts", import.meta.url), "utf8"),
    readFileSync(new URL("../src/features/chat/feed/useChatFeedReadObserver.ts", import.meta.url), "utf8"),
  ].join("\n");
  const feedSource = readFileSync(new URL("../src/features/chat/feed/ChatMessageFeed.tsx", import.meta.url), "utf8");
  const modelSource = readFileSync(new URL("../src/features/chat/feed/chatModels.ts", import.meta.url), "utf8");

  assert.doesNotMatch(modelSource, /newMessageCount|knownLatestRootMessageIdsForReconciliation|rootMessageIdSet/);
  assert.doesNotMatch(feedStateSource, /pendingNewMessageCount|setPendingNewMessageCount|newMessageCount/);
  assert.doesNotMatch(feedSource, /pendingNewMessageCount|条新消息/);
  assert.match(feedSource, /回到最新/);
});

test("message deep links revalidate cached feed and consume thread route intents once", () => {
  const pageSource = readFileSync(new URL("../src/pages/ChatPage.tsx", import.meta.url), "utf8");
  const feedStateSource = [
    readFileSync(new URL("../src/features/chat/feed/useChatFeedState.ts", import.meta.url), "utf8"),
    readFileSync(new URL("../src/features/chat/feed/useChatFeedAnchorController.ts", import.meta.url), "utf8"),
  ].join("\n");
  const threadStateSource = readFileSync(new URL("../src/features/chat/feed/useChatThreadState.ts", import.meta.url), "utf8");

  assert.match(feedStateSource, /validatedRequestedMessageKeyRef/);
  assert.match(feedStateSource, /openIntent\.kind === "message"/);
  assert.doesNotMatch(feedStateSource, /cachedHasRequestedMessage/);
  assert.match(feedStateSource, /getChatMessageContext\(\{ channelId: activeChannelId, messageId: requestedMessageId, limit: chatMessagePageSize \}\)/);
  assert.match(feedStateSource, /messagesLoading\s+\|\|\s+!messages\.some/);
  assert.match(threadStateSource, /revalidate\?: boolean/);
  assert.match(threadStateSource, /!options\.revalidate &&\s+isThreadPanelActiveRef\.current &&\s+currentThread\?\.rootMessage\.id === rootMessageId/);
  assert.match(pageSource, /openThread\(requestedThreadRootMessageId, \{ focusMessageId, revalidate: Boolean\(focusMessageId\) \}\)/);
  assert.match(pageSource, /consumeRequestedMessage\(\)/);
  assert.match(pageSource, /\[activeChannel\?\.id, consumeRequestedMessage, focusMessageId, openThread, requestedThreadRootMessageId\]/);
  assert.doesNotMatch(pageSource, /\[activeChannel, focusMessageId, openThread, requestedThreadRootMessageId\]/);
});

test("late realtime snapshots cannot resurrect unread counts behind newer read-state versions", () => {
  const read = channel({
    mainMentionCount: 0,
    mentionCount: 0,
    threadMentionCount: 0,
    threadReadAt: "2026-07-11T00:03:00.000Z",
    threadUnreadCount: 0,
    unreadCount: 0,
    members: channel().members.map((member) => member.userId === currentUserId ? {
      ...member,
      lastReadAt: "2026-07-11T00:03:00.000Z",
      lastReadMessageId: "message-3",
      lastViewedAt: "2026-07-11T00:03:00.000Z",
    } : member),
  });
  const stale = channel({
    mainMentionCount: 1,
    mentionCount: 2,
    threadMentionCount: 1,
    threadReadAt: "2026-07-11T00:01:00.000Z",
    threadUnreadCount: 1,
    unreadCount: 1,
  });

  const [merged] = upsertChannel([read], stale, currentUserId);
  assert.equal(merged?.unreadCount, 0);
  assert.equal(merged?.mentionCount, 0);
  assert.equal(merged?.threadUnreadCount, 0);
  assert.equal(merged?.members.find((member) => member.userId === currentUserId)?.lastReadMessageId, "message-3");
});

test("new unread counts with the current cursor are still accepted", () => {
  const current = channel({
    threadReadAt: "2026-07-11T00:03:00.000Z",
    threadUnreadCount: 0,
  });
  const incoming = channel({
    threadReadAt: "2026-07-11T00:03:00.000Z",
    threadUnreadCount: 1,
  });

  const [merged] = upsertChannel([current], incoming, currentUserId);
  assert.equal(merged?.threadUnreadCount, 1);
});

test("chat sidebar recent sessions are ordered by latest message instead of unread or favorite state", () => {
  const olderFavoriteUnread = channel({
    id: "channel-older-favorite-unread",
    lastMessageAt: "2026-07-11T00:02:00.000Z",
    members: channel().members.map((member) => member.userId === currentUserId ? {
      ...member,
      favorite: true,
    } : member),
    unreadCount: 4,
  });
  const newerRead = channel({
    id: "channel-newer-read",
    lastMessageAt: "2026-07-11T00:03:00.000Z",
    unreadCount: 0,
  });
  const newestMention = channel({
    id: "channel-newest-mention",
    lastMessageAt: "2026-07-11T00:04:00.000Z",
    mainMentionCount: 1,
    mentionCount: 1,
    unreadCount: 1,
  });

  const navigation = buildChatSidebarNavigation({
    channels: [olderFavoriteUnread, newestMention, newerRead],
    currentUserId,
    users: [],
  });

  assert.deepEqual(navigation.recent.channels.map((item) => item.id), [
    "channel-newest-mention",
    "channel-newer-read",
    "channel-older-favorite-unread",
  ]);
});

test("chat sidebar read changes only clear badges and do not move sessions out of recent conversations", () => {
  const unreadSession = channel({
    id: "channel-stable-session",
    lastMessageAt: "2026-07-11T00:03:00.000Z",
    type: "public",
    unreadCount: 3,
  });
  const unreadNavigation = buildChatSidebarNavigation({
    channels: [unreadSession],
    currentUserId,
    users: [],
  });
  const readNavigation = buildChatSidebarNavigation({
    channels: [{
      ...unreadSession,
      mainMentionCount: 0,
      mentionCount: 0,
      threadMentionCount: 0,
      threadUnreadCount: 0,
      unreadCount: 0,
    }],
    currentUserId,
    users: [],
  });

  assert.deepEqual(unreadNavigation.recent.channels.map((item) => item.id), ["channel-stable-session"]);
  assert.deepEqual(readNavigation.recent.channels.map((item) => item.id), ["channel-stable-session"]);
  assert.deepEqual(readNavigation.addressBook.channelSections.find((section) => section.id === "public")?.channels.map((item) => item.id), ["channel-stable-session"]);
});

test("chat sidebar address book keeps the complete channel directory independent from recent activity", () => {
  const recentPublicChannel = channel({
    id: "channel-recent-public",
    lastMessageAt: "2026-07-11T00:03:00.000Z",
    type: "public",
  });
  const discoverablePublicChannel = channel({
    id: "channel-discoverable-public",
    lastMessageAt: null,
    lastMessagePreview: null,
    type: "public",
  });
  const discoverableFavoriteChannel = channel({
    id: "channel-discoverable-favorite",
    lastMessageAt: null,
    lastMessagePreview: null,
    members: channel().members.map((member) => member.userId === currentUserId ? {
      ...member,
      favorite: true,
    } : member),
    type: "private",
  });

  const navigation = buildChatSidebarNavigation({
    channels: [
      recentPublicChannel,
      discoverableFavoriteChannel,
      discoverablePublicChannel,
    ],
    currentUserId,
    users: [],
  });

  assert.deepEqual(navigation.recent.channels.map((item) => item.id), ["channel-recent-public"]);
  assert.deepEqual(navigation.addressBook.channelSections.find((section) => section.id === "favorites")?.channels.map((item) => item.id), ["channel-discoverable-favorite"]);
  assert.deepEqual(navigation.addressBook.channelSections.find((section) => section.id === "public")?.channels.map((item) => item.id), ["channel-recent-public", "channel-discoverable-public"]);
  assert.deepEqual(navigation.addressBook.channelSections.find((section) => section.id === "private")?.channels.map((item) => item.id), []);
});

test("chat sidebar address book exposes visible members without requiring a search query", () => {
  const navigation = buildChatSidebarNavigation({
    channels: [],
    currentUserId,
    users: [
      user({ id: currentUserId, email: "self@example.com", name: "当前用户" }),
      user({ id: otherUserId, email: "z@example.com", name: "赵成员" }),
      user({ id: authorUserId, email: "a@example.com", name: "阿成员" }),
    ],
  });

  assert.deepEqual(navigation.addressBook.users.map((item) => item.id), [authorUserId, otherUserId]);
  assert.equal(navigation.hasResults, true);
});

test("chat sidebar search filters system, recent, address book channels and members from one projection", () => {
  const navigation = buildChatSidebarNavigation({
    channels: [
      channel({ displayName: "系统公告", id: "system", lastMessageAt: null, systemKind: "teamAnnouncement", type: "public" }),
      channel({ displayName: "发布讨论", id: "recent-release", lastMessageAt: "2026-07-11T00:04:00.000Z", type: "public" }),
      channel({ displayName: "归档资料", id: "directory-docs", lastMessageAt: null, type: "private" }),
    ],
    currentUserId,
    query: "发布",
    users: [
      user({ id: currentUserId, email: "self@example.com", name: "当前用户" }),
      user({ id: authorUserId, email: "release@example.com", name: "发布负责人" }),
      user({ id: otherUserId, email: "other@example.com", name: "旁观者" }),
    ],
  });

  assert.deepEqual(navigation.systemChannels.map((item) => item.id), []);
  assert.deepEqual(navigation.recent.channels.map((item) => item.id), ["recent-release"]);
  assert.deepEqual(navigation.addressBook.channelSections.flatMap((section) => section.channels.map((item) => item.id)), ["recent-release"]);
  assert.deepEqual(navigation.addressBook.users.map((item) => item.id), [authorUserId]);
});

test("an explicit mark-unread action may move the read cursor backwards under a newer read-state version", () => {
  const current = channel({
    members: channel().members.map((member) => member.userId === currentUserId ? {
      ...member,
      lastReadAt: "2026-07-11T00:03:00.000Z",
      lastReadMessageId: "message-3",
      lastViewedAt: "2026-07-11T00:03:00.000Z",
    } : member),
  });
  const markedUnread = channel({
    members: channel().members.map((member) => member.userId === currentUserId ? {
      ...member,
      lastReadAt: "2026-07-11T00:01:00.000Z",
      lastReadMessageId: "message-1",
      lastViewedAt: "2026-07-11T00:04:00.000Z",
      manuallyUnread: true,
    } : member),
    unreadCount: 2,
  });

  const [merged] = upsertChannel([current], markedUnread, currentUserId);
  const membership = merged?.members.find((member) => member.userId === currentUserId);
  assert.equal(membership?.lastReadMessageId, "message-1");
  assert.equal(membership?.manuallyUnread, true);
  assert.equal(merged?.unreadCount, 2);
});

test("thread mention target request uses the explicit surface contract", async (t) => {
  const originalFetch = globalThis.fetch;
  let requestedUrl = "";
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    requestedUrl = String(input);
    return new Response(JSON.stringify({
      target: {
        kind: "threadMention",
        rootMessageId: "root-1",
        targetMessageId: "reply-1",
      },
    }), { headers: { "content-type": "application/json" }, status: 200 });
  }) as typeof fetch;

  const response = await getChatUnreadTarget({
    channelId: "channel-1",
    surface: "threadMention",
  });

  assert.equal(requestedUrl, "/api/chat/channels/channel-1/unread-target?surface=threadMention");
  assert.deepEqual(response.target, {
    kind: "threadMention",
    rootMessageId: "root-1",
    targetMessageId: "reply-1",
  });
});

test("repository guard keeps thread read, delivery and named unread target contracts", () => {
  const repositorySource = [
    readFileSync(new URL("../server/modules/chat/shared.ts", import.meta.url), "utf8"),
    readFileSync(new URL("../server/modules/chat/messages.ts", import.meta.url), "utf8"),
    readFileSync(new URL("../server/modules/chat/readState.ts", import.meta.url), "utf8"),
  ].join("\n");
  const realtimeSource = readFileSync(new URL("../server/chat/chatMessageRealtime.ts", import.meta.url), "utf8");
  assert.match(repositorySource, /SELECT DISTINCT m\.root_message_id, \$2::uuid, true, \$3::timestamptz, \$3::timestamptz/);
  assert.match(repositorySource, /FROM unnest\(\$2::uuid\[\]\) AS mentioned\(mentioned_user_id\)/);
  assert.match(repositorySource, /SELECT \$1, mentioned\.mentioned_user_id, true, null, \$3::timestamptz/);
  assert.match(repositorySource, /current_membership\.channel_id = \$4 AND current_membership\.user_id = mentioned\.mentioned_user_id/);
  assert.match(repositorySource, /const readThroughAt = chatThreadReadThroughAt\(messages\)/);
  assert.doesNotMatch(repositorySource, /VALUES \(\$1, \$2, true, \$3, \$3\)\s+ON CONFLICT \(root_message_id, user_id\)\s+DO UPDATE SET last_viewed_at/);
  assert.match(repositorySource, /WHERE chat_thread_follows\.last_viewed_at IS NULL\s+OR chat_thread_follows\.last_viewed_at < EXCLUDED\.last_viewed_at/);
  assert.match(repositorySource, /RETURNING following, true AS read_state_changed/);
  assert.match(repositorySource, /if \(followRows\[0\]\?\.read_state_changed\) \{\s+publishChatChannelRealtime/);
  assert.match(repositorySource, /if \(input\.surface === "main"\)/);
  assert.match(repositorySource, /const target = await findFirstUnreadThreadMention\(input\.channelId, actor\)/);
  assert.match(repositorySource, /const isSystemNotificationProjection = source === "system" && Boolean\(systemMetadata\.notificationEventId\)/);
  assert.match(repositorySource, /if \(!isSystemNotificationProjection\) \{\s+await enqueueChatPushDeliveries/);
  assert.match(realtimeSource, /const isSystemNotificationProjection = Boolean\(input\.message\.system\?\.notificationEventId\)/);
  assert.match(realtimeSource, /const mayNotify = !input\.channel\.systemKind\s+&& !isSystemNotificationProjection/);
  assert.match(realtimeSource, /const attentionReason = input\.channel\.systemKind \|\| isSystemNotificationProjection/);

  const sendStart = repositorySource.indexOf("export async function sendChatMessage(");
  const followWrite = repositorySource.indexOf("await followMentionedThreadRecipients(client", sendStart);
  const deliveryEnqueue = repositorySource.indexOf("await enqueueChatPushDeliveries(client", sendStart);
  assert.ok(sendStart >= 0 && followWrite > sendStart && deliveryEnqueue > followWrite);
});

test("global unread target uses the shared read cursor, visibility and fixed priority contract", () => {
  const repositorySource = readFileSync(new URL("../server/modules/chat/readState.ts", import.meta.url), "utf8");
  const unreadSqlSource = readFileSync(new URL("../server/chat/chatUnreadSql.ts", import.meta.url), "utf8");
  assert.match(repositorySource, /unread_message_facts AS/);
  assert.match(repositorySource, /unread_by_channel AS/);
  assert.match(repositorySource, /FROM unread_message_facts/);
  assert.doesNotMatch(repositorySource, /message_unread AS|mention_unread AS|direct_message_unread AS|thread_unread AS/);
  assert.match(repositorySource, /chatUnreadMessageFactsSql/);
  assert.match(unreadSqlSource, /WHEN dc\.type = 'direct' AND dc\.system_kind IS NULL THEN 1/);
  assert.match(unreadSqlSource, /WHEN m\.body LIKE \$\{input\.currentUserMentionParam\} THEN 2/);
  assert.match(unreadSqlSource, /WHEN m\.body ~\* \$\{input\.broadcastMentionParam\} THEN 3/);
  assert.match(unreadSqlSource, /WHEN dc\.system_kind IS NOT NULL OR m\.source = 'system' THEN 4/);
  assert.match(unreadSqlSource, /FROM notification_receipts projection_receipt/);
  assert.match(unreadSqlSource, /projection_receipt\.read_at IS NULL/);
  assert.match(repositorySource, /unreadSystemNotificationProjectionSql\("m", \{ userIdParam: "\$5" \}\)/);
  assert.match(repositorySource, /ORDER BY priority ASC, created_at ASC, message_id ASC/);
  assert.match(repositorySource, /surface: row\.target_root_message_id \? "threadMention" as const : "main" as const/);
  assert.match(repositorySource, /targetPath: chatMessageTargetPath\(\{/);

  const pageSource = readFileSync(new URL("../src/pages/ChatPage.tsx", import.meta.url), "utf8");
  assert.match(pageSource, /const requestedThreadRootMessageId = searchParams\.get\("thread"\)/);
  assert.match(pageSource, /requestedMessageId: requestedThreadRootMessageId \? null : focusMessageId/);
  assert.match(pageSource, /openThread\(requestedThreadRootMessageId, \{ focusMessageId, revalidate: Boolean\(focusMessageId\) \}\)/);
  assert.match(pageSource, /consumeRequestedMessage\(\)/);
  assert.doesNotMatch(pageSource, /\[activeChannel, focusMessageId, openThread, requestedThreadRootMessageId\]/);
  assert.match(pageSource, /readChatLastChannelId/);

  const apiClientSource = readFileSync(new URL("../src/state/apiClient.ts", import.meta.url), "utf8");
  const feedStateSource = [
    readFileSync(new URL("../src/features/chat/feed/useChatFeedState.ts", import.meta.url), "utf8"),
    readFileSync(new URL("../src/features/chat/feed/useChatFeedAnchorController.ts", import.meta.url), "utf8"),
  ].join("\n");
  const routeSource = readFileSync(new URL("../server/routes/chatRoutes.ts", import.meta.url), "utf8");
  const repositorySourceForLegacy = [
    readFileSync(new URL("../server/repositories/chatRepository.ts", import.meta.url), "utf8"),
    readFileSync(new URL("../server/modules/chat/index.ts", import.meta.url), "utf8"),
    readFileSync(new URL("../server/modules/chat/readState.ts", import.meta.url), "utf8"),
  ].join("\n");
  const sidebarSource = readFileSync(new URL("../src/components/Sidebar.tsx", import.meta.url), "utf8");
  const mobileSource = readFileSync(new URL("../src/components/MobileBottomNav.tsx", import.meta.url), "utf8");
  assert.match(feedStateSource, /resolveChatFeedOpenIntent/);
  assert.match(feedStateSource, /readChatFeedReadingPosition/);
  assert.match(feedStateSource, /pendingReadingPositionScrollRef/);
  assert.doesNotMatch(feedStateSource, /getChatUnreadContext/);
  assert.doesNotMatch(apiClientSource, /getChatUnreadContext/);
  assert.doesNotMatch(routeSource, /unread-context/);
  assert.doesNotMatch(repositorySourceForLegacy, /export async function getChatUnreadContext/);
  assert.doesNotMatch(sidebarSource, /useChatUnreadNavigation/);
  assert.doesNotMatch(mobileSource, /useChatUnreadNavigation/);
});

test("system notification projection keeps repository fact owners separated", () => {
  const notificationRepositorySource = [
    readFileSync(new URL("../server/modules/notifications/eventsRepository.ts", import.meta.url), "utf8"),
    readFileSync(new URL("../server/modules/notifications/receiptsRepository.ts", import.meta.url), "utf8"),
    readFileSync(new URL("../server/modules/notifications/deliveryOutbox.ts", import.meta.url), "utf8"),
  ].join("\n");
  const chatRepositorySource = [
    readFileSync(new URL("../server/modules/chat/shared.ts", import.meta.url), "utf8"),
    readFileSync(new URL("../server/modules/chat/channels.ts", import.meta.url), "utf8"),
    readFileSync(new URL("../server/modules/chat/members.ts", import.meta.url), "utf8"),
    readFileSync(new URL("../server/modules/chat/messages.ts", import.meta.url), "utf8"),
    readFileSync(new URL("../server/modules/chat/readState.ts", import.meta.url), "utf8"),
    readFileSync(new URL("../server/modules/chat/pollsAndReactions.ts", import.meta.url), "utf8"),
    readFileSync(new URL("../server/modules/chat/searchAndBookmarks.ts", import.meta.url), "utf8"),
    readFileSync(new URL("../server/modules/chat/attachments.ts", import.meta.url), "utf8"),
  ].join("\n");
  const projectionRepositorySource = readFileSync(new URL("../server/chat/notificationChatProjectionRepository.ts", import.meta.url), "utf8");
  const projectionSource = readFileSync(new URL("../server/modules/notifications/deliveryOutbox.ts", import.meta.url), "utf8");
  const publisherSource = readFileSync(new URL("../server/modules/notifications/publisher.ts", import.meta.url), "utf8");
  const readCoordinatorSource = readFileSync(new URL("../server/modules/notifications/chatReadCoordinator.ts", import.meta.url), "utf8");
  const serverSources = [
    readFileSync(new URL("../server/app.ts", import.meta.url), "utf8"),
    readFileSync(new URL("../server/chat/chatReactionNotification.ts", import.meta.url), "utf8"),
    readFileSync(new URL("../server/feedback/feedbackNotificationPort.ts", import.meta.url), "utf8"),
    readFileSync(new URL("../server/modules/comments/repository.ts", import.meta.url), "utf8"),
    readFileSync(new URL("../server/workLogs/workLogReminderState.ts", import.meta.url), "utf8"),
    readFileSync(new URL("../server/workLogs/workLogSubmissionNotification.ts", import.meta.url), "utf8"),
  ].join("\n");

  assert.doesNotMatch(notificationRepositorySource, /sendChatMessage|ensureOrfChatBotActor|INSERT INTO chat_|UPDATE chat_|FROM chat_messages/);
  assert.doesNotMatch(chatRepositorySource, /UPDATE notification_receipts|markNotificationReceipts/);
  assert.doesNotMatch(serverSources, /\.\.\/notifications\/publisher|\.\/notifications\/notificationDeliveryScheduler/);
  assert.match(projectionRepositorySource, /sendNotificationChatProjectionMessage/);
  assert.match(projectionRepositorySource, /visibleSystemNotificationMessageSql/);
  assert.match(projectionRepositorySource, /recipientUserIdParam: "\$5"/);
  assert.match(projectionSource, /markNotificationChatDeliveryDelivered/);
  assert.match(publisherSource, /flushNotificationChatDeliveriesForEvent/);
  assert.match(readCoordinatorSource, /advanceChatChannelReadState/);
  assert.match(readCoordinatorSource, /actor,/);
  assert.match(readCoordinatorSource, /markNotificationReceiptsReadByEventIds/);
  assert.match(readCoordinatorSource, /markNotificationReceiptsUnreadByEventIds/);
});

test("required acknowledgement is derived only from explicit reaction or thread reply facts", () => {
  const repositorySource = [
    readFileSync(new URL("../server/modules/chat/shared.ts", import.meta.url), "utf8"),
    readFileSync(new URL("../server/modules/chat/pollsAndReactions.ts", import.meta.url), "utf8"),
  ].join("\n");
  const migrationSource = readFileSync(new URL("../drizzle/0094_chat_message_acknowledgements.sql", import.meta.url), "utf8");

  assert.match(repositorySource, /chat_message_ack_requests/);
  assert.match(repositorySource, /chat_message_ack_recipients/);
  assert.doesNotMatch(migrationSource, /acknowledged_at/);
  assert.match(repositorySource, /FROM chat_message_reactions reaction[\s\S]+reaction\.message_id = request\.message_id[\s\S]+reaction\.user_id = recipient\.user_id/);
  assert.match(repositorySource, /FROM chat_messages reply[\s\S]+reply\.root_message_id = request\.message_id[\s\S]+reply\.author_user_id = recipient\.user_id/);
  assert.match(repositorySource, /if \(message\.source === "system" \|\| message\.root_message_id !== null\) return \{ status: "invalid" \}/);
});

test("main feed read receipts reschedule after message layout changes", () => {
  const feedStateSource = [
    readFileSync(new URL("../src/features/chat/feed/useChatFeedState.ts", import.meta.url), "utf8"),
    readFileSync(new URL("../src/features/chat/feed/useChatFeedAnchorController.ts", import.meta.url), "utf8"),
    readFileSync(new URL("../src/features/chat/feed/useChatFeedReadObserver.ts", import.meta.url), "utf8"),
  ].join("\n");
  const layoutSource = readFileSync(new URL("../src/features/chat/feed/chatViewportLayout.ts", import.meta.url), "utf8");
  const stickinessSource = readFileSync(new URL("../src/features/chat/feed/useChatLatestScrollStickiness.ts", import.meta.url), "utf8");
  assert.match(layoutSource, /ResizeObserver/);
  assert.match(layoutSource, /MutationObserver/);
  assert.match(stickinessSource, /subscribeLayoutChanges/);
  assert.match(feedStateSource, /subscribeLayoutChanges\(scheduleAfterLayout\)/);
  assert.doesNotMatch(feedStateSource, /new ResizeObserver|new MutationObserver/);
  assert.match(feedStateSource, /scheduleVisibleReadReceipt/);
});

test("loading older chat messages restores the reading anchor through the shared layout intent", () => {
  const feedStateSource = readFileSync(new URL("../src/features/chat/feed/useChatFeedState.ts", import.meta.url), "utf8");
  const loadOlderSource = feedStateSource.slice(
    feedStateSource.indexOf("const loadOlderMessages = useCallback"),
    feedStateSource.indexOf("const handleMessageScroll = useCallback"),
  );
  assert.match(loadOlderSource, /restoreActiveFeedAnchorUntilStable/);
  assert.match(loadOlderSource, /restoreChatFeedPrependedWindowPosition/);
  assert.doesNotMatch(loadOlderSource, /window\.requestAnimationFrame/);
});

function mockScrollContainer(input: {
  clientHeight: number;
  elements: Array<{ bottom: number; messageId: string; top: number }>;
  scrollHeight: number;
  scrollTop: number;
  top?: number;
}) {
  const containerTop = input.top ?? 0;
  const containerBottom = containerTop + input.clientHeight;
  const domElements = input.elements.map((item) => ({
    dataset: { chatMessageId: item.messageId },
    getBoundingClientRect: () => ({
      bottom: item.bottom,
      height: Math.max(0, item.bottom - item.top),
      left: 0,
      right: 400,
      top: item.top,
      width: 400,
    }),
  }));
  return {
    clientHeight: input.clientHeight,
    getBoundingClientRect: () => ({
      bottom: containerBottom,
      height: input.clientHeight,
      left: 0,
      right: 400,
      top: containerTop,
      width: 400,
    }),
    querySelectorAll: () => domElements,
    scrollHeight: input.scrollHeight,
    scrollTop: input.scrollTop,
  } as unknown as HTMLElement;
}

test("read observer marks messages visible at 25% threshold or when at latest bottom edge", () => {
  assert.equal(chatReadReceiptCoalesceMs, 200);
  assert.equal(chatReadReceiptRetryMs, 3000);
  assert.equal(chatReadReceiptVisibleRatio, 0.25);

  const container = mockScrollContainer({
    clientHeight: 400,
    elements: [
      { bottom: 380, messageId: "m-25", top: 350 },
      { bottom: 480, messageId: "m-10", top: 390 },
    ],
    scrollHeight: 800,
    scrollTop: 0,
  });
  const [el25, el10] = Array.from(container.querySelectorAll<HTMLElement>("[data-chat-message-id]"));
  assert.equal(isChatMessageVisibleForReadReceipt(container, el25, { atLatest: false }), true);
  assert.equal(isChatMessageVisibleForReadReceipt(container, el10, { atLatest: false }), false);
  assert.equal(isChatMessageVisibleForReadReceipt(container, el10, { atLatest: true }), true);
});

test("selectChatReadThroughCandidate distinguishes single-screen clear from multi-screen progress and decrements covered mentions", () => {
  const anchor = buildUnreadAnchor(channel({ mainMentionCount: 2, mentionCount: 2, unreadCount: 3 }), currentUserId);
  const messages = [
    message({ body: `请看 @[当前用户](orf-user:${currentUserId})`, createdAt: "2026-07-11T00:01:00.000Z", id: "m-1" }),
    message({ body: "@所有人 同步进度", createdAt: "2026-07-11T00:02:00.000Z", id: "m-2" }),
    message({ body: "普通消息", createdAt: "2026-07-11T00:03:00.000Z", id: "m-3" }),
  ];

  assert.equal(doesChatMessageMentionUser(messages[0], currentUserId), true);
  assert.equal(doesChatMessageMentionUser(messages[1], currentUserId), true);
  assert.equal(doesChatMessageMentionUser(messages[2], currentUserId), false);
  assert.equal(doesChatMessageMentionUser(message({ authorUserId: currentUserId, body: "@所有人" }), currentUserId), false);

  const allVisibleContainer = mockScrollContainer({
    clientHeight: 500,
    elements: [
      { bottom: 100, messageId: "m-1", top: 20 },
      { bottom: 200, messageId: "m-2", top: 120 },
      { bottom: 300, messageId: "m-3", top: 220 },
    ],
    scrollHeight: 500,
    scrollTop: 0,
  });
  const singleScreen = selectChatReadThroughCandidate({
    container: allVisibleContainer,
    currentUserId,
    hasNewerMessages: false,
    messages,
    unreadAnchor: anchor,
  });
  assert.equal(singleScreen?.candidate.id, "m-3");
  assert.equal(singleScreen?.coversAllMainUnread, true);
  assert.equal(singleScreen?.remainingMainUnreadCount, 0);
  assert.equal(singleScreen?.remainingMainMentionCount, 0);

  const partialContainer = mockScrollContainer({
    clientHeight: 240,
    elements: [
      { bottom: 100, messageId: "m-1", top: 20 },
      { bottom: 200, messageId: "m-2", top: 120 },
      { bottom: 360, messageId: "m-3", top: 260 },
    ],
    scrollHeight: 600,
    scrollTop: 0,
  });
  const partial = selectChatReadThroughCandidate({
    container: partialContainer,
    currentUserId,
    hasNewerMessages: false,
    messages,
    unreadAnchor: anchor,
  });
  assert.equal(partial?.candidate.id, "m-2");
  assert.equal(partial?.coversAllMainUnread, false);
  assert.equal(partial?.remainingMainUnreadCount, 1);
  assert.equal(partial?.remainingMainMentionCount, 0);

  const withUnloadedNewer = selectChatReadThroughCandidate({
    container: allVisibleContainer,
    currentUserId,
    hasNewerMessages: true,
    messages,
    unreadAnchor: buildUnreadAnchor(channel({ mainMentionCount: 3, mentionCount: 3, unreadCount: 10 }), currentUserId),
  });
  assert.equal(withUnloadedNewer?.coversAllMainUnread, false);
  assert.equal(withUnloadedNewer?.remainingMainUnreadCount, 7);
  assert.equal(withUnloadedNewer?.remainingMainMentionCount, 1);
});

test("read target watermark comparison is strictly monotonic and treats channel-wide clear as highest", () => {
  assert.equal(isReadTargetNewer(null, { targetCreatedAt: "2026-07-11T00:01:00.000Z", targetMessageId: "m-1" }), true);
  assert.equal(
    isReadTargetNewer(
      { targetCreatedAt: "2026-07-11T00:01:00.000Z", targetMessageId: "m-1" },
      { targetCreatedAt: "2026-07-11T00:02:00.000Z", targetMessageId: "m-2" },
    ),
    true,
  );
  assert.equal(
    isReadTargetNewer(
      { targetCreatedAt: "2026-07-11T00:02:00.000Z", targetMessageId: "m-2" },
      { targetCreatedAt: "2026-07-11T00:02:00.000Z", targetMessageId: "m-2b" },
    ),
    false,
  );
  assert.equal(
    isReadTargetNewer(
      { targetCreatedAt: "2026-07-11T00:02:00.000Z", targetMessageId: "m-2" },
      { targetCreatedAt: "2026-07-11T00:01:00.000Z", targetMessageId: "m-1" },
    ),
    false,
  );
  assert.equal(
    isReadTargetNewer(
      { targetCreatedAt: "2026-07-11T00:02:00.000Z", targetMessageId: "m-2" },
      { targetCreatedAt: null, targetMessageId: null },
    ),
    true,
  );
  assert.equal(
    isReadTargetNewer(
      { targetCreatedAt: null, targetMessageId: null },
      { targetCreatedAt: "2026-07-11T00:05:00.000Z", targetMessageId: "m-5" },
    ),
    false,
  );
});

test("optimistic read projection preserves server lastViewedAt, thread unreads, concurrent deltas, and supersession", () => {
  const baseChannel = channel({
    mainMentionCount: 1,
    mentionCount: 3,
    threadMentionCount: 2,
    threadUnreadCount: 4,
    unreadCount: 3,
  });
  const optimisticEntry: OptimisticChannelReadEntry = {
    baselineLastViewedAt: "2026-07-11T00:00:00.000Z",
    baselineMainMentionCount: 1,
    baselineUnreadCount: 3,
    channelId: baseChannel.id,
    clearsAllMainUnread: true,
    clearsThreads: false,
    epoch: 1,
    phase: "inFlight",
    remainingMainMentionCount: 0,
    remainingMainUnreadCount: 0,
    targetCreatedAt: "2026-07-11T00:03:00.000Z",
    targetMessageId: "m-3",
  };

  const projected = projectChannelWithOptimisticRead(baseChannel, optimisticEntry, currentUserId);
  const projectedMember = projected.members.find((member) => member.userId === currentUserId);
  assert.equal(projected.unreadCount, 0);
  assert.equal(projected.mainMentionCount, 0);
  assert.equal(projected.threadUnreadCount, 4);
  assert.equal(projected.threadMentionCount, 2);
  assert.equal(projected.mentionCount, 2);
  assert.equal(projectedMember?.lastViewedAt, "2026-07-11T00:00:00.000Z");
  assert.equal(projectedMember?.lastReadMessageId, "m-3");

  // Concurrent incoming message + mention before PATCH /read responds must stay visible as delta.
  const withConcurrentMessage = projectChannelWithOptimisticRead(
    { ...baseChannel, mainMentionCount: 2, mentionCount: 4, unreadCount: 4 },
    optimisticEntry,
    currentUserId,
  );
  assert.equal(withConcurrentMessage.unreadCount, 1);
  assert.equal(withConcurrentMessage.mainMentionCount, 1);
  assert.equal(withConcurrentMessage.mentionCount, 3);

  // Newer server lastViewedAt (e.g. another device marked unread) supersedes optimistic overlay.
  const newerServerUnread = channel({
    members: baseChannel.members.map((member) => member.userId === currentUserId ? {
      ...member,
      lastViewedAt: "2026-07-11T00:05:00.000Z",
      manuallyUnread: true,
    } : member),
    unreadCount: 2,
  });
  assert.equal(isOptimisticReadSupersededByServer(newerServerUnread, optimisticEntry, currentUserId), true);
  assert.equal(projectChannelWithOptimisticRead(newerServerUnread, optimisticEntry, currentUserId), newerServerUnread);

  // Explicit clear-all-including-threads clears thread counts optimistically as well.
  const clearAllProjected = projectChannelWithOptimisticRead(
    baseChannel,
    { ...optimisticEntry, clearsThreads: true, targetCreatedAt: null, targetMessageId: null },
    currentUserId,
  );
  assert.equal(clearAllProjected.unreadCount, 0);
  assert.equal(clearAllProjected.threadUnreadCount, 0);
  assert.equal(clearAllProjected.threadMentionCount, 0);
  assert.equal(clearAllProjected.mentionCount, 0);

  // Projecting channel list returns projected array without mutating server array.
  const projectedList = projectChannelsWithOptimisticRead(
    [baseChannel],
    new Map([[baseChannel.id, optimisticEntry]]),
    currentUserId,
  );
  assert.equal(projectedList[0]?.unreadCount, 0);
  assert.equal(baseChannel.unreadCount, 3);

  // Projecting unread anchor preserves thread unread when clearsThreads is false and clears when true.
  const anchor = buildUnreadAnchor(baseChannel, currentUserId);
  const projectedAnchor = projectUnreadAnchorWithOptimisticRead(anchor, optimisticEntry);
  assert.equal(projectedAnchor?.unreadCount, 0);
  assert.equal(projectedAnchor?.threadUnreadCount, 4);
  assert.equal(projectedAnchor?.threadMentionCount, 2);
  const clearedAnchor = projectUnreadAnchorWithOptimisticRead(anchor, {
    ...optimisticEntry,
    clearsThreads: true,
    targetCreatedAt: null,
    targetMessageId: null,
  });
  assert.equal(clearedAnchor, null);
});

test("composer interaction read plan always produces a bounded message watermark or flushes visible progress", () => {
  const messages = [
    message({ createdAt: "2026-07-11T00:01:00.000Z", id: "m-1" }),
    message({ createdAt: "2026-07-11T00:02:00.000Z", id: "m-2" }),
    message({ createdAt: "2026-07-11T00:03:00.000Z", id: "m-3", deletedAt: "2026-07-11T00:03:05.000Z" }),
  ];

  assert.deepEqual(
    resolveComposerInteractionReadPlan({ hasNewerMessages: true, interaction: "composer-focus", messages }),
    { kind: "flush-visible" },
  );
  assert.deepEqual(
    resolveComposerInteractionReadPlan({ hasNewerMessages: false, interaction: "composer-focus", messages }),
    { kind: "mark-message-read", targetCreatedAt: "2026-07-11T00:02:00.000Z", targetMessageId: "m-2" },
  );
  assert.deepEqual(
    resolveComposerInteractionReadPlan({ hasNewerMessages: true, interaction: "message-send", messages }),
    { kind: "flush-visible" },
  );
  assert.deepEqual(
    resolveComposerInteractionReadPlan({ hasNewerMessages: false, interaction: "composer-focus", messages: [] }),
    { kind: "flush-visible" },
  );
});

function createFakeClock() {
  let nowMs = 0;
  let nextId = 1;
  const timers = new Map<number, { callback: () => void; runAt: number }>();

  const clock: ReadReceiptClock = {
    clearTimeout: (handle) => {
      timers.delete(handle as unknown as number);
    },
    now: () => nowMs,
    setTimeout: (callback, delayMs) => {
      const id = nextId++;
      timers.set(id, { callback, runAt: nowMs + Math.max(0, delayMs) });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
  };

  const advanceBy = async (ms: number) => {
    const targetTime = nowMs + ms;
    while (true) {
      let nextEntry: [number, { callback: () => void; runAt: number }] | null = null;
      for (const entry of timers.entries()) {
        if (entry[1].runAt <= targetTime && (!nextEntry || entry[1].runAt < nextEntry[1].runAt)) {
          nextEntry = entry;
        }
      }
      if (!nextEntry) break;
      timers.delete(nextEntry[0]);
      nowMs = nextEntry[1].runAt;
      nextEntry[1].callback();
      await Promise.resolve();
      await Promise.resolve();
    }
    nowMs = targetTime;
    await Promise.resolve();
    await Promise.resolve();
  };

  return { advanceBy, clock, now: () => nowMs };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

test("switching accounts before unmount drops pending coalesce target instead of writing as the new user", async () => {
  const { advanceBy, clock } = createFakeClock();
  const dispatched: Array<{ channelId: string; input: { includeThreads?: boolean; messageId?: string }; userId: string | null }> = [];

  setActiveAuthSessionUser(currentUserId);
  const controller = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (channelId, input) => {
      dispatched.push({ channelId, input, userId: getActiveAuthSessionSnapshot().userId });
      return { channel: channel({ id: channelId, unreadCount: 0 }) };
    },
    onChannelUpdate: () => undefined,
    onNotify: () => undefined,
    onOptimisticMapChange: () => undefined,
    onUnreadSummaryRefresh: async () => undefined,
    setChannelUnread: async ({ channelId }) => ({ channel: channel({ id: channelId, unreadCount: 1 }) }),
  });

  controller.commitReadTarget(
    {
      baselineLastViewedAt: "2026-07-11T00:00:00.000Z",
      baselineMainMentionCount: 0,
      baselineUnreadCount: 5,
      channelId: "channel-1",
      clearsAllMainUnread: false,
      clearsThreads: false,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 4,
      targetCreatedAt: "2026-07-11T00:01:00.000Z",
      targetMessageId: "m-1",
    },
    { immediate: false },
  );

  await advanceBy(199);
  assert.equal(dispatched.length, 0);

  setActiveAuthSessionUser(otherUserId);
  controller.dispose();
  await advanceBy(500);

  assert.equal(dispatched.length, 0);

  // Verify same-session dispose DOES flush observed progress.
  const sameSessionDispatched: Array<{ channelId: string; messageId?: string; userId: string | null }> = [];
  const controller2 = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (channelId, input) => {
      sameSessionDispatched.push({ channelId, messageId: input.messageId, userId: getActiveAuthSessionSnapshot().userId });
      return { channel: channel({ id: channelId, unreadCount: 0 }) };
    },
    onChannelUpdate: () => undefined,
    onNotify: () => undefined,
    onOptimisticMapChange: () => undefined,
    onUnreadSummaryRefresh: async () => undefined,
    setChannelUnread: async ({ channelId }) => ({ channel: channel({ id: channelId, unreadCount: 1 }) }),
  });

  controller2.commitReadTarget(
    {
      baselineLastViewedAt: "2026-07-11T00:00:00.000Z",
      baselineMainMentionCount: 0,
      baselineUnreadCount: 5,
      channelId: "channel-1",
      clearsAllMainUnread: false,
      clearsThreads: false,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 4,
      targetCreatedAt: "2026-07-11T00:01:00.000Z",
      targetMessageId: "m-1",
    },
    { immediate: false },
  );
  controller2.dispose();
  await flushMicrotasks();
  assert.deepEqual(sameSessionDispatched, [{ channelId: "channel-1", messageId: "m-1", userId: otherUserId }]);
});

test("slow auto-read followed by manual unread and main message send drains cleanly without wedging later reads", async () => {
  const { clock } = createFakeClock();
  setActiveAuthSessionUser(currentUserId);

  const readCalls: Array<{ deferred: ReturnType<typeof createDeferred<{ channel: ChatChannel }>>; input: { includeThreads?: boolean; messageId?: string } }> = [];
  const unreadCalls: string[] = [];
  let serverChannel = channel({ unreadCount: 3 });

  const controller = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      const deferred = createDeferred<{ channel: ChatChannel }>();
      readCalls.push({ deferred, input });
      return deferred.promise;
    },
    onChannelUpdate: (updated) => {
      serverChannel = updated;
    },
    onNotify: () => undefined,
    onOptimisticMapChange: () => undefined,
    onUnreadSummaryRefresh: async () => undefined,
    setChannelUnread: async ({ channelId }) => {
      unreadCalls.push(channelId);
      return { channel: channel({ id: channelId, unreadCount: 3 }) };
    },
  });

  // 1. Auto-read m-1 starts in flight.
  controller.commitReadTarget(
    {
      baselineLastViewedAt: "2026-07-11T00:00:00.000Z",
      baselineMainMentionCount: 0,
      baselineUnreadCount: 3,
      channelId: "channel-1",
      clearsAllMainUnread: false,
      clearsThreads: false,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 2,
      targetCreatedAt: "2026-07-11T00:01:00.000Z",
      targetMessageId: "m-1",
    },
    { immediate: true },
  );
  await flushMicrotasks();
  assert.equal(readCalls.length, 1);
  assert.deepEqual(readCalls[0].input, { messageId: "m-1" });

  // 2. User marks unread while m-1 is still in flight.
  const unreadPromise = controller.markUnread("channel-1");
  assert.equal(controller.hasPendingUnreadMutation("channel-1"), true);

  // 3. User immediately sends a main message and server persists m-sent.
  const sendToken = controller.beginMainMessageSend({
    anchor: buildUnreadAnchor(serverChannel, currentUserId),
    channel: serverChannel,
    channelId: "channel-1",
  });
  const sentMessage = message({ authorUserId: currentUserId, createdAt: "2026-07-11T00:04:00.000Z", id: "m-sent" });
  const accepted = controller.completeMainMessageSend({
    anchor: buildUnreadAnchor(serverChannel, currentUserId),
    channel: serverChannel,
    channelId: "channel-1",
    sentMessage,
    token: sendToken,
  });
  assert.equal(accepted, true);

  // 4. Old slow m-1 finishes -> stale manual-unread must be skipped and bounded m-sent must execute!
  readCalls[0].deferred.resolve({
    channel: channel({
      members: channel().members.map((member) => member.userId === currentUserId ? {
        ...member,
        lastReadAt: "2026-07-11T00:01:00.000Z",
        lastReadMessageId: "m-1",
        lastViewedAt: "2026-07-11T00:01:30.000Z",
      } : member),
      unreadCount: 2,
    }),
  });
  await unreadPromise;
  await flushMicrotasks();

  assert.equal(unreadCalls.length, 0);
  assert.equal(readCalls.length, 2);
  assert.deepEqual(readCalls[1].input, { messageId: "m-sent" });

  readCalls[1].deferred.resolve({
    channel: channel({
      members: channel().members.map((member) => member.userId === currentUserId ? {
        ...member,
        lastReadAt: "2026-07-11T00:04:00.000Z",
        lastReadMessageId: "m-sent",
        lastViewedAt: "2026-07-11T00:04:01.000Z",
      } : member),
      unreadCount: 0,
    }),
  });
  await flushMicrotasks();
  assert.equal(serverChannel.unreadCount, 0);

  // 5. Subsequent new message m-5 can still be marked read without getting wedged.
  controller.commitReadTarget(
    {
      baselineLastViewedAt: "2026-07-11T00:04:01.000Z",
      baselineMainMentionCount: 0,
      baselineUnreadCount: 1,
      channelId: "channel-1",
      clearsAllMainUnread: true,
      clearsThreads: false,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 0,
      targetCreatedAt: "2026-07-11T00:05:00.000Z",
      targetMessageId: "m-5",
    },
    { immediate: true },
  );
  await flushMicrotasks();
  assert.equal(readCalls.length, 3);
  assert.deepEqual(readCalls[2].input, { messageId: "m-5" });
});

test("confirming an earlier read receipt rebases a queued higher watermark so the badge never flashes back", async () => {
  const { clock } = createFakeClock();
  setActiveAuthSessionUser(currentUserId);

  const readCalls: Array<{ deferred: ReturnType<typeof createDeferred<{ channel: ChatChannel }>>; input: { includeThreads?: boolean; messageId?: string } }> = [];
  let serverChannel = channel({ unreadCount: 3 });

  const controller = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      const deferred = createDeferred<{ channel: ChatChannel }>();
      readCalls.push({ deferred, input });
      return deferred.promise;
    },
    onChannelUpdate: (updated) => {
      serverChannel = updated;
      controller.reconcileServerChannel(updated);
    },
    onNotify: () => undefined,
    onOptimisticMapChange: () => undefined,
    onUnreadSummaryRefresh: async () => undefined,
    setChannelUnread: async ({ channelId }) => ({ channel: channel({ id: channelId, unreadCount: 3 }) }),
  });

  // m-1 in flight (remaining 2).
  controller.commitReadTarget(
    {
      baselineLastViewedAt: "2026-07-11T00:00:00.000Z",
      baselineMainMentionCount: 0,
      baselineUnreadCount: 3,
      channelId: "channel-1",
      clearsAllMainUnread: false,
      clearsThreads: false,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 2,
      targetCreatedAt: "2026-07-11T00:01:00.000Z",
      targetMessageId: "m-1",
    },
    { immediate: true },
  );
  await flushMicrotasks();

  // User scrolls to m-3 while m-1 is still in flight -> badge immediately 0.
  controller.commitReadTarget(
    {
      baselineLastViewedAt: "2026-07-11T00:00:00.000Z",
      baselineMainMentionCount: 0,
      baselineUnreadCount: 3,
      channelId: "channel-1",
      clearsAllMainUnread: true,
      clearsThreads: false,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 0,
      targetCreatedAt: "2026-07-11T00:03:00.000Z",
      targetMessageId: "m-3",
    },
    { immediate: true },
  );
  assert.equal(
    projectChannelWithOptimisticRead(serverChannel, controller.getOptimisticEntries().get("channel-1"), currentUserId).unreadCount,
    0,
  );

  // m-1 finishes with newer lastViewedAt (V1) and unreadCount=2 -> m-3 must be rebased to V1 so badge stays 0!
  readCalls[0].deferred.resolve({
    channel: channel({
      members: channel().members.map((member) => member.userId === currentUserId ? {
        ...member,
        lastReadAt: "2026-07-11T00:01:00.000Z",
        lastReadMessageId: "m-1",
        lastViewedAt: "2026-07-11T00:01:30.000Z",
      } : member),
      unreadCount: 2,
    }),
  });
  await flushMicrotasks();

  assert.equal(readCalls.length, 2);
  assert.deepEqual(readCalls[1].input, { messageId: "m-3" });
  assert.equal(
    projectChannelWithOptimisticRead(serverChannel, controller.getOptimisticEntries().get("channel-1"), currentUserId).unreadCount,
    0,
  );
});

test("higher server read-state version from another device cancels a pending local coalesce timer", async () => {
  const { advanceBy, clock } = createFakeClock();
  setActiveAuthSessionUser(currentUserId);
  const sent: Array<{ messageId?: string }> = [];

  const controller = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      sent.push({ messageId: input.messageId });
      return { channel: channel({ unreadCount: 0 }) };
    },
    onChannelUpdate: () => undefined,
    onNotify: () => undefined,
    onOptimisticMapChange: () => undefined,
    onUnreadSummaryRefresh: async () => undefined,
    setChannelUnread: async ({ channelId }) => ({ channel: channel({ id: channelId, unreadCount: 1 }) }),
  });

  controller.commitReadTarget(
    {
      baselineLastViewedAt: "2026-07-11T00:00:00.000Z",
      baselineMainMentionCount: 0,
      baselineUnreadCount: 3,
      channelId: "channel-1",
      clearsAllMainUnread: false,
      clearsThreads: false,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 2,
      targetCreatedAt: "2026-07-11T00:01:00.000Z",
      targetMessageId: "m-1",
    },
    { immediate: false },
  );

  await advanceBy(120);
  const phoneManualUnread = channel({
    members: channel().members.map((member) => member.userId === currentUserId ? {
      ...member,
      lastReadAt: "2026-07-11T00:00:00.000Z",
      lastReadMessageId: "message-0",
      lastViewedAt: "2026-07-11T00:02:00.000Z",
      manuallyUnread: true,
    } : member),
    unreadCount: 3,
  });
  controller.reconcileServerChannel(phoneManualUnread);

  await advanceBy(300);
  assert.equal(sent.length, 0);
  assert.equal(controller.getOptimisticEntries().has("channel-1"), false);
});

test("main message send in a historical window uses bounded sent messageId and preserves concurrent incoming mentions", async () => {
  const { clock } = createFakeClock();
  setActiveAuthSessionUser(currentUserId);

  const readCalls: Array<{ deferred: ReturnType<typeof createDeferred<{ channel: ChatChannel }>>; input: { includeThreads?: boolean; messageId?: string } }> = [];
  let serverChannel = channel({ unreadCount: 3 });

  const controller = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      const deferred = createDeferred<{ channel: ChatChannel }>();
      readCalls.push({ deferred, input });
      return deferred.promise;
    },
    onChannelUpdate: (updated) => {
      serverChannel = updated;
      controller.reconcileServerChannel(updated);
    },
    onNotify: () => undefined,
    onOptimisticMapChange: () => undefined,
    onUnreadSummaryRefresh: async () => undefined,
    setChannelUnread: async ({ channelId }) => ({ channel: channel({ id: channelId, unreadCount: 3 }) }),
  });

  // Slow m-1 in flight.
  controller.commitReadTarget(
    {
      baselineLastViewedAt: "2026-07-11T00:00:00.000Z",
      baselineMainMentionCount: 0,
      baselineUnreadCount: 3,
      channelId: "channel-1",
      clearsAllMainUnread: false,
      clearsThreads: false,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 2,
      targetCreatedAt: "2026-07-11T00:01:00.000Z",
      targetMessageId: "m-1",
    },
    { immediate: true },
  );
  await flushMicrotasks();

  // User sends main message while browsing history (hasNewerMessages=true).
  const sendToken = controller.beginMainMessageSend({
    anchor: buildUnreadAnchor(serverChannel, currentUserId),
    channel: serverChannel,
    channelId: "channel-1",
  });
  const sentMessage = message({ authorUserId: currentUserId, createdAt: "2026-07-11T00:03:30.000Z", id: "m-sent" });
  controller.completeMainMessageSend({
    anchor: buildUnreadAnchor(serverChannel, currentUserId),
    channel: serverChannel,
    channelId: "channel-1",
    sentMessage,
    token: sendToken,
  });

  // Concurrent incoming m-4 with @user arrives while m-1 is still slow!
  const withConcurrentMention = {
    ...serverChannel,
    mainMentionCount: 1,
    mentionCount: 1,
    unreadCount: 4,
  };
  const projectedWithM4 = projectChannelWithOptimisticRead(
    withConcurrentMention,
    controller.getOptimisticEntries().get("channel-1"),
    currentUserId,
  );
  assert.equal(projectedWithM4.unreadCount, 1);
  assert.equal(projectedWithM4.mainMentionCount, 1);

  // Slow m-1 finishes -> next request MUST carry bounded messageId: "m-sent", never unbounded includeThreads: false!
  readCalls[0].deferred.resolve({
    channel: channel({
      members: channel().members.map((member) => member.userId === currentUserId ? {
        ...member,
        lastReadAt: "2026-07-11T00:01:00.000Z",
        lastReadMessageId: "m-1",
        lastViewedAt: "2026-07-11T00:01:30.000Z",
      } : member),
      mainMentionCount: 1,
      mentionCount: 1,
      unreadCount: 3,
    }),
  });
  await flushMicrotasks();

  assert.equal(readCalls.length, 2);
  assert.deepEqual(readCalls[1].input, { messageId: "m-sent" });
});

test("failing an in-flight read rolls back immediately and retries a higher already-observed watermark once after backoff", async () => {
  const { advanceBy, clock } = createFakeClock();
  setActiveAuthSessionUser(currentUserId);

  const readCalls: Array<{ deferred: ReturnType<typeof createDeferred<{ channel: ChatChannel }>>; input: { includeThreads?: boolean; messageId?: string } }> = [];

  const controller = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      const deferred = createDeferred<{ channel: ChatChannel }>();
      readCalls.push({ deferred, input });
      return deferred.promise;
    },
    onChannelUpdate: () => undefined,
    onNotify: () => undefined,
    onOptimisticMapChange: () => undefined,
    onUnreadSummaryRefresh: async () => undefined,
    setChannelUnread: async ({ channelId }) => ({ channel: channel({ id: channelId, unreadCount: 3 }) }),
  });

  // m-2 in flight; user observes higher m-3 before leaving channel.
  controller.commitReadTarget(
    {
      baselineLastViewedAt: "2026-07-11T00:00:00.000Z",
      baselineMainMentionCount: 0,
      baselineUnreadCount: 3,
      channelId: "channel-1",
      clearsAllMainUnread: false,
      clearsThreads: false,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 1,
      targetCreatedAt: "2026-07-11T00:02:00.000Z",
      targetMessageId: "m-2",
    },
    { immediate: true },
  );
  await flushMicrotasks();

  controller.commitReadTarget(
    {
      baselineLastViewedAt: "2026-07-11T00:00:00.000Z",
      baselineMainMentionCount: 0,
      baselineUnreadCount: 3,
      channelId: "channel-1",
      clearsAllMainUnread: true,
      clearsThreads: false,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 0,
      targetCreatedAt: "2026-07-11T00:03:00.000Z",
      targetMessageId: "m-3",
    },
    { immediate: true },
  );

  // m-2 fails after user already left the chat page (dispose/flushAllForPageLeave) -> optimistic rolls back.
  controller.dispose();
  readCalls[0].deferred.reject(new Error("network down"));
  await flushMicrotasks();
  assert.equal(controller.getOptimisticEntries().has("channel-1"), false);
  assert.equal(readCalls.length, 1);

  // Before 3000ms backoff expires, nothing retries.
  await advanceBy(2999);
  assert.equal(readCalls.length, 1);

  // At 3000ms, preserved higher watermark m-3 retries even after page leave without needing DOM!
  await advanceBy(1);
  assert.equal(readCalls.length, 2);
  assert.deepEqual(readCalls[1].input, { messageId: "m-3" });

  // If m-3 also fails, bounded retry budget prevents infinite background retry loops.
  readCalls[1].deferred.reject(new Error("still offline"));
  await flushMicrotasks();
  await advanceBy(10_000);
  assert.equal(readCalls.length, 2);
});

test("late text, retry, and poll send completions after manual unread or cross-device manual unread cannot clear suppression or send read receipts", async () => {
  const { clock } = createFakeClock();
  setActiveAuthSessionUser(currentUserId);
  const sentReads: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  const base = channel({ unreadCount: 3 });

  const controller = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      sentReads.push(input);
      return { channel: channel({ unreadCount: 0 }) };
    },
    setChannelUnread: async ({ channelId }) => ({
      channel: channel({
        id: channelId,
        members: base.members.map((member) => member.userId === currentUserId ? {
          ...member,
          lastViewedAt: "2026-07-11T00:02:00.000Z",
          manuallyUnread: true,
        } : member),
        unreadCount: 3,
      }),
    }),
  });

  // Path A: text send + poll send started, then user marks unread locally.
  const textToken = controller.beginMainMessageSend({
    anchor: buildUnreadAnchor(base, currentUserId),
    channel: base,
    channelId: "channel-1",
    sendId: "pending-text-1",
  });
  const pollToken = controller.beginMainMessageSend({
    anchor: buildUnreadAnchor(base, currentUserId),
    channel: base,
    channelId: "channel-1",
    sendId: "pending-poll-1",
    showsOverlay: false,
  });

  await controller.markUnread("channel-1");
  assert.equal(controller.isManualUnreadSuppressed("channel-1"), true);

  const textAccepted = controller.completeMainMessageSend({
    anchor: buildUnreadAnchor(base, currentUserId),
    channel: base,
    channelId: "channel-1",
    sentMessage: message({ authorUserId: currentUserId, createdAt: "2026-07-11T00:03:00.000Z", id: "m-text" }),
    token: textToken,
  });
  const pollAccepted = controller.completeMainMessageSend({
    anchor: buildUnreadAnchor(base, currentUserId),
    channel: base,
    channelId: "channel-1",
    sentMessage: message({ authorUserId: currentUserId, createdAt: "2026-07-11T00:03:05.000Z", id: "m-poll" }),
    token: pollToken,
  });
  assert.equal(textAccepted, false);
  assert.equal(pollAccepted, false);
  assert.equal(controller.isManualUnreadSuppressed("channel-1"), true);
  assert.equal(sentReads.length, 0);

  // Path B: cross-device higher-version manual unread invalidates in-flight send, queued clear-all, and suppresses auto-read.
  controller.onChannelOpen("channel-1", base);
  assert.equal(controller.isManualUnreadSuppressed("channel-1"), false);

  const slowM1 = createDeferred<{ channel: ChatChannel }>();
  const clearReads: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  const controller2 = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      clearReads.push(input);
      if (input.messageId === "m-1") return slowM1.promise;
      return { channel: channel({ unreadCount: 0 }) };
    },
    setChannelUnread: async ({ channelId }) => ({ channel: channel({ id: channelId, unreadCount: 3 }) }),
  });

  controller2.onChannelOpen("channel-1", base);
  controller2.commitReadTarget(
    {
      baselineLastViewedAt: "2026-07-11T00:00:00.000Z",
      baselineMainMentionCount: 0,
      baselineUnreadCount: 3,
      channelId: "channel-1",
      clearsAllMainUnread: false,
      clearsThreads: false,
      coveredUnreadCount: 1,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 2,
      targetCreatedAt: "2026-07-11T00:01:00.000Z",
      targetMessageId: "m-1",
    },
    { immediate: true },
  );
  await flushMicrotasks();

  const clearPromise = controller2.clearChannelUnread({
    anchor: buildUnreadAnchor(base, currentUserId),
    channel: base,
    channelId: "channel-1",
  });
  const pendingSend2 = controller2.beginMainMessageSend({
    anchor: buildUnreadAnchor(base, currentUserId),
    channel: base,
    channelId: "channel-1",
  });

  // Phone marks unread at V2 > V0 while m-1 is still in flight and clear-all is queued!
  controller2.reconcileServerChannel(channel({
    members: base.members.map((member) => member.userId === currentUserId ? {
      ...member,
      lastViewedAt: "2026-07-11T00:05:00.000Z",
      manuallyUnread: true,
    } : member),
    unreadCount: 3,
  }));
  assert.equal(controller2.isManualUnreadSuppressed("channel-1"), true);

  slowM1.resolve({ channel: channel({ unreadCount: 2 }) });
  await clearPromise;
  await flushMicrotasks();

  const lateSendAccepted = controller2.completeMainMessageSend({
    anchor: buildUnreadAnchor(base, currentUserId),
    channel: base,
    channelId: "channel-1",
    sentMessage: message({ authorUserId: currentUserId, createdAt: "2026-07-11T00:06:00.000Z", id: "m-late" }),
    token: pendingSend2,
  });
  assert.equal(lateSendAccepted, false);
  assert.equal(controller2.isManualUnreadSuppressed("channel-1"), true);
  assert.deepEqual(clearReads, [{ messageId: "m-1" }]);
});

test("own realtime read.changed arriving before HTTP response preserves and rebases queued higher watermark with concurrent deltas", async () => {
  const { clock } = createFakeClock();
  setActiveAuthSessionUser(currentUserId);

  const readCalls: Array<{ deferred: ReturnType<typeof createDeferred<{ channel: ChatChannel }>>; input: { includeThreads?: boolean; messageId?: string } }> = [];
  let serverChannel = channel({ unreadCount: 3 });

  const controller = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      const deferred = createDeferred<{ channel: ChatChannel }>();
      readCalls.push({ deferred, input });
      return deferred.promise;
    },
    onChannelUpdate: (updated) => {
      serverChannel = updated;
    },
    setChannelUnread: async ({ channelId }) => ({ channel: channel({ id: channelId, unreadCount: 3 }) }),
  });

  controller.onChannelOpen("channel-1", serverChannel);
  // m-1 (1 unread covered) in flight; user reads m-3 (3 unread covered) and leaves channel.
  controller.commitReadTarget(
    {
      baselineLastViewedAt: "2026-07-11T00:00:00.000Z",
      baselineMainMentionCount: 0,
      baselineUnreadCount: 3,
      channelId: "channel-1",
      clearsAllMainUnread: false,
      clearsThreads: false,
      coveredMentionCount: 0,
      coveredUnreadCount: 1,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 2,
      targetCreatedAt: "2026-07-11T00:01:00.000Z",
      targetMessageId: "m-1",
    },
    { immediate: true },
  );
  await flushMicrotasks();

  controller.commitReadTarget(
    {
      baselineLastViewedAt: "2026-07-11T00:00:00.000Z",
      baselineMainMentionCount: 0,
      baselineUnreadCount: 3,
      channelId: "channel-1",
      clearsAllMainUnread: true,
      clearsThreads: false,
      coveredMentionCount: 0,
      coveredUnreadCount: 3,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 0,
      targetCreatedAt: "2026-07-11T00:03:00.000Z",
      targetMessageId: "m-3",
    },
    { immediate: true },
  );

  // Realtime read.changed for m-1 arrives BEFORE m-1 HTTP returns, AND concurrent m-4 (@user) arrived!
  const m1ConfirmedWithM4 = channel({
    mainMentionCount: 1,
    members: channel().members.map((member) => member.userId === currentUserId ? {
      ...member,
      lastReadAt: "2026-07-11T00:01:00.000Z",
      lastReadMessageId: "m-1",
      lastViewedAt: "2026-07-11T00:01:30.000Z",
      manuallyUnread: false,
    } : member),
    mentionCount: 1,
    unreadCount: 3, // m-2, m-3, m-4
  });
  // First-commit check BEFORE reconcileServerChannel runs: pure projection MUST already compute [1, 1] without intermediate [3, 1]!
  const projectedBeforeReconcile = projectChannelWithOptimisticRead(
    m1ConfirmedWithM4,
    controller.getOptimisticEntries().get("channel-1"),
    currentUserId,
  );
  assert.equal(projectedBeforeReconcile.unreadCount, 1);
  assert.equal(projectedBeforeReconcile.mainMentionCount, 1);
  const projectedAnchorBeforeReconcile = projectUnreadAnchorWithOptimisticRead(
    buildUnreadAnchor(m1ConfirmedWithM4, currentUserId),
    controller.getOptimisticEntries().get("channel-1"),
  );
  assert.equal(projectedAnchorBeforeReconcile?.unreadCount, 1);
  assert.equal(projectedAnchorBeforeReconcile?.mainMentionCount, 1);

  serverChannel = m1ConfirmedWithM4;
  controller.reconcileServerChannel(m1ConfirmedWithM4);

  // Optimistic projection MUST keep m-4 visible as [unread: 1, mention: 1] and MUST NOT drop m-3!
  const projectedAfterRealtime = projectChannelWithOptimisticRead(
    serverChannel,
    controller.getOptimisticEntries().get("channel-1"),
    currentUserId,
  );
  assert.equal(projectedAfterRealtime.unreadCount, 1);
  assert.equal(projectedAfterRealtime.mainMentionCount, 1);

  // Now m-1 HTTP returns the same confirmed state -> must NOT double-subtract, and MUST send m-3!
  readCalls[0].deferred.resolve({ channel: m1ConfirmedWithM4 });
  await flushMicrotasks();

  assert.equal(readCalls.length, 2);
  assert.deepEqual(readCalls[1].input, { messageId: "m-3" });
  const projectedWhileM3InFlight = projectChannelWithOptimisticRead(
    serverChannel,
    controller.getOptimisticEntries().get("channel-1"),
    currentUserId,
  );
  assert.equal(projectedWhileM3InFlight.unreadCount, 1);
  assert.equal(projectedWhileM3InFlight.mainMentionCount, 1);
});

test("concurrent incoming mention before send response preserves [1, 1] and multi-send failure isolates per sendId", async () => {
  const { clock } = createFakeClock();
  setActiveAuthSessionUser(currentUserId);
  const base = channel({ unreadCount: 3 });

  const readCalls: Array<{ deferred: ReturnType<typeof createDeferred<{ channel: ChatChannel }>>; input: { includeThreads?: boolean; messageId?: string } }> = [];
  const controller = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      const deferred = createDeferred<{ channel: ChatChannel }>();
      readCalls.push({ deferred, input });
      return deferred.promise;
    },
    setChannelUnread: async ({ channelId }) => ({ channel: channel({ id: channelId, unreadCount: 3 }) }),
  });

  // Multi-send isolation: S1 and S2 both in flight; S1 fails -> S2 overlay remains active!
  const tokenS1 = controller.beginMainMessageSend({
    anchor: buildUnreadAnchor(base, currentUserId),
    channel: base,
    channelId: "channel-1",
    sendId: "send-1",
  });
  const tokenS2 = controller.beginMainMessageSend({
    anchor: buildUnreadAnchor(base, currentUserId),
    channel: base,
    channelId: "channel-1",
    sendId: "send-2",
  });
  controller.failMainMessageSend("channel-1", tokenS1);
  assert.equal(
    projectChannelWithOptimisticRead(base, controller.getOptimisticEntries().get("channel-1"), currentUserId).unreadCount,
    0,
  );

  // Concurrent incoming m-4 (@user) arrives BEFORE S2 response returns -> must stay [1, 1] after S2 completes!
  const withConcurrentM4 = { ...base, mainMentionCount: 1, mentionCount: 1, unreadCount: 4 };
  assert.equal(
    projectChannelWithOptimisticRead(withConcurrentM4, controller.getOptimisticEntries().get("channel-1"), currentUserId).unreadCount,
    1,
  );
  controller.completeMainMessageSend({
    anchor: buildUnreadAnchor(withConcurrentM4, currentUserId),
    channel: withConcurrentM4,
    channelId: "channel-1",
    responseChannel: withConcurrentM4,
    sentMessage: message({ authorUserId: currentUserId, createdAt: "2026-07-11T00:03:30.000Z", id: "m-s2" }),
    token: tokenS2,
  });
  await flushMicrotasks();

  const projectedAfterS2Complete = projectChannelWithOptimisticRead(
    withConcurrentM4,
    controller.getOptimisticEntries().get("channel-1"),
    currentUserId,
  );
  assert.equal(projectedAfterS2Complete.unreadCount, 1);
  assert.equal(projectedAfterS2Complete.mainMentionCount, 1);
  assert.deepEqual(readCalls[0]?.input, { messageId: "m-s2" });
});

test("session-scoped controller survives StrictMode resubscribe, serializes page unmount/remount, and destroys on session cache clear", async () => {
  const { clock } = createFakeClock();
  setActiveAuthSessionUser(currentUserId);
  resetSessionChatReadReceiptController();

  // Verify session singleton identity across mounts and destruction on session clear/user switch.
  const firstSessionController = getSessionChatReadReceiptController();
  const secondLookupSameSession = getSessionChatReadReceiptController();
  assert.equal(firstSessionController, secondLookupSameSession);

  clearChatFeedSessionCache();
  const afterCacheClear = getSessionChatReadReceiptController();
  assert.notEqual(afterCacheClear, firstSessionController);

  setActiveAuthSessionUser(otherUserId);
  const otherUserController = getSessionChatReadReceiptController();
  assert.notEqual(otherUserController, afterCacheClear);
  resetSessionChatReadReceiptController();

  // Verify StrictMode double-mount subscribe/flush/unsubscribe/resubscribe + cross-mount serialization!
  setActiveAuthSessionUser(currentUserId);
  const events: string[] = [];
  const slowM1 = createDeferred<{ channel: ChatChannel }>();
  const controller = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      events.push(`READ:${input.messageId ?? "all"}`);
      if (input.messageId === "m-1") return slowM1.promise;
      return { channel: channel({ unreadCount: 0 }) };
    },
    setChannelUnread: async ({ channelId }) => {
      events.push("UNREAD");
      return { channel: channel({ id: channelId, unreadCount: 3 }) };
    },
  });

  // StrictMode cycle: subscribe -> cleanup(flush + unsubscribe) -> subscribe.
  let optimisticUpdates = 0;
  let channelUpdates = 0;
  const unsub1 = controller.subscribe({
    onChannelUpdate: () => { channelUpdates += 1; },
    onOptimisticMapChange: () => { optimisticUpdates += 1; },
  });
  controller.flushAllForPageLeave();
  unsub1();
  const unsub2 = controller.subscribe({
    onChannelUpdate: () => { channelUpdates += 1; },
    onOptimisticMapChange: () => { optimisticUpdates += 1; },
  });

  // Page 1 starts slow m-1 and queues m-3, then unmounts (leaves chat page).
  controller.commitReadTarget(
    {
      baselineLastViewedAt: "2026-07-11T00:00:00.000Z",
      baselineMainMentionCount: 0,
      baselineUnreadCount: 3,
      channelId: "channel-1",
      clearsAllMainUnread: false,
      clearsThreads: false,
      coveredUnreadCount: 1,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 2,
      targetCreatedAt: "2026-07-11T00:01:00.000Z",
      targetMessageId: "m-1",
    },
    { immediate: true },
  );
  await flushMicrotasks();
  controller.commitReadTarget(
    {
      baselineLastViewedAt: "2026-07-11T00:00:00.000Z",
      baselineMainMentionCount: 0,
      baselineUnreadCount: 3,
      channelId: "channel-1",
      clearsAllMainUnread: true,
      clearsThreads: false,
      coveredUnreadCount: 3,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 0,
      targetCreatedAt: "2026-07-11T00:03:00.000Z",
      targetMessageId: "m-3",
    },
    { immediate: true },
  );
  controller.flushAllForPageLeave();
  unsub2();

  // Page 2 remounts onto the SAME session controller and marks unread!
  const unsub3 = controller.subscribe({
    onChannelUpdate: () => { channelUpdates += 1; },
    onOptimisticMapChange: () => { optimisticUpdates += 1; },
  });
  const unreadPromise = controller.markUnread("channel-1");

  // Slow m-1 finishes -> queued m-3 from Page 1 MUST be cancelled; only UNREAD executes next!
  slowM1.resolve({ channel: channel({ unreadCount: 2 }) });
  await unreadPromise;
  await flushMicrotasks();

  assert.deepEqual(events, ["READ:m-1", "UNREAD"]);
  assert.ok(optimisticUpdates > 0);
  assert.ok(channelUpdates > 0);
  unsub3();
  controller.destroyForSessionEnd();
});

test("unread anchor lock prevents optimistic divider movement from auto-scrolling through an entire 12-message unread window", async () => {
  const { advanceBy, clock } = createFakeClock();
  setActiveAuthSessionUser(currentUserId);

  const unreadMessages = Array.from({ length: 12 }, (_, index) =>
    message({
      createdAt: `2026-07-11T00:${String(index + 1).padStart(2, "0")}:00.000Z`,
      id: `m-${index + 1}`,
    }),
  );
  const serverChannel = channel({ unreadCount: 12 });
  const serverAnchor = buildUnreadAnchor(serverChannel, currentUserId);
  const sent: Array<{ messageId?: string }> = [];

  const controller = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      sent.push({ messageId: input.messageId });
      return { channel: serverChannel };
    },
    onChannelUpdate: () => undefined,
    onNotify: () => undefined,
    onOptimisticMapChange: () => undefined,
    onUnreadSummaryRefresh: async () => undefined,
    setChannelUnread: async () => ({ channel: serverChannel }),
  });

  // Dynamic virtual scroll container: 300px viewport, 100px per message, 30px divider above first unread.
  let scrollTop = 0;
  let dividerBeforeIndex = 0;
  const makeElement = (getTop: () => number, height: number, messageId?: string) => ({
    dataset: messageId ? { chatMessageId: messageId } : {},
    getBoundingClientRect: () => {
      const top = getTop() - scrollTop;
      return { bottom: top + height, height, left: 0, right: 400, top, width: 400 };
    },
  });
  const container = {
    clientHeight: 300,
    getBoundingClientRect: () => ({ bottom: 300, height: 300, left: 0, right: 400, top: 0, width: 400 }),
    querySelector: (selector: string) => {
      if (selector === "#orf-chat-unread-divider" && dividerBeforeIndex >= 0 && dividerBeforeIndex < unreadMessages.length) {
        return makeElement(() => dividerBeforeIndex * 100, 30);
      }
      if (selector === "[data-chat-unread-message='true']" && dividerBeforeIndex >= 0 && dividerBeforeIndex < unreadMessages.length) {
        return makeElement(() => dividerBeforeIndex * 100 + 30, 100, unreadMessages[dividerBeforeIndex].id);
      }
      return null;
    },
    querySelectorAll: () => unreadMessages.map((item, idx) =>
      makeElement(() => idx * 100 + (dividerBeforeIndex >= 0 && idx >= dividerBeforeIndex ? 30 : 0), 100, item.id),
    ),
    get scrollHeight() {
      return unreadMessages.length * 100 + (dividerBeforeIndex >= 0 ? 30 : 0);
    },
    get scrollTop() {
      return scrollTop;
    },
    set scrollTop(value: number) {
      scrollTop = value;
    },
    scrollTo: ({ top }: { top: number }) => {
      scrollTop = top;
    },
    style: { scrollBehavior: "" },
  } as unknown as HTMLElement;

  // Frame 0: initial unread positioning locks onto m-1.
  let positioned = false;
  let lockedMessageId: string | null = "m-1";
  const runAnchorRestore = () => {
    if (positioned && lockedMessageId) {
      scrollChatFeedToMessage(container, lockedMessageId, { behavior: "auto", block: "start", offset: 48 });
      return;
    }
    scrollChatFeedToUnread(container, { behavior: "auto" });
    positioned = true;
  };

  runAnchorRestore();
  assert.equal(scrollTop, 0);

  // Repeat observe + layout mutation restore cycles (as MutationObserver fires when divider moves).
  for (let cycle = 0; cycle < 4; cycle += 1) {
    const selection = selectChatReadThroughCandidate({
      container,
      currentUserId,
      hasNewerMessages: false,
      messages: unreadMessages,
      unreadAnchor: serverAnchor,
    });
    assert.ok(selection);
    controller.commitReadTarget(
      {
        baselineLastViewedAt: "2026-07-11T00:00:00.000Z",
        baselineMainMentionCount: 0,
        baselineUnreadCount: 12,
        channelId: "channel-1",
        clearsAllMainUnread: selection.coversAllMainUnread,
        clearsThreads: false,
        remainingMainMentionCount: selection.remainingMainMentionCount,
        remainingMainUnreadCount: selection.remainingMainUnreadCount,
        targetCreatedAt: selection.candidate.createdAt,
        targetMessageId: selection.candidate.id,
      },
      { immediate: selection.coversAllMainUnread },
    );
    // React moves divider to first remaining unread message per optimistic anchor.
    const projectedAnchor = projectUnreadAnchorWithOptimisticRead(
      serverAnchor,
      controller.getOptimisticEntries().get("channel-1"),
    );
    dividerBeforeIndex = projectedAnchor?.lastReadAt
      ? unreadMessages.findIndex((item) => item.createdAt > projectedAnchor.lastReadAt!)
      : 0;
    // MutationObserver retriggers restore, which MUST follow fixed lockedMessageId ("m-1"), never the moved divider!
    runAnchorRestore();
  }

  await advanceBy(250);
  assert.equal(scrollTop, 0);
  assert.deepEqual(sent, [{ messageId: "m-3" }]);
});

test("external manual unread carried by send response, read response, or cold-seeded reconcile immediately suppresses auto-read", async () => {
  const { clock } = createFakeClock();
  setActiveAuthSessionUser(currentUserId);
  const base = channel({ unreadCount: 3 });
  const phoneV7ManualUnread = channel({
    members: base.members.map((member) => member.userId === currentUserId ? {
      ...member,
      lastViewedAt: "2026-07-11T00:07:00.000Z",
      manuallyUnread: true,
    } : member),
    unreadCount: 3,
  });

  // Experiment A: send response itself carries phone's higher-version manual unread before React channels reconcile.
  const readsA: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  const controllerA = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      readsA.push(input);
      return { channel: channel({ unreadCount: 0 }) };
    },
    setChannelUnread: async () => ({ channel: phoneV7ManualUnread }),
  });
  controllerA.onChannelOpen("channel-1", base);
  const tokenA = controllerA.beginMainMessageSend({
    anchor: buildUnreadAnchor(base, currentUserId),
    channel: base,
    channelId: "channel-1",
  });
  const acceptedA = controllerA.completeMainMessageSend({
    anchor: buildUnreadAnchor(base, currentUserId),
    channel: base,
    channelId: "channel-1",
    responseChannel: phoneV7ManualUnread,
    sentMessage: message({ authorUserId: currentUserId, createdAt: "2026-07-11T00:04:00.000Z", id: "m-4" }),
    token: tokenA,
  });
  assert.equal(acceptedA, false);
  assert.equal(controllerA.isManualUnreadSuppressed("channel-1"), true);
  assert.equal(readsA.length, 0);

  // Experiment B: auto-read HTTP response itself carries concurrent higher-version manual unread.
  const readsB: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  let manualUnreadNotified = 0;
  const controllerB = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      readsB.push(input);
      return { channel: phoneV7ManualUnread };
    },
    onManualUnreadConfirmed: () => { manualUnreadNotified += 1; },
    setChannelUnread: async () => ({ channel: phoneV7ManualUnread }),
  });
  controllerB.onChannelOpen("channel-1", base);
  controllerB.commitReadTarget(
    {
      baselineLastViewedAt: "2026-07-11T00:00:00.000Z",
      baselineMainMentionCount: 0,
      baselineUnreadCount: 3,
      channelId: "channel-1",
      clearsAllMainUnread: false,
      clearsThreads: false,
      coveredUnreadCount: 1,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 2,
      targetCreatedAt: "2026-07-11T00:01:00.000Z",
      targetMessageId: "m-1",
    },
    { immediate: true },
  );
  await flushMicrotasks();
  assert.equal(controllerB.isManualUnreadSuppressed("channel-1"), true);
  assert.equal(manualUnreadNotified, 1);
  assert.equal(readsB.length, 1);

  // Experiment C: cold-seeded active channel via reconcileServerChannels detects external manual unread synchronously.
  const controllerC = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async () => ({ channel: channel({ unreadCount: 0 }) }),
    setChannelUnread: async () => ({ channel: phoneV7ManualUnread }),
  });
  controllerC.reconcileServerChannels([base], "channel-1");
  assert.equal(controllerC.isManualUnreadSuppressed("channel-1"), false);
  controllerC.reconcileServerChannels([phoneV7ManualUnread], "channel-1");
  assert.equal(controllerC.isManualUnreadSuppressed("channel-1"), true);
});

test("own realtime read.changed arriving before HTTP response preserves queued explicit clear-all while external manual unread still invalidates it", async () => {
  const { clock } = createFakeClock();
  setActiveAuthSessionUser(currentUserId);
  const base = channel({ unreadCount: 12 });

  const slowM3 = createDeferred<{ channel: ChatChannel }>();
  const sentReads: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  const controller = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      sentReads.push(input);
      if (input.messageId === "m-3") return slowM3.promise;
      return { channel: channel({ unreadCount: 0 }) };
    },
    setChannelUnread: async () => ({ channel: base }),
  });

  controller.onChannelOpen("channel-1", base);
  controller.commitReadTarget(
    {
      baselineLastViewedAt: "2026-07-11T00:00:00.000Z",
      baselineMainMentionCount: 0,
      baselineUnreadCount: 12,
      channelId: "channel-1",
      clearsAllMainUnread: false,
      clearsThreads: false,
      coveredUnreadCount: 3,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 9,
      targetCreatedAt: "2026-07-11T00:03:00.000Z",
      targetMessageId: "m-3",
    },
    { immediate: true },
  );
  await flushMicrotasks();

  // User clicks explicit "标记已读" while m-3 is in flight.
  const clearPromise = controller.clearChannelUnread({
    anchor: buildUnreadAnchor(base, currentUserId),
    channel: base,
    channelId: "channel-1",
  });

  // Own realtime snapshot for m-3 arrives BEFORE m-3 HTTP resolves (remaining 9, manuallyUnread=false).
  const m3Realtime = channel({
    members: base.members.map((member) => member.userId === currentUserId ? {
      ...member,
      lastReadAt: "2026-07-11T00:03:00.000Z",
      lastReadMessageId: "m-3",
      lastViewedAt: "2026-07-11T00:03:10.000Z",
      manuallyUnread: false,
    } : member),
    unreadCount: 9,
  });
  controller.reconcileServerChannel(m3Realtime);
  slowM3.resolve({ channel: m3Realtime });
  await clearPromise;
  await flushMicrotasks();

  assert.deepEqual(sentReads, [{ messageId: "m-3" }, { includeThreads: true }]);
});

test("failed send during backoff keeps backoff target hidden until timer fires and never strands queued watermark", async () => {
  const { advanceBy, clock } = createFakeClock();
  setActiveAuthSessionUser(currentUserId);
  const base = channel({ unreadCount: 12 });

  const readCalls: Array<{ deferred: ReturnType<typeof createDeferred<{ channel: ChatChannel }>>; input: { includeThreads?: boolean; messageId?: string } }> = [];
  const controller = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      const deferred = createDeferred<{ channel: ChatChannel }>();
      readCalls.push({ deferred, input });
      return deferred.promise;
    },
    setChannelUnread: async () => ({ channel: base }),
  });

  controller.onChannelOpen("channel-1", base);
  controller.commitReadTarget(
    {
      baselineLastViewedAt: "2026-07-11T00:00:00.000Z",
      baselineMainMentionCount: 0,
      baselineUnreadCount: 12,
      channelId: "channel-1",
      clearsAllMainUnread: false,
      clearsThreads: false,
      coveredUnreadCount: 3,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 9,
      targetCreatedAt: "2026-07-11T00:03:00.000Z",
      targetMessageId: "m-3",
    },
    { immediate: true },
  );
  await flushMicrotasks();

  // User focuses composer -> m-12 queued behind in-flight m-3.
  controller.commitReadTarget(
    {
      baselineLastViewedAt: "2026-07-11T00:00:00.000Z",
      baselineMainMentionCount: 0,
      baselineUnreadCount: 12,
      channelId: "channel-1",
      clearsAllMainUnread: true,
      clearsThreads: false,
      coveredUnreadCount: 12,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 0,
      targetCreatedAt: "2026-07-11T00:12:00.000Z",
      targetMessageId: "m-12",
    },
    { immediate: true },
  );

  // m-3 fails -> rolls back to 12 and starts 3000ms backoff for preserved m-12.
  readCalls[0].deferred.reject(new Error("timeout"));
  await flushMicrotasks();
  assert.equal(controller.getOptimisticEntries().has("channel-1"), false);

  // Refreshing same channel 500ms into backoff MUST NOT resurrect optimistic 0!
  await advanceBy(500);
  controller.reconcileServerChannel({ ...base });
  assert.equal(controller.getOptimisticEntries().has("channel-1"), false);

  // User tries sending during backoff and send fails -> must roll back to 12 (not fake 0!) and keep retry alive!
  const sendToken = controller.beginMainMessageSend({
    anchor: buildUnreadAnchor(base, currentUserId),
    channel: base,
    channelId: "channel-1",
    sendId: "failed-send-1",
  });
  assert.equal(controller.getOptimisticEntries().has("channel-1"), true);
  controller.failMainMessageSend("channel-1", sendToken);
  assert.equal(controller.getOptimisticEntries().has("channel-1"), false);
  assert.equal(readCalls.length, 1);

  // Remaining 2500ms elapses -> m-12 fires automatically!
  await advanceBy(2500);
  assert.equal(readCalls.length, 2);
  assert.deepEqual(readCalls[1].input, { messageId: "m-12" });
});

test("sibling sends after in-flight manual unread converge to highest message and survive early own unread realtime snapshot", async () => {
  const { clock } = createFakeClock();
  setActiveAuthSessionUser(currentUserId);
  const base = channel({ unreadCount: 3 });

  // Experiment A: UNREAD in flight -> S1 & S2 start -> S1 returns m-4, S2 returns m-6 -> both accepted, final READ is m-6!
  const unreadDeferredA = createDeferred<{ channel: ChatChannel }>();
  const readsA: Array<{ messageId?: string }> = [];
  const controllerA = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      readsA.push({ messageId: input.messageId });
      return { channel: channel({ unreadCount: 0 }) };
    },
    setChannelUnread: async () => unreadDeferredA.promise,
  });

  controllerA.onChannelOpen("channel-1", base);
  const unreadPromiseA = controllerA.markUnread("channel-1");
  await flushMicrotasks();

  const tokenS1 = controllerA.beginMainMessageSend({ anchor: buildUnreadAnchor(base, currentUserId), channel: base, channelId: "channel-1", sendId: "s1" });
  const tokenS2 = controllerA.beginMainMessageSend({ anchor: buildUnreadAnchor(base, currentUserId), channel: base, channelId: "channel-1", sendId: "s2" });

  const s1Accepted = controllerA.completeMainMessageSend({
    anchor: buildUnreadAnchor(base, currentUserId),
    channel: base,
    channelId: "channel-1",
    sentMessage: message({ authorUserId: currentUserId, createdAt: "2026-07-11T00:04:00.000Z", id: "m-4" }),
    token: tokenS1,
  });
  const s2Accepted = controllerA.completeMainMessageSend({
    anchor: buildUnreadAnchor(base, currentUserId),
    channel: base,
    channelId: "channel-1",
    sentMessage: message({ authorUserId: currentUserId, createdAt: "2026-07-11T00:06:00.000Z", id: "m-6" }),
    token: tokenS2,
  });
  assert.equal(s1Accepted, true);
  assert.equal(s2Accepted, true);

  // Experiment B combined: own UNREAD realtime snapshot arrives BEFORE UNREAD HTTP resolves!
  const ownUnreadRealtime = channel({
    members: base.members.map((member) => member.userId === currentUserId ? {
      ...member,
      lastViewedAt: "2026-07-11T00:03:50.000Z",
      manuallyUnread: true,
    } : member),
    unreadCount: 3,
  });
  controllerA.reconcileServerChannel(ownUnreadRealtime);
  assert.equal(controllerA.isManualUnreadSuppressed("channel-1"), false);

  unreadDeferredA.resolve({ channel: ownUnreadRealtime });
  await unreadPromiseA;
  await flushMicrotasks();

  assert.equal(controllerA.isManualUnreadSuppressed("channel-1"), false);
  assert.deepEqual(readsA, [{ messageId: "m-6" }]);
});

test("old-epoch read HTTP response carrying newer external manual unread cancels queued clear-all", async () => {
  const { clock } = createFakeClock();
  setActiveAuthSessionUser(currentUserId);
  const base = channel({ unreadCount: 12 });
  const slowM3 = createDeferred<{ channel: ChatChannel }>();
  const sentReads: Array<{ includeThreads?: boolean; messageId?: string }> = [];

  const controller = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      sentReads.push(input);
      if (input.messageId === "m-3") return slowM3.promise;
      return { channel: channel({ unreadCount: 0 }) };
    },
    setChannelUnread: async () => ({ channel: base }),
  });

  controller.onChannelOpen("channel-1", base);
  controller.commitReadTarget(
    {
      baselineLastViewedAt: "2026-07-11T00:00:00.000Z",
      baselineMainMentionCount: 0,
      baselineUnreadCount: 12,
      channelId: "channel-1",
      clearsAllMainUnread: false,
      clearsThreads: false,
      coveredUnreadCount: 3,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 9,
      targetCreatedAt: "2026-07-11T00:03:00.000Z",
      targetMessageId: "m-3",
    },
    { immediate: true },
  );
  await flushMicrotasks();

  // User clicks clear-all (bumps epoch 0 -> 1); meanwhile phone marks unread V15.
  const clearPromise = controller.clearChannelUnread({
    anchor: buildUnreadAnchor(base, currentUserId),
    channel: base,
    channelId: "channel-1",
  });
  const phoneV15 = channel({
    members: base.members.map((member) => member.userId === currentUserId ? {
      ...member,
      lastViewedAt: "2026-07-11T00:15:00.000Z",
      manuallyUnread: true,
    } : member),
    unreadCount: 12,
  });

  // Old-epoch m-3 HTTP response carries V15 manual unread -> must still ingest V15 and cancel clear-all!
  slowM3.resolve({ channel: phoneV15 });
  await clearPromise;
  await flushMicrotasks();

  assert.deepEqual(sentReads, [{ messageId: "m-3" }]);
  assert.equal(controller.isManualUnreadSuppressed("channel-1"), true);
  assert.equal(controller.getOptimisticEntries().has("channel-1"), false);
});

test("own unread claims at most one version: V5->V7 external update overrides send, while V5 HTTP->late V5 realtime never falsely suppresses", async () => {
  const { clock } = createFakeClock();
  setActiveAuthSessionUser(currentUserId);
  const base = channel({ unreadCount: 3 });
  const ownV5 = channel({
    members: base.members.map((member) => member.userId === currentUserId ? {
      ...member,
      lastReadAt: "2026-07-11T00:02:00.000Z",
      lastReadMessageId: "m-2",
      lastViewedAt: "2026-07-11T00:05:00.000Z",
      manuallyUnread: true,
    } : member),
    unreadCount: 1,
  });
  const phoneV7 = channel({
    members: base.members.map((member) => member.userId === currentUserId ? {
      ...member,
      lastReadAt: "2026-07-11T00:01:00.000Z",
      lastReadMessageId: "m-1",
      lastViewedAt: "2026-07-11T00:07:00.000Z",
      manuallyUnread: true,
    } : member),
    unreadCount: 2,
  });

  // Negative direction (over-claim guard): own UNREAD in flight -> own realtime V5 -> send m6 -> phone V7 -> own HTTP V5.
  const unreadDef1 = createDeferred<{ channel: ChatChannel }>();
  const reads1: Array<{ messageId?: string }> = [];
  const c1 = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      reads1.push({ messageId: input.messageId });
      return { channel: channel({ unreadCount: 0 }) };
    },
    setChannelUnread: async () => unreadDef1.promise,
  });
  c1.onChannelOpen("channel-1", base);
  const unreadP1 = c1.markUnread("channel-1");
  await flushMicrotasks();

  c1.reconcileServerChannel(ownV5);
  const token1 = c1.beginMainMessageSend({ anchor: buildUnreadAnchor(ownV5, currentUserId), channel: ownV5, channelId: "channel-1", sendId: "m6" });
  c1.completeMainMessageSend({
    anchor: buildUnreadAnchor(ownV5, currentUserId),
    channel: ownV5,
    channelId: "channel-1",
    sentMessage: message({ authorUserId: currentUserId, createdAt: "2026-07-11T00:06:00.000Z", id: "m-6" }),
    token: token1,
  });

  // Phone emits strictly newer V7 manual unread -> MUST NOT be claimed as our own V5!
  c1.reconcileServerChannel(phoneV7);
  assert.equal(c1.isManualUnreadSuppressed("channel-1"), true);

  unreadDef1.resolve({ channel: ownV5 });
  await unreadP1;
  await flushMicrotasks();
  assert.equal(reads1.length, 0);
  assert.equal(c1.isManualUnreadSuppressed("channel-1"), true);

  // Positive direction A (under-claim guard): UNREAD -> immediate clearChannelUnread -> own realtime V5 -> UNREAD HTTP V5.
  const unreadDef2 = createDeferred<{ channel: ChatChannel }>();
  const reads2: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  const c2 = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      reads2.push(input);
      return { channel: channel({ unreadCount: 0 }) };
    },
    setChannelUnread: async () => unreadDef2.promise,
  });
  c2.onChannelOpen("channel-1", base);
  const unreadP2 = c2.markUnread("channel-1");
  await flushMicrotasks();
  const clearP2 = c2.clearChannelUnread({ anchor: buildUnreadAnchor(base, currentUserId), channel: base, channelId: "channel-1" });
  c2.reconcileServerChannel(ownV5);
  unreadDef2.resolve({ channel: ownV5 });
  await Promise.all([unreadP2, clearP2]);
  await flushMicrotasks();
  assert.deepEqual(reads2, [{ includeThreads: true }]);
  assert.equal(c2.isManualUnreadSuppressed("channel-1"), false);

  // Positive direction B (late duplicate V5 realtime after V5 HTTP): UNREAD -> send m4 -> V5 HTTP -> READ m4 starts -> late V5 realtime -> V8 -> m5 auto-reads!
  const unreadDef3 = createDeferred<{ channel: ChatChannel }>();
  const readM4Def = createDeferred<{ channel: ChatChannel }>();
  const reads3: Array<{ messageId?: string }> = [];
  const c3 = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      reads3.push({ messageId: input.messageId });
      if (input.messageId === "m-4") return readM4Def.promise;
      return { channel: channel({ unreadCount: 0 }) };
    },
    setChannelUnread: async () => unreadDef3.promise,
  });
  c3.onChannelOpen("channel-1", base);
  const unreadP3 = c3.markUnread("channel-1");
  await flushMicrotasks();
  const token3 = c3.beginMainMessageSend({ anchor: buildUnreadAnchor(base, currentUserId), channel: base, channelId: "channel-1", sendId: "m4" });
  c3.completeMainMessageSend({
    anchor: buildUnreadAnchor(base, currentUserId),
    channel: base,
    channelId: "channel-1",
    sentMessage: message({ authorUserId: currentUserId, createdAt: "2026-07-11T00:04:00.000Z", id: "m-4" }),
    token: token3,
  });

  // Own V5 HTTP arrives FIRST, then READ m4 begins (inside the same pump loop), then late duplicate V5 realtime arrives!
  unreadDef3.resolve({ channel: ownV5 });
  await flushMicrotasks();
  assert.deepEqual(reads3, [{ messageId: "m-4" }]);

  c3.reconcileServerChannel(ownV5);
  assert.equal(c3.isManualUnreadSuppressed("channel-1"), false);

  readM4Def.resolve({
    channel: channel({
      members: base.members.map((member) => member.userId === currentUserId ? {
        ...member,
        lastReadAt: "2026-07-11T00:04:00.000Z",
        lastReadMessageId: "m-4",
        lastViewedAt: "2026-07-11T00:08:00.000Z",
        manuallyUnread: false,
      } : member),
      unreadCount: 0,
    }),
  });
  await unreadP3;
  await flushMicrotasks();
  assert.equal(c3.isManualUnreadSuppressed("channel-1"), false);

  c3.commitReadTarget(
    {
      baselineLastViewedAt: "2026-07-11T00:08:00.000Z",
      baselineMainMentionCount: 0,
      baselineUnreadCount: 1,
      channelId: "channel-1",
      clearsAllMainUnread: true,
      clearsThreads: false,
      coveredUnreadCount: 1,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 0,
      targetCreatedAt: "2026-07-11T00:09:00.000Z",
      targetMessageId: "m-5",
    },
    { immediate: true },
  );
  await flushMicrotasks();
  assert.deepEqual(reads3, [{ messageId: "m-4" }, { messageId: "m-5" }]);
});

test("lower-watermark send success during backoff preserves higher queued watermark timer and honest unread badge", async () => {
  const { advanceBy, clock } = createFakeClock();
  setActiveAuthSessionUser(currentUserId);
  const base = channel({ unreadCount: 12 });
  const readCalls: Array<{ deferred: ReturnType<typeof createDeferred<{ channel: ChatChannel }>>; input: { includeThreads?: boolean; messageId?: string } }> = [];

  const controller = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      const deferred = createDeferred<{ channel: ChatChannel }>();
      readCalls.push({ deferred, input });
      return deferred.promise;
    },
    setChannelUnread: async () => ({ channel: base }),
  });

  controller.onChannelOpen("channel-1", base);
  controller.commitReadTarget(
    {
      baselineLastViewedAt: "2026-07-11T00:00:00.000Z",
      baselineMainMentionCount: 0,
      baselineUnreadCount: 12,
      channelId: "channel-1",
      clearsAllMainUnread: false,
      clearsThreads: false,
      coveredUnreadCount: 3,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 9,
      targetCreatedAt: "2026-07-11T00:03:00.000Z",
      targetMessageId: "m-3",
    },
    { immediate: true },
  );
  await flushMicrotasks();

  const olderSendToken = controller.beginMainMessageSend({
    anchor: buildUnreadAnchor(base, currentUserId),
    channel: base,
    channelId: "channel-1",
    sendId: "older-send-m4",
  });
  // User sees newer m-12 while m-3 is in flight; m-3 fails -> 3000ms backoff for m-12.
  controller.commitReadTarget(
    {
      baselineLastViewedAt: "2026-07-11T00:00:00.000Z",
      baselineMainMentionCount: 0,
      baselineUnreadCount: 12,
      channelId: "channel-1",
      clearsAllMainUnread: true,
      clearsThreads: false,
      coveredUnreadCount: 12,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 0,
      targetCreatedAt: "2026-07-11T00:12:00.000Z",
      targetMessageId: "m-12",
    },
    { immediate: true },
  );
  readCalls[0].deferred.reject(new Error("transient failure"));
  await flushMicrotasks();

  // Lower-watermark m-4 send succeeds during backoff -> MUST NOT cancel m-12's backoff timer or fake 0!
  await advanceBy(100);
  controller.completeMainMessageSend({
    anchor: buildUnreadAnchor(base, currentUserId),
    channel: base,
    channelId: "channel-1",
    sentMessage: message({ authorUserId: currentUserId, createdAt: "2026-07-11T00:04:00.000Z", id: "m-4" }),
    token: olderSendToken,
  });
  assert.equal(controller.getOptimisticEntries().has("channel-1"), false);
  assert.equal(readCalls.length, 1);

  await advanceBy(2899);
  assert.equal(readCalls.length, 1);
  await advanceBy(1);
  assert.equal(readCalls.length, 2);
  assert.deepEqual(readCalls[1].input, { messageId: "m-12" });
});

test("queued explicit clear-all keeps sidebar and anchor optimistically at 0 when earlier partial read realtime arrives", async () => {
  const { clock } = createFakeClock();
  setActiveAuthSessionUser(currentUserId);
  const base = channel({ unreadCount: 12 });
  const slowM3 = createDeferred<{ channel: ChatChannel }>();

  const controller = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      if (input.messageId === "m-3") return slowM3.promise;
      return { channel: channel({ unreadCount: 0 }) };
    },
    setChannelUnread: async () => ({ channel: base }),
  });

  controller.onChannelOpen("channel-1", base);
  controller.commitReadTarget(
    {
      baselineLastViewedAt: "2026-07-11T00:00:00.000Z",
      baselineMainMentionCount: 0,
      baselineUnreadCount: 12,
      channelId: "channel-1",
      clearsAllMainUnread: false,
      clearsThreads: false,
      coveredUnreadCount: 3,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 9,
      targetCreatedAt: "2026-07-11T00:03:00.000Z",
      targetMessageId: "m-3",
    },
    { immediate: true },
  );
  await flushMicrotasks();

  const clearPromise = controller.clearChannelUnread({
    anchor: buildUnreadAnchor(base, currentUserId),
    channel: base,
    channelId: "channel-1",
  });

  const m3Realtime = channel({
    members: base.members.map((member) => member.userId === currentUserId ? {
      ...member,
      lastReadAt: "2026-07-11T00:03:00.000Z",
      lastReadMessageId: "m-3",
      lastViewedAt: "2026-07-11T00:03:10.000Z",
      manuallyUnread: false,
    } : member),
    unreadCount: 9,
  });

  // First commit BEFORE reconcileServerChannel runs -> MUST stay 0!
  const beforeReconcileEntry = controller.getOptimisticEntries().get("channel-1");
  assert.equal(projectChannelWithOptimisticRead(m3Realtime, beforeReconcileEntry, currentUserId).unreadCount, 0);
  assert.equal(projectUnreadAnchorWithOptimisticRead(buildUnreadAnchor(m3Realtime, currentUserId), beforeReconcileEntry), null);

  // After reconcileServerChannel -> MUST still stay 0 while waiting 2s for slow m-3 HTTP!
  controller.reconcileServerChannel(m3Realtime);
  const afterReconcileEntry = controller.getOptimisticEntries().get("channel-1");
  assert.equal(projectChannelWithOptimisticRead(m3Realtime, afterReconcileEntry, currentUserId).unreadCount, 0);
  assert.equal(projectUnreadAnchorWithOptimisticRead(buildUnreadAnchor(m3Realtime, currentUserId), afterReconcileEntry), null);

  slowM3.resolve({ channel: m3Realtime });
  await clearPromise;
});

test("direct V7 external manual unread skipping V5 and server re-read race both revoke tentative claim on send and clear-all", async () => {
  const { clock } = createFakeClock();
  setActiveAuthSessionUser(currentUserId);
  const base = channel({
    members: channel().members.map((member) => member.userId === currentUserId ? {
      ...member,
      lastReadAt: "2026-07-11T00:03:00.000Z",
      lastReadMessageId: "m-3",
      lastViewedAt: "2026-07-11T00:03:00.000Z",
      manuallyUnread: false,
    } : member),
    unreadCount: 0,
  });
  const ownV5 = channel({
    members: base.members.map((member) => member.userId === currentUserId ? {
      ...member,
      lastReadAt: "2026-07-11T00:02:00.000Z",
      lastReadMessageId: "m-2",
      lastViewedAt: "2026-07-11T00:05:00.000Z",
      manuallyUnread: true,
    } : member),
    unreadCount: 1,
  });
  const phoneV7 = channel({
    members: base.members.map((member) => member.userId === currentUserId ? {
      ...member,
      lastReadAt: "2026-07-11T00:01:00.000Z",
      lastReadMessageId: "m-1",
      lastViewedAt: "2026-07-11T00:07:00.000Z",
      manuallyUnread: true,
    } : member),
    unreadCount: 2,
  });

  // Case 1: UNREAD -> SEND m4 -> direct V7 realtime (skipping V5!) -> V5 HTTP (no readStateVersion) => NO READ m4!
  const unreadDef1 = createDeferred<{ channel: ChatChannel }>();
  const reads1: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  const c1 = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      reads1.push(input);
      return { channel: channel({ unreadCount: 0 }) };
    },
    setChannelUnread: async () => unreadDef1.promise,
  });
  c1.onChannelOpen("channel-1", base);
  const unreadP1 = c1.markUnread("channel-1");
  await flushMicrotasks();
  const token1 = c1.beginMainMessageSend({ anchor: buildUnreadAnchor(base, currentUserId), channel: base, channelId: "channel-1", sendId: "m4" });
  c1.completeMainMessageSend({
    anchor: buildUnreadAnchor(base, currentUserId),
    channel: base,
    channelId: "channel-1",
    sentMessage: message({ authorUserId: currentUserId, createdAt: "2026-07-11T00:04:00.000Z", id: "m-4" }),
    token: token1,
  });
  c1.reconcileServerChannel(phoneV7);
  unreadDef1.resolve({ channel: ownV5 });
  await unreadP1;
  await flushMicrotasks();
  assert.equal(reads1.length, 0);
  assert.equal(c1.isManualUnreadSuppressed("channel-1"), true);

  // Case 2: UNREAD -> CLEAR ALL -> direct V7 realtime (skipping V5!) -> V5 HTTP => NO READ all!
  const unreadDef2 = createDeferred<{ channel: ChatChannel }>();
  const reads2: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  const c2 = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      reads2.push(input);
      return { channel: channel({ unreadCount: 0 }) };
    },
    setChannelUnread: async () => unreadDef2.promise,
  });
  c2.onChannelOpen("channel-1", base);
  const unreadP2 = c2.markUnread("channel-1");
  await flushMicrotasks();
  const clearP2 = c2.clearChannelUnread({ anchor: buildUnreadAnchor(base, currentUserId), channel: base, channelId: "channel-1" });
  c2.reconcileServerChannel(phoneV7);
  unreadDef2.resolve({ channel: ownV5 });
  await Promise.all([unreadP2, clearP2]);
  await flushMicrotasks();
  assert.equal(reads2.length, 0);
  assert.equal(c2.isManualUnreadSuppressed("channel-1"), true);
  assert.equal(c2.getOptimisticEntries().has("channel-1"), false);

  // Case 3: Server post-tx re-read race -> HTTP returns { channel: phoneV7, readStateVersion: V5 } => NO READ all!
  const unreadDef3 = createDeferred<{ channel: ChatChannel; readStateVersion: string }>();
  const reads3: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  const c3 = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      reads3.push(input);
      return { channel: channel({ unreadCount: 0 }) };
    },
    setChannelUnread: async () => unreadDef3.promise,
  });
  c3.onChannelOpen("channel-1", base);
  const unreadP3 = c3.markUnread("channel-1");
  await flushMicrotasks();
  const clearP3 = c3.clearChannelUnread({ anchor: buildUnreadAnchor(base, currentUserId), channel: base, channelId: "channel-1" });
  unreadDef3.resolve({ channel: phoneV7, readStateVersion: "2026-07-11T00:05:00.000Z" });
  await Promise.all([unreadP3, clearP3]);
  await flushMicrotasks();
  assert.equal(reads3.length, 0);
  assert.equal(c3.isManualUnreadSuppressed("channel-1"), true);
});

test("markUnread HTTP failure respects realtime confirmation, definite 4xx rejection, and reconciliation truth", async () => {
  const { clock } = createFakeClock();
  setActiveAuthSessionUser(currentUserId);
  const base = channel({
    members: channel().members.map((member) => member.userId === currentUserId ? {
      ...member,
      lastReadAt: "2026-07-11T00:03:00.000Z",
      lastReadMessageId: "m-3",
      lastViewedAt: "2026-07-11T00:03:00.000Z",
      manuallyUnread: false,
    } : member),
    unreadCount: 0,
  });
  const confirmedV5 = channel({
    members: base.members.map((member) => member.userId === currentUserId ? {
      ...member,
      lastReadAt: "2026-07-11T00:02:00.000Z",
      lastReadMessageId: "m-2",
      lastViewedAt: "2026-07-11T00:05:00.000Z",
      manuallyUnread: true,
    } : member),
    unreadCount: 1,
  });

  // Case 1 (R5-P1-03): realtime V5 confirms manuallyUnread before HTTP fails -> stay suppressed & no error toast!
  const unreadDef1 = createDeferred<{ channel: ChatChannel }>();
  const failures1: unknown[] = [];
  const confirmed1: ChatChannel[] = [];
  const c1 = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async () => ({ channel: base }),
    onManualUnreadConfirmed: (ch) => confirmed1.push(ch),
    onManualUnreadFailed: (_channelId, err) => failures1.push(err),
    setChannelUnread: async () => unreadDef1.promise,
  });
  c1.onChannelOpen("channel-1", base);
  const p1 = c1.markUnread("channel-1");
  await flushMicrotasks();
  c1.reconcileServerChannel(confirmedV5);
  unreadDef1.reject(new Error("network drop"));
  await p1;
  assert.equal(c1.isManualUnreadSuppressed("channel-1"), true);
  assert.equal(failures1.length, 0);
  assert.equal(confirmed1.length, 1);

  // Case 2: HTTP drops before realtime arrives -> reconciler confirms V5 -> stay suppressed & no error toast!
  const failures2: unknown[] = [];
  const confirmed2: ChatChannel[] = [];
  const c2 = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async () => ({ channel: base }),
    onManualUnreadConfirmed: (ch) => confirmed2.push(ch),
    onManualUnreadFailed: (_channelId, err) => failures2.push(err),
    onReconcileChannel: async () => confirmedV5,
    setChannelUnread: async () => {
      throw new Error("timeout");
    },
  });
  c2.onChannelOpen("channel-1", base);
  await c2.markUnread("channel-1");
  assert.equal(c2.isManualUnreadSuppressed("channel-1"), true);
  assert.equal(failures2.length, 0);
  assert.equal(confirmed2.length, 1);

  // Case 3: HTTP drops -> reconciler proves server is still non-manuallyUnread -> unlock suppression & report error!
  const failures3: unknown[] = [];
  const c3 = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async () => ({ channel: base }),
    onManualUnreadFailed: (_channelId, err) => failures3.push(err),
    onReconcileChannel: async () => base,
    setChannelUnread: async () => {
      throw new Error("timeout");
    },
  });
  c3.onChannelOpen("channel-1", base);
  await c3.markUnread("channel-1");
  assert.equal(c3.isManualUnreadSuppressed("channel-1"), false);
  assert.equal(failures3.length, 1);

  // Case 4: Definite 4xx ApiError rejection -> unlock immediately without reconciliation!
  let reconcileCalls4 = 0;
  const failures4: unknown[] = [];
  const c4 = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async () => ({ channel: base }),
    onManualUnreadFailed: (_channelId, err) => failures4.push(err),
    onReconcileChannel: async () => {
      reconcileCalls4 += 1;
      return base;
    },
    setChannelUnread: async () => {
      throw new ApiError(404, "/api/chat/channels/channel-1/unread", "Not found");
    },
  });
  c4.onChannelOpen("channel-1", base);
  await c4.markUnread("channel-1");
  assert.equal(c4.isManualUnreadSuppressed("channel-1"), false);
  assert.equal(reconcileCalls4, 0);
  assert.equal(failures4.length, 1);

  // Case 5: Ambiguous failure while offline (reconciler returns null) -> stay suppressed safely!
  const failures5: unknown[] = [];
  const c5 = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async () => ({ channel: base }),
    onManualUnreadFailed: (_channelId, err) => failures5.push(err),
    onReconcileChannel: async () => null,
    setChannelUnread: async () => {
      throw new Error("offline");
    },
  });
  c5.onChannelOpen("channel-1", base);
  await c5.markUnread("channel-1");
  assert.equal(c5.isManualUnreadSuppressed("channel-1"), true);
  assert.equal(failures5.length, 1);

  // Case 6: UNREAD -> CLEAR ALL -> post-supersede V_rt -> UNREAD HTTP drops -> conservatively cancel CLEAR ALL!
  const unreadDef6 = createDeferred<{ channel: ChatChannel }>();
  const reads6: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  const c6 = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      reads6.push(input);
      return { channel: base };
    },
    setChannelUnread: async () => unreadDef6.promise,
  });
  c6.onChannelOpen("channel-1", base);
  const unreadP6 = c6.markUnread("channel-1");
  await flushMicrotasks();
  const clearP6 = c6.clearChannelUnread({ anchor: buildUnreadAnchor(base, currentUserId), channel: base, channelId: "channel-1" });
  c6.reconcileServerChannel(confirmedV5);
  unreadDef6.reject(new Error("network drop"));
  await Promise.all([unreadP6, clearP6]);
  await flushMicrotasks();
  assert.equal(reads6.length, 0);
  assert.equal(c6.isManualUnreadSuppressed("channel-1"), true);
});

test("causal intent adjudication preserves post-V7 user actions, blocks pre-V17 async-reconcile actions, and protects prior manual unread on 404", async () => {
  const { clock } = createFakeClock();
  setActiveAuthSessionUser(currentUserId);
  const base = channel({
    members: channel().members.map((member) => member.userId === currentUserId ? {
      ...member,
      lastReadAt: "2026-07-11T00:03:00.000Z",
      lastReadMessageId: "m-3",
      lastViewedAt: "2026-07-11T00:03:00.000Z",
      manuallyUnread: false,
    } : member),
    unreadCount: 0,
  });
  const ownV5 = channel({
    members: base.members.map((member) => member.userId === currentUserId ? {
      ...member,
      lastReadAt: "2026-07-11T00:02:00.000Z",
      lastReadMessageId: "m-2",
      lastViewedAt: "2026-07-11T00:05:00.000Z",
      manuallyUnread: true,
    } : member),
    unreadCount: 1,
  });
  const phoneV7 = channel({
    members: base.members.map((member) => member.userId === currentUserId ? {
      ...member,
      lastReadAt: "2026-07-11T00:01:00.000Z",
      lastReadMessageId: "m-1",
      lastViewedAt: "2026-07-11T00:07:00.000Z",
      manuallyUnread: true,
    } : member),
    unreadCount: 6,
  });

  // R6-P1-03 (Clear): UNREAD(V1) -> V7 visible -> User sees V7 and clicks CLEAR -> late V5 HTTP MUST keep CLEAR!
  const unreadDef1 = createDeferred<{ channel: ChatChannel; readStateVersion: string }>();
  const reads1: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  const c1 = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      reads1.push(input);
      return { channel: channel({ unreadCount: 0 }), readStateVersion: "2026-07-11T00:09:00.000Z" };
    },
    setChannelUnread: async () => unreadDef1.promise,
  });
  c1.onChannelOpen("channel-1", base);
  const unreadP1 = c1.markUnread("channel-1");
  await flushMicrotasks();
  c1.reconcileServerChannel(phoneV7);
  const clearP1 = c1.clearChannelUnread({ anchor: buildUnreadAnchor(phoneV7, currentUserId), channel: phoneV7, channelId: "channel-1" });
  unreadDef1.resolve({ channel: ownV5, readStateVersion: "2026-07-11T00:05:00.000Z" });
  await Promise.all([unreadP1, clearP1]);
  await flushMicrotasks();
  assert.deepEqual(reads1, [{ includeThreads: true }]);
  assert.equal(c1.isManualUnreadSuppressed("channel-1"), false);

  // R6-P1-03 (Send): UNREAD(V1) -> V7 visible -> User sees V7 and sends m6 -> late V5 HTTP MUST keep READ m6!
  const unreadDef2 = createDeferred<{ channel: ChatChannel; readStateVersion: string }>();
  const reads2: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  const c2 = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      reads2.push(input);
      return { channel: channel({ unreadCount: 0 }), readStateVersion: "2026-07-11T00:09:00.000Z" };
    },
    setChannelUnread: async () => unreadDef2.promise,
  });
  c2.onChannelOpen("channel-1", base);
  const unreadP2 = c2.markUnread("channel-1");
  await flushMicrotasks();
  c2.reconcileServerChannel(phoneV7);
  const token2 = c2.beginMainMessageSend({ anchor: buildUnreadAnchor(phoneV7, currentUserId), channel: phoneV7, channelId: "channel-1", sendId: "m6" });
  c2.completeMainMessageSend({
    anchor: buildUnreadAnchor(phoneV7, currentUserId),
    channel: phoneV7,
    channelId: "channel-1",
    sentMessage: message({ authorUserId: currentUserId, createdAt: "2026-07-11T00:08:00.000Z", id: "m-6" }),
    token: token2,
  });
  unreadDef2.resolve({ channel: ownV5, readStateVersion: "2026-07-11T00:05:00.000Z" });
  await unreadP2;
  await flushMicrotasks();
  assert.deepEqual(reads2, [{ messageId: "m-6" }]);
  assert.equal(c2.isManualUnreadSuppressed("channel-1"), false);

  // R6-P1-02 (Exp A - Clear during async reconcile): UNREAD -> HTTP drops -> reconcile starts -> CLEAR(V1) -> external V7 -> reconcile returns V7 => MUST cancel CLEAR!
  const unreadDef3 = createDeferred<{ channel: ChatChannel }>();
  const reconcileDef3 = createDeferred<ChatChannel | null>();
  const reads3: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  const c3 = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      reads3.push(input);
      return { channel: channel({ unreadCount: 0 }) };
    },
    onReconcileChannel: async () => reconcileDef3.promise,
    setChannelUnread: async () => unreadDef3.promise,
  });
  c3.onChannelOpen("channel-1", base);
  const unreadP3 = c3.markUnread("channel-1");
  await flushMicrotasks();
  unreadDef3.reject(new Error("disconnect"));
  await flushMicrotasks();
  const clearP3 = c3.clearChannelUnread({ anchor: buildUnreadAnchor(base, currentUserId), channel: base, channelId: "channel-1" });
  c3.reconcileServerChannel(phoneV7);
  reconcileDef3.resolve(phoneV7);
  await Promise.all([unreadP3, clearP3]);
  await flushMicrotasks();
  assert.equal(reads3.length, 0);
  assert.equal(c3.isManualUnreadSuppressed("channel-1"), true);

  // R6-P1-02 (Exp B - Send during async reconcile): UNREAD -> HTTP drops -> reconcile starts -> SEND m13(V1) -> external V7 -> reconcile returns V7 => MUST cancel READ m13!
  const unreadDef4 = createDeferred<{ channel: ChatChannel }>();
  const reconcileDef4 = createDeferred<ChatChannel | null>();
  const reads4: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  const c4 = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      reads4.push(input);
      return { channel: channel({ unreadCount: 0 }) };
    },
    onReconcileChannel: async () => reconcileDef4.promise,
    setChannelUnread: async () => unreadDef4.promise,
  });
  c4.onChannelOpen("channel-1", base);
  const unreadP4 = c4.markUnread("channel-1");
  await flushMicrotasks();
  unreadDef4.reject(new Error("disconnect"));
  await flushMicrotasks();
  const token4 = c4.beginMainMessageSend({ anchor: buildUnreadAnchor(base, currentUserId), channel: base, channelId: "channel-1", sendId: "m13" });
  c4.completeMainMessageSend({
    anchor: buildUnreadAnchor(base, currentUserId),
    channel: base,
    channelId: "channel-1",
    sentMessage: message({ authorUserId: currentUserId, createdAt: "2026-07-11T00:08:00.000Z", id: "m-13" }),
    token: token4,
  });
  c4.reconcileServerChannel(phoneV7);
  reconcileDef4.resolve(phoneV7);
  await unreadP4;
  await flushMicrotasks();
  assert.equal(reads4.length, 0);
  assert.equal(c4.isManualUnreadSuppressed("channel-1"), true);

  // R6-P2-01: First markUnread(m-10) succeeds -> second markUnread(m-11) returns 404 => MUST keep first manual-unread suppression!
  let unreadCallCount5 = 0;
  const failures5: unknown[] = [];
  const c5 = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async () => ({ channel: base }),
    onManualUnreadFailed: (_channelId, err) => failures5.push(err),
    setChannelUnread: async () => {
      unreadCallCount5 += 1;
      if (unreadCallCount5 === 1) return { channel: ownV5, readStateVersion: "2026-07-11T00:05:00.000Z" };
      throw new ApiError(404, "/api/chat/channels/channel-1/unread", "Message deleted");
    },
  });
  c5.onChannelOpen("channel-1", base);
  await c5.markUnread("channel-1", "m-10");
  assert.equal(c5.isManualUnreadSuppressed("channel-1"), true);
  await c5.markUnread("channel-1", "m-11");
  assert.equal(failures5.length, 1);
  assert.equal(c5.isManualUnreadSuppressed("channel-1"), true);
});

test("unverified claimed manual unread blocks passive auto-sampling and overlapping markUnread preserves first confirmed protection", async () => {
  const { clock } = createFakeClock();
  setActiveAuthSessionUser(currentUserId);
  const base = channel({
    members: channel().members.map((member) => member.userId === currentUserId ? {
      ...member,
      lastReadAt: "2026-07-11T00:03:00.000Z",
      lastReadMessageId: "m-3",
      lastViewedAt: "2026-07-11T00:03:00.000Z",
      manuallyUnread: false,
    } : member),
    unreadCount: 0,
  });
  const ownV15 = channel({
    members: base.members.map((member) => member.userId === currentUserId ? {
      ...member,
      lastReadAt: "2026-07-11T00:02:00.000Z",
      lastReadMessageId: "m-2",
      lastViewedAt: "2026-07-11T00:15:00.000Z",
      manuallyUnread: true,
    } : member),
    unreadCount: 3,
  });
  const phoneV17 = channel({
    members: base.members.map((member) => member.userId === currentUserId ? {
      ...member,
      lastReadAt: "2026-07-11T00:01:00.000Z",
      lastReadMessageId: "m-1",
      lastViewedAt: "2026-07-11T00:17:00.000Z",
      manuallyUnread: true,
    } : member),
    unreadCount: 11,
  });

  // R7-P1-01 (async reconcile + visible V17): passive commitReadTarget(m-3, baseline=V17) MUST be blocked!
  const unreadDef1 = createDeferred<{ channel: ChatChannel }>();
  const reconcileDef1 = createDeferred<ChatChannel | null>();
  const reads1: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  const c1 = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      reads1.push(input);
      return { channel: base };
    },
    onReconcileChannel: async () => reconcileDef1.promise,
    setChannelUnread: async () => unreadDef1.promise,
  });
  c1.onChannelOpen("channel-1", base);
  const unreadP1 = c1.markUnread("channel-1");
  await flushMicrotasks();
  unreadDef1.reject(new Error("disconnect"));
  await flushMicrotasks();
  const clearP1 = c1.clearChannelUnread({ anchor: buildUnreadAnchor(base, currentUserId), channel: base, channelId: "channel-1" });
  c1.reconcileServerChannel(phoneV17);
  // Simulate React useLayoutEffect attempting passive auto-read sample on V17!
  c1.commitReadTarget(
    {
      baselineLastViewedAt: "2026-07-11T00:17:00.000Z",
      baselineMainMentionCount: 0,
      baselineUnreadCount: 11,
      channelId: "channel-1",
      clearsAllMainUnread: false,
      clearsThreads: false,
      coveredUnreadCount: 2,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 9,
      targetCreatedAt: "2026-07-11T00:03:00.000Z",
      targetMessageId: "m-3",
    },
    { immediate: true },
  );
  reconcileDef1.resolve(phoneV17);
  await Promise.all([unreadP1, clearP1]);
  await flushMicrotasks();
  assert.equal(reads1.length, 0);
  assert.equal(c1.isManualUnreadSuppressed("channel-1"), true);

  // R7-P1-01 (HTTP success + visible V17): passive commitReadTarget(m-12, baseline=V17) MUST be blocked!
  const unreadDef2 = createDeferred<{ channel: ChatChannel; readStateVersion: string }>();
  const reads2: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  const c2 = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      reads2.push(input);
      return { channel: base };
    },
    setChannelUnread: async () => unreadDef2.promise,
  });
  c2.onChannelOpen("channel-1", base);
  const unreadP2 = c2.markUnread("channel-1");
  await flushMicrotasks();
  const clearP2 = c2.clearChannelUnread({ anchor: buildUnreadAnchor(base, currentUserId), channel: base, channelId: "channel-1" });
  c2.reconcileServerChannel(phoneV17);
  c2.commitReadTarget(
    {
      baselineLastViewedAt: "2026-07-11T00:17:00.000Z",
      baselineMainMentionCount: 0,
      baselineUnreadCount: 11,
      channelId: "channel-1",
      clearsAllMainUnread: true,
      clearsThreads: false,
      coveredUnreadCount: 11,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 0,
      targetCreatedAt: "2026-07-11T00:12:00.000Z",
      targetMessageId: "m-12",
    },
    { immediate: true },
  );
  unreadDef2.resolve({ channel: ownV15, readStateVersion: "2026-07-11T00:15:00.000Z" });
  await Promise.all([unreadP2, clearP2]);
  await flushMicrotasks();
  assert.equal(reads2.length, 0);
  assert.equal(c2.isManualUnreadSuppressed("channel-1"), true);

  // R7-P2-01 (overlapping markUnread m-10 then m-11): m-10 succeeds V15, m-11 returns 404 => MUST keep m-10 protection!
  const unread1Def = createDeferred<{ channel: ChatChannel; readStateVersion: string }>();
  const unread2Def = createDeferred<{ channel: ChatChannel; readStateVersion: string }>();
  const reads3: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  const failures3: unknown[] = [];
  let unreadReqIndex = 0;
  const c3 = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      reads3.push(input);
      return { channel: base };
    },
    onManualUnreadFailed: (_channelId, err) => failures3.push(err),
    setChannelUnread: async () => {
      unreadReqIndex += 1;
      return unreadReqIndex === 1 ? unread1Def.promise : unread2Def.promise;
    },
  });
  c3.onChannelOpen("channel-1", base);
  const p10 = c3.markUnread("channel-1", "m-10");
  await flushMicrotasks();
  const p11 = c3.markUnread("channel-1", "m-11");
  unread1Def.resolve({ channel: ownV15, readStateVersion: "2026-07-11T00:15:00.000Z" });
  await flushMicrotasks();
  unread2Def.reject(new ApiError(404, "/api/chat/channels/channel-1/unread", "Message deleted"));
  await Promise.all([p10, p11]);
  await flushMicrotasks();
  c3.reconcileServerChannel(ownV15);
  assert.equal(failures3.length, 1);
  assert.equal(c3.isManualUnreadSuppressed("channel-1"), true);
  c3.commitReadTarget(
    {
      baselineLastViewedAt: "2026-07-11T00:15:00.000Z",
      baselineMainMentionCount: 0,
      baselineUnreadCount: 3,
      channelId: "channel-1",
      clearsAllMainUnread: true,
      clearsThreads: false,
      coveredUnreadCount: 3,
      remainingMainMentionCount: 0,
      remainingMainUnreadCount: 0,
      targetCreatedAt: "2026-07-11T00:12:00.000Z",
      targetMessageId: "m-12",
    },
    { immediate: true },
  );
  await flushMicrotasks();
  assert.equal(reads3.length, 0);
});

test("superseded markUnread still reconciles uncertain transport/5xx failures before allowing clear or send to proceed", async () => {
  const { clock } = createFakeClock();
  setActiveAuthSessionUser(currentUserId);
  const base = channel({
    members: channel().members.map((member) => member.userId === currentUserId ? {
      ...member,
      lastReadAt: "2026-07-11T00:03:00.000Z",
      lastReadMessageId: "m-3",
      lastViewedAt: "2026-07-11T00:03:00.000Z",
      manuallyUnread: false,
    } : member),
    unreadCount: 0,
  });
  const phoneV17 = channel({
    members: base.members.map((member) => member.userId === currentUserId ? {
      ...member,
      lastReadAt: "2026-07-11T00:01:00.000Z",
      lastReadMessageId: "m-1",
      lastViewedAt: "2026-07-11T00:17:00.000Z",
      manuallyUnread: true,
    } : member),
    unreadCount: 6,
  });

  // R8-P1-04 Repro A: UNREAD -> CLEAR -> phone writes V17 (no realtime yet) -> UNREAD HTTP drops => MUST reconcile V17 & cancel CLEAR!
  const unreadDefA = createDeferred<{ channel: ChatChannel }>();
  const readsA: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  let reconcileCallsA = 0;
  const cA = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      readsA.push(input);
      return { channel: base };
    },
    onReconcileChannel: async () => {
      reconcileCallsA += 1;
      return phoneV17;
    },
    setChannelUnread: async () => unreadDefA.promise,
  });
  cA.onChannelOpen("channel-1", base);
  const unreadPA = cA.markUnread("channel-1");
  await flushMicrotasks();
  const clearPA = cA.clearChannelUnread({ anchor: buildUnreadAnchor(base, currentUserId), channel: base, channelId: "channel-1" });
  unreadDefA.reject(new Error("disconnect"));
  await Promise.all([unreadPA, clearPA]);
  await flushMicrotasks();
  assert.equal(reconcileCallsA, 1);
  assert.equal(readsA.length, 0);
  assert.equal(cA.isManualUnreadSuppressed("channel-1"), true);

  // R8-P1-04 Repro B: UNREAD -> SEND m13 -> phone writes V17 -> UNREAD HTTP 503 => MUST reconcile V17 & cancel READ m13!
  const unreadDefB = createDeferred<{ channel: ChatChannel }>();
  const readsB: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  let reconcileCallsB = 0;
  const cB = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      readsB.push(input);
      return { channel: base };
    },
    onReconcileChannel: async () => {
      reconcileCallsB += 1;
      return phoneV17;
    },
    setChannelUnread: async () => unreadDefB.promise,
  });
  cB.onChannelOpen("channel-1", base);
  const unreadPB = cB.markUnread("channel-1");
  await flushMicrotasks();
  const tokenB = cB.beginMainMessageSend({ anchor: buildUnreadAnchor(base, currentUserId), channel: base, channelId: "channel-1", sendId: "m13" });
  cB.completeMainMessageSend({
    anchor: buildUnreadAnchor(base, currentUserId),
    channel: base,
    channelId: "channel-1",
    sentMessage: message({ authorUserId: currentUserId, createdAt: "2026-07-11T00:08:00.000Z", id: "m-13" }),
    token: tokenB,
  });
  unreadDefB.reject(new ApiError(503, "/api/chat/channels/channel-1/unread", "Service unavailable"));
  await unreadPB;
  await flushMicrotasks();
  assert.equal(reconcileCallsB, 1);
  assert.equal(readsB.length, 0);
  assert.equal(cB.isManualUnreadSuppressed("channel-1"), true);

  // Positive reverse: UNREAD -> CLEAR -> UNREAD HTTP drops -> reconciler proves server is still at base (not manuallyUnread) => CLEAR runs!
  const unreadDefC = createDeferred<{ channel: ChatChannel }>();
  const readsC: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  let reconcileCallsC = 0;
  const cC = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      readsC.push(input);
      return { channel: base };
    },
    onReconcileChannel: async () => {
      reconcileCallsC += 1;
      return base;
    },
    setChannelUnread: async () => unreadDefC.promise,
  });
  cC.onChannelOpen("channel-1", base);
  const unreadPC = cC.markUnread("channel-1");
  await flushMicrotasks();
  const clearPC = cC.clearChannelUnread({ anchor: buildUnreadAnchor(base, currentUserId), channel: base, channelId: "channel-1" });
  unreadDefC.reject(new Error("disconnect"));
  await Promise.all([unreadPC, clearPC]);
  await flushMicrotasks();
  assert.equal(reconcileCallsC, 1);
  assert.deepEqual(readsC, [{ includeThreads: true }]);
  assert.equal(cC.isManualUnreadSuppressed("channel-1"), false);

  // Definite 4xx rejection when superseded skips redundant reconcile and lets CLEAR run immediately.
  const unreadDefD = createDeferred<{ channel: ChatChannel }>();
  const readsD: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  let reconcileCallsD = 0;
  const cD = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      readsD.push(input);
      return { channel: base };
    },
    onReconcileChannel: async () => {
      reconcileCallsD += 1;
      return phoneV17;
    },
    setChannelUnread: async () => unreadDefD.promise,
  });
  cD.onChannelOpen("channel-1", base);
  const unreadPD = cD.markUnread("channel-1");
  await flushMicrotasks();
  const clearPD = cD.clearChannelUnread({ anchor: buildUnreadAnchor(base, currentUserId), channel: base, channelId: "channel-1" });
  unreadDefD.reject(new ApiError(404, "/api/chat/channels/channel-1/unread", "Not found"));
  await Promise.all([unreadPD, clearPD]);
  await flushMicrotasks();
  assert.equal(reconcileCallsD, 0);
  assert.deepEqual(readsD, [{ includeThreads: true }]);
});

test("failed or unavailable reconciliation after uncertain markUnread failure conservatively blocks superseded clear/send and detects newer V17 after V15", async () => {
  const { clock } = createFakeClock();
  setActiveAuthSessionUser(currentUserId);
  const base = channel({
    members: channel().members.map((member) => member.userId === currentUserId ? {
      ...member,
      lastReadAt: "2026-07-11T00:03:00.000Z",
      lastReadMessageId: "m-3",
      lastViewedAt: "2026-07-11T00:03:00.000Z",
      manuallyUnread: false,
    } : member),
    unreadCount: 0,
  });
  const ownV15 = channel({
    members: base.members.map((member) => member.userId === currentUserId ? {
      ...member,
      lastReadAt: "2026-07-11T00:02:00.000Z",
      lastReadMessageId: "m-2",
      lastViewedAt: "2026-07-11T00:15:00.000Z",
      manuallyUnread: true,
    } : member),
    unreadCount: 1,
  });
  const phoneV17 = channel({
    members: base.members.map((member) => member.userId === currentUserId ? {
      ...member,
      lastReadAt: "2026-07-11T00:01:00.000Z",
      lastReadMessageId: "m-1",
      lastViewedAt: "2026-07-11T00:17:00.000Z",
      manuallyUnread: true,
    } : member),
    unreadCount: 6,
  });

  // R9-P1-03 Exp A1 (CLEAR + reconcile returns null): conservatively cancel CLEAR & clear optimistic 0!
  const unreadDefA1 = createDeferred<{ channel: ChatChannel }>();
  const readsA1: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  let reconcileCallsA1 = 0;
  const cA1 = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      readsA1.push(input);
      return { channel: base };
    },
    onReconcileChannel: async () => {
      reconcileCallsA1 += 1;
      return null;
    },
    setChannelUnread: async () => unreadDefA1.promise,
  });
  cA1.onChannelOpen("channel-1", base);
  const pA1 = cA1.markUnread("channel-1");
  await flushMicrotasks();
  const clearPA1 = cA1.clearChannelUnread({ anchor: buildUnreadAnchor(base, currentUserId), channel: base, channelId: "channel-1" });
  unreadDefA1.reject(new Error("disconnect"));
  await Promise.all([pA1, clearPA1]);
  await flushMicrotasks();
  assert.equal(reconcileCallsA1, 1);
  assert.equal(readsA1.length, 0);
  assert.equal(cA1.isManualUnreadSuppressed("channel-1"), true);
  assert.equal(cA1.getOptimisticEntries().has("channel-1"), false);

  // R9-P1-03 Exp A2 (SEND m13 + reconcile throws): conservatively cancel READ m13!
  const unreadDefA2 = createDeferred<{ channel: ChatChannel }>();
  const readsA2: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  const cA2 = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      readsA2.push(input);
      return { channel: base };
    },
    onReconcileChannel: async () => {
      throw new Error("bootstrap offline");
    },
    setChannelUnread: async () => unreadDefA2.promise,
  });
  cA2.onChannelOpen("channel-1", base);
  const pA2 = cA2.markUnread("channel-1");
  await flushMicrotasks();
  const tokenA2 = cA2.beginMainMessageSend({ anchor: buildUnreadAnchor(base, currentUserId), channel: base, channelId: "channel-1", sendId: "m13" });
  cA2.completeMainMessageSend({
    anchor: buildUnreadAnchor(base, currentUserId),
    channel: base,
    channelId: "channel-1",
    sentMessage: message({ authorUserId: currentUserId, createdAt: "2026-07-11T00:08:00.000Z", id: "m-13" }),
    token: tokenA2,
  });
  unreadDefA2.reject(new Error("disconnect"));
  await pA2;
  await flushMicrotasks();
  assert.equal(readsA2.length, 0);
  assert.equal(cA2.isManualUnreadSuppressed("channel-1"), true);

  // R9-P1-03 Exp B (subscriber unmounts before UNREAD HTTP drops -> uses session fallback or cancels conservatively):
  const unreadDefB = createDeferred<{ channel: ChatChannel }>();
  const readsB: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  let fallbackReconcileB = 0;
  const cB = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      readsB.push(input);
      return { channel: base };
    },
    onReconcileChannel: async () => {
      fallbackReconcileB += 1;
      return phoneV17;
    },
    setChannelUnread: async () => unreadDefB.promise,
  });
  const unsubB = cB.subscribe({
    onReconcileChannel: async () => base,
  });
  cB.onChannelOpen("channel-1", base);
  const pB = cB.markUnread("channel-1");
  await flushMicrotasks();
  const clearPB = cB.clearChannelUnread({ anchor: buildUnreadAnchor(base, currentUserId), channel: base, channelId: "channel-1" });
  unsubB();
  unreadDefB.reject(new Error("disconnect"));
  await Promise.all([pB, clearPB]);
  await flushMicrotasks();
  assert.equal(fallbackReconcileB, 1);
  assert.equal(readsB.length, 0);
  assert.equal(cB.isManualUnreadSuppressed("channel-1"), true);

  // R9-P1-03 Exp C (UNREAD -> V15 rt -> CLEAR(V15) -> phone writes V17 -> UNREAD HTTP drops -> reconcile discovers V17 & cancels CLEAR!):
  const unreadDefC = createDeferred<{ channel: ChatChannel }>();
  const readsC: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  let reconcileCallsC = 0;
  const cC = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      readsC.push(input);
      return { channel: base };
    },
    onReconcileChannel: async () => {
      reconcileCallsC += 1;
      return phoneV17;
    },
    setChannelUnread: async () => unreadDefC.promise,
  });
  cC.onChannelOpen("channel-1", base);
  const pC = cC.markUnread("channel-1");
  await flushMicrotasks();
  cC.reconcileServerChannel(ownV15);
  const clearPC = cC.clearChannelUnread({ anchor: buildUnreadAnchor(ownV15, currentUserId), channel: ownV15, channelId: "channel-1" });
  unreadDefC.reject(new Error("disconnect"));
  await Promise.all([pC, clearPC]);
  await flushMicrotasks();
  assert.equal(reconcileCallsC, 1);
  assert.equal(readsC.length, 0);
  assert.equal(cC.isManualUnreadSuppressed("channel-1"), true);

  // Reverse of Exp C: UNREAD -> V15 rt -> CLEAR(V15) -> UNREAD HTTP drops -> reconcile confirms still V15 => CLEAR runs!
  const unreadDefC2 = createDeferred<{ channel: ChatChannel }>();
  const readsC2: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  const cC2 = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      readsC2.push(input);
      return { channel: base };
    },
    onReconcileChannel: async () => ownV15,
    setChannelUnread: async () => unreadDefC2.promise,
  });
  cC2.onChannelOpen("channel-1", base);
  const pC2 = cC2.markUnread("channel-1");
  await flushMicrotasks();
  cC2.reconcileServerChannel(ownV15);
  const clearPC2 = cC2.clearChannelUnread({ anchor: buildUnreadAnchor(ownV15, currentUserId), channel: ownV15, channelId: "channel-1" });
  unreadDefC2.reject(new Error("disconnect"));
  await Promise.all([pC2, clearPC2]);
  await flushMicrotasks();
  assert.deepEqual(readsC2, [{ includeThreads: true }]);
  assert.equal(cC2.isManualUnreadSuppressed("channel-1"), false);
});

test("definite 404 adjudicates external V17, in-flight pending send tokens are revoked on V17 or failed reconcile, and HTTP 408 triggers conservative reconcile", async () => {
  const { clock } = createFakeClock();
  setActiveAuthSessionUser(currentUserId);
  const base = channel({
    members: channel().members.map((member) => member.userId === currentUserId ? {
      ...member,
      lastReadAt: "2026-07-11T00:05:00.000Z",
      lastReadMessageId: "m5",
      lastViewedAt: "2026-07-11T00:10:00.000Z",
      manuallyUnread: false,
    } : member),
    unreadCount: 0,
  });
  const externalV17 = channel({
    members: channel().members.map((member) => member.userId === currentUserId ? {
      ...member,
      lastReadAt: "2026-07-11T00:02:00.000Z",
      lastReadMessageId: "m2",
      lastViewedAt: "2026-07-11T00:17:00.000Z",
      manuallyUnread: true,
    } : member),
    unreadCount: 3,
  });
  const sentMsg = message({ createdAt: "2026-07-11T00:13:00.000Z", id: "m13", authorUserId: currentUserId });

  // R10-P1-01 (CLEAR & SEND): UNREAD m3 -> CLEAR(V10) -> realtime V17 -> UNREAD returns 404 => V17 proven external, revokes CLEAR without extra bootstrap!
  const unreadDef1 = createDeferred<{ channel: ChatChannel }>();
  const reads1: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  let reconcileCalls1 = 0;
  const c1 = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      reads1.push(input);
      return { channel: base };
    },
    onReconcileChannel: async () => {
      reconcileCalls1 += 1;
      return externalV17;
    },
    setChannelUnread: async () => unreadDef1.promise,
  });
  c1.onChannelOpen("channel-1", base);
  const p1 = c1.markUnread("channel-1", "m3");
  await flushMicrotasks();
  const clearP1 = c1.clearChannelUnread({ anchor: buildUnreadAnchor(base, currentUserId), channel: base, channelId: "channel-1" });
  c1.reconcileServerChannel(externalV17);
  unreadDef1.reject(new ApiError(404, "/api/chat/channels/channel-1/unread", "message not found"));
  await Promise.all([p1, clearP1]);
  await flushMicrotasks();
  assert.equal(reconcileCalls1, 0);
  assert.equal(reads1.length, 0);
  assert.equal(c1.isManualUnreadSuppressed("channel-1"), true);

  // R10-P1-01 (SEND variant): UNREAD m3 -> completed SEND m13(V10) -> realtime V17 -> 404 => revokes queued READ m13!
  const unreadDef1b = createDeferred<{ channel: ChatChannel }>();
  const reads1b: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  const c1b = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      reads1b.push(input);
      return { channel: base };
    },
    setChannelUnread: async () => unreadDef1b.promise,
  });
  c1b.onChannelOpen("channel-1", base);
  const p1b = c1b.markUnread("channel-1", "m3");
  await flushMicrotasks();
  const tok1b = c1b.beginMainMessageSend({ anchor: buildUnreadAnchor(base, currentUserId), channel: base, channelId: "channel-1" });
  c1b.completeMainMessageSend({ anchor: buildUnreadAnchor(base, currentUserId), channel: base, channelId: "channel-1", sentMessage: sentMsg, token: tok1b });
  c1b.reconcileServerChannel(externalV17);
  unreadDef1b.reject(new ApiError(404, "/api/chat/channels/channel-1/unread", "message not found"));
  await p1b;
  await flushMicrotasks();
  assert.equal(reads1b.length, 0);
  assert.equal(c1b.isManualUnreadSuppressed("channel-1"), true);

  // R10-P1-01 positive control: UNREAD m3 -> realtime V17 -> CLEAR AFTER seeing V17 -> 404 => CLEAR preserved!
  const unreadDef1c = createDeferred<{ channel: ChatChannel }>();
  const reads1c: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  const c1c = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      reads1c.push(input);
      return { channel: base };
    },
    setChannelUnread: async () => unreadDef1c.promise,
  });
  c1c.onChannelOpen("channel-1", base);
  const p1c = c1c.markUnread("channel-1", "m3");
  await flushMicrotasks();
  c1c.reconcileServerChannel(externalV17);
  const clearP1c = c1c.clearChannelUnread({ anchor: buildUnreadAnchor(externalV17, currentUserId), channel: externalV17, channelId: "channel-1" });
  unreadDef1c.reject(new ApiError(404, "/api/chat/channels/channel-1/unread", "message not found"));
  await Promise.all([p1c, clearP1c]);
  await flushMicrotasks();
  assert.deepEqual(reads1c, [{ includeThreads: true }]);
  assert.equal(c1c.isManualUnreadSuppressed("channel-1"), false);

  // R10-P1-02 (reconcile -> V17): UNREAD -> SEND starts (still in pendingSends) -> 503 -> reconcile V17 -> SEND completes with V17 => old token revoked, zero READ m13!
  const unreadDef2a = createDeferred<{ channel: ChatChannel }>();
  const reads2a: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  const c2a = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      reads2a.push(input);
      return { channel: base };
    },
    onReconcileChannel: async () => externalV17,
    setChannelUnread: async () => unreadDef2a.promise,
  });
  c2a.onChannelOpen("channel-1", base);
  const p2a = c2a.markUnread("channel-1");
  await flushMicrotasks();
  const tok2a = c2a.beginMainMessageSend({ anchor: buildUnreadAnchor(base, currentUserId), channel: base, channelId: "channel-1" });
  unreadDef2a.reject(new ApiError(503, "/api/chat/channels/channel-1/unread", "unavailable"));
  await p2a;
  await flushMicrotasks();
  assert.equal(c2a.isManualUnreadSuppressed("channel-1"), true);
  const applied2a = c2a.completeMainMessageSend({
    anchor: buildUnreadAnchor(externalV17, currentUserId),
    channel: externalV17,
    channelId: "channel-1",
    responseChannel: externalV17,
    sentMessage: sentMsg,
    token: tok2a,
  });
  await flushMicrotasks();
  assert.equal(applied2a, false);
  assert.equal(reads2a.length, 0);
  assert.equal(c2a.isManualUnreadSuppressed("channel-1"), true);

  // R10-P1-02 (reconcile -> null): UNREAD -> SEND starts (in pendingSends) -> 503 -> reconcile null -> SEND completes => conservatively revoked!
  const unreadDef2b = createDeferred<{ channel: ChatChannel }>();
  const reads2b: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  const c2b = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      reads2b.push(input);
      return { channel: base };
    },
    onReconcileChannel: async () => null,
    setChannelUnread: async () => unreadDef2b.promise,
  });
  c2b.onChannelOpen("channel-1", base);
  const p2b = c2b.markUnread("channel-1");
  await flushMicrotasks();
  const tok2b = c2b.beginMainMessageSend({ anchor: buildUnreadAnchor(base, currentUserId), channel: base, channelId: "channel-1" });
  unreadDef2b.reject(new ApiError(503, "/api/chat/channels/channel-1/unread", "unavailable"));
  await p2b;
  await flushMicrotasks();
  const applied2b = c2b.completeMainMessageSend({
    anchor: buildUnreadAnchor(externalV17, currentUserId),
    channel: externalV17,
    channelId: "channel-1",
    responseChannel: externalV17,
    sentMessage: sentMsg,
    token: tok2b,
  });
  await flushMicrotasks();
  assert.equal(applied2b, false);
  assert.equal(reads2b.length, 0);
  assert.equal(c2b.isManualUnreadSuppressed("channel-1"), true);

  // R10-P1-02 positive control: SEND started AFTER seeing V17 survives reconcile returning V17!
  const unreadDef2c = createDeferred<{ channel: ChatChannel }>();
  const reads2c: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  const c2c = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      reads2c.push(input);
      return { channel: base };
    },
    onReconcileChannel: async () => externalV17,
    setChannelUnread: async () => unreadDef2c.promise,
  });
  c2c.onChannelOpen("channel-1", base);
  const p2c = c2c.markUnread("channel-1");
  await flushMicrotasks();
  c2c.reconcileServerChannel(externalV17);
  const tok2c = c2c.beginMainMessageSend({ anchor: buildUnreadAnchor(externalV17, currentUserId), channel: externalV17, channelId: "channel-1" });
  unreadDef2c.reject(new ApiError(503, "/api/chat/channels/channel-1/unread", "unavailable"));
  await p2c;
  await flushMicrotasks();
  const applied2c = c2c.completeMainMessageSend({
    anchor: buildUnreadAnchor(externalV17, currentUserId),
    channel: externalV17,
    channelId: "channel-1",
    responseChannel: externalV17,
    sentMessage: sentMsg,
    token: tok2c,
  });
  await flushMicrotasks();
  assert.equal(applied2c, true);
  assert.deepEqual(reads2c, [{ messageId: "m13" }]);

  // R10-P2-03: HTTP 408 timeout is treated as ambiguous failure and triggers conservative reconciliation!
  const unreadDef3 = createDeferred<{ channel: ChatChannel }>();
  const reads3: Array<{ includeThreads?: boolean; messageId?: string }> = [];
  let reconcileCalls3 = 0;
  const c3 = new ChatReadReceiptController({
    clock,
    getAuthSession: getActiveAuthSessionSnapshot,
    isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
    markChannelRead: async (_channelId, input) => {
      reads3.push(input);
      return { channel: base };
    },
    onReconcileChannel: async () => {
      reconcileCalls3 += 1;
      return externalV17;
    },
    setChannelUnread: async () => unreadDef3.promise,
  });
  c3.onChannelOpen("channel-1", base);
  const p3 = c3.markUnread("channel-1");
  await flushMicrotasks();
  const clearP3 = c3.clearChannelUnread({ anchor: buildUnreadAnchor(base, currentUserId), channel: base, channelId: "channel-1" });
  unreadDef3.reject(new ApiError(408, "/api/chat/channels/channel-1/unread", "timeout"));
  await Promise.all([p3, clearP3]);
  await flushMicrotasks();
  assert.equal(reconcileCalls3, 1);
  assert.equal(reads3.length, 0);
  assert.equal(c3.isManualUnreadSuppressed("channel-1"), true);
});

test("single incremental message never bridges disjoint historical window or creates promotable 1-message latest cache", () => {
  const mkMsg = (index: number) => message({
    createdAt: `2026-07-11T00:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000Z`,
    id: `m${index}`,
  });
  const historical = replaceFeedMessages(
    undefined,
    Array.from({ length: 79 }, (_, i) => mkMsg(i + 1)),
    80,
    { hasNewerMessages: true, hasOlderMessages: false, windowKind: "context" },
  );
  const m181 = mkMsg(181);

  // R12-P2-02: single incremental message (poll / realtime / resolved send) on empty latestWindowMessages must NOT create a promotable 1-item latest page
  const afterSingle = applyFeedMessage(historical, m181);
  assert.ok(afterSingle);
  assert.equal(afterSingle.messages.length, 79);
  assert.equal(afterSingle.messages[afterSingle.messages.length - 1]?.id, "m79");
  assert.equal(afterSingle.hasNewerMessages, true);
  assert.equal(afterSingle.latestPageSyncedMessageAt, null);
  const notPromoted = promoteReconciledLatestWindow(afterSingle);
  assert.equal(notPromoted?.messages.length, 79);
  assert.equal(notPromoted?.hasNewerMessages, true);

  // R12-P2-01: subsequent latest-window reconciliation must NOT falsely overlap m1..m79 with m102..m181
  const fullTail = Array.from({ length: 80 }, (_, i) => mkMsg(102 + i));
  const reconciled = reconcileFeedLatestWindow(afterSingle, fullTail, 80);
  assert.equal(reconciled.mergedIntoVisibleWindow, false);
  assert.equal(reconciled.snapshot.messages.length, 79);
  assert.equal(reconciled.snapshot.messages[0]?.id, "m1");
  assert.equal(reconciled.snapshot.messages[78]?.id, "m79");
  assert.equal(reconciled.snapshot.hasNewerMessages, true);
  assert.equal(reconciled.snapshot.latestWindowMessages.length, 80);

  // R18-P1-01, R22-P1-02 & R23-P1-01: a brand-new single message outside latestWindowMessages keeps
  // latestPageSyncedMessageAt intact as the full-page freshness proof while revoking direct promotion
  // (because tailLatest.createdAt > latestPageSyncedMessageAt) and blocking stale older GETs from splicing a gap.
  const editedInTail = { ...mkMsg(150), body: "edited-150", editedAt: "2026-07-11T00:08:00.000Z", updatedAt: "2026-07-11T00:08:00.000Z" };
  const afterEditOnFullTail = applyFeedMessage(reconciled.snapshot, editedInTail);
  assert.equal(afterEditOnFullTail?.latestWindowMessages.length, 80);
  const promotedEdited = promoteReconciledLatestWindow(afterEditOnFullTail);
  assert.equal(promotedEdited?.messages.find((m) => m.id === "m150")?.body, "edited-150");
  const afterNewDeltaOnFullTail = applyFeedMessage(reconciled.snapshot, mkMsg(182));
  assert.equal(afterNewDeltaOnFullTail?.latestPageSyncedMessageAt, reconciled.snapshot.latestPageSyncedMessageAt);
  assert.equal(afterNewDeltaOnFullTail?.latestWindowMessages.some((m) => m.id === "m181"), true);
  assert.equal(afterNewDeltaOnFullTail?.latestWindowMessages.some((m) => m.id === "m182"), true);
  assert.equal(promoteReconciledLatestWindow(afterNewDeltaOnFullTail), afterNewDeltaOnFullTail);
  assert.equal(afterNewDeltaOnFullTail?.hasNewerMessages, true);

  // R23-P1-01: full tail m221..m300 + single delta m301 resists stale GET m101..m180 with ZERO gap
  // and ancient delta < m221 does not pollute the synced tail.
  const deep101To179 = replaceFeedMessages(undefined, Array.from({ length: 79 }, (_, i) => mkMsg(101 + i)), 80, {
    hasNewerMessages: true,
    hasOlderMessages: true,
    windowKind: "context",
  });
  const bgTail221To300 = reconcileFeedLatestWindow(deep101To179, Array.from({ length: 80 }, (_, i) => mkMsg(221 + i)), 80).snapshot;
  const afterAncientDelta = applyFeedMessage(bgTail221To300, mkMsg(50))!;
  assert.equal(afterAncientDelta.latestWindowMessages.some((m) => m.id === "m50"), false);
  const bgTailWithM301 = applyFeedMessage(bgTail221To300, mkMsg(301))!;
  assert.equal(bgTailWithM301.latestPageSyncedMessageAt, mkMsg(300).createdAt);
  assert.equal(promoteReconciledLatestWindow(bgTailWithM301), bgTailWithM301);
  const afterStaleGetA = selectFresherLatestMessages(bgTailWithM301, Array.from({ length: 80 }, (_, i) => mkMsg(101 + i)), {
    isStaleRequest: true,
  });
  assert.equal(afterStaleGetA.messages.length, 81);
  assert.equal(afterStaleGetA.messages[0]?.id, "m221");
  assert.equal(afterStaleGetA.messages[80]?.id, "m301");
  assert.equal(afterStaleGetA.syncedPageThroughAt, mkMsg(300).createdAt);
  const committedWithUnverifiedM301 = replaceFeedMessages(bgTailWithM301, afterStaleGetA.messages, 80, {
    latestPageSyncedMessageAt: afterStaleGetA.syncedPageThroughAt,
    versionIndex: afterStaleGetA.versionIndex,
  });
  assert.equal(hasUnverifiedConfirmedTail(committedWithUnverifiedM301), true);
  assert.equal(canLoadLatestFeedWindow(committedWithUnverifiedM301), true);
  assert.equal(committedWithUnverifiedM301.unverifiedTailNeedsRecovery, true);
  assert.equal(applyFeedMessage(committedWithUnverifiedM301, mkMsg(302))?.unverifiedTailNeedsRecovery, true);
  // Overlap allows a merge, but a page ending at m300 still cannot verify m301.
  const staleMerge = reconcileFeedLatestWindow(committedWithUnverifiedM301, Array.from({ length: 80 }, (_, i) => mkMsg(221 + i)));
  assert.equal(staleMerge.mergedIntoVisibleWindow, true);
  assert.equal(staleMerge.snapshot.messages.at(-1)?.id, "m301");
  assert.equal(staleMerge.snapshot.visiblePageSyncedThroughAt, mkMsg(300).createdAt);
  assert.equal(hasUnverifiedConfirmedTail(staleMerge.snapshot), true);
  assert.equal(staleMerge.snapshot.unverifiedTailNeedsRecovery, true);
  assert.equal(canLoadLatestFeedWindow(staleMerge.snapshot), true);
  const page222To301 = Array.from({ length: 80 }, (_, i) => mkMsg(222 + i));
  const mergedTail = reconcileFeedLatestWindow(staleMerge.snapshot, page222To301);
  assert.equal(mergedTail.mergedIntoVisibleWindow, true);
  assert.equal(mergedTail.snapshot.unverifiedTailNeedsRecovery, false);
  assert.equal(canLoadLatestFeedWindow(mergedTail.snapshot), false);
  const verifiedTail222To301 = replaceFeedMessages(committedWithUnverifiedM301, page222To301, 80);
  assert.equal(verifiedTail222To301.unverifiedTailNeedsRecovery, false);
  assert.equal(hasUnverifiedConfirmedTail(verifiedTail222To301), false);
  assert.equal(canLoadLatestFeedWindow(verifiedTail222To301), false);

  // R13-P2-02 & R14-P2-02: pending placeholder with same client ID at bottom of historical window never bridges disjoint reconcile,
  // strips already-confirmed pending placeholders, and preserves still-unconfirmed pending messages
  const pendingAuthor = { avatarUrl: null, email: "me@example.com", id: currentUserId, name: "我", presence: { active: true, connected: true, lastActiveAt: "2026-07-11T00:03:01.000Z", online: true, source: "browser" as const, state: "active" as const }, role: "member" as const };
  const pending181 = createPendingChatMessage({
    attachments: [],
    author: pendingAuthor,
    body: "pending181",
    channelId: "channel-1",
    pendingSend: { attachmentIds: [], body: "pending181", channelId: "channel-1", requireAcknowledgement: false },
  });
  const pendingUnconfirmed = createPendingChatMessage({
    attachments: [],
    author: pendingAuthor,
    body: "pending-local-unconfirmed",
    channelId: "channel-1",
    pendingSend: { attachmentIds: [], body: "pending-local-unconfirmed", channelId: "channel-1", requireAcknowledgement: false },
  });
  const pendingWithClientId = { ...pending181, id: "m181" };
  const historicalWithPending = { ...historical, messages: [...historical.messages, pendingWithClientId, pendingUnconfirmed] };
  const reconciledWithPending = reconcileFeedLatestWindow(historicalWithPending, fullTail, 80);
  assert.equal(reconciledWithPending.mergedIntoVisibleWindow, false);
  assert.equal(reconciledWithPending.snapshot.hasNewerMessages, true);
  assert.equal(reconciledWithPending.snapshot.latestWindowMessages.length, 80);
  assert.equal(reconciledWithPending.snapshot.messages.some((m) => m.id === "m181"), false);
  assert.equal(reconciledWithPending.snapshot.messages.some((m) => m.id === pendingUnconfirmed.id), true);

  // Latest-window full replacement preserves unconfirmed pending messages while replacing confirmed ones
  const latestWithPending = replaceFeedMessages(historicalWithPending, fullTail, 80);
  assert.equal(latestWithPending.messages.some((m) => m.id === pendingUnconfirmed.id), true);
  assert.equal(latestWithPending.messages.filter((m) => m.id === "m181").length, 1);
  assert.equal(Boolean(chatMessagePendingSend(latestWithPending.messages.find((m) => m.id === "m181")!)), false);

  // preserveVisibleWindow keeps active window array reference stable (R15-P2-01), flags hasNewerMessages when newer tail arrives (R15-P1-02), and refreshes latestWindowMessages
  const tail101To180 = replaceFeedMessages(undefined, Array.from({ length: 80 }, (_, i) => mkMsg(101 + i)), 80);
  const preservedDuringPositioning = reconcileFeedLatestWindow(
    tail101To180,
    fullTail,
    80,
    { preserveVisibleWindow: true },
  );
  assert.equal(preservedDuringPositioning.mergedIntoVisibleWindow, false);
  assert.equal(preservedDuringPositioning.snapshot.messages, tail101To180.messages);
  assert.equal(preservedDuringPositioning.snapshot.hasNewerMessages, true);
  assert.equal(preservedDuringPositioning.snapshot.latestWindowMessages[79]?.id, "m181");

  // R15-P1-02 Exp B: stale context response returning m1..m12 with hasNewerMessages=false preserves observed newer latestWindowMessages & marks hasNewerMessages=true
  const staleContextAfterReconcile = replaceFeedMessages(
    preservedDuringPositioning.snapshot,
    Array.from({ length: 12 }, (_, i) => mkMsg(1 + i)),
    80,
    { hasNewerMessages: false, hasOlderMessages: false, windowKind: "context" },
  );
  assert.equal(staleContextAfterReconcile.hasNewerMessages, true);
  assert.equal(staleContextAfterReconcile.latestWindowMessages[79]?.id, "m181");

  // R15-P2-02: unconfirmed pending messages survive switching to a historical context window (without splicing into history) and re-appear on return to latest
  const latestWithUnconfirmed = {
    ...tail101To180,
    messages: [...tail101To180.messages, pendingUnconfirmed],
    pendingMessages: [pendingUnconfirmed],
  };
  const switchedToContext = replaceFeedMessages(
    latestWithUnconfirmed,
    Array.from({ length: 79 }, (_, i) => mkMsg(1 + i)),
    80,
    { hasNewerMessages: true, hasOlderMessages: false, windowKind: "context" },
  );
  assert.equal(switchedToContext.messages.some((m) => m.id === pendingUnconfirmed.id), false);
  assert.equal(switchedToContext.pendingMessages.some((m) => m.id === pendingUnconfirmed.id), true);
  const returnedToLatest = replaceFeedMessages(switchedToContext, Array.from({ length: 80 }, (_, i) => mkMsg(101 + i)), 80);
  assert.equal(returnedToLatest.messages.some((m) => m.id === pendingUnconfirmed.id), true);

  // R15-P2-03 & R16-P1-03: selectFresherLatestMessages keeps newer reconciled tail m103..m182 over older poll GET m102..m181,
  // AND preserves newer deleted/edited versions of overlapping same-ID messages even when tail end ID matches!
  const tailWith182 = Array.from({ length: 80 }, (_, i) => mkMsg(103 + i));
  const snapshotWith182 = reconcileFeedLatestWindow(switchedToContext, tailWith182, 80).snapshot;
  const chosenLatest = selectFresherLatestMessages(snapshotWith182, fullTail).messages;
  assert.equal(chosenLatest[79]?.id, "m182");

  const tailWithDeletedAndEdited = fullTail.map((item) => {
    if (item.id === "m150") {
      return { ...item, body: "", deletedAt: "2026-07-11T00:09:00.000Z", deletedBy: currentUserId, updatedAt: "2026-07-11T00:09:00.000Z" };
    }
    if (item.id === "m160") {
      return { ...item, body: "edited-v2", editedAt: "2026-07-11T00:09:05.000Z", updatedAt: "2026-07-11T00:09:05.000Z" };
    }
    return item;
  });
  const snapshotWithMutations = reconcileFeedLatestWindow(switchedToContext, tailWithDeletedAndEdited, 80).snapshot;
  const reconciledSameTail = selectFresherLatestMessages(snapshotWithMutations, fullTail).messages;
  assert.equal(reconciledSameTail.find((m) => m.id === "m150")?.deletedAt, "2026-07-11T00:09:00.000Z");
  assert.equal(reconciledSameTail.find((m) => m.id === "m150")?.body, "");
  assert.equal(reconciledSameTail.find((m) => m.id === "m160")?.body, "edited-v2");
  assert.equal(reconciledSameTail.find((m) => m.id === "m160")?.editedAt, "2026-07-11T00:09:05.000Z");

  // R16-P2-01: updatePendingMessageDelivery keeps exact array reference when pending ID is not present
  const unchangedDelivery = updatePendingMessageDelivery(switchedToContext.messages, pendingUnconfirmed.id, (m) => m);
  assert.equal(unchangedDelivery, switchedToContext.messages);

  // R17-P1-01 & R18-P1-01 Exp C: single appended m182/m301/m302 never drops incoming m181 and never fabricates overlap with stale m101..m180
  const tailWithSingle182 = applyFeedMessage(tail101To180, mkMsg(182))!;
  const unionedTail = selectFresherLatestMessages(tailWithSingle182, fullTail).messages;
  assert.equal(unionedTail.some((m) => m.id === "m181"), true);
  assert.equal(unionedTail.some((m) => m.id === "m182"), true);
  const tailWithFakeOverlap = applyFeedMessage(applyFeedMessage(tail101To180, mkMsg(301))!, mkMsg(302))!;
  const server222To301 = Array.from({ length: 80 }, (_, i) => mkMsg(222 + i));
  const mergedWithoutGap = selectFresherLatestMessages(tailWithFakeOverlap, server222To301).messages;
  assert.equal(mergedWithoutGap[0]?.id, "m222");
  assert.equal(mergedWithoutGap.some((m) => m.id === "m180"), false);
  assert.equal(mergedWithoutGap.some((m) => m.id === "m301"), true);
  assert.equal(mergedWithoutGap.some((m) => m.id === "m302"), true);

  // R18-P1-02: preserveVisibleWindow applies newer deletion to visible same-ID message while keeping ref stable when unchanged
  const visible106To180 = replaceFeedMessages(undefined, Array.from({ length: 75 }, (_, i) => mkMsg(106 + i)), 80, { hasNewerMessages: false, windowKind: "context" });
  const tailWithDeleted146 = Array.from({ length: 80 }, (_, i) => {
    const item = mkMsg(101 + i);
    return item.id === "m146"
      ? { ...item, body: "", deletedAt: "2026-07-11T00:09:10.000Z", deletedBy: currentUserId, updatedAt: "2026-07-11T00:09:10.000Z" }
      : item;
  });
  const preservedWithDelete = reconcileFeedLatestWindow(visible106To180, tailWithDeleted146, 80, { preserveVisibleWindow: true });
  assert.equal(preservedWithDelete.snapshot.messages.length, 75);
  assert.equal(preservedWithDelete.snapshot.messages.find((m) => m.id === "m146")?.deletedAt, "2026-07-11T00:09:10.000Z");
  assert.equal(preservedWithDelete.snapshot.messages.find((m) => m.id === "m146")?.body, "");

  // R18-P2-02: newer reconciled tail preserves savedByCurrentUser=true when stale initial GET returns savedByCurrentUser=false
  const tailWithSaved180 = fullTail.map((item) => item.id === "m180" ? { ...item, savedByCurrentUser: true } : item);
  const snapshotWithSaved180 = replaceFeedMessages(undefined, tailWithSaved180, 80);
  const staleInitial101To180 = Array.from({ length: 80 }, (_, i) => mkMsg(101 + i));
  const afterStaleInitial = selectFresherLatestMessages(snapshotWithSaved180, staleInitial101To180).messages;
  assert.equal(afterStaleInitial.find((m) => m.id === "m180")?.savedByCurrentUser, true);

  // HISTORY-P2-01: paginating up past max window drops newer messages and exits windowKind="latest" so disjoint reconcile never splices a gap
  let paginated = replaceFeedMessages(undefined, Array.from({ length: 80 }, (_, i) => mkMsg(421 + i)), 80);
  for (let start = 341; start >= 21; start -= 80) {
    paginated = prependOlderFeedMessages(paginated, Array.from({ length: 80 }, (_, i) => mkMsg(start + i)), 80);
  }
  assert.equal(paginated.hasNewerMessages, true);
  assert.equal(paginated.windowKind, "context");
  const afterDisjointTail = reconcileFeedLatestWindow(paginated, Array.from({ length: 80 }, (_, i) => mkMsg(421 + i)), 80);
  assert.equal(afterDisjointTail.mergedIntoVisibleWindow, false);
  assert.equal(afterDisjointTail.snapshot.messages[afterDisjointTail.snapshot.messages.length - 1]?.id, "m340");
  assert.equal(afterDisjointTail.snapshot.hasNewerMessages, true);

  // R19-P1-01 & R20-P1-01: out-of-order commit S (T181 < T182) stays visible when late GET [m102..m180, m182] arrives
  // on both latest windows AND at-tail context/unread windows (without letting context prove full-tail continuity);
  // empty channel first GET [] -> single S2 -> delayed GET [S1] preserves both S1 and S2.
  const confirmedS = { ...mkMsg(181), id: "s-early", body: "S" };
  const snapshotWithEarlyS = applyFeedMessage(tail101To180, confirmedS)!;
  const latePageWithoutS = [...Array.from({ length: 79 }, (_, i) => mkMsg(102 + i)), mkMsg(182)];
  const mergedWithEarlyS = selectFresherLatestMessages(snapshotWithEarlyS, latePageWithoutS).messages;
  assert.equal(mergedWithEarlyS.some((m) => m.id === "s-early"), true);
  assert.equal(mergedWithEarlyS.some((m) => m.id === "m182"), true);

  const contextAtTail = replaceFeedMessages(undefined, Array.from({ length: 75 }, (_, i) => mkMsg(106 + i)), 80, {
    hasNewerMessages: false,
    hasOlderMessages: true,
    windowKind: "context",
  });
  const contextAtTailWithS = applyFeedMessage(contextAtTail, confirmedS)!;
  const contextMergedWithEarlyS = selectFresherLatestMessages(contextAtTailWithS, latePageWithoutS).messages;
  assert.equal(contextMergedWithEarlyS.some((m) => m.id === "s-early"), true);
  assert.equal(contextMergedWithEarlyS.some((m) => m.id === "m182"), true);
  const contextMergedWithout182 = selectFresherLatestMessages(
    contextAtTailWithS,
    Array.from({ length: 80 }, (_, i) => mkMsg(101 + i)),
  ).messages;
  assert.equal(contextMergedWithout182.some((m) => m.id === "s-early"), true);

  const emptySynced = replaceFeedMessages(undefined, [], 80);
  assert.equal(emptySynced.latestPageSyncedMessageAt, "");
  assert.equal(emptySynced.visiblePageSyncedThroughAt, "");
  const emptyWithS2 = applyFeedMessage(emptySynced, mkMsg(2))!;
  const emptyAfterDelayedS1 = selectFresherLatestMessages(emptyWithS2, [mkMsg(1)]).messages;
  assert.deepEqual(emptyAfterDelayedS1.map((m) => m.id), ["m1", "m2"]);

  // R19-P1-03 & R20-P1-02: browsingHistory non-empty latest/context windows + disjoint m221..m300 MUST NOT splice gap
  // across 1st OR 2nd reconcile even with a single appended m281; updateOnly panel mutations never insert m281 into messages.
  const disjointOnLatest = reconcileFeedLatestWindow(tail101To180, Array.from({ length: 80 }, (_, i) => mkMsg(221 + i)), 80);
  assert.equal(disjointOnLatest.mergedIntoVisibleWindow, false);
  assert.equal(disjointOnLatest.snapshot.hasNewerMessages, true);
  assert.equal(disjointOnLatest.snapshot.messages[disjointOnLatest.snapshot.messages.length - 1]?.id, "m180");
  assert.equal(disjointOnLatest.snapshot.latestWindowMessages[79]?.id, "m300");

  const updateOnlyOutOfWindow = applyFeedMessage(tail101To180, { ...mkMsg(281), savedByCurrentUser: true }, { updateOnly: true })!;
  assert.equal(updateOnlyOutOfWindow, tail101To180);

  const tailWithSingle281 = applyFeedMessage(tail101To180, mkMsg(281))!;
  const disjointTail300 = Array.from({ length: 80 }, (_, i) => mkMsg(221 + i));
  const disjointWithSingle281First = reconcileFeedLatestWindow(tailWithSingle281, disjointTail300, 80);
  assert.equal(disjointWithSingle281First.mergedIntoVisibleWindow, false);
  assert.equal(disjointWithSingle281First.snapshot.hasNewerMessages, true);
  assert.equal(disjointWithSingle281First.snapshot.visiblePageSyncedThroughAt, tail101To180.visiblePageSyncedThroughAt);
  const disjointWithSingle281Second = reconcileFeedLatestWindow(disjointWithSingle281First.snapshot, disjointTail300, 80);
  assert.equal(disjointWithSingle281Second.mergedIntoVisibleWindow, false);
  assert.equal(disjointWithSingle281Second.snapshot.hasNewerMessages, true);
  assert.equal(disjointWithSingle281Second.snapshot.messages.some((m) => m.id === "m221"), false);

  const contextWithSingle281 = applyFeedMessage(contextAtTail, mkMsg(281))!;
  const disjointContextWith281 = reconcileFeedLatestWindow(contextWithSingle281, disjointTail300, 80);
  assert.equal(disjointContextWith281.mergedIntoVisibleWindow, false);
  assert.equal(disjointContextWith281.snapshot.hasNewerMessages, true);

  // R19-P2-02 & R20-P2-01/02/03: request ordering + protectedMessageIds keep stale GET from reverting saved/reaction userIds,
  // while newer same-tail GET updates saved/poll/reactions/replyCount cleanly.
  const snapshotAfterSave = applyFeedMessage(
    tail101To180,
    { ...mkMsg(180), savedByCurrentUser: true, reactions: [{ count: 1, emojiName: "👍", reactedByCurrentUser: false, userIds: ["user-b"] }] },
    { updateOnly: true },
  )!;
  const staleIncomingWithUserA = Array.from({ length: 80 }, (_, i) => (
    101 + i === 180
      ? { ...mkMsg(180), savedByCurrentUser: false, reactions: [{ count: 1, emojiName: "👍", reactedByCurrentUser: false, userIds: ["user-a"] }] }
      : mkMsg(101 + i)
  ));
  const sameTailStaleGet = selectFresherLatestMessages(snapshotAfterSave, staleIncomingWithUserA, {
    isStaleRequest: true,
  }).messages;
  assert.equal(sameTailStaleGet.find((m) => m.id === "m180")?.savedByCurrentUser, true);
  assert.deepEqual(sameTailStaleGet.find((m) => m.id === "m180")?.reactions[0]?.userIds, ["user-b"]);
  const saved180Source = snapshotAfterSave.messages.find((m) => m.id === "m180")!;
  const protectedMutationGet = selectFresherLatestMessages(snapshotAfterSave, staleIncomingWithUserA, {
    protectedFieldsByMessageId: new Map([["m180", [
      { field: "reaction", source: saved180Source },
      { field: "save", source: saved180Source },
    ]]]),
  }).messages;
  assert.equal(protectedMutationGet.find((m) => m.id === "m180")?.savedByCurrentUser, true);
  assert.deepEqual(protectedMutationGet.find((m) => m.id === "m180")?.reactions[0]?.userIds, ["user-b"]);

  // R21-P2-01 & R22-P2-01: field-scoped protection works identically in BOTH directions (PATCH->GET and GET->PATCH)!
  const concurrentPinAndReactionIncoming = Array.from({ length: 80 }, (_, i) => (
    101 + i === 180
      ? { ...mkMsg(180), pinnedAt: "2026-07-11T00:08:00.000Z", pinnedBy: "user-b", reactions: [{ count: 1, emojiName: "👍", reactedByCurrentUser: false, userIds: ["user-c"] }], savedByCurrentUser: false }
      : mkMsg(101 + i)
  ));
  const saveOnlyProtected = selectFresherLatestMessages(snapshotAfterSave, concurrentPinAndReactionIncoming, {
    protectedFieldsByMessageId: new Map([["m180", [{ field: "save", source: saved180Source }]]]),
  }).messages;
  assert.equal(saveOnlyProtected.find((m) => m.id === "m180")?.savedByCurrentUser, true);
  assert.equal(saveOnlyProtected.find((m) => m.id === "m180")?.pinnedBy, "user-b");
  assert.deepEqual(saveOnlyProtected.find((m) => m.id === "m180")?.reactions[0]?.userIds, ["user-c"]);

  const snapshotAfterGetPinAndReaction = replaceFeedMessages(undefined, concurrentPinAndReactionIncoming, 80);
  const afterLateSavePatch = applyFeedMessage(
    snapshotAfterGetPinAndReaction,
    { ...mkMsg(180), pinnedAt: null, pinnedBy: null, reactions: [], savedByCurrentUser: true },
    { mutationFields: ["save"], updateOnly: true },
  )!;
  assert.equal(afterLateSavePatch.messages.find((m) => m.id === "m180")?.savedByCurrentUser, true);
  assert.equal(afterLateSavePatch.messages.find((m) => m.id === "m180")?.pinnedBy, "user-b");
  assert.deepEqual(afterLateSavePatch.messages.find((m) => m.id === "m180")?.reactions[0]?.userIds, ["user-c"]);

  // R23-P1-02: field-scoped PATCH merge still adopts strictly newer edit and irreversible deletion
  // (clearing body/attachments/reactions/ack/poll per server semantics) while preserving concurrent pin/save.
  const baseWithPinAndAck = {
    ...mkMsg(179),
    acknowledgement: {
      acknowledgedUserIds: [],
      currentUserAcknowledged: false,
      currentUserPending: true,
      pendingUserIds: [currentUserId],
      recipientUserIds: [currentUserId],
      requestedAt: "2026-07-11T00:05:00.000Z",
      requestedByUserId: otherUserId,
    },
    pinnedAt: "2026-07-11T00:08:00.000Z",
    pinnedBy: "user-b",
    reactions: [{ count: 1, emojiName: "👍", reactedByCurrentUser: false, userIds: ["user-c"] }],
    savedByCurrentUser: false,
  };
  const editedFromSavePatch = mergeConfirmedChatMessage(
    baseWithPinAndAck,
    {
      ...mkMsg(179),
      body: "edited-from-save",
      editedAt: "2026-07-11T00:09:00.000Z",
      pinnedAt: null,
      pinnedBy: null,
      reactions: [],
      savedByCurrentUser: true,
      updatedAt: "2026-07-11T00:09:00.000Z",
    },
    ["save"],
  );
  assert.equal(editedFromSavePatch.body, "edited-from-save");
  assert.equal(editedFromSavePatch.editedAt, "2026-07-11T00:09:00.000Z");
  assert.equal(editedFromSavePatch.savedByCurrentUser, true);
  assert.equal(editedFromSavePatch.pinnedBy, "user-b");
  assert.deepEqual(editedFromSavePatch.reactions[0]?.userIds, ["user-c"]);

  const deletedFromSavePatch = mergeConfirmedChatMessage(
    editedFromSavePatch,
    {
      ...mkMsg(179),
      acknowledgement: null,
      attachments: [],
      body: "",
      deletedAt: "2026-07-11T00:10:00.000Z",
      deletedBy: otherUserId,
      pinnedAt: null,
      pinnedBy: null,
      poll: null,
      reactions: [],
      savedByCurrentUser: false,
      updatedAt: "2026-07-11T00:10:00.000Z",
    },
    ["save"],
  );
  assert.equal(deletedFromSavePatch.deletedAt, "2026-07-11T00:10:00.000Z");
  assert.equal(deletedFromSavePatch.body, "");
  assert.deepEqual(deletedFromSavePatch.reactions, []);
  assert.equal(deletedFromSavePatch.acknowledgement, null);
  assert.equal(deletedFromSavePatch.savedByCurrentUser, false);
  assert.equal(deletedFromSavePatch.pinnedBy, "user-b");
  // Stale reaction rollback cannot resurrect reactions on an already-deleted message.
  const staleReactionAfterDelete = mergeConfirmedChatMessage(deletedFromSavePatch, baseWithPinAndAck, ["reaction", "acknowledgement"]);
  assert.deepEqual(staleReactionAfterDelete.reactions, []);
  assert.equal(staleReactionAfterDelete.acknowledgement, null);

  // R23-P2-02: "reaction" and "acknowledgement" mutation fields are strictly disjoint.
  const reactionOnlyMerged = applyMessageMutationField(
    baseWithPinAndAck,
    { ...mkMsg(179), acknowledgement: null, reactions: [{ count: 1, emojiName: "🎉", reactedByCurrentUser: true, userIds: [currentUserId] }] },
    "reaction",
  );
  assert.equal(reactionOnlyMerged.acknowledgement?.currentUserPending, true);
  assert.equal(reactionOnlyMerged.reactions[0]?.emojiName, "🎉");

  // R23-P2-03: thread summary merges use the same field-scoped rule as main feed & open thread.
  const mergedSummaries = applyThreadSummaryMessage(
    [{
      channelId: "channel-1",
      channelName: "general",
      following: true,
      lastViewedAt: null,
      rootMessage: baseWithPinAndAck,
      unreadCount: 0,
    }],
    { ...mkMsg(179), pinnedAt: null, pinnedBy: null, reactions: [], savedByCurrentUser: true },
    currentUserId,
    null,
    ["save"],
  );
  assert.equal(mergedSummaries[0]?.rootMessage.savedByCurrentUser, true);
  assert.equal(mergedSummaries[0]?.rootMessage.pinnedBy, "user-b");

  // R24-P1-02: out-of-window PATCH edit & deletion stored in protectedFieldsByMessageId survive delayed full GET.
  const outOfWindowDeleted181 = {
    ...mkMsg(181),
    acknowledgement: null,
    attachments: [],
    body: "",
    deletedAt: "2026-07-11T00:11:00.000Z",
    deletedBy: otherUserId,
    poll: null,
    reactions: [],
    savedByCurrentUser: false,
    updatedAt: "2026-07-11T00:11:00.000Z",
  };
  const outOfWindowEdited181 = {
    ...mkMsg(181),
    body: "edited-181-out-of-window",
    editedAt: "2026-07-11T00:10:30.000Z",
    savedByCurrentUser: false,
    updatedAt: "2026-07-11T00:10:30.000Z",
  };
  const delayedTail102To181 = Array.from({ length: 80 }, (_, i) => mkMsg(102 + i));
  const afterOutOfWindowEdit = selectFresherLatestMessages(tail101To180, delayedTail102To181, {
    protectedFieldsByMessageId: new Map([["m181", [{ field: "save", source: outOfWindowEdited181 }]]]),
  }).messages;
  assert.equal(afterOutOfWindowEdit.find((m) => m.id === "m181")?.body, "edited-181-out-of-window");
  const afterOutOfWindowDelete = selectFresherLatestMessages(tail101To180, delayedTail102To181, {
    protectedFieldsByMessageId: new Map([["m181", [{ field: "save", source: outOfWindowDeleted181 }]]]),
  }).messages;
  assert.equal(afterOutOfWindowDelete.find((m) => m.id === "m181")?.deletedAt, "2026-07-11T00:11:00.000Z");
  assert.equal(afterOutOfWindowDelete.find((m) => m.id === "m181")?.body, "");

  // R25-P1-01: prependOlderFeedMessages honors protectedFieldsByMessageId (out-of-window delete & save state survive delayed older GET).
  const outOfWindowDeleted100 = {
    ...mkMsg(100),
    acknowledgement: null,
    attachments: [],
    body: "",
    deletedAt: "2026-07-11T00:11:30.000Z",
    deletedBy: otherUserId,
    poll: null,
    reactions: [],
    savedByCurrentUser: false,
    updatedAt: "2026-07-11T00:11:30.000Z",
  };
  const older21To100Stale = Array.from({ length: 80 }, (_, i) => ({ ...mkMsg(21 + i), savedByCurrentUser: true }));
  const afterProtectedPrepend = prependOlderFeedMessages(tail101To180, older21To100Stale, 80, {
    protectedFieldsByMessageId: new Map([["m100", [{ field: "save", source: outOfWindowDeleted100 }]]]),
  });
  const prepended100 = afterProtectedPrepend.messages.find((m) => m.id === "m100")!;
  assert.equal(prepended100.deletedAt, "2026-07-11T00:11:30.000Z");
  assert.equal(prepended100.body, "");
  assert.equal(prepended100.savedByCurrentUser, false);

  // R24-P1-03, R25-P1-02 & R25-P1-03: reconcileChatThread preserves newer deleted/edited rootMessage/replies,
  // retains newly confirmed replies missing from stale GET and derives root replyCount/lastReplyAt;
  // replacePendingMessage never overwrites an already-confirmed deleted reply with a late pre-delete send response.
  const reply1Deleted = {
    ...mkMsg(182),
    body: "",
    deletedAt: "2026-07-11T00:12:00.000Z",
    deletedBy: otherUserId,
    id: "r1",
    rootMessageId: "m179",
    updatedAt: "2026-07-11T00:12:00.000Z",
  };
  const reply1Stale = { ...mkMsg(182), body: "old-reply", id: "r1", rootMessageId: "m179" };
  const reply2Confirmed = { ...mkMsg(183), body: "new-reply-2", id: "r2", rootMessageId: "m179" };
  const reconciledThread = reconcileChatThread(
    { following: true, replies: [reply1Deleted, reply2Confirmed], rootMessage: deletedFromSavePatch },
    { following: true, replies: [reply1Stale], rootMessage: { ...mkMsg(179), lastReplyAt: null, replyCount: 0 } },
  );
  assert.equal(reconciledThread.rootMessage.deletedAt, "2026-07-11T00:10:00.000Z");
  assert.equal(reconciledThread.rootMessage.body, "");
  assert.equal(reconciledThread.replies.length, 2);
  assert.equal(reconciledThread.replies[0]?.deletedAt, "2026-07-11T00:12:00.000Z");
  assert.equal(reconciledThread.replies[0]?.body, "");
  assert.equal(reconciledThread.replies[1]?.id, "r2");
  assert.equal(reconciledThread.rootMessage.replyCount, 1);
  assert.equal(reconciledThread.rootMessage.lastReplyAt, reply2Confirmed.createdAt);

  const afterLatePreDeleteSend = replacePendingMessage([reply1Deleted], "r1", reply1Stale);
  assert.equal(afterLatePreDeleteSend[0]?.deletedAt, "2026-07-11T00:12:00.000Z");
  assert.equal(afterLatePreDeleteSend[0]?.body, "");

  // R26-P2-03: replacePendingMessage preserves concurrent reactions on an already-confirmed reply when late POST returns.
  const confirmedReplyWithB = {
    ...reply1Stale,
    reactions: [{ count: 1, emojiName: "👍", reactedByCurrentUser: false, userIds: [otherUserId] }],
  };
  const afterLateReplyPost = replacePendingMessage([confirmedReplyWithB], "r1", reply1Stale);
  assert.equal(afterLateReplyPost[0]?.reactions.length, 1);
  assert.deepEqual(afterLateReplyPost[0]?.reactions[0]?.userIds, [otherUserId]);

  // R26-P1-01 & R26-P2-04: reconcileChatThread applies protectedFieldsByMessageId even on cold open (current === null)
  // and protects local unsave during reconcileOpenThread.
  const coldOpenAfterDelete = reconcileChatThread(
    null,
    { following: true, replies: [], rootMessage: mkMsg(179) },
    { protectedFieldsByMessageId: new Map([["m179", [{ field: "content", source: deletedFromSavePatch }]]]) },
  );
  assert.equal(coldOpenAfterDelete.rootMessage.deletedAt, "2026-07-11T00:10:00.000Z");
  assert.equal(coldOpenAfterDelete.rootMessage.body, "");

  // R25-P1-04 & R26-P2-04: reconcileChatSearchResults excludes confirmed deletions AND unsaved/unpinned items via protectedFieldsByMessageId,
  // and reconcileChatThreadSummaries preserves confirmed deletions on stale panel refresh.
  const staleSearchResult = [{ channelId: "channel-1", channelName: "general", message: { ...mkMsg(179), savedByCurrentUser: true } }];
  const reconciledDeletedSaved = reconcileChatSearchResults([], staleSearchResult, {
    excludeDeleted: true,
    protectedFieldsByMessageId: new Map([["m179", [{ field: "content", source: deletedFromSavePatch }]]]),
  });
  assert.equal(reconciledDeletedSaved.length, 0);
  const reconciledUnsaved = reconcileChatSearchResults([], staleSearchResult, {
    excludeDeleted: true,
    protectedFieldsByMessageId: new Map([["m179", [{ field: "save", source: { ...mkMsg(179), savedByCurrentUser: false } }]]]),
    requireSaved: true,
  });
  assert.equal(reconciledUnsaved.length, 0);
  const reconciledSummaries = reconcileChatThreadSummaries(
    [{ channelId: "channel-1", channelName: "general", following: true, lastViewedAt: null, rootMessage: deletedFromSavePatch, unreadCount: 0 }],
    [{ channelId: "channel-1", channelName: "general", following: true, lastViewedAt: null, rootMessage: mkMsg(179), unreadCount: 0 }],
  );
  assert.equal(reconciledSummaries[0]?.rootMessage.deletedAt, "2026-07-11T00:10:00.000Z");
  assert.equal(reconciledSummaries[0]?.rootMessage.body, "");

  // R24-P2-02 & R25-P2-01: selfAcknowledgement + selfReaction update only actorUserId without wiping other members' ack or reactions.
  const ackWithMemberBDone = {
    ...mkMsg(180),
    acknowledgement: {
      acknowledgedUserIds: [otherUserId],
      currentUserAcknowledged: false,
      currentUserPending: true,
      pendingUserIds: [currentUserId],
      recipientUserIds: [currentUserId, otherUserId],
      requestedAt: "2026-07-11T00:05:00.000Z",
      requestedByUserId: "author-1",
    },
    reactions: [
      { count: 2, emojiName: "👍", reactedByCurrentUser: true, userIds: [currentUserId, otherUserId] },
      { count: 1, emojiName: "🎉", reactedByCurrentUser: false, userIds: [otherUserId] },
    ],
  };
  const delayedSelfReactionAck = {
    ...mkMsg(180),
    acknowledgement: {
      acknowledgedUserIds: [currentUserId],
      currentUserAcknowledged: true,
      currentUserPending: false,
      pendingUserIds: [otherUserId],
      recipientUserIds: [currentUserId, otherUserId],
      requestedAt: "2026-07-11T00:05:00.000Z",
      requestedByUserId: "author-1",
    },
    reactions: [{ count: 1, emojiName: "👍", reactedByCurrentUser: true, userIds: [currentUserId] }],
  };
  const mergedMultiRecipientAck = mergeConfirmedChatMessage(
    ackWithMemberBDone,
    delayedSelfReactionAck,
    ["selfReaction", "selfAcknowledgement"],
    currentUserId,
    "👍",
  );
  assert.deepEqual(mergedMultiRecipientAck.acknowledgement?.acknowledgedUserIds, [otherUserId, currentUserId]);
  assert.deepEqual(mergedMultiRecipientAck.acknowledgement?.pendingUserIds, []);
  assert.equal(mergedMultiRecipientAck.acknowledgement?.currentUserAcknowledged, true);
  assert.deepEqual(mergedMultiRecipientAck.reactions.find((r) => r.emojiName === "👍")?.userIds, [currentUserId, otherUserId]);
  assert.equal(mergedMultiRecipientAck.reactions.find((r) => r.emojiName === "👍")?.count, 2);

  // R27-P1-01 / P1-02 / P2-01 / P2-02 / P2-03 / P2-05: shared chatMessageSyncTracker invariants.
  resetChatMessageSyncTracker();
  // R27-P1-01: reset clears in-flight state without reusing seq, so old session finish is an idempotent no-op.
  const oldSessionSeq = beginChatMessageSyncRequest();
  resetChatMessageSyncTracker();
  const newSessionSeq = beginChatMessageSyncRequest();
  assert.ok(newSessionSeq > oldSessionSeq);
  recordChatMessageMutation(deletedFromSavePatch, ["content"]);
  finishChatMessageSyncRequest(oldSessionSeq);
  const newSessionProtected = collectChatMessageProtectedFields([mkMsg(179)], newSessionSeq);
  assert.equal(newSessionProtected.protectedFieldsByMessageId?.get("m179")?.[0]?.source.deletedAt, "2026-07-11T00:10:00.000Z");
  finishChatMessageSyncRequest(newSessionSeq);

  // R27-P1-02: earlier feed GET confirms delete while later panel GET is still in flight; later panel GET still adopts delete.
  const feedSeqFirst = beginChatMessageSyncRequest();
  const panelSeqSecond = beginChatMessageSyncRequest();
  observeChatAuthoritativeMessages([deletedFromSavePatch], feedSeqFirst);
  finishChatMessageSyncRequest(feedSeqFirst);
  const panelProtectedAfterEarlierFeed = collectChatMessageProtectedFields([mkMsg(179)], panelSeqSecond);
  assert.equal(
    reconcileChatSearchResults([], [{ channelId: "channel-1", channelName: "general", message: mkMsg(179) }], {
      excludeDeleted: true,
      protectedFieldsByMessageId: panelProtectedAfterEarlierFeed.protectedFieldsByMessageId,
    }).length,
    0,
  );
  finishChatMessageSyncRequest(panelSeqSecond);

  // R27-P2-01 & R27-P2-03: newer authoritative thread GET protects unsave against older saved GET, and follow toggle protects against older thread GET.
  const olderSavedSeq = beginChatMessageSyncRequest();
  const newerThreadSeq = beginChatMessageSyncRequest();
  observeChatAuthoritativeMessages([{ ...mkMsg(179), savedByCurrentUser: false }], newerThreadSeq);
  finishChatMessageSyncRequest(newerThreadSeq);
  const olderSavedProtected = collectChatMessageProtectedFields([{ ...mkMsg(179), savedByCurrentUser: true }], olderSavedSeq);
  assert.equal(
    reconcileChatSearchResults([], [{ channelId: "channel-1", channelName: "general", message: { ...mkMsg(179), savedByCurrentUser: true } }], {
      excludeDeleted: true,
      protectedFieldsByMessageId: olderSavedProtected.protectedFieldsByMessageId,
      requireSaved: true,
    }).length,
    0,
  );
  recordChatThreadFollow("m179", false);
  assert.equal(resolveChatThreadFollowing("m179", true, olderSavedSeq), false);
  finishChatMessageSyncRequest(olderSavedSeq);
  const freshFollowSeq = beginChatMessageSyncRequest();
  assert.equal(resolveChatThreadFollowing("m179", true, freshFollowSeq), true);
  finishChatMessageSyncRequest(freshFollowSeq);

  // R27-P2-02: double-delete reverse arrival does not forge ack=true after newer delete/GET confirmed pending.
  const pendingMsg180 = {
    ...mkMsg(180),
    acknowledgement: {
      acknowledgedUserIds: [],
      currentUserAcknowledged: false,
      currentUserPending: true,
      pendingUserIds: [currentUserId],
      recipientUserIds: [currentUserId],
      requestedAt: "2026-07-11T00:05:00.000Z",
      requestedByUserId: "author-1",
    },
    reactions: [],
  };
  const heartAckMsg180 = {
    ...pendingMsg180,
    acknowledgement: {
      ...pendingMsg180.acknowledgement,
      acknowledgedUserIds: [currentUserId],
      currentUserAcknowledged: true,
      currentUserPending: false,
      pendingUserIds: [],
    },
    reactions: [{ count: 1, emojiName: "❤️", reactedByCurrentUser: true, userIds: [currentUserId] }],
  };
  const bothReactionsMsg180 = {
    ...heartAckMsg180,
    reactions: [
      { count: 1, emojiName: "👍", reactedByCurrentUser: true, userIds: [currentUserId] },
      { count: 1, emojiName: "❤️", reactedByCurrentUser: true, userIds: [currentUserId] },
    ],
  };
  const delThumbsLease = beginChatReactionMutation(bothReactionsMsg180, "👍", false, currentUserId);
  const delHeartLease = beginChatReactionMutation(bothReactionsMsg180, "❤️", false, currentUserId);
  const delHeartRes = resolveChatReactionSettlement({
    actorUserId: currentUserId,
    affectsSelfAck: true,
    emojiName: "❤️",
    messageId: "m180",
    mutationSeq: delHeartLease.mutationSeq,
    responseMessage: pendingMsg180,
  });
  assert.equal(delHeartRes.kind, "applyResponse");
  if (delHeartRes.kind === "applyResponse") {
    assert.deepEqual(delHeartRes.fields, ["selfReaction", "selfAcknowledgement"]);
  }
  delHeartLease.release();
  const delThumbsRes = resolveChatReactionSettlement({
    actorUserId: currentUserId,
    affectsSelfAck: true,
    emojiName: "👍",
    messageId: "m180",
    mutationSeq: delThumbsLease.mutationSeq,
    responseMessage: heartAckMsg180,
  });
  assert.equal(delThumbsRes.kind, "applyResponse");
  if (delThumbsRes.kind === "applyResponse") {
    assert.deepEqual(delThumbsRes.fields, ["selfReaction"]);
    assert.deepEqual(delThumbsRes.displayMessage.reactions, []);
    assert.equal(delThumbsRes.displayMessage.acknowledgement?.currentUserPending, true);
  }
  delThumbsLease.release();

  // R31-P2-01 & R31-P2-04: per-emoji confirmedEmojiSeq + raw confirmedSelfAck survive B->D->A and reverse double-delete + failed C.
  const leaseAHeart = beginChatReactionMutation(pendingMsg180, "❤️", true, currentUserId);
  const getDSeq = beginChatMessageSyncRequest();
  const leaseBThumbs = beginChatReactionMutation(leaseAHeart.optimisticMessage, "👍", true, currentUserId);
  const thumbsAckMsg180 = {
    ...heartAckMsg180,
    reactions: [
      { count: 1, emojiName: "❤️", reactedByCurrentUser: true, userIds: [currentUserId] },
      { count: 1, emojiName: "👍", reactedByCurrentUser: true, userIds: [currentUserId] },
    ],
  };
  resolveChatReactionSettlement({
    actorUserId: currentUserId,
    affectsSelfAck: true,
    emojiName: "👍",
    messageId: "m180",
    mutationSeq: leaseBThumbs.mutationSeq,
    responseMessage: thumbsAckMsg180,
  });
  leaseBThumbs.release();
  observeChatAuthoritativeMessages([heartAckMsg180], getDSeq);
  finishChatMessageSyncRequest(getDSeq);
  const aTakeover = resolveChatReactionSettlement({
    actorUserId: currentUserId,
    affectsSelfAck: true,
    emojiName: "❤️",
    messageId: "m180",
    mutationSeq: leaseAHeart.mutationSeq,
    responseMessage: heartAckMsg180,
  });
  assert.equal(aTakeover.kind, "authoritativeTakeover");
  if (aTakeover.kind === "authoritativeTakeover") {
    assert.deepEqual(aTakeover.authoritativeMessage.reactions.map((r) => r.emojiName).sort(), ["❤️", "👍"]);
  }
  leaseAHeart.release();

  // R31-P2-04: B(DELETE heart)->A(DELETE thumbsup) + C(POST fire) fails -> MUST stay [], currentUserPending=true!
  const leaseDelA = beginChatReactionMutation(bothReactionsMsg180, "👍", false, currentUserId);
  const leaseDelB = beginChatReactionMutation(bothReactionsMsg180, "❤️", false, currentUserId);
  const leaseAddC = beginChatReactionMutation(pendingMsg180, "🔥", true, currentUserId);
  resolveChatReactionSettlement({
    actorUserId: currentUserId,
    affectsSelfAck: true,
    emojiName: "❤️",
    messageId: "m180",
    mutationSeq: leaseDelB.mutationSeq,
    responseMessage: pendingMsg180,
  });
  leaseDelB.release();
  resolveChatReactionSettlement({
    actorUserId: currentUserId,
    affectsSelfAck: true,
    emojiName: "👍",
    messageId: "m180",
    mutationSeq: leaseDelA.mutationSeq,
    responseMessage: heartAckMsg180,
  });
  leaseDelA.release();
  const revertC = resolveChatReactionRevert({
    actorUserId: currentUserId,
    emojiName: "🔥",
    messageId: "m180",
    mutationSeq: leaseAddC.mutationSeq,
    reacting: true,
  });
  leaseAddC.release();
  assert.deepEqual(revertC?.message.reactions, []);
  assert.equal(revertC?.message.acknowledgement?.currentUserPending, true);
  assert.equal(revertC?.message.acknowledgement?.currentUserAcknowledged, false);

  // R27-P2-05: sync scope releaseAll immediately drops hung leases so steady-state tracking stays empty.
  const scope = createChatMessageSyncScope();
  const hungSeq = scope.begin();
  assert.equal(scope.isActive(hungSeq), true);
  scope.releaseAll();
  assert.equal(scope.isActive(hungSeq), false);
  recordChatMessageMutation(deletedFromSavePatch, ["content"]);
  const afterReleaseSeq = beginChatMessageSyncRequest();
  assert.equal(collectChatMessageProtectedFields([mkMsg(179)], afterReleaseSeq).protectedFieldsByMessageId, undefined);
  finishChatMessageSyncRequest(afterReleaseSeq);
  scope.finish(hungSeq);

  // R28-P1-01: newer non-deleted authoritative snapshot must NEVER overwrite monotonic content deletion across 3 interleaved requests.
  const reqA = beginChatMessageSyncRequest();
  const reqB = beginChatMessageSyncRequest();
  const reqC = beginChatMessageSyncRequest();
  observeChatAuthoritativeMessages([mkMsg(179)], reqC);
  finishChatMessageSyncRequest(reqC);
  observeChatAuthoritativeMessages([deletedFromSavePatch], reqA);
  finishChatMessageSyncRequest(reqA);
  const reqBProtected = collectChatMessageProtectedFields([mkMsg(179)], reqB);
  assert.equal(
    reconcileChatSearchResults([], [{ channelId: "channel-1", channelName: "general", message: mkMsg(179) }], {
      excludeDeleted: true,
      protectedFieldsByMessageId: reqBProtected.protectedFieldsByMessageId,
    }).length,
    0,
  );
  finishChatMessageSyncRequest(reqB);

  // R28-P2-02 / R28-P2-03 / R29 / R30-P2-02: confirmedBase + pendingOptimistic projection across failure, authoritative read & unmount.
  const postHeartLease = beginChatReactionMutation(pendingMsg180, "❤️", true, currentUserId);
  const delHeartSameLease = beginChatReactionMutation(postHeartLease.optimisticMessage, "❤️", false, currentUserId);
  assert.equal(postHeartLease.isActive(), true);
  // R30-P2-02 Exp A: POST heart fails 403 while DELETE heart is still pending -> re-projects from confirmedBase ([], pending=true), NOT stale preClick!
  const revertAfterA403 = resolveChatReactionRevert({
    actorUserId: currentUserId,
    emojiName: "❤️",
    messageId: "m180",
    mutationSeq: postHeartLease.mutationSeq,
    reacting: true,
  });
  postHeartLease.release();
  assert.deepEqual(revertAfterA403?.message.reactions, []);
  assert.equal(revertAfterA403?.message.acknowledgement?.currentUserPending, true);
  const revertAfterBUnmount = resolveChatReactionRevert({
    actorUserId: currentUserId,
    emojiName: "❤️",
    messageId: "m180",
    mutationSeq: delHeartSameLease.mutationSeq,
    reacting: false,
  });
  delHeartSameLease.release();
  assert.deepEqual(revertAfterBUnmount?.message.reactions, []);
  assert.equal(revertAfterBUnmount?.message.acknowledgement?.currentUserPending, true);

  // Newer authoritative read confirming heart supersedes delayed rollback with confirmedByNewerRead=true.
  const postHeartLease2 = beginChatReactionMutation(pendingMsg180, "❤️", true, currentUserId);
  const newerAuthGetSeq = beginChatMessageSyncRequest();
  observeChatAuthoritativeMessages([heartAckMsg180], newerAuthGetSeq);
  finishChatMessageSyncRequest(newerAuthGetSeq);
  const rollbackAfterConfirm = resolveChatReactionRevert({
    actorUserId: currentUserId,
    emojiName: "❤️",
    messageId: "m180",
    mutationSeq: postHeartLease2.mutationSeq,
    reacting: true,
  });
  assert.equal(rollbackAfterConfirm?.confirmedByNewerRead, true);
  assert.deepEqual(rollbackAfterConfirm?.message.reactions.map((r) => r.emojiName), ["❤️"]);

  // Newer authoritative read disagreeing with HTTP 200 success requests one bounded server confirm (R29-P2-02).
  const postHeartLease3 = beginChatReactionMutation(pendingMsg180, "❤️", true, currentUserId);
  const newerPendingGetSeq = beginChatMessageSyncRequest();
  observeChatAuthoritativeMessages([pendingMsg180], newerPendingGetSeq);
  finishChatMessageSyncRequest(newerPendingGetSeq);
  const conflictDecision = resolveChatReactionSettlement({
    actorUserId: currentUserId,
    affectsSelfAck: true,
    emojiName: "❤️",
    messageId: "m180",
    mutationSeq: postHeartLease3.mutationSeq,
    responseMessage: heartAckMsg180,
  });
  assert.equal(conflictDecision.kind, "authoritativeTakeover");
  if (conflictDecision.kind === "authoritativeTakeover") {
    assert.equal(conflictDecision.needsServerConfirm, true);
    assert.deepEqual(conflictDecision.authoritativeFields, ["selfReaction", "selfAcknowledgement"]);
    assert.deepEqual(conflictDecision.authoritativeMessage.reactions, []);
  }
  postHeartLease2.release();
  postHeartLease3.release();
  assert.equal(postHeartLease3.isActive(), false);
  assert.deepEqual(
    resolveChatReactionSettlement({
      actorUserId: currentUserId,
      affectsSelfAck: true,
      emojiName: "❤️",
      messageId: "m180",
      mutationSeq: postHeartLease3.mutationSeq,
      responseMessage: heartAckMsg180,
    }),
    { kind: "ignore" },
  );
  resetChatMessageSyncTracker();

  // R32-P2-01: newer empty full GET G2 establishes unified floor so older full GET G1 ([heart]) cannot restore heart!
  for (const order of ["G1->G2", "G2->G1"] as const) {
    resetChatMessageSyncTracker();
    const leaseA = beginChatReactionMutation(pendingMsg180, "❤️", true, currentUserId);
    const g1Seq = beginChatMessageSyncRequest();
    const leaseB = beginChatReactionMutation(heartAckMsg180, "❤️", false, currentUserId);
    const g2Seq = beginChatMessageSyncRequest();
    if (order === "G1->G2") {
      observeChatAuthoritativeMessages([heartAckMsg180], g1Seq);
      observeChatAuthoritativeMessages([pendingMsg180], g2Seq);
    } else {
      observeChatAuthoritativeMessages([pendingMsg180], g2Seq);
      observeChatAuthoritativeMessages([heartAckMsg180], g1Seq);
    }
    finishChatMessageSyncRequest(g1Seq);
    finishChatMessageSyncRequest(g2Seq);
    const bDecision = resolveChatReactionSettlement({
      actorUserId: currentUserId,
      affectsSelfAck: true,
      emojiName: "❤️",
      messageId: "m180",
      mutationSeq: leaseB.mutationSeq,
      responseMessage: pendingMsg180,
    });
    assert.equal(bDecision.kind, "authoritativeTakeover");
    if (bDecision.kind === "authoritativeTakeover") {
      assert.deepEqual(bDecision.authoritativeMessage.reactions, []);
      assert.equal(bDecision.authoritativeMessage.acknowledgement?.currentUserPending, true);
    }
    leaseB.release();
    const aRevertOnUnmount = resolveChatReactionRevert({
      actorUserId: currentUserId,
      emojiName: "❤️",
      messageId: "m180",
      mutationSeq: leaseA.mutationSeq,
      reacting: true,
    });
    leaseA.release();
    assert.deepEqual(aRevertOnUnmount?.message.reactions, []);
    assert.equal(aRevertOnUnmount?.message.acknowledgement?.currentUserPending, true);
  }

  // R32-P2-04: server-confirmed ack via another device's reaction (thumbsup) survives DELETE heart + POST fire fail/unmount,
  // while reverse double-delete (B->A) where A proves server ack=false still reverts to pending=true.
  resetChatMessageSyncTracker();
  const device2ThumbsupAckMsg180 = {
    ...heartAckMsg180,
    reactions: [{ count: 1, emojiName: "👍", reactedByCurrentUser: true, userIds: [currentUserId] }],
  };
  const r32DelHeart = beginChatReactionMutation(heartAckMsg180, "❤️", false, currentUserId);
  const r32AddFire = beginChatReactionMutation(heartAckMsg180, "🔥", true, currentUserId);
  const r32DelDecision = resolveChatReactionSettlement({
    actorUserId: currentUserId,
    affectsSelfAck: true,
    emojiName: "❤️",
    messageId: "m180",
    mutationSeq: r32DelHeart.mutationSeq,
    responseMessage: device2ThumbsupAckMsg180,
  });
  assert.equal(r32DelDecision.kind, "applyResponse");
  r32DelHeart.release();
  const r32FireFailRevert = resolveChatReactionRevert({
    actorUserId: currentUserId,
    emojiName: "🔥",
    messageId: "m180",
    mutationSeq: r32AddFire.mutationSeq,
    reacting: true,
  });
  r32AddFire.release();
  assert.equal(r32FireFailRevert?.message.acknowledgement?.currentUserAcknowledged, true);
  assert.equal(r32FireFailRevert?.message.acknowledgement?.currentUserPending, false);

  // Reverse double-delete (DB ran B(DELETE heart) then A(DELETE thumbsup)) + C(POST fire) fails/unmounts => pending=true,
  // and A requests one bounded server confirm (R33-P2-03) so cross-device re-add of the same emoji recovers via getChatMessage!
  resetChatMessageSyncTracker();
  const bothHeartThumbsupAckMsg180 = {
    ...heartAckMsg180,
    reactions: [
      { count: 1, emojiName: "👍", reactedByCurrentUser: true, userIds: [currentUserId] },
      { count: 1, emojiName: "❤️", reactedByCurrentUser: true, userIds: [currentUserId] },
    ],
  };
  const revDelA = beginChatReactionMutation(bothHeartThumbsupAckMsg180, "👍", false, currentUserId);
  const revDelB = beginChatReactionMutation(bothHeartThumbsupAckMsg180, "❤️", false, currentUserId);
  const revAddC = beginChatReactionMutation(bothHeartThumbsupAckMsg180, "🔥", true, currentUserId);
  const revDelBDecision = resolveChatReactionSettlement({
    actorUserId: currentUserId,
    affectsSelfAck: true,
    emojiName: "❤️",
    messageId: "m180",
    mutationSeq: revDelB.mutationSeq,
    responseMessage: device2ThumbsupAckMsg180,
  });
  assert.equal(revDelBDecision.kind, "applyResponse");
  if (revDelBDecision.kind === "applyResponse") {
    assert.equal(revDelBDecision.needsServerConfirm, false);
  }
  revDelB.release();
  const revDelADecision = resolveChatReactionSettlement({
    actorUserId: currentUserId,
    affectsSelfAck: true,
    emojiName: "👍",
    messageId: "m180",
    mutationSeq: revDelA.mutationSeq,
    responseMessage: pendingMsg180,
  });
  assert.equal(revDelADecision.kind, "applyResponse");
  if (revDelADecision.kind === "applyResponse") {
    assert.equal(revDelADecision.needsServerConfirm, true);
  }
  revDelA.release();
  const revCRevert = resolveChatReactionRevert({
    actorUserId: currentUserId,
    emojiName: "🔥",
    messageId: "m180",
    mutationSeq: revAddC.mutationSeq,
    reacting: true,
  });
  revAddC.release();
  assert.deepEqual(revCRevert?.message.reactions, []);
  assert.equal(revCRevert?.message.acknowledgement?.currentUserAcknowledged, false);
  assert.equal(revCRevert?.message.acknowledgement?.currentUserPending, true);

  // R33-P1-01: reconcileChatThread merges session pendingReplies on cold reopen and strips confirmed same-ID replies.
  const pendingThreadReply = createPendingChatMessage({
    attachments: [],
    author: { email: "me@test", id: currentUserId, name: "Me", role: "member" },
    body: "my pending reply",
    channelId: "channel-1",
    pendingSend: {
      attachmentIds: [],
      body: "my pending reply",
      channelId: "channel-1",
      requireAcknowledgement: false,
      rootMessageId: "m180",
    },
    rootMessageId: "m180",
  });
  const reopenedWithPending = reconcileChatThread(
    null,
    { following: true, replies: [], rootMessage: { ...mkMsg(180), lastReplyAt: null, replyCount: 0 } },
    { pendingReplies: [pendingThreadReply] },
  );
  assert.deepEqual(reopenedWithPending.replies.map((r) => r.id), [pendingThreadReply.id]);
  assert.equal(reopenedWithPending.rootMessage.replyCount, 1);
  const reopenedConfirmedSameId = reconcileChatThread(
    null,
    {
      following: true,
      replies: [{ ...mkMsg(181), body: "my pending reply", id: pendingThreadReply.id, rootMessageId: "m180" }],
      rootMessage: { ...mkMsg(180), lastReplyAt: mkMsg(181).createdAt, replyCount: 1 },
    },
    { pendingReplies: [pendingThreadReply] },
  );
  assert.equal(reopenedConfirmedSameId.replies.length, 1);
  assert.equal(Boolean(chatMessagePendingSend(reopenedConfirmedSameId.replies[0]!)), false);

  // R34-P1-01: explicit session pendingReplies is sole fact source — stale "sending" in current.replies cannot overwrite "failed"!
  const failedPendingThreadReply = {
    ...pendingThreadReply,
    deliveryError: "forbidden",
    sendStatus: "failed" as const,
  };
  const reconciledWithSessionFailed = reconcileChatThread(
    {
      following: true,
      replies: [pendingThreadReply],
      rootMessage: { ...mkMsg(180), lastReplyAt: pendingThreadReply.createdAt, replyCount: 1 },
    },
    { following: true, replies: [], rootMessage: { ...mkMsg(180), lastReplyAt: null, replyCount: 0 } },
    { pendingReplies: [failedPendingThreadReply] },
  );
  assert.equal(reconciledWithSessionFailed.replies.length, 1);
  assert.equal((reconciledWithSessionFailed.replies[0] as { sendStatus?: string }).sendStatus, "failed");

  // R34-P2-01: protected confirmed reply recorded during an in-flight cold thread GET is preserved until that GET finishes.
  resetChatMessageSyncTracker();
  const coldOpenSeq = beginChatMessageSyncRequest();
  const confirmedReplyS = { ...mkMsg(181), body: "confirmed during cold open", rootMessageId: "m180" };
  recordConfirmedThreadReply(confirmedReplyS);
  const protectedDuringCold = collectProtectedThreadReplies("m180", coldOpenSeq);
  assert.deepEqual(protectedDuringCold.map((r) => r.id), ["m181"]);
  const coldReconciled = reconcileChatThread(
    null,
    { following: true, replies: [], rootMessage: { ...mkMsg(180), lastReplyAt: null, replyCount: 0 } },
    { pendingReplies: [], protectedConfirmedReplies: protectedDuringCold },
  );
  assert.deepEqual(coldReconciled.replies.map((r) => r.id), ["m181"]);
  assert.equal(coldReconciled.rootMessage.replyCount, 1);
  finishChatMessageSyncRequest(coldOpenSeq);
  assert.deepEqual(collectProtectedThreadReplies("m180", coldOpenSeq), []);

  // R34-P2-03 Repro B & R35-P2-03 & HISTORY-P2-01 & R36-P2-03 & R36-P2-04 & R37-P2-03 & R37-P2-04:
  // field lease tracks object identity, confirmed baseline, active optimistic overlay on confirm/GET, and scoped observe fields!
  resetChatMessageSyncTracker();
  const pinned180 = { ...mkMsg(180), pinnedAt: "2026-07-11T00:05:00.000Z", pinnedBy: currentUserId };
  const unpinned180 = { ...mkMsg(180), pinnedAt: null, pinnedBy: null };
  const pinLease1 = beginChatFieldMutation(pinned180, "pin", unpinned180);
  const pinLease2 = beginChatFieldMutation(unpinned180, "pin", pinned180);
  // Click 1 fails while Click 2 is still in-flight -> stays on Click 2's optimistic value; Click 2 fails -> restores original confirmed pinned180!
  const revert1 = pinLease1.resolveRevert();
  assert.equal(revert1.kind, "apply");
  if (revert1.kind === "apply") {
    assert.equal(revert1.sourceView, "rollback");
    assert.equal(revert1.message.pinnedAt, pinned180.pinnedAt);
  }
  pinLease1.release();
  const revert2 = pinLease2.resolveRevert();
  assert.equal(revert2.kind, "apply");
  if (revert2.kind === "apply") {
    assert.equal(revert2.sourceView, "rollback");
    assert.equal(revert2.message.pinnedAt, pinned180.pinnedAt);
  }
  pinLease2.release();
  // R36-P2-03 & R37-P2-03 Exp A/B: A (unpin) -> concurrent GET G -> B (re-pin) -> A confirms -> G arrives -> B confirms or fails!
  const rapidUnpinA = beginChatFieldMutation(pinned180, "pin", unpinned180);
  const concurrentGetSeq = beginChatMessageSyncRequest();
  const rapidRepinB = beginChatFieldMutation(unpinned180, "pin", pinned180);
  assert.equal(hasPendingChatFieldCollectionRetention(pinned180.id, "pin"), true);
  const rapidADecision = rapidUnpinA.resolveConfirm(unpinned180);
  assert.equal(rapidADecision.kind, "applyResponse");
  if (rapidADecision.kind === "applyResponse") {
    assert.equal(rapidADecision.hasPendingOverlay, true);
    assert.ok(rapidADecision.displayMessage.pinnedAt);
  }
  rapidUnpinA.release();
  // Concurrent GET G (started before A confirmed & before B clicked) returns unpinned180 (Exp A) -> B overlay keeps pinned180!
  const expAProtected = collectChatMessageProtectedFields([unpinned180], concurrentGetSeq).protectedFieldsByMessageId?.get(pinned180.id);
  assert.ok(expAProtected?.some((entry) => entry.field === "pin" && Boolean(entry.source.pinnedAt)));
  // Concurrent GET G returning stale pinned180 (Exp B) does NOT overwrite A's confirmed unpinned180 baseline!
  observeChatAuthoritativeMessages([pinned180], concurrentGetSeq);
  finishChatMessageSyncRequest(concurrentGetSeq);
  const rapidBRevert = rapidRepinB.resolveRevert();
  assert.equal(rapidBRevert.kind, "apply");
  if (rapidBRevert.kind === "apply") {
    assert.equal(rapidBRevert.sourceView, "mutation");
    assert.equal(rapidBRevert.message.pinnedAt, null);
  }
  assert.equal(hasPendingChatFieldCollectionRetention(pinned180.id, "pin"), false);
  rapidRepinB.release();
  // R38-P2-01: 3-click A(unpin) -> B(re-pin) -> C(unpin): once C confirms, superseded B no longer retains collection membership!
  const triA = beginChatFieldMutation(pinned180, "pin", unpinned180);
  const triB = beginChatFieldMutation(unpinned180, "pin", pinned180);
  const triC = beginChatFieldMutation(pinned180, "pin", unpinned180);
  const triCDecision = triC.resolveConfirm(unpinned180);
  assert.equal(triCDecision.kind, "applyResponse");
  assert.equal(hasPendingChatFieldCollectionRetention(pinned180.id, "pin"), false);
  triC.release();
  assert.equal(triA.resolveConfirm(unpinned180).kind, "ignore");
  triA.release();
  assert.equal(triB.resolveConfirm(pinned180).kind, "ignore");
  triB.release();
  // R39-P2-01: 4-click A(unpin) -> B(pin, delayed) -> C(unpin) -> D(pin, fails) + GET(unpinned) after C:
  // when D fails while only superseded B remains in flight, resolveRevert settles confirmedBaseline instead of returning none!
  const quadA = beginChatFieldMutation(pinned180, "pin", unpinned180);
  const quadB = beginChatFieldMutation(unpinned180, "pin", pinned180);
  const quadC = beginChatFieldMutation(pinned180, "pin", unpinned180);
  const quadD = beginChatFieldMutation(unpinned180, "pin", pinned180);
  assert.equal(quadA.resolveConfirm(unpinned180).kind, "applyResponse");
  quadA.release();
  assert.equal(quadC.resolveConfirm(unpinned180).kind, "applyResponse");
  quadC.release();
  const quadGetSeq = beginChatMessageSyncRequest();
  observeChatAuthoritativeMessages([unpinned180], quadGetSeq);
  finishChatMessageSyncRequest(quadGetSeq);
  const quadDRevert = quadD.resolveRevert();
  assert.equal(quadDRevert.kind, "apply");
  if (quadDRevert.kind === "apply") {
    assert.equal(quadDRevert.sourceView, "mutation");
    assert.equal(quadDRevert.message.pinnedAt, null);
  }
  assert.equal(hasPendingChatFieldCollectionRetention(pinned180.id, "pin"), false);
  quadD.release();
  assert.equal(quadB.resolveConfirm(pinned180).kind, "ignore");
  quadB.release();
  // R36-P2-04 & R37-P2-04: reaction-only observeChatAuthoritativeMessages does NOT advance pin/save leases OR record pin/save in trackedFields!
  resetChatMessageSyncTracker();
  const saved180 = { ...mkMsg(180), savedByCurrentUser: true };
  const unsaved180 = { ...mkMsg(180), savedByCurrentUser: false };
  const earlierFullGetSeq = beginChatMessageSyncRequest();
  const scopedSaveLease = beginChatFieldMutation(saved180, "save", unsaved180);
  const reactionOnlyGetSeq = beginChatMessageSyncRequest();
  observeChatAuthoritativeMessages([unsaved180], reactionOnlyGetSeq, { fields: ["reaction", "acknowledgement"] });
  finishChatMessageSyncRequest(reactionOnlyGetSeq);
  // Earlier full GET must NOT receive unsaved180 from reaction-only confirm!
  const earlierProtected = collectChatMessageProtectedFields([saved180], earlierFullGetSeq, { includeInFlightOptimistic: false }).protectedFieldsByMessageId?.get(saved180.id);
  assert.equal(earlierProtected?.some((entry) => entry.field === "save"), false);
  finishChatMessageSyncRequest(earlierFullGetSeq);
  const scopedRevert = scopedSaveLease.resolveRevert();
  assert.equal(scopedRevert.kind, "apply");
  if (scopedRevert.kind === "apply") {
    assert.equal(scopedRevert.message.savedByCurrentUser, true);
  }
  scopedSaveLease.release();
  // Session reset isolates old lease's release() from a new session's lease on the same message ID (R35-P2-03).
  const oldSessionPinLease = beginChatFieldMutation(pinned180, "pin", unpinned180);
  resetChatMessageSyncTracker();
  const newSessionPinLease = beginChatFieldMutation(pinned180, "pin", unpinned180);
  const newerPinGetSeq = beginChatMessageSyncRequest();
  observeChatAuthoritativeMessages([unpinned180], newerPinGetSeq);
  finishChatMessageSyncRequest(newerPinGetSeq);
  oldSessionPinLease.release();
  const newSessionRevert = newSessionPinLease.resolveRevert();
  assert.equal(newSessionRevert.kind, "apply");
  if (newSessionRevert.kind === "apply") {
    assert.equal(newSessionRevert.sourceView, "mutation");
    assert.equal(newSessionRevert.message.pinnedAt, null);
  }
  newSessionPinLease.release();

  // R36-P2-02 & R37-P2-02: both Search->POST->ColdOpen and POST->Search->ColdOpen preserve concurrent reactions!
  resetChatMessageSyncTracker();
  const coldSeqForReaction = beginChatMessageSyncRequest();
  const replyWithHeart = {
    ...mkMsg(181),
    reactions: [{ count: 1, emojiName: "❤️", reactedByCurrentUser: false, userIds: [otherUserId] }],
    rootMessageId: "m180",
  };
  recordConfirmedThreadReply(replyWithHeart);
  recordConfirmedThreadReply({ ...mkMsg(181), reactions: [], rootMessageId: "m180" }, { contentOnly: true });
  const preservedForCold = collectProtectedThreadReplies("m180", coldSeqForReaction);
  assert.deepEqual(preservedForCold[0]?.reactions.map((r) => r.emojiName), ["❤️"]);
  finishChatMessageSyncRequest(coldSeqForReaction);
  // R37-P2-02: POST first -> Search (started before ColdOpen) second -> ColdOpen third still preserves heart!
  resetChatMessageSyncTracker();
  const searchBeforeColdSeq = beginChatMessageSyncRequest();
  const coldAfterSearchSeq = beginChatMessageSyncRequest();
  recordConfirmedThreadReply({ ...mkMsg(181), reactions: [], rootMessageId: "m180" }, { contentOnly: true });
  acknowledgeConfirmedSessionMessages([replyWithHeart], searchBeforeColdSeq);
  finishChatMessageSyncRequest(searchBeforeColdSeq);
  const preservedAfterPostThenSearch = collectProtectedThreadReplies("m180", coldAfterSearchSeq);
  assert.deepEqual(preservedAfterPostThenSearch[0]?.reactions.map((r) => r.emojiName), ["❤️"]);
  finishChatMessageSyncRequest(coldAfterSearchSeq);

  // R34-P2-04 & R35-P2-04: symmetric A->B & parallel-TX double-delete return full conflicting emoji set for one bounded confirm!
  resetChatMessageSyncTracker();
  const symDelA = beginChatReactionMutation(bothHeartThumbsupAckMsg180, "❤️", false, currentUserId);
  const symDelB = beginChatReactionMutation(bothHeartThumbsupAckMsg180, "👍", false, currentUserId);
  const symADecision = resolveChatReactionSettlement({
    actorUserId: currentUserId,
    affectsSelfAck: true,
    emojiName: "❤️",
    messageId: "m180",
    mutationSeq: symDelA.mutationSeq,
    responseMessage: pendingMsg180,
  });
  assert.equal(symADecision.kind, "applyResponse");
  if (symADecision.kind === "applyResponse") {
    assert.equal(symADecision.needsServerConfirm, false);
  }
  symDelA.release();
  const symBDecision = resolveChatReactionSettlement({
    actorUserId: currentUserId,
    affectsSelfAck: true,
    emojiName: "👍",
    messageId: "m180",
    mutationSeq: symDelB.mutationSeq,
    responseMessage: heartAckMsg180,
  });
  assert.equal(symBDecision.kind, "applyResponse");
  if (symBDecision.kind === "applyResponse") {
    assert.equal(symBDecision.needsServerConfirm, true);
    assert.deepEqual(symBDecision.confirmEmojiNames?.sort(), ["❤️", "👍"]);
    assert.equal(symBDecision.displayMessage.acknowledgement?.currentUserPending, true);
  }
  symDelB.release();
  resetChatMessageSyncTracker();

  // Older DELETE heart (ack=false) arriving AFTER newer DELETE wave that saw Device 2 thumbsup (ack=true, no heart) MUST keep ack=true!
  resetChatMessageSyncTracker();
  const olderDelHeart = beginChatReactionMutation(heartAckMsg180, "❤️", false, currentUserId);
  const newerDelWave = beginChatReactionMutation(heartAckMsg180, "👋", false, currentUserId);
  const pendingFire2 = beginChatReactionMutation(heartAckMsg180, "🔥", true, currentUserId);
  resolveChatReactionSettlement({
    actorUserId: currentUserId,
    affectsSelfAck: true,
    emojiName: "👋",
    messageId: "m180",
    mutationSeq: newerDelWave.mutationSeq,
    responseMessage: device2ThumbsupAckMsg180,
  });
  newerDelWave.release();
  resolveChatReactionSettlement({
    actorUserId: currentUserId,
    affectsSelfAck: true,
    emojiName: "❤️",
    messageId: "m180",
    mutationSeq: olderDelHeart.mutationSeq,
    responseMessage: pendingMsg180,
  });
  olderDelHeart.release();
  const pendingFire2Revert = resolveChatReactionRevert({
    actorUserId: currentUserId,
    emojiName: "🔥",
    messageId: "m180",
    mutationSeq: pendingFire2.mutationSeq,
    reacting: true,
  });
  pendingFire2.release();
  assert.equal(pendingFire2Revert?.message.acknowledgement?.currentUserAcknowledged, true);
  assert.equal(pendingFire2Revert?.message.acknowledgement?.currentUserPending, false);
  resetChatMessageSyncTracker();

  // R32-P2-02 & R32-P2-03: collection/search membership filter & historical sync replies do not fabricate thread summary counts.
  const searchRow = { channel: channel(), channelId: "channel-1", channelName: "general", message: { ...mkMsg(180), pinnedAt: "2026-07-11T00:08:00.000Z", pinnedBy: currentUserId, savedByCurrentUser: true } };
  assert.equal(
    applySearchResultsMessages([searchRow], new Map([["m180", { ...searchRow.message, pinnedAt: null, pinnedBy: null }]]), {
      actorUserId: currentUserId,
      excludeDeleted: true,
      mutationFields: ["content", "pin", "save", "reaction", "acknowledgement", "poll"],
      requirePinned: true,
    }).length,
    0,
  );
  assert.equal(
    applySearchResultsMessages([searchRow], new Map([["m180", { ...searchRow.message, savedByCurrentUser: false }]]), {
      actorUserId: currentUserId,
      excludeDeleted: true,
      mutationFields: ["content", "pin", "save", "reaction", "acknowledgement", "poll"],
      requireSaved: true,
    }).length,
    0,
  );
  assert.equal(
    applySearchResultsMessages([searchRow], new Map([["m180", { ...searchRow.message, body: "", deletedAt: "2026-07-11T00:10:00.000Z" }]]), {
      actorUserId: currentUserId,
      excludeDeleted: true,
      mutationFields: ["content", "pin", "save", "reaction", "acknowledgement", "poll"],
    }).length,
    0,
  );
  const zeroSummary = [{
    channel: channel(),
    channelId: "channel-1",
    channelName: "general",
    following: true,
    lastViewedAt: null,
    rootMessage: { ...mkMsg(180), lastReplyAt: null, replyCount: 0 },
    unreadCount: 0,
  }];
  const deletedHistoricalReply = {
    ...mkMsg(181),
    authorUserId: otherUserId,
    body: "",
    deletedAt: "2026-07-11T00:09:00.000Z",
    rootMessageId: "m180",
  };
  const syncedSummaries = applyThreadSummariesSyncMessages(
    zeroSummary,
    new Map([["m180", zeroSummary[0]!.rootMessage], ["m181", deletedHistoricalReply]]),
    { actorUserId: currentUserId },
  );
  assert.equal(syncedSummaries, zeroSummary);
  const afterDeletedReplyApply = applyThreadSummaryMessage(zeroSummary, deletedHistoricalReply, currentUserId, null);
  assert.equal(afterDeletedReplyApply, zeroSummary);
  const afterSyncReplyApply = applyThreadSummaryMessage(
    zeroSummary,
    { ...mkMsg(181), authorUserId: otherUserId, rootMessageId: "m180" },
    currentUserId,
    null,
    undefined,
    undefined,
    { source: "sync", updateOnly: true },
  );
  assert.equal(afterSyncReplyApply, zeroSummary);
  assert.deepEqual(mergedMultiRecipientAck.reactions.find((r) => r.emojiName === "🎉")?.userIds, [otherUserId]);
  // Self un-react removes only currentUserId and keeps otherUserId intact.
  const afterSelfUnreact = mergeConfirmedChatMessage(
    mergedMultiRecipientAck,
    { ...mkMsg(180), reactions: [] },
    ["selfReaction"],
    currentUserId,
    "👍",
  );
  assert.deepEqual(afterSelfUnreact.reactions.find((r) => r.emojiName === "👍")?.userIds, [otherUserId]);
  assert.equal(afterSelfUnreact.reactions.find((r) => r.emojiName === "👍")?.count, 1);
  assert.equal(afterSelfUnreact.reactions.find((r) => r.emojiName === "👍")?.reactedByCurrentUser, false);
  // R26-P2-02: delayed DELETE of thumbsup after adding heart MUST NOT revert currentUserPending to true while heart remains active!
  const withHeartAndAckDone = {
    ...mkMsg(180),
    acknowledgement: {
      acknowledgedUserIds: [currentUserId],
      currentUserAcknowledged: true,
      currentUserPending: false,
      pendingUserIds: [],
      recipientUserIds: [currentUserId],
      requestedAt: "2026-07-11T00:05:00.000Z",
      requestedByUserId: otherUserId,
    },
    reactions: [{ count: 1, emojiName: "heart", reactedByCurrentUser: true, userIds: [currentUserId] }],
  };
  const delayedDeleteThumbsup = {
    ...mkMsg(180),
    acknowledgement: {
      acknowledgedUserIds: [],
      currentUserAcknowledged: false,
      currentUserPending: true,
      pendingUserIds: [currentUserId],
      recipientUserIds: [currentUserId],
      requestedAt: "2026-07-11T00:05:00.000Z",
      requestedByUserId: otherUserId,
    },
    reactions: [],
  };
  const afterDelayedThumbsupDelete = mergeConfirmedChatMessage(
    withHeartAndAckDone,
    delayedDeleteThumbsup,
    ["selfReaction", "selfAcknowledgement"],
    currentUserId,
    "thumbsup",
  );
  assert.deepEqual(afterDelayedThumbsupDelete.reactions.map((r) => r.emojiName), ["heart"]);
  assert.equal(afterDelayedThumbsupDelete.acknowledgement?.currentUserPending, false);
  assert.equal(afterDelayedThumbsupDelete.acknowledgement?.currentUserAcknowledged, true);
  // Control: removing heart (the only active self reaction, with no server reply) cleanly reverts to pending!
  const afterLastReactionRemoved = mergeConfirmedChatMessage(
    afterDelayedThumbsupDelete,
    delayedDeleteThumbsup,
    ["selfReaction", "selfAcknowledgement"],
    currentUserId,
    "heart",
  );
  assert.deepEqual(afterLastReactionRemoved.reactions, []);
  assert.equal(afterLastReactionRemoved.acknowledgement?.currentUserPending, true);
  // Non-recipient author reaction cannot modify recipient ack list.
  const authorIgnoredAck = mergeConfirmedChatMessage(
    ackWithMemberBDone,
    {
      ...mkMsg(180),
      acknowledgement: {
        acknowledgedUserIds: [],
        currentUserAcknowledged: false,
        currentUserPending: false,
        pendingUserIds: [currentUserId, otherUserId],
        recipientUserIds: [currentUserId, otherUserId],
        requestedAt: "2026-07-11T00:05:00.000Z",
        requestedByUserId: "author-1",
      },
    },
    ["selfReaction", "selfAcknowledgement"],
    "author-1",
    "👍",
  );
  assert.deepEqual(authorIgnoredAck.acknowledgement?.acknowledgedUserIds, [otherUserId]);

  // R24-P2-03: delayed edit response ("content" mutation field) preserves concurrent pinnedBy/saved/reactions.
  const editedWithPinB = {
    ...mkMsg(180),
    body: "edited-v1",
    editedAt: "2026-07-11T00:09:00.000Z",
    pinnedAt: "2026-07-11T00:09:30.000Z",
    pinnedBy: "user-b",
    savedByCurrentUser: true,
    updatedAt: "2026-07-11T00:09:00.000Z",
  };
  const delayedEditWithoutPin = {
    ...mkMsg(180),
    body: "edited-v1",
    editedAt: "2026-07-11T00:09:00.000Z",
    pinnedAt: null,
    pinnedBy: null,
    savedByCurrentUser: false,
    updatedAt: "2026-07-11T00:09:00.000Z",
  };
  const afterDelayedEdit = mergeConfirmedChatMessage(editedWithPinB, delayedEditWithoutPin, ["content"]);
  assert.equal(afterDelayedEdit.body, "edited-v1");
  assert.equal(afterDelayedEdit.pinnedBy, "user-b");
  assert.equal(afterDelayedEdit.savedByCurrentUser, true);

  // R22-P1-01: composer focus does not advance past visiblePageSyncedThroughAt onto unverified appended m182
  const planWithUnverifiedM182 = resolveComposerInteractionReadPlan({
    hasNewerMessages: false,
    interaction: "composer-focus",
    messages: [...Array.from({ length: 75 }, (_, i) => mkMsg(106 + i)), mkMsg(182)],
    visiblePageSyncedThroughAt: mkMsg(180).createdAt,
  });
  assert.deepEqual(planWithUnverifiedM182, { kind: "flush-visible" });
  const planWithinSyncedBoundary = resolveComposerInteractionReadPlan({
    hasNewerMessages: false,
    interaction: "composer-focus",
    messages: Array.from({ length: 75 }, (_, i) => mkMsg(106 + i)),
    visiblePageSyncedThroughAt: mkMsg(180).createdAt,
  });
  assert.equal(planWithinSyncedBoundary.kind, "mark-message-read");

  // R21-P1-01: updateOnly confirms & replaces an existing visible pending placeholder in-place instead of leaving it pending!
  const pendingVisibleS = { ...pendingUnconfirmed, id: "m181" };
  const snapshotWithVisiblePendingS = {
    ...tail101To180,
    messages: [...tail101To180.messages, pendingVisibleS],
    pendingMessages: [pendingVisibleS],
  };
  const confirmedViaUpdateOnly = applyFeedMessage(
    snapshotWithVisiblePendingS,
    { ...mkMsg(181), savedByCurrentUser: true },
    { updateOnly: true },
  )!;
  assert.equal(confirmedViaUpdateOnly.pendingMessages.length, 0);
  const replacedS = confirmedViaUpdateOnly.messages.find((m) => m.id === "m181")!;
  assert.ok(replacedS);
  assert.equal(Boolean(chatMessagePendingSend(replacedS)), false);
  assert.equal(replacedS.savedByCurrentUser, true);

  // R21-P1-02: stale at-tail context response (m106..m180, hasNewerMessages=false) after S181 confirmed preserves S181 & marks hasNewerMessages=true (non-promotable)
  const tailWithConfirmedS181 = applyFeedMessage(tail101To180, mkMsg(181))!;
  const staleContextAfterS181 = replaceFeedMessages(
    tailWithConfirmedS181,
    Array.from({ length: 75 }, (_, i) => mkMsg(106 + i)),
    80,
    { hasNewerMessages: false, hasOlderMessages: true, windowKind: "context" },
  );
  assert.equal(staleContextAfterS181.hasNewerMessages, true);
  assert.equal(staleContextAfterS181.latestWindowMessages.some((m) => m.id === "m181"), true);
  assert.equal(staleContextAfterS181.latestPageSyncedMessageAt, null);
  assert.equal(promoteReconciledLatestWindow(staleContextAfterS181), staleContextAfterS181);

  // R21-P1-03: during preserveVisibleWindow, visible [m106..m180, m182] + full tail [m103..m182] detects missing m181 and sets hasNewerMessages=true!
  const contextWithM182Only = applyFeedMessage(contextAtTail, mkMsg(182))!;
  const positioningReconcileMissing181 = reconcileFeedLatestWindow(
    contextWithM182Only,
    Array.from({ length: 80 }, (_, i) => mkMsg(103 + i)),
    80,
    { preserveVisibleWindow: true },
  );
  assert.equal(positioningReconcileMissing181.mergedIntoVisibleWindow, false);
  assert.equal(positioningReconcileMissing181.snapshot.hasNewerMessages, true);
  assert.equal(positioningReconcileMissing181.snapshot.latestWindowMessages.some((m) => m.id === "m181"), true);

  // R21-P2-02 & R21-P2-03: replaceFeedMessages honors protectedFieldsByMessageId (including reaction + acknowledgement)!
  const ackSnapshot = applyFeedMessage(
    tail101To180,
    {
      ...mkMsg(180),
      acknowledgement: {
        acknowledgedUserIds: [currentUserId],
        currentUserAcknowledged: true,
        currentUserPending: false,
        pendingUserIds: [],
        recipientUserIds: [currentUserId],
        requestedAt: "2026-07-11T00:05:00.000Z",
        requestedByUserId: otherUserId,
      },
      reactions: [{ count: 1, emojiName: "thumbsup", reactedByCurrentUser: true, userIds: [currentUserId] }],
      savedByCurrentUser: true,
    },
    { updateOnly: true },
  )!;
  const staleContextWithPendingAck = Array.from({ length: 75 }, (_, i) => (
    106 + i === 180
      ? {
          ...mkMsg(180),
          acknowledgement: {
            acknowledgedUserIds: [],
            currentUserAcknowledged: false,
            currentUserPending: true,
            pendingUserIds: [currentUserId],
            recipientUserIds: [currentUserId],
            requestedAt: "2026-07-11T00:05:00.000Z",
            requestedByUserId: otherUserId,
          },
          reactions: [],
          savedByCurrentUser: false,
        }
      : mkMsg(106 + i)
  ));
  const ackSource180 = ackSnapshot.messages.find((m) => m.id === "m180")!;
  const protectedContext = replaceFeedMessages(ackSnapshot, staleContextWithPendingAck, 80, {
    hasNewerMessages: false,
    protectedFieldsByMessageId: new Map([["m180", [
      { field: "acknowledgement", source: ackSource180 },
      { field: "reaction", source: ackSource180 },
      { field: "save", source: ackSource180 },
    ]]]),
    windowKind: "context",
  });
  const ctx180 = protectedContext.messages.find((m) => m.id === "m180")!;
  assert.equal(ctx180.savedByCurrentUser, true);
  assert.equal(ctx180.acknowledgement?.currentUserPending, false);
  assert.equal(ctx180.acknowledgement?.currentUserAcknowledged, true);

  // R22-P2-02: explicit protected source from fresher background tail wins even when stale visible window still holds false/null/empty!
  const fresherBg180 = { ...mkMsg(180), pinnedAt: "2026-07-11T00:08:00.000Z", pinnedBy: "user-b", reactions: [{ count: 1, emojiName: "👍", reactedByCurrentUser: false, userIds: ["user-b"] }], savedByCurrentUser: true };
  const snapshotWithStaleVisibleAndFresherBg = {
    ...tail101To180,
    latestPageSyncedMessageAt: mkMsg(180).createdAt,
    latestWindowMessages: tail101To180.messages.map((m) => m.id === "m180" ? fresherBg180 : m),
  };
  const ctxWithFresherSource = replaceFeedMessages(
    snapshotWithStaleVisibleAndFresherBg,
    Array.from({ length: 75 }, (_, i) => (106 + i === 180 ? fresherBg180 : mkMsg(106 + i))),
    80,
    {
      hasNewerMessages: false,
      protectedFieldsByMessageId: new Map([["m180", [
        { field: "pin", source: fresherBg180 },
        { field: "reaction", source: fresherBg180 },
        { field: "save", source: fresherBg180 },
      ]]]),
      windowKind: "context",
    },
  );
  assert.equal(ctxWithFresherSource.messages.find((m) => m.id === "m180")?.savedByCurrentUser, true);
  assert.equal(ctxWithFresherSource.messages.find((m) => m.id === "m180")?.pinnedBy, "user-b");
  assert.deepEqual(ctxWithFresherSource.messages.find((m) => m.id === "m180")?.reactions[0]?.userIds, ["user-b"]);

  const sameTailFreshGet = selectFresherLatestMessages(snapshotAfterSave, staleIncomingWithUserA, {
    isStaleRequest: false,
  }).messages;
  assert.equal(sameTailFreshGet.find((m) => m.id === "m180")?.savedByCurrentUser, false);
  assert.deepEqual(sameTailFreshGet.find((m) => m.id === "m180")?.reactions[0]?.userIds, ["user-a"]);

  // R19-P2-04: newer full tail m183..m262 wins even when m181 slid past the 80-message window
  const newer262 = reconcileFeedLatestWindow(switchedToContext, Array.from({ length: 80 }, (_, i) => mkMsg(183 + i)), 80).snapshot;
  const afterSlidOffSendGet = selectFresherLatestMessages(newer262, fullTail).messages;
  assert.equal(afterSlidOffSendGet[0]?.id, "m183");
  assert.equal(afterSlidOffSendGet[79]?.id, "m262");

  // R17-P1-02: replaceFeedMessages preserves newer deleted/edited versions across cache promotion and context replacement
  const deleted150 = { ...mkMsg(150), body: "", deletedAt: "2026-07-11T00:09:00.000Z", deletedBy: currentUserId, updatedAt: "2026-07-11T00:09:00.000Z" };
  const edited160 = { ...mkMsg(160), body: "edited-v2", editedAt: "2026-07-11T00:09:05.000Z", updatedAt: "2026-07-11T00:09:05.000Z" };
  const ctxWithDeleted150 = {
    ...replaceFeedMessages(undefined, Array.from({ length: 79 }, (_, i) => mkMsg(81 + i)), 80, { hasNewerMessages: true, windowKind: "context" }),
    latestPageSyncedMessageAt: fullTail[fullTail.length - 1]!.createdAt,
    latestWindowMessages: fullTail,
  };
  const afterDelete150 = applyFeedMessage(ctxWithDeleted150, deleted150)!;
  const promotedAfterDelete = promoteReconciledLatestWindow(afterDelete150)!;
  assert.equal(promotedAfterDelete.messages.find((m) => m.id === "m150")?.deletedAt, "2026-07-11T00:09:00.000Z");
  assert.equal(promotedAfterDelete.messages.find((m) => m.id === "m150")?.body, "");
  const staleCtxOverDeletedAndEdited = replaceFeedMessages(
    snapshotWithMutations,
    Array.from({ length: 75 }, (_, i) => mkMsg(106 + i)),
    80,
    { hasNewerMessages: false, windowKind: "context" },
  );
  assert.equal(staleCtxOverDeletedAndEdited.messages.find((m) => m.id === "m150")?.deletedAt, "2026-07-11T00:09:00.000Z");
  assert.equal(staleCtxOverDeletedAndEdited.messages.find((m) => m.id === "m160")?.body, edited160.body);

  // R17-P2-01 & R19-P1-02: acknowledgeConfirmedMessagesInSnapshot clears confirmed S1 from pendingMessages,
  // replaces visible pending placeholder in-place when !hasNewerMessages, and strips without splicing when hasNewerMessages
  const pendingS1 = { ...pendingUnconfirmed, id: "m181" };
  const snapshotWithS1AndS2 = {
    ...tailWithSingle182,
    messages: [...tailWithSingle182.messages, pendingS1],
    pendingMessages: [pendingS1],
  };
  const acknowledgedVisible = acknowledgeConfirmedMessagesInSnapshot(snapshotWithS1AndS2, fullTail)!;
  assert.equal(acknowledgedVisible.pendingMessages.length, 0);
  const confirmedInPlace = acknowledgedVisible.messages.find((m) => m.id === "m181");
  assert.ok(confirmedInPlace);
  assert.equal(Boolean(chatMessagePendingSend(confirmedInPlace)), false);

  const disjointSnapshotWithS1 = {
    ...historical,
    messages: [...historical.messages, pendingS1],
    pendingMessages: [pendingS1],
  };
  const acknowledgedHistorical = acknowledgeConfirmedMessagesInSnapshot(disjointSnapshotWithS1, fullTail)!;
  assert.equal(acknowledgedHistorical.pendingMessages.length, 0);
  assert.equal(acknowledgedHistorical.messages.some((m) => m.id === "m181"), false);

  // Realtime confirmation of same-ID pending message in historical window removes pending placeholder without injecting confirmed m181 into m1..m79
  const afterRealtimeConfirm = applyFeedMessage({ ...historical, messages: [...historical.messages, pendingWithClientId] }, m181);
  assert.equal(afterRealtimeConfirm?.messages.length, 79);
  assert.equal(afterRealtimeConfirm?.messages[78]?.id, "m79");
  assert.equal(afterRealtimeConfirm?.latestPageSyncedMessageAt, null);
  assert.equal(promoteReconciledLatestWindow(afterRealtimeConfirm), afterRealtimeConfirm);
});

test("stale same-read-version send snapshot preserves newer observed message activity and unread/mention counts while allowing deletions and authoritative updates", () => {
  const newerRealtime = channel({
    lastMessageAt: "2026-07-11T00:14:00.000Z",
    lastMessagePreview: "newer m14 @me",
    mainMentionCount: 1,
    mentionCount: 2,
    threadMentionCount: 1,
    threadReadAt: "2026-07-11T00:13:00.000Z",
    threadUnreadCount: 1,
    unreadCount: 1,
  });
  const staleSendSnapshot = channel({
    lastMessageAt: "2026-07-11T00:13:00.000Z",
    lastMessagePreview: "older m13",
    mainMentionCount: 0,
    mentionCount: 0,
    threadMentionCount: 0,
    threadReadAt: "2026-07-11T00:13:00.000Z",
    threadUnreadCount: 0,
    unreadCount: 0,
  });

  // R13-P2-03 & R14-P2-03: late send response with same lastViewedAt/threadReadAt and older lastMessageAt must NOT clobber newer main or thread unread/mention facts
  const mergedSend = upsertChannel([newerRealtime], staleSendSnapshot, currentUserId, { preserveNewerMessageActivity: true });
  assert.equal(mergedSend[0]?.unreadCount, 1);
  assert.equal(mergedSend[0]?.mainMentionCount, 1);
  assert.equal(mergedSend[0]?.threadUnreadCount, 1);
  assert.equal(mergedSend[0]?.threadMentionCount, 1);
  assert.equal(mergedSend[0]?.mentionCount, 2);
  assert.equal(mergedSend[0]?.lastMessageAt, "2026-07-11T00:14:00.000Z");

  // Advancing threadReadAt still legitimately clears thread unread counts even with preserveNewerMessageActivity
  const advancedThreadRead = {
    ...staleSendSnapshot,
    threadReadAt: "2026-07-11T00:15:00.000Z",
  };
  const mergedAdvancedThread = upsertChannel([newerRealtime], advancedThreadRead, currentUserId, { preserveNewerMessageActivity: true });
  assert.equal(mergedAdvancedThread[0]?.threadUnreadCount, 0);
  assert.equal(mergedAdvancedThread[0]?.threadMentionCount, 0);
  assert.equal(mergedAdvancedThread[0]?.unreadCount, 1);
  assert.equal(mergedAdvancedThread[0]?.mentionCount, 1);

  // Authoritative update / deletion (without preserveNewerMessageActivity) still takes over cleanly
  const mergedDeletion = upsertChannel([newerRealtime], staleSendSnapshot, currentUserId);
  assert.equal(mergedDeletion[0]?.unreadCount, 0);
  assert.equal(mergedDeletion[0]?.mainMentionCount, 0);
  assert.equal(mergedDeletion[0]?.threadUnreadCount, 0);
  assert.equal(mergedDeletion[0]?.threadMentionCount, 0);
  assert.equal(mergedDeletion[0]?.lastMessageAt, "2026-07-11T00:13:00.000Z");
});

test("anchor controller, deep-link ownership/recovery, editor programmatic focus suppression, and poll/retry tokens uphold read-receipt boundaries", () => {
  const anchorControllerSource = readFileSync(new URL("../src/features/chat/feed/useChatFeedAnchorController.ts", import.meta.url), "utf8");
  const feedStateSource = readFileSync(new URL("../src/features/chat/feed/useChatFeedState.ts", import.meta.url), "utf8");
  const readObserverSource = readFileSync(new URL("../src/features/chat/feed/useChatFeedReadObserver.ts", import.meta.url), "utf8");
  const sessionCacheSource = readFileSync(new URL("../src/features/chat/feed/chatFeedSessionCache.ts", import.meta.url), "utf8");
  const composerSource = readFileSync(new URL("../src/features/chat/composer/ChatComposer.tsx", import.meta.url), "utf8");
  const richTextSource = readFileSync(new URL("../src/features/rich-text/OrfRichTextEditor.tsx", import.meta.url), "utf8");
  const actionsSource = readFileSync(new URL("../src/features/chat/feed/useChatMessageActions.ts", import.meta.url), "utf8");
  const chatPageSource = readFileSync(new URL("../src/pages/ChatPage.tsx", import.meta.url), "utf8");
  const readStateSource = readFileSync(new URL("../server/modules/chat/readState.ts", import.meta.url), "utf8");
  const readCoordinatorSource = readFileSync(new URL("../server/modules/notifications/chatReadCoordinator.ts", import.meta.url), "utf8");
  const stickinessSource = readFileSync(new URL("../src/features/chat/feed/useChatLatestScrollStickiness.ts", import.meta.url), "utf8");
  const controllerSource = readFileSync(new URL("../src/features/chat/feed/chatReadReceiptController.ts", import.meta.url), "utf8");

  assert.match(anchorControllerSource, /if \(pendingUnreadScroll\.positioned\)/);
  assert.match(anchorControllerSource, /pendingUnreadScroll\.lockedMessageId = lockedMessageId/);
  assert.match(anchorControllerSource, /pendingMessageScroll\.positioned = true/);
  assert.match(anchorControllerSource, /resolvePendingIntentViewportRevision/);
  assert.match(anchorControllerSource, /if \(pendingUnreadScrollRef\.current !== pendingUnreadScroll\) return false/);
  assert.match(anchorControllerSource, /if \(pendingMessageScrollRef\.current !== pendingMessageScroll\) return false/);
  assert.match(readObserverSource, /isFeedPositioningBlocking/);
  assert.match(readObserverSource, /!feedWindowReadyRef\.current/);
  assert.match(readObserverSource, /onReconcileChannel/);
  assert.match(readObserverSource, /getSessionChatReadReceiptController/);
  assert.match(readObserverSource, /controller\.flushAllForPageLeave\(\)/);
  assert.match(readObserverSource, /useLayoutEffect\(\(\) => \{\s+controllerRef\.current\.reconcileServerChannels\(channels, activeChannel\?\.id \?\? null\);/);
  assert.doesNotMatch(readObserverSource, /manualUnreadAutoReadSuppressedRef/);
  assert.doesNotMatch(readObserverSource, /chatReadReceiptStableMs/);
  assert.match(sessionCacheSource, /registerChatSessionResetHandler/);
  assert.match(feedStateSource, /flushPendingReadReceipt\(channelId\)/);
  assert.match(feedStateSource, /feedWindowLoadIdRef/);
  assert.match(feedStateSource, /loadedChannelWindowIdRef/);
  assert.match(feedStateSource, /const feedWindowReady = Boolean/);
  assert.match(feedStateSource, /claimFeedWindowOwnership/);
  assert.match(feedStateSource, /grantWindowReadEligibility/);
  assert.match(feedStateSource, /canGrantLatestWindowReadEligibility/);
  assert.match(feedStateSource, /hasExpiredLatestIntent/);
  assert.match(feedStateSource, /restoreReadingPosition\(fallbackPosition, \{ grantReadEligibility: unreadTargetMissing \}\)/);
  assert.match(feedStateSource, /loadLatestFallback\(\{ grantReadEligibility: unreadTargetMissing \}\)/);
  assert.match(feedStateSource, /if \(!isAuthSessionSnapshotCurrent\(authSession\) \|\| isStale\(\) \|\| messagesRef\.current\[0\]\?\.id !== oldestMessage\.id\) return;/);
  assert.match(feedStateSource, /if \(loadedChannelWindowIdRef\.current === windowOwnerKey\(channelId\)\) \{\s+loadedChannelWindowIdRef\.current = null;\s+\}/);
  assert.match(feedStateSource, /standardWindowLoadRef/);
  assert.match(feedStateSource, /const loadId = claimFeedWindowOwnership\(\);\s+standardWindowLoadRef\.current = null;\s+pendingUnreadScrollRef\.current = null;/);
  assert.match(feedStateSource, /mainWindowLoadId = claimFeedWindowOwnership\(\)/);
  assert.match(feedStateSource, /if \(mainWindowLoadId !== null && feedWindowLoadIdRef\.current !== mainWindowLoadId\) return;/);
  assert.match(readObserverSource, /const derivedServerUnreadAnchor = useMemo/);
  assert.doesNotMatch(composerSource, /onFocusCapture|onPointerDownCapture/);
  assert.match(composerSource, /onEditorInteract=\{!disabled && !rootMessageId \? onInteract : undefined\}/);
  assert.match(richTextSource, /suppressEditorInteractFocusRef/);
  assert.match(richTextSource, /focusTextareaProgrammatically/);
  assert.match(actionsSource, /handleCreatePoll[\s\S]+onMainMessageSendStart\?\.\(channelId, \{ showsOverlay: false \}\)[\s\S]+onMainMessageSent\?\.\(channelId, response\.message, sendToken, response\.channel\)/);
  assert.match(actionsSource, /submitPendingChatMessage[\s\S]+onMainMessageSendStart\?\.\(originChannelId, \{ sendId: pendingMessage\.id \}\)/);
  assert.match(chatPageSource, /projectChannelsWithOptimisticRead/);
  assert.match(chatPageSource, /markChannelReadOnComposerFocus/);
  assert.match(chatPageSource, /reconcileChannelFromBootstrap/);
  assert.match(readStateSource, /GREATEST\(\$\{paramRef\}::timestamptz, last_viewed_at \+ interval '1 millisecond'\)/);
  assert.match(readStateSource, /RETURNING last_viewed_at/);
  assert.equal((readStateSource.match(/if \(!readStateVersion\) \{\s+return \{ status: "notFound" \};/g) ?? []).length, 3);
  assert.match(readCoordinatorSource, /readStateVersion: chatRead\.readStateVersion/);
  assert.match(readCoordinatorSource, /readStateVersion: txResult\.changed\.readStateVersion/);
  assert.match(readCoordinatorSource, /readStateVersion: txResult\.changed\?\.readStateVersion \?\? null/);
  assert.match(stickinessSource, /const \[scrollElement, setScrollElement\] = useState/);
  assert.match(stickinessSource, /userInterruptedLatestScroll/);
  assert.match(stickinessSource, /userInterruptedPositioningScroll/);
  assert.match(stickinessSource, /pendingLatestScrollRef\.current\?\.behavior === "smooth"/);
  assert.match(stickinessSource, /armSmoothLatestIdleFallback/);
  assert.match(stickinessSource, /addEventListener\("touchmove"/);
  assert.match(stickinessSource, /addEventListener\("pointermove"/);
  assert.match(stickinessSource, /addEventListener\("scrollend"/);
  assert.match(stickinessSource, /latestScrollFrameRef\.current === null &&\s+isChatFeedAtLatest\(element\)/);
  assert.match(feedStateSource, /const targetInCurrentFeed = messagesRef\.current\.some/);
  assert.match(feedStateSource, /captureFeedViewportOwnership/);
  assert.match(feedStateSource, /isFeedViewportOwnershipCurrent/);
  assert.match(actionsSource, /captureFeedViewportOwnership\(originChannelId\)/);
  assert.match(actionsSource, /captureFeedViewportOwnership\(channelId\)/);
  assert.match(actionsSource, /viewportOwnership/);
  assert.doesNotMatch(actionsSource, /channelVisitIdRef/);
  const mutationsSource = readFileSync(new URL("../src/features/chat/feed/useChatFeedMessageMutations.ts", import.meta.url), "utf8");
  assert.match(feedStateSource, /hasPendingMainPositioning/);
  assert.match(feedStateSource, /clearPendingPositioningForUserLatest/);
  assert.match(feedStateSource, /preserveVisibleWindow: pendingPositioning/);
  assert.match(feedStateSource, /type LatestViewportMode = "background" \| "postSend" \| "explicitUser"/);
  assert.match(feedStateSource, /selectFresherLatestMessages/);
  assert.match(feedStateSource, /acknowledgeChannelServerMessages/);
  assert.match(feedStateSource, /acknowledgeConfirmedSessionMessages/);
  assert.match(feedStateSource, /clearCachedPromotableLatestTail/);
  assert.match(feedStateSource, /hasUnreadyDeepLink/);
  assert.match(actionsSource, /isAuthSessionSnapshotCurrent\(authSession\)/);
  assert.match(mutationsSource, /const stillPending = current\.pendingMessages\.some/);
  assert.match(mutationsSource, /if \(activeChannelIdRef\.current === channelId \|\| feedCacheRef\.current\.has\(channelId\)\)/);
  const feedComponentSource = readFileSync(new URL("../src/features/chat/feed/ChatMessageFeed.tsx", import.meta.url), "utf8");
  const mainColumnSource = readFileSync(new URL("../src/features/chat/channels/ChatMainColumn.tsx", import.meta.url), "utf8");
  assert.match(feedStateSource, /canLoadLatest: displayedCanLoadLatest/);
  assert.match(feedStateSource, /const loadLatestWindowForOpen =[\s\S]*?replaceFeedMessages\([^}]*requireTailVerification: true/);
  assert.match(feedStateSource, /const reconciliation = commitLatest[\s\S]*?replaceFeedMessages\([^}]*requireTailVerification: explicitUserLatest/);
  assert.match(feedStateSource, /displayedHasNewerMessages \|\|\s+activeFeedSnapshot\?\.unverifiedTailNeedsRecovery \|\|\s+\(!displayedMessagesLoading && !feedWindowReady\) \|\|\s+scrolledAwayFromLatest/);
  assert.match(feedStateSource, /hasNewerMessages \|\| windowNotReady \|\| canLoadLatestFeedWindow\(snapshot\)/);
  assert.match(feedStateSource, /observeChatAuthoritativeMessages/);
  assert.match(feedStateSource, /collectChatMessageProtectedFields/);
  assert.match(chatPageSource, /canLoadLatest=\{canLoadLatest\}/);
  assert.match(mainColumnSource, /canLoadLatest=\{props\.canLoadLatest\}/);
  assert.match(feedComponentSource, /\{canLoadLatest && \(/);
  assert.match(actionsSource, /mutationFields: \["content"\], updateOnly: true/);
  assert.match(actionsSource, /getChatMessage\(\{/);
  assert.doesNotMatch(actionsSource, /getChatThread\(/);
  assert.match(mutationsSource, /options\.source !== "sync"/);
  const serverMessagesSource = readFileSync(new URL("../server/modules/chat/messages.ts", import.meta.url), "utf8");
  const serverChatRoutesSource = readFileSync(new URL("../server/routes/chatRoutes.ts", import.meta.url), "utf8");
  assert.match(serverMessagesSource, /export async function getChatMessage\(/);
  assert.match(serverChatRoutesSource, /app\.get\("\/api\/chat\/channels\/:channelId\/messages\/:messageId"/);
  assert.match(controllerSource, /error\.status !== 408/);
  const threadStateSource = readFileSync(new URL("../src/features/chat/feed/useChatThreadState.ts", import.meta.url), "utf8");
  const panelStateSource = readFileSync(new URL("../src/features/chat/channels/useChatPanelState.ts", import.meta.url), "utf8");
  const trackerSource = readFileSync(new URL("../src/features/chat/feed/chatMessageSyncTracker.ts", import.meta.url), "utf8");
  assert.match(chatPageSource, /const isThreadPanelActive = Boolean\(activeChannel\) && activePanel === "thread";/);
  assert.match(chatPageSource, /const chatMobileView = !activeChannel \? "list" : activePanel \? "panel" : "channel";/);
  assert.match(chatPageSource, /if \(\(!activeChannel \|\| routeSystemConversationId\) && activePanel\)/);
  assert.match(chatPageSource, /const visibleThread = isThreadPanelActive \? thread : null;/);
  assert.match(chatPageSource, /if \(scope\.thread && visibleThread && payload\.channelId === visibleThread\.rootMessage\.channelId\)/);
  assert.match(threadStateSource, /if \(!isThreadPanelActiveRef\.current\) return;/);
  assert.match(threadStateSource, /chatThreadSessionPendingReplies/);
  assert.doesNotMatch(threadStateSource, /subscribeChatAuthoritativeMessages[\s\S]*const openThread = threadRef\.current/);
  assert.match(panelStateSource, /const collectionKind = collectionKindRef\.current;/);
  assert.match(panelStateSource, /const requirePinned = !isRollback && collectionKind === "pins" && \(!isScopedMutation \|\| effectiveFields\.includes\("pin"\)\);/);
  assert.match(panelStateSource, /const requireSaved = !isRollback && collectionKind === "saved" && \(!isScopedMutation \|\| effectiveFields\.includes\("save"\)\);/);
  assert.doesNotMatch(panelStateSource, /reconcilePinnedCollection|reconcileSavedCollection|reconcileCollectionMessage/);
  assert.doesNotMatch(actionsSource, /reconcilePinnedCollection|reconcileSavedCollection/);
  assert.match(actionsSource, /const executeFieldMutation = useCallback/);
  assert.match(mutationsSource, /acknowledgeConfirmedSessionMessages\(response\.messages\)/);
  assert.match(panelStateSource, /collectRetainedCollectionIds/);
  assert.doesNotMatch(panelStateSource, /isFieldUnconfirmed: hasPendingChatFieldCollectionRetention/);
  assert.match(threadStateSource, /subscribeChatThreadPendingReplies/);
  assert.match(feedStateSource, /subscribeChatFeedSnapshotChanges/);
  assert.match(trackerSource, /acknowledgeConfirmedSessionMessages/);
  assert.match(trackerSource, /beginChatFieldMutation/);
  assert.doesNotMatch(trackerSource, /confirmedSelfAckWasReactionOnly|trackedAuthoritativeByMessageId/);
});
