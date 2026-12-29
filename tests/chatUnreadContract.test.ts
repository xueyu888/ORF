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
  compareChatReadPosition,
  createFeedSnapshot,
  createPendingChatMessage,
  hasMainFeedUnread,
  hasUnverifiedConfirmedTail,
  mergeConfirmedChatMessage,
  mergePositionedFeedTail,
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
  isChatMessageUnreadForAnchor,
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
import {
  refreshChatAttachmentMessage,
  refreshChatMessage,
  refreshChatMessageForReadRecovery,
} from "../src/features/chat/feed/chatMessageRefresh";
import { clearChatFeedSessionCache } from "../src/features/chat/feed/chatFeedSessionCache";
import {
  clearTabChatSyncCursors,
  setActiveChatSyncTeamId,
} from "../src/features/chat/sync/chatSyncCursor";
import {
  restoreChatFeedScrollAnchor,
  scrollChatFeedToMessage,
  scrollChatFeedToUnread,
} from "../src/features/chat/feed/chatFeedScroll";
import {
  getActiveAuthSessionSnapshot,
  isAuthSessionSnapshotCurrent,
  setActiveAuthSessionUser,
} from "../src/state/authSessionGuard";
import { ApiError, getChatUnreadTarget, nextChatReadSequence } from "../src/state/apiClient";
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
  assert.match(feedStateSource, /getChatMessageContext\(\{ channelId: activeChannelId, messageId: requestedMessageId, limit: chatMessagePageSize, signal \}\)/);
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
  // Tuple (orderKey ?? createdAt, id) comparison strictly advances across equal-timestamp/equal-ms messages.
  assert.equal(
    isReadTargetNewer(
      { targetCreatedAt: "2026-07-11T00:02:00.000Z", targetMessageId: "m-2" },
      { targetCreatedAt: "2026-07-11T00:02:00.000Z", targetMessageId: "m-2b" },
    ),
    true,
  );
  assert.equal(
    isReadTargetNewer(
      { targetCreatedAt: "2026-07-11T00:02:00.000Z", targetMessageId: "m-2b" },
      { targetCreatedAt: "2026-07-11T00:02:00.000Z", targetMessageId: "m-2" },
    ),
    false,
  );
  assert.equal(
    isReadTargetNewer(
      { targetCreatedAt: "2026-07-11T00:02:00.000Z", targetMessageId: "m-2b", targetOrderKey: "2026-07-11T00:02:00.000100Z" },
      { targetCreatedAt: "2026-07-11T00:02:00.000Z", targetMessageId: "m-2a", targetOrderKey: "2026-07-11T00:02:00.000200Z" },
    ),
    true,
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
    onReconcileChannel: async () => ({ startedAt: nextChatReadSequence(), channel: confirmedV5 }),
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
    onReconcileChannel: async () => ({ startedAt: nextChatReadSequence(), channel: base }),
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
      return { startedAt: nextChatReadSequence(), channel: base };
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
    onReconcileChannel: async () => ({ startedAt: nextChatReadSequence(), channel: null }),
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
    onReconcileChannel: async () => ({ startedAt: nextChatReadSequence(), channel: await reconcileDef3.promise }),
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
    onReconcileChannel: async () => ({ startedAt: nextChatReadSequence(), channel: await reconcileDef4.promise }),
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
    onReconcileChannel: async () => ({ startedAt: nextChatReadSequence(), channel: await reconcileDef1.promise }),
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
      return { startedAt: nextChatReadSequence(), channel: phoneV17 };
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
      return { startedAt: nextChatReadSequence(), channel: phoneV17 };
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
      return { startedAt: nextChatReadSequence(), channel: base };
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
      return { startedAt: nextChatReadSequence(), channel: phoneV17 };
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
      return { startedAt: nextChatReadSequence(), channel: null };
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
      return { startedAt: nextChatReadSequence(), channel: phoneV17 };
    },
    setChannelUnread: async () => unreadDefB.promise,
  });
  const unsubB = cB.subscribe({
    onReconcileChannel: async () => ({ startedAt: nextChatReadSequence(), channel: base }),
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
      return { startedAt: nextChatReadSequence(), channel: phoneV17 };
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
    onReconcileChannel: async () => ({ startedAt: nextChatReadSequence(), channel: ownV15 }),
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
      return { startedAt: nextChatReadSequence(), channel: externalV17 };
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
    onReconcileChannel: async () => ({ startedAt: nextChatReadSequence(), channel: externalV17 }),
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
    onReconcileChannel: async () => ({ startedAt: nextChatReadSequence(), channel: null }),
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
    onReconcileChannel: async () => ({ startedAt: nextChatReadSequence(), channel: externalV17 }),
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
      return { startedAt: nextChatReadSequence(), channel: externalV17 };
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
  assert.match(anchorControllerSource, /forgetChatFeedAnchor/);
  assert.match(anchorControllerSource, /settlePosition/);
  assert.doesNotMatch(anchorControllerSource, /inactiveViewportModeRef|attentionRestoreRevision/);
  assert.match(readObserverSource, /isFeedPositioningBlocking/);
  assert.match(readObserverSource, /!feedWindowReadyRef\.current/);
  assert.match(readObserverSource, /onReconcileChannel/);
  assert.match(readObserverSource, /getSessionChatReadReceiptController/);
  assert.match(readObserverSource, /controller\.flushAllForPageLeave\(\)/);
  assert.match(readObserverSource, /useLayoutEffect\(\(\) => \{\s+controllerRef\.current\.reconcileServerChannels\(channels, activeChannel\?\.id \?\? null\);/);
  assert.doesNotMatch(readObserverSource, /manualUnreadAutoReadSuppressedRef/);
  assert.doesNotMatch(readObserverSource, /chatReadReceiptStableMs/);
  assert.match(sessionCacheSource, /registerChatSessionResetHandler/);
  assert.match(sessionCacheSource, /invalidateChatFeedPreviews/);
  assert.match(feedStateSource, /flushPendingReadReceipt\(channelId\)/);
  assert.match(feedStateSource, /feedWindowLoadIdRef/);
  assert.match(feedStateSource, /windowAbortControllerRef/);
  assert.match(feedStateSource, /loadedChannelWindowIdRef/);
  assert.match(feedStateSource, /const feedWindowReady = Boolean/);
  assert.match(feedStateSource, /claimFeedWindowOwnership/);
  assert.match(feedStateSource, /grantWindowReadEligibility/);
  assert.match(feedStateSource, /canGrantLatestWindowReadEligibility/);
  assert.match(feedStateSource, /hasExpiredLatestIntent/);
  assert.match(feedStateSource, /restoreReadingPosition\(fallbackPosition, \{[\s\S]*?grantReadEligibility: unreadTargetMissing/);
  assert.match(feedStateSource, /loadLatestFallback\(\{[\s\S]*?grantReadEligibility: unreadTargetMissing/);
  assert.match(feedStateSource, /if \(!isAuthSessionSnapshotCurrent\(authSession\) \|\| isStale\(\) \|\| messagesRef\.current\[0\]\?\.id !== oldestMessage\.id\) return;/);
  assert.match(feedStateSource, /if \(loadedChannelWindowIdRef\.current === windowOwnerKey\(channelId\)\) \{\s+loadedChannelWindowIdRef\.current = null;\s+\}/);
  assert.match(feedStateSource, /standardWindowLoadRef/);
  assert.match(feedStateSource, /const loadId = claimFeedWindowOwnership\(\);\s+const signal = windowAbortControllerRef\.current\?\.signal;\s+standardWindowLoadRef\.current = null;\s+setFollowingLatest\(false\);/);
  assert.match(feedStateSource, /mainWindowLoadId = claimFeedWindowOwnership\(\)/);
  assert.match(feedStateSource, /if \(mainWindowLoadId !== null && feedWindowLoadIdRef\.current !== mainWindowLoadId\) return;/);
  assert.match(feedStateSource, /prepareChannelForMainSend/);
  assert.match(readObserverSource, /const derivedServerUnreadAnchor = useMemo/);
  assert.doesNotMatch(composerSource, /onFocusCapture|onPointerDownCapture/);
  assert.match(composerSource, /onEditorInteract=\{!disabled && !rootMessageId \? onInteract : undefined\}/);
  assert.match(richTextSource, /suppressEditorInteractFocusRef/);
  assert.match(richTextSource, /focusTextareaProgrammatically/);
  assert.match(actionsSource, /handleCreatePoll[\s\S]+prepareChannelForMainSend\?\.\(channelId\)[\s\S]+onMainMessageSendStart\?\.\(channelId, \{ showsOverlay: false \}\)[\s\S]+onMainMessageSent\?\.\(channelId, response\.message, sendToken, response\.channel\)/);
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
  assert.match(stickinessSource, /document\.visibilityState !== "hidden"/);
  assert.match(feedStateSource, /const targetInCurrentFeed = messagesRef\.current\.some/);
  assert.match(feedStateSource, /captureFeedViewportOwnership/);
  assert.match(feedStateSource, /isFeedViewportOwnershipCurrent/);
  assert.match(actionsSource, /captureFeedViewportOwnership\(originChannelId\)/);
  assert.match(actionsSource, /captureFeedViewportOwnership\(channelId\)/);
  assert.match(actionsSource, /viewportOwnership/);
  assert.doesNotMatch(actionsSource, /channelVisitIdRef/);
  const mutationsSource = readFileSync(new URL("../src/features/chat/feed/useChatFeedMessageMutations.ts", import.meta.url), "utf8");
  assert.match(feedStateSource, /hasPendingMainPositioning/);
  assert.match(feedStateSource, /const clearPendingPositioning =[\s\S]*?pendingMessageScrollRef\.current = null;\s+pendingReadingPositionScrollRef\.current = null;\s+pendingUnreadScrollRef\.current = null;/);
  assert.match(feedStateSource, /const claimFeedWindowOwnership =[\s\S]*?clearPendingPositioning\(options\);\s+pendingLatestWindowRef\.current = null;/);
  assert.match(feedStateSource, /preserveVisibleWindow: pendingPositioning/);
  assert.match(feedStateSource, /type LatestWindowIntent =[\s\S]*?"explicitUser"[\s\S]*?intent: "postSend"; requiredMessageId: string/);
  assert.match(feedStateSource, /selectFresherLatestMessages/);
  assert.match(feedStateSource, /acknowledgeChannelServerMessages/);
  assert.match(feedStateSource, /acknowledgeConfirmedSessionMessages/);
  assert.match(feedStateSource, /clearCachedPromotableLatestTail/);
  assert.match(feedStateSource, /if \(channelId && \(!hasLoadedWindow \|\| messagesLoadingRef\.current\)\)/);
  assert.match(actionsSource, /isAuthSessionSnapshotCurrent\(authSession\)/);
  assert.match(mutationsSource, /const stillPending = current\.pendingMessages\.some/);
  assert.match(mutationsSource, /prefetchRequestsRef\.current\.get\(channelId\) !== request/);
  const feedComponentSource = readFileSync(new URL("../src/features/chat/feed/ChatMessageFeed.tsx", import.meta.url), "utf8");
  const mainColumnSource = readFileSync(new URL("../src/features/chat/channels/ChatMainColumn.tsx", import.meta.url), "utf8");
  assert.match(feedStateSource, /canLoadLatest: displayedCanLoadLatest/);
  assert.match(feedStateSource, /fetchLatestWindow\(channelId, browsed \? "background" : \{ intent: grantReadEligibility \? "open" : "preview" \}\)/);
  assert.match(feedStateSource, /mode !== "background"[\s\S]*?pendingLatestWindowRef\.current = \{ \.\.\.mode, behavior, ownership, requestSeq \}/);
  assert.match(feedStateSource, /availableLatestMessages\.some\(m => m.id === pending.requiredMessageId && !m.deletedAt\)/);
  assert.match(feedStateSource, /const reconciliation = commitLatest[\s\S]*?replaceFeedMessages\([^}]*requireTailVerification: Boolean\(takeover\)/);
  assert.match(feedStateSource, /displayedHasNewerMessages \|\|\s+activeFeedSnapshot\?\.unverifiedTailNeedsRecovery \|\|\s+\(!displayedWindowValidating && !feedWindowReady\) \|\|\s+scrolledAwayFromLatest/);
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
  const viewportLayoutSource = readFileSync(new URL("../src/features/chat/feed/chatViewportLayout.ts", import.meta.url), "utf8");
  const messageItemSource = readFileSync(new URL("../src/features/chat/feed/ChatMessageItem.tsx", import.meta.url), "utf8");
  assert.match(serverMessagesSource, /export async function getChatMessage\(/);
  assert.match(serverChatRoutesSource, /app\.get\("\/api\/chat\/channels\/:channelId\/messages\/:messageId"/);
  assert.match(controllerSource, /error\.status !== 408/);
  assert.match(viewportLayoutSource, /resizeObserver\?\.observe\(element\)/);
  assert.match(messageItemSource, /refreshChatAttachmentMessage/);
  const threadStateSource = readFileSync(new URL("../src/features/chat/feed/useChatThreadState.ts", import.meta.url), "utf8");
  const panelStateSource = readFileSync(new URL("../src/features/chat/channels/useChatPanelState.ts", import.meta.url), "utf8");
  const trackerSource = readFileSync(new URL("../src/features/chat/feed/chatMessageSyncTracker.ts", import.meta.url), "utf8");
  assert.match(chatPageSource, /const isThreadPanelActive = Boolean\(activeChannel\) && activePanel === "thread";/);
  assert.match(chatPageSource, /const chatMobileView = !activeChannel \? "list" : activePanel \? "panel" : "channel";/);
  assert.match(chatPageSource, /if \(\(!activeChannel \|\| routeSystemConversationId\) && activePanel\)/);
  assert.match(chatPageSource, /const visibleThread = isThreadPanelActive \? thread : null;/);
  assert.match(chatPageSource, /scope\.thread &&\s+!\(payload\.eventType === "message\.created" && !payload\.rootMessageId\) &&\s+matchesThreadTarget\(/);
  assert.match(threadStateSource, /if \(!isThreadPanelActiveRef\.current\) return;/);
  assert.match(threadStateSource, /currentFlight\.done/);
  assert.match(threadStateSource, /await loadThread\(rootMessageId, \{ opening: false, signal \}\)/);
  assert.match(feedStateSource, /const hasAuthoritativeWindow =\s+loadedChannelWindowIdRef\.current === windowOwnerKey\(channelId\) &&\s+!messagesLoadingRef\.current;/);
  assert.match(feedStateSource, /!effectiveContext\.messages\.some\(\(message\) => message\.id === postFetchAnchor!\.messageId\)/);
  assert.match(feedStateSource, /previewStartViewport: restoreOptions\.previewStartViewport/);
  assert.match(feedStateSource, /publishChatUnavailableMessages\(channelId, unavailableIds/);
  assert.match(feedStateSource, /!availableMessages\.some\(\(message\) => message\.id === response\.targetMessageId\)/);
  assert.match(feedStateSource, /!availableUnreadMessages\.some\(\(message\) => message\.id === unreadContext\.targetMessageId\)/);
  assert.match(feedStateSource, /!availableContextMessages\.some\(\(message\) => message\.id === context\.targetMessageId\)/);
  assert.match(
    feedStateSource,
    /!availableContextMessages\.some\(\(message\) => message\.id === context\.targetMessageId\)[\s\S]*if \(requestedMessageIdRef\.current\) \{\s*onRequestedMessageConsumed\(\);\s*\}\s*startStandardChannelOpenRef\.current\(channelToRecover, \{ resetReadObserver: false \}\);/,
  );
  assert.match(threadStateSource, /chatThreadSessionPendingReplies/);
  assert.doesNotMatch(threadStateSource, /subscribeChatAuthoritativeMessages[\s\S]*const openThread = threadRef\.current/);
  assert.match(panelStateSource, /const collectionKind = collectionKindRef\.current;/);
  assert.match(panelStateSource, /const requirePinned = !isRollback && collectionKind === "pins" && \(!isScopedMutation \|\| effectiveFields\.includes\("pin"\)\);/);
  assert.match(panelStateSource, /const requireSaved = !isRollback && collectionKind === "saved" && \(!isScopedMutation \|\| effectiveFields\.includes\("save"\)\);/);
  assert.doesNotMatch(panelStateSource, /reconcilePinnedCollection|reconcileSavedCollection|reconcileCollectionMessage/);
  assert.doesNotMatch(actionsSource, /reconcilePinnedCollection|reconcileSavedCollection/);
  assert.match(actionsSource, /const executeFieldMutation = useCallback/);
  assert.match(mutationsSource, /acknowledgeConfirmedSessionMessages\(availableMessages, requestSeq, \{ actorUserId \}\)/);
  assert.match(panelStateSource, /collectRetainedCollectionIds/);
  assert.doesNotMatch(panelStateSource, /isFieldUnconfirmed: hasPendingChatFieldCollectionRetention/);
  assert.match(threadStateSource, /subscribeChatThreadPendingReplies/);
  assert.match(feedStateSource, /subscribeChatFeedSnapshotChanges/);
  assert.match(trackerSource, /acknowledgeConfirmedSessionMessages/);
  assert.match(trackerSource, /beginChatFieldMutation/);
  assert.match(trackerSource, /publishChatMessageRefresh/);
  assert.doesNotMatch(trackerSource, /confirmedSelfAckWasReactionOnly|trackedAuthoritativeByMessageId/);
});

test("equal-millisecond microsecond read-through observer never marks off-screen messages read and keeps lossless nextBefore across top-trim", () => {
  const msgA = message({
    authorUserId: "user-other",
    createdAt: "2026-07-11T00:05:00.123Z",
    id: "m-a",
    orderKey: "2026-07-11T00:05:00.123100Z",
  });
  const msgB = message({
    authorUserId: "user-other",
    createdAt: "2026-07-11T00:05:00.123Z",
    id: "m-b",
    orderKey: "2026-07-11T00:05:00.123200Z",
  });
  const anchor = {
    channelId: "channel-1",
    lastReadAt: "2026-07-11T00:04:00.000Z",
    lastReadMessageId: "m-0",
    lastReadOrderKey: "2026-07-11T00:04:00.000000Z",
    mainMentionCount: 0,
    manuallyUnread: false,
    mentionCount: 0,
    threadMentionCount: 0,
    threadUnreadCount: 0,
    unreadCount: 2,
  };

  // msgA is visible in the viewport; msgB shares the exact same ms createdAt but is off-screen below.
  const rowA = {
    dataset: { chatMessageId: msgA.id },
    getBoundingClientRect: () => ({ bottom: 120, height: 60, top: 60 }),
  };
  const rowB = {
    dataset: { chatMessageId: msgB.id },
    getBoundingClientRect: () => ({ bottom: 560, height: 60, top: 500 }),
  };
  const container = {
    clientHeight: 300,
    getBoundingClientRect: () => ({ bottom: 300, height: 300, top: 0 }),
    querySelectorAll: () => [rowA, rowB],
    scrollHeight: 600,
    scrollTop: 0,
  } as unknown as HTMLElement;

  const selection = selectChatReadThroughCandidate({
    container,
    currentUserId,
    hasNewerMessages: false,
    messages: [msgA, msgB],
    unreadAnchor: anchor,
    visiblePageSyncedThroughAt: "2026-07-11T00:05:00.123200Z",
  });
  assert.equal(selection?.candidate.id, msgA.id);
  assert.equal(selection?.coveredLoadedCount, 1);
  assert.equal(selection?.remainingMainUnreadCount, 1);
  assert.equal(selection?.coversAllMainUnread, false);

  // After advancing cursor to msgA's exact microsecond orderKey + id, msgA is read while msgB remains unread.
  const advancedAnchor = {
    ...anchor,
    lastReadAt: msgA.createdAt,
    lastReadMessageId: msgA.id,
    lastReadOrderKey: msgA.orderKey,
    unreadCount: 1,
  };
  assert.equal(isChatMessageUnreadForAnchor(msgA, advancedAnchor, currentUserId), false);
  assert.equal(isChatMessageUnreadForAnchor(msgB, advancedAnchor, currentUserId), true);

  // Lossless nextBefore updates on replace, top-trim, and anchorFound:false with hasMore:true.
  const initialWindow = Array.from({ length: 315 }, (_, index) => message({
    createdAt: `2026-07-11T00:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000Z`,
    id: `m-${String(index).padStart(4, "0")}`,
    orderKey: `2026-07-11T00:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000${String(index).padStart(3, "0")}Z`,
  }));
  const baseSnapshot = replaceFeedMessages(undefined, initialWindow, 80, {
    hasOlderMessages: true,
    nextBefore: { createdAt: initialWindow[0]!.orderKey!, messageId: initialWindow[0]!.id },
  });
  assert.deepEqual(baseSnapshot.nextBefore, {
    createdAt: initialWindow[0]!.orderKey!,
    messageId: initialWindow[0]!.id,
  });

  // Merging 20 newer messages triggers top-trim (335 -> 320), invalidating old nextBefore to new index 0 (m-0015).
  const newerBatch = [
    initialWindow[314]!,
    ...Array.from({ length: 20 }, (_, offset) => {
      const idx = 315 + offset;
      return message({
        createdAt: `2026-07-11T00:${String(Math.floor(idx / 60)).padStart(2, "0")}:${String(idx % 60).padStart(2, "0")}.000Z`,
        id: `m-${String(idx).padStart(4, "0")}`,
        orderKey: `2026-07-11T00:${String(Math.floor(idx / 60)).padStart(2, "0")}:${String(idx % 60).padStart(2, "0")}.000${String(idx).padStart(3, "0")}Z`,
      });
    }),
  ];
  const reconciled = reconcileFeedLatestWindow(baseSnapshot, newerBatch, 80);
  assert.equal(reconciled.mergedIntoVisibleWindow, true);
  assert.equal(reconciled.snapshot.messages.length, 320);
  assert.equal(reconciled.snapshot.messages[0]?.id, "m-0015");
  assert.deepEqual(reconciled.snapshot.nextBefore, {
    createdAt: initialWindow[15]!.orderKey!,
    messageId: "m-0015",
  });

  // When server signals anchorFound: false with hasMore: true and empty messages, hasOlderMessages stays true.
  const preserved = prependOlderFeedMessages(reconciled.snapshot, [], 80, {
    anchorFound: false,
    hasOlderMessages: true,
    nextBefore: null,
  });
  assert.equal(preserved.hasOlderMessages, true);
  assert.deepEqual(preserved.nextBefore, reconciled.snapshot.nextBefore);
});

test("out-of-order latest pages preserve atomic pagination metadata and never truncate message 1 or leave stale nextBefore", () => {
  const all = Array.from({ length: 150 }, (_, idx) => {
    const n = idx + 1;
    const min = Math.floor(idx / 60);
    const sec = idx % 60;
    const ts = `2026-07-11T00:${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}.000Z`;
    return message({
      createdAt: ts,
      id: `m-${String(n).padStart(4, "0")}`,
      orderKey: `2026-07-11T00:${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}.000000Z`,
    });
  });

  // Request B (2..81, hasMore=true, nextBefore=m-0002) returns first.
  const pageB = all.slice(1, 81);
  const snapAfterB = replaceFeedMessages(undefined, pageB, 80, {
    hasOlderMessages: true,
    nextBefore: { createdAt: pageB[0]!.orderKey!, messageId: pageB[0]!.id },
    requireTailVerification: true,
  });
  assert.equal(snapAfterB.hasOlderMessages, true);
  assert.equal(snapAfterB.nextBefore?.messageId, "m-0002");

  // Stale Request A (1..80, hasMore=false, nextBefore=null) arrives late.
  const pageA = all.slice(0, 80);
  const selection = selectFresherLatestMessages(snapAfterB, pageA, {
    incomingHasOlderMessages: false,
    incomingNextBefore: null,
    pageSize: 80,
  });
  assert.equal(selection.messages[0]?.id, "m-0002");
  assert.equal(selection.messages[selection.messages.length - 1]?.id, "m-0081");
  assert.equal(selection.hasOlderMessages, true);
  assert.equal(selection.nextBefore?.messageId, "m-0002");
  assert.equal(selection.syncedPageThroughMessageId, "m-0081");

  const snapAfterLateA = replaceFeedMessages(snapAfterB, selection.messages, 80, {
    hasOlderMessages: selection.hasOlderMessages,
    latestPageSyncedMessageAt: selection.syncedPageThroughAt,
    latestPageSyncedMessageId: selection.syncedPageThroughMessageId,
    nextBefore: selection.nextBefore,
    requireTailVerification: true,
    versionIndex: selection.versionIndex,
  });
  assert.equal(snapAfterLateA.hasOlderMessages, true);
  assert.equal(snapAfterLateA.nextBefore?.messageId, "m-0002");

  // Merging older-reaching page (021..100) into 071..150 refreshes nextBefore from m-0071 to m-0021.
  const window71To150 = replaceFeedMessages(undefined, all.slice(70, 150), 80, {
    hasOlderMessages: true,
    nextBefore: { createdAt: all[70]!.orderKey!, messageId: "m-0071" },
  });
  const mergedOlder = reconcileFeedLatestWindow(window71To150, all.slice(20, 100), 80, {
    hasOlderMessages: true,
    nextBefore: { createdAt: all[20]!.orderKey!, messageId: "m-0021" },
  });
  assert.equal(mergedOlder.mergedIntoVisibleWindow, true);
  assert.equal(mergedOlder.snapshot.messages[0]?.id, "m-0021");
  assert.equal(mergedOlder.snapshot.hasOlderMessages, true);
  assert.equal(mergedOlder.snapshot.nextBefore?.messageId, "m-0021");

  // Merging 001..080 (hasOlder=false) with 002..081 (hasOlder=true) keeps hasOlder=false since m-0001 is already present.
  const window1To80 = replaceFeedMessages(undefined, pageA, 80, {
    hasOlderMessages: false,
    nextBefore: null,
  });
  const mergedFromStart = reconcileFeedLatestWindow(window1To80, pageB, 80, {
    hasOlderMessages: true,
    nextBefore: { createdAt: pageB[0]!.orderKey!, messageId: "m-0002" },
  });
  assert.equal(mergedFromStart.mergedIntoVisibleWindow, true);
  assert.equal(mergedFromStart.snapshot.messages[0]?.id, "m-0001");
  assert.equal(mergedFromStart.snapshot.hasOlderMessages, false);
  assert.equal(mergedFromStart.snapshot.nextBefore, null);

  // Staged background latest tail preserves its own hasOlderMessages/nextBefore across promoteReconciledLatestWindow.
  const contextOld = createFeedSnapshot({
    hasNewerMessages: true,
    hasOlderMessages: false,
    messages: [all[0]!],
    visiblePageSyncedThroughAt: all[0]!.orderKey!,
    visiblePageSyncedThroughMessageId: all[0]!.id,
    windowKind: "context",
  });
  const staged = reconcileFeedLatestWindow(contextOld, pageB, 80, {
    hasOlderMessages: true,
    nextBefore: { createdAt: pageB[0]!.orderKey!, messageId: "m-0002" },
  });
  assert.equal(staged.mergedIntoVisibleWindow, false);
  const promoted = promoteReconciledLatestWindow(staged.snapshot);
  assert.equal(promoted?.messages[0]?.id, "m-0002");
  assert.equal(promoted?.hasOlderMessages, true);
  assert.equal(promoted?.nextBefore?.messageId, "m-0002");
});

test("tuple verified tail boundary blocks same-microsecond unverified single message C from bypassing missing B and preserves legacy (T, null) watermark", () => {
  const sameTs = "2026-07-11T00:05:00.123Z";
  const sameOrderKey = "2026-07-11T00:05:00.123456Z";
  const msgA = message({ authorUserId: "user-other", createdAt: sameTs, id: "m-a", orderKey: sameOrderKey });
  const msgC = message({ authorUserId: "user-other", createdAt: sameTs, id: "m-c", orderKey: sameOrderKey });
  const msgD = message({ authorUserId: "user-other", createdAt: "2026-07-11T00:05:01.000Z", id: "m-d", orderKey: "2026-07-11T00:05:01.000000Z" });

  // Full window confirmed only through m-a; single confirmed msgC arrives while msgB is missing.
  const baseSnap = replaceFeedMessages(undefined, [msgA], 80, {
    hasOlderMessages: false,
    latestPageSyncedMessageAt: sameOrderKey,
    latestPageSyncedMessageId: msgA.id,
    requireTailVerification: true,
  });
  const withUnverifiedC = applyFeedMessage(baseSnap, msgC)!;
  assert.equal(withUnverifiedC.visiblePageSyncedThroughAt, sameOrderKey);
  assert.equal(withUnverifiedC.visiblePageSyncedThroughMessageId, msgA.id);
  assert.equal(hasUnverifiedConfirmedTail(withUnverifiedC), true);
  assert.equal(canLoadLatestFeedWindow(withUnverifiedC), true);

  // Composer quick-read MUST NOT mark unverified msgC read.
  const composerPlan = resolveComposerInteractionReadPlan({
    hasNewerMessages: false,
    messages: withUnverifiedC.messages,
    visiblePageSyncedThroughAt: withUnverifiedC.visiblePageSyncedThroughAt,
    visiblePageSyncedThroughMessageId: withUnverifiedC.visiblePageSyncedThroughMessageId,
  });
  assert.deepEqual(composerPlan, { kind: "flush-visible" });

  // Visible read-through observer skips unverified msgC and does NOT claim coversAllMainUnread.
  const anchor = {
    channelId: "channel-1",
    lastReadAt: "2026-07-11T00:04:00.000Z",
    lastReadMessageId: "m-0",
    lastReadOrderKey: "2026-07-11T00:04:00.000000Z",
    mainMentionCount: 0,
    manuallyUnread: false,
    mentionCount: 0,
    threadMentionCount: 0,
    threadUnreadCount: 0,
    unreadCount: 3,
  };
  const container = {
    clientHeight: 400,
    getBoundingClientRect: () => ({ bottom: 400, height: 400, top: 0 }),
    querySelectorAll: () => [
      { dataset: { chatMessageId: msgA.id }, getBoundingClientRect: () => ({ bottom: 100, height: 60, top: 40 }) },
      { dataset: { chatMessageId: msgC.id }, getBoundingClientRect: () => ({ bottom: 180, height: 60, top: 120 }) },
    ],
    scrollHeight: 400,
    scrollTop: 0,
  } as unknown as HTMLElement;
  const selection = selectChatReadThroughCandidate({
    container,
    currentUserId,
    hasNewerMessages: false,
    messages: withUnverifiedC.messages,
    unreadAnchor: anchor,
    visiblePageSyncedThroughAt: withUnverifiedC.visiblePageSyncedThroughAt,
    visiblePageSyncedThroughMessageId: withUnverifiedC.visiblePageSyncedThroughMessageId,
  });
  assert.equal(selection?.candidate.id, msgA.id);
  assert.equal(selection?.coversAllMainUnread, false);
  assert.equal(selection?.remainingMainUnreadCount, 2);

  // Latest-window overlap check MUST NOT treat unverified msgC as overlap with [msgC, msgD].
  const overlapAttempt = reconcileFeedLatestWindow(withUnverifiedC, [msgC, msgD], 2);
  assert.equal(overlapAttempt.mergedIntoVisibleWindow, false);

  // Legacy (T, null) watermark represents (T, +Infinity) and MUST NOT be narrowed to (T, "m-a").
  assert.equal(
    compareChatReadPosition(
      { createdAt: sameTs, messageId: msgA.id, orderKey: sameOrderKey },
      { createdAt: sameTs, messageId: null, orderKey: sameOrderKey },
    ),
    -1,
  );
  const baseChannel = channel({ unreadCount: 1 });
  const legacyChannel = {
    ...baseChannel,
    members: baseChannel.members.map((member) => (
      member.userId === currentUserId
        ? {
            ...member,
            lastReadAt: sameTs,
            lastReadMessageId: null,
            lastReadOrderKey: sameOrderKey,
          }
        : member
    )),
  };
  const legacyEntry: OptimisticChannelReadEntry = {
    channelId: legacyChannel.id,
    clearedMentionCount: 0,
    coveredCount: 1,
    hasExplicitMessageTarget: true,
    includeThreads: false,
    kind: "read",
    readStateVersion: legacyChannel.members[0]!.lastViewedAt,
    targetCreatedAt: sameTs,
    targetMessageId: msgA.id,
    targetOrderKey: sameOrderKey,
  };
  const projectedChannel = projectChannelWithOptimisticRead(legacyChannel, legacyEntry, currentUserId);
  assert.equal(projectedChannel.members.find((m) => m.userId === currentUserId)?.lastReadMessageId, null);
  const projectedAnchor = projectUnreadAnchorWithOptimisticRead(
    buildUnreadAnchor(legacyChannel, currentUserId),
    legacyEntry,
  );
  assert.equal(projectedAnchor?.lastReadMessageId, null);
});

test("silent restore scroll-up beyond context radius retains user anchor after re-fetching around scrolled anchor", () => {
  const all = Array.from({ length: 240 }, (_, idx) => {
    const n = idx + 1;
    const min = Math.floor(idx / 60);
    const sec = idx % 60;
    const ts = `2026-07-11T00:${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}.000Z`;
    return message({ createdAt: ts, id: `m-${String(n).padStart(3, "0")}` });
  });
  const oldContext = all.slice(100, 179); // 101..179 around initial anchor m-140
  const scrolledAnchor = { messageId: "m-070", offsetTop: 24 };
  assert.equal(oldContext.some((item) => item.id === scrolledAnchor.messageId), false);

  // Re-fetching context around scrolled anchor m-070 yields 31..109 which preserves m-070 and restores pixel offset.
  const userAnchorContext = all.slice(30, 109);
  const nextSnapshot = replaceFeedMessages(undefined, userAnchorContext, 80, {
    hasNewerMessages: true,
    hasOlderMessages: true,
    windowKind: "context",
  });
  assert.equal(nextSnapshot.messages.some((item) => item.id === scrolledAnchor.messageId), true);
  let restoredTop: number | null = null;
  const fakeRow = {
    dataset: { chatMessageId: scrolledAnchor.messageId },
    getBoundingClientRect: () => ({ bottom: 260, top: 200 }),
  };
  const fakeContainer = {
    scrollHeight: 3_000,
    scrollTop: 100,
    style: { scrollBehavior: "" },
    getBoundingClientRect: () => ({ bottom: 500, top: 20 }),
    querySelectorAll: () => [fakeRow],
    scrollTo: (options: ScrollToOptions) => {
      restoredTop = Number(options.top ?? 0);
      fakeContainer.scrollTop = restoredTop;
    },
  } as unknown as HTMLElement;
  assert.equal(restoreChatFeedScrollAnchor(fakeContainer, scrolledAnchor), true);
  assert.equal(restoredTop, 256);

  // P2-2: continuous scroll-up (140 -> 70 -> 20) keeps following until returned context contains m-020.
  const secondScrolledAnchor = { messageId: "m-020", offsetTop: 18 };
  assert.equal(userAnchorContext.some((item) => item.id === secondScrolledAnchor.messageId), false);
  const thirdContext = all.slice(0, 59); // 1..59 around m-020
  assert.equal(thirdContext.some((item) => item.id === secondScrolledAnchor.messageId), true);
});

test("frontend manual-unread candidate priority matches production server projection and background latest-window trim updates pagination cursor", () => {
  // Verify exact server buildChannels() projection formula: manuallyUnread && rawUnread === 0 => unreadCount: 1.
  const sharedServerSource = readFileSync(new URL("../server/modules/chat/shared.ts", import.meta.url), "utf8");
  assert.match(sharedServerSource, /unreadCount: currentMember\?\.manuallyUnread && unreadCount === 0 \? 1 : unreadCount/);
  const buildServerManualUnreadChannel = (rawOtherUserUnread: number, lastRead: ChatMessage) => channel({
    members: channel().members.map((member) => (
      member.userId === currentUserId
        ? {
            ...member,
            lastReadAt: lastRead.createdAt,
            lastReadMessageId: lastRead.id,
            lastReadOrderKey: lastRead.orderKey,
            manuallyUnread: true,
          }
        : member
    )),
    unreadCount: rawOtherUserUnread === 0 ? 1 : rawOtherUserUnread,
  });

  const m1Read = message({ authorUserId, createdAt: "2026-07-11T00:01:00.000Z", id: "m-1", orderKey: "2026-07-11T00:01:00.000000Z" });
  const m2Own = message({ authorUserId: currentUserId, createdAt: "2026-07-11T00:02:00.000Z", id: "m-2", orderKey: "2026-07-11T00:02:00.000000Z" });
  const m3Other = message({ authorUserId, createdAt: "2026-07-11T00:03:00.000Z", id: "m-3", orderKey: "2026-07-11T00:03:00.000000Z" });

  // Case 1 (State Y): B (own) precedes C (other-user unread) with production manuallyUnread=true, unreadCount=1 -> MUST pick C.
  const anchorWithOtherUnread = buildUnreadAnchor(buildServerManualUnreadChannel(1, m1Read), currentUserId)!;
  assert.equal(anchorWithOtherUnread.unreadCount, 1);
  assert.equal(anchorWithOtherUnread.manuallyUnread, true);
  const jumpTarget = resolveUnreadJumpTarget({
    currentUserId,
    hasNewerMessages: false,
    hasOlderMessages: false,
    messages: [m1Read, m2Own, m3Other],
    unreadAnchor: anchorWithOtherUnread,
  });
  assert.equal(jumpTarget?.messageId, m3Other.id);
  assert.equal(jumpTarget?.dividerIndex, 2);
  assert.equal(isChatMessageUnreadForAnchor(m2Own, anchorWithOtherUnread, currentUserId), false);
  assert.equal(isChatMessageUnreadForAnchor(m3Other, anchorWithOtherUnread, currentUserId), true);

  // Read-through observer also prioritizes C over B when only B is visible (must NOT pick B!).
  const containerOnlyBVisible = {
    clientHeight: 200,
    getBoundingClientRect: () => ({ bottom: 200, height: 200, top: 0 }),
    querySelectorAll: () => [
      { dataset: { chatMessageId: m1Read.id }, getBoundingClientRect: () => ({ bottom: 50, height: 50, top: 0 }) },
      { dataset: { chatMessageId: m2Own.id }, getBoundingClientRect: () => ({ bottom: 120, height: 60, top: 60 }) },
      { dataset: { chatMessageId: m3Other.id }, getBoundingClientRect: () => ({ bottom: 400, height: 60, top: 340 }) },
    ],
    scrollHeight: 450,
    scrollTop: 0,
  } as unknown as HTMLElement;
  assert.equal(
    selectChatReadThroughCandidate({
      container: containerOnlyBVisible,
      currentUserId,
      hasNewerMessages: false,
      hasOlderMessages: false,
      messages: [m1Read, m2Own, m3Other],
      unreadAnchor: anchorWithOtherUnread,
      visiblePageSyncedThroughAt: m3Other.orderKey,
      visiblePageSyncedThroughMessageId: m3Other.id,
    }),
    null,
  );

  // Case 2 (State X, real production projection: rawOtherUnread=0 -> server returns unreadCount: 1, manuallyUnread: true):
  const anchorManualOwnOnly = buildUnreadAnchor(buildServerManualUnreadChannel(0, m1Read), currentUserId)!;
  assert.equal(anchorManualOwnOnly.unreadCount, 1);
  assert.equal(anchorManualOwnOnly.manuallyUnread, true);

  // - Incomplete newer window (hasNewerMessages=true): cannot rule out off-screen C -> MUST defer to server & skip read-through.
  const incompleteNewerJump = resolveUnreadJumpTarget({
    currentUserId,
    hasNewerMessages: true,
    hasOlderMessages: false,
    messages: [m1Read, m2Own],
    unreadAnchor: anchorManualOwnOnly,
  });
  assert.equal(incompleteNewerJump?.jumpTarget.contextRequired, true);
  assert.equal(incompleteNewerJump?.messageId, null);
  assert.equal(
    selectChatReadThroughCandidate({
      container: containerOnlyBVisible,
      currentUserId,
      hasNewerMessages: true,
      hasOlderMessages: false,
      messages: [m1Read, m2Own],
      unreadAnchor: anchorManualOwnOnly,
      visiblePageSyncedThroughAt: m2Own.orderKey,
      visiblePageSyncedThroughMessageId: m2Own.id,
    }),
    null,
  );

  // - Incomplete older window (hasOlderMessages=true with first loaded strictly after watermark): MUST defer to server & skip read-through.
  const incompleteOlderJump = resolveUnreadJumpTarget({
    currentUserId,
    hasNewerMessages: false,
    hasOlderMessages: true,
    messages: [m2Own],
    unreadAnchor: anchorManualOwnOnly,
  });
  assert.equal(incompleteOlderJump?.jumpTarget.contextRequired, true);
  assert.equal(
    selectChatReadThroughCandidate({
      container: containerOnlyBVisible,
      currentUserId,
      hasNewerMessages: false,
      hasOlderMessages: true,
      messages: [m2Own],
      unreadAnchor: anchorManualOwnOnly,
      visiblePageSyncedThroughAt: m2Own.orderKey,
      visiblePageSyncedThroughMessageId: m2Own.id,
    }),
    null,
  );

  // - Unverified tail (visiblePageSyncedThroughAt before m2Own, e.g. single confirmed own message B while C may be missing):
  //   BOTH resolveUnreadJumpTarget AND selectChatReadThroughCandidate MUST reject local fallback and defer to server!
  const unverifiedJumpByFlag = resolveUnreadJumpTarget({
    currentUserId,
    hasNewerMessages: false,
    hasOlderMessages: false,
    hasUnverifiedTailMessages: true,
    messages: [m1Read, m2Own],
    unreadAnchor: anchorManualOwnOnly,
  });
  assert.equal(unverifiedJumpByFlag?.jumpTarget.contextRequired, true);
  assert.equal(unverifiedJumpByFlag?.messageId, null);
  const unverifiedJumpByBoundary = resolveUnreadJumpTarget({
    currentUserId,
    hasNewerMessages: false,
    hasOlderMessages: false,
    messages: [m1Read, m2Own],
    unreadAnchor: anchorManualOwnOnly,
    visiblePageSyncedThroughAt: m1Read.orderKey,
    visiblePageSyncedThroughMessageId: m1Read.id,
  });
  assert.equal(unverifiedJumpByBoundary?.jumpTarget.contextRequired, true);
  assert.equal(unverifiedJumpByBoundary?.messageId, null);
  assert.equal(
    selectChatReadThroughCandidate({
      container: containerOnlyBVisible,
      currentUserId,
      hasNewerMessages: false,
      hasOlderMessages: false,
      messages: [m1Read, m2Own],
      unreadAnchor: anchorManualOwnOnly,
      visiblePageSyncedThroughAt: m1Read.orderKey,
      visiblePageSyncedThroughMessageId: m1Read.id,
    }),
    null,
  );

  // - Complete verified window: zero other-user messages proves realUnread===0 -> falls back to own message B (server rank 0)
  //   for BOTH divider/jump AND visible read-through!
  const completeOwnFallback = resolveUnreadJumpTarget({
    currentUserId,
    hasNewerMessages: false,
    hasOlderMessages: false,
    messages: [m1Read, m2Own],
    unreadAnchor: anchorManualOwnOnly,
  });
  assert.equal(completeOwnFallback?.messageId, m2Own.id);
  assert.equal(completeOwnFallback?.dividerIndex, 1);
  const readThroughOwn = selectChatReadThroughCandidate({
    container: containerOnlyBVisible,
    currentUserId,
    hasNewerMessages: false,
    hasOlderMessages: false,
    messages: [m1Read, m2Own],
    unreadAnchor: anchorManualOwnOnly,
    visiblePageSyncedThroughAt: m2Own.orderKey,
    visiblePageSyncedThroughMessageId: m2Own.id,
  });
  assert.equal(readThroughOwn?.candidate.id, m2Own.id);
  assert.equal(readThroughOwn?.coversAllMainUnread, true);

  // - Complete verified window with nothing after watermark -> falls back to latest visible message (server rank 1).
  const latestFallback = resolveUnreadJumpTarget({
    currentUserId,
    hasNewerMessages: false,
    hasOlderMessages: false,
    messages: [m1Read],
    unreadAnchor: anchorManualOwnOnly,
  });
  assert.equal(latestFallback?.messageId, m1Read.id);
  assert.equal(latestFallback?.dividerIndex, 0);
  const readThroughLatest = selectChatReadThroughCandidate({
    container: containerOnlyBVisible,
    currentUserId,
    hasNewerMessages: false,
    hasOlderMessages: false,
    messages: [m1Read],
    unreadAnchor: anchorManualOwnOnly,
    visiblePageSyncedThroughAt: m1Read.orderKey,
    visiblePageSyncedThroughMessageId: m1Read.id,
  });
  assert.equal(readThroughLatest?.candidate.id, m1Read.id);
  assert.equal(readThroughLatest?.coversAllMainUnread, true);

  // Verifier micro-fix: trimming a full 320-message background latestWindowMessages updates latestWindowHasOlderMessages & latestWindowNextBefore.
  const fullTail = Array.from({ length: 320 }, (_, idx) => {
    const min = Math.floor(idx / 60);
    const sec = idx % 60;
    const ts = `2026-07-11T01:${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}.000Z`;
    return message({
      createdAt: ts,
      id: `tail-${String(idx).padStart(4, "0")}`,
      orderKey: `2026-07-11T01:${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}.000000Z`,
    });
  });
  const historicalWithFullTail = createFeedSnapshot({
    hasNewerMessages: true,
    latestPageSyncedMessageAt: fullTail[319]!.orderKey!,
    latestPageSyncedMessageId: fullTail[319]!.id,
    latestWindowHasOlderMessages: false,
    latestWindowMessages: fullTail,
    latestWindowNextBefore: null,
    messages: [m1Read],
    windowKind: "context",
  });
  const extraLive = message({
    createdAt: "2026-07-11T02:00:00.000Z",
    id: "tail-0320",
    orderKey: "2026-07-11T02:00:00.000000Z",
  });
  const afterTrim = applyFeedMessage(historicalWithFullTail, extraLive)!;
  assert.equal(afterTrim.latestWindowMessages.length, 320);
  assert.equal(afterTrim.latestWindowMessages[0]?.id, "tail-0001");
  assert.equal(afterTrim.latestWindowHasOlderMessages, true);
  assert.equal(afterTrim.latestWindowNextBefore?.messageId, "tail-0001");
});

test("targeted PATCH /read 404 suppresses infinite retry loops, triggers bounded single-message recovery, and preserves predecessor progress on leave", async () => {
  setActiveAuthSessionUser(currentUserId);

  const mkTarget = (
    id: string,
    createdAt: string,
    remainingMainUnreadCount: number,
    clearsAllMainUnread = remainingMainUnreadCount === 0,
  ) => ({
    baselineLastViewedAt: "2026-07-11T00:00:00.000Z",
    baselineMainMentionCount: 0,
    baselineUnreadCount: 2,
    channelId: "channel-1",
    clearsAllMainUnread,
    clearsThreads: false,
    remainingMainMentionCount: 0,
    remainingMainUnreadCount,
    targetCreatedAt: createdAt,
    targetMessageId: id,
  });

  // 1. P1-3: Missed message.deleted SSE -> PATCH 003 gets 404 -> bounded refresh confirms deletion ->
  //    never repeats PATCH 003 even when active DOM keeps re-sampling or summary-only channel snapshots arrive.
  {
    const { advanceBy, clock } = createFakeClock();
    const readCalls: Array<{ includeThreads?: boolean; messageId?: string }> = [];
    const refreshCalls: string[] = [];
    let message003Deleted = false;

    const controller = new ChatReadReceiptController({
      clock,
      getAuthSession: getActiveAuthSessionSnapshot,
      isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
      markChannelRead: async (channelId, input) => {
        readCalls.push(input);
        if (input.messageId === "m-003") {
          throw new ApiError(404, `/api/chat/channels/${channelId}/read`, "Not found");
        }
        return {
          channel: channel({
            id: channelId,
            members: channel().members.map((member) => member.userId === currentUserId
              ? { ...member, lastReadAt: "2026-07-11T00:02:00.000Z", lastReadMessageId: input.messageId ?? null, lastViewedAt: "2026-07-11T00:04:00.000Z", manuallyUnread: false }
              : member),
            unreadCount: 0,
          }),
        };
      },
      onRefreshMissingTarget: async (_channelId, messageId) => {
        refreshCalls.push(messageId);
        message003Deleted = true;
        return "deleted";
      },
      onRetryReady: () => {
        // Simulate active page re-sampling DOM after refresh marks 003 deleted.
        const target = message003Deleted
          ? mkTarget("m-002", "2026-07-11T00:02:00.000Z", 0, true)
          : mkTarget("m-003", "2026-07-11T00:03:00.000Z", 0, true);
        controller.commitReadTarget(target, { immediate: true });
      },
      setChannelUnread: async ({ channelId }) => ({ channel: channel({ id: channelId, unreadCount: 2 }) }),
    });

    controller.commitReadTarget(mkTarget("m-003", "2026-07-11T00:03:00.000Z", 0, true), { immediate: true });
    await flushMicrotasks();

    // Even if summary-only channel snapshot arrives or caller tries re-committing m-003, m-003 is never retried.
    controller.reconcileServerChannel(channel({ unreadCount: 1 }));
    controller.commitReadTarget(mkTarget("m-003", "2026-07-11T00:03:00.000Z", 0, true), { immediate: true });
    await advanceBy(18_000);
    await flushMicrotasks();

    assert.deepEqual(refreshCalls, ["m-003"]);
    assert.deepEqual(readCalls, [{ messageId: "m-003" }, { messageId: "m-002" }]);
  }

  // 2. P1-3 (refresh fails with 500): bounded to at most 1 retry of GET refresh, ZERO infinite PATCH 003 loop.
  {
    const { advanceBy, clock } = createFakeClock();
    const readCalls: Array<{ includeThreads?: boolean; messageId?: string }> = [];
    const refreshCalls: string[] = [];

    const controller = new ChatReadReceiptController({
      clock,
      getAuthSession: getActiveAuthSessionSnapshot,
      isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
      markChannelRead: async (channelId, input) => {
        readCalls.push(input);
        throw new ApiError(404, `/api/chat/channels/${channelId}/read`, "Not found");
      },
      onReadCycleSettled: () => {
        // Active DOM still sees stale undeleted m-003 and tries to re-commit it.
        controller.commitReadTarget(mkTarget("m-003", "2026-07-11T00:03:00.000Z", 0, true), { immediate: true });
      },
      onRefreshMissingTarget: async (_channelId, messageId) => {
        refreshCalls.push(messageId);
        return "failed";
      },
      setChannelUnread: async ({ channelId }) => ({ channel: channel({ id: channelId, unreadCount: 2 }) }),
    });

    controller.commitReadTarget(mkTarget("m-003", "2026-07-11T00:03:00.000Z", 0, true), { immediate: true });
    await flushMicrotasks();
    await advanceBy(18_000);
    await flushMicrotasks();

    assert.deepEqual(readCalls, [{ messageId: "m-003" }]);
    assert.equal(refreshCalls.length, 2); // initial attempt + 1 bounded retry
  }

  // 3. P1-3 (higher valid target m-004 queued while m-003 404s): m-004 is preserved and executed cleanly.
  {
    const { clock } = createFakeClock();
    const readCalls: Array<{ includeThreads?: boolean; messageId?: string }> = [];
    const firstRead = createDeferred<{ channel: ChatChannel }>();

    const controller = new ChatReadReceiptController({
      clock,
      getAuthSession: getActiveAuthSessionSnapshot,
      isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
      markChannelRead: async (channelId, input) => {
        readCalls.push(input);
        if (input.messageId === "m-003") return firstRead.promise;
        return {
          channel: channel({
            id: channelId,
            members: channel().members.map((member) => member.userId === currentUserId
              ? { ...member, lastReadAt: "2026-07-11T00:04:00.000Z", lastReadMessageId: "m-004", lastViewedAt: "2026-07-11T00:05:00.000Z", manuallyUnread: false }
              : member),
            unreadCount: 0,
          }),
        };
      },
      onRefreshMissingTarget: async () => "deleted",
      setChannelUnread: async ({ channelId }) => ({ channel: channel({ id: channelId, unreadCount: 2 }) }),
    });

    controller.commitReadTarget(mkTarget("m-003", "2026-07-11T00:03:00.000Z", 1, false), { immediate: true });
    await flushMicrotasks();
    controller.commitReadTarget(mkTarget("m-004", "2026-07-11T00:04:00.000Z", 0, true), { immediate: true });
    firstRead.reject(new ApiError(404, "/api/chat/channels/channel-1/read", "Not found"));
    await flushMicrotasks();

    assert.deepEqual(readCalls, [{ messageId: "m-003" }, { messageId: "m-004" }]);
  }

  // 4. P1-3 (channel inaccessible / 403 forbidden): opens circuit without cascading 404s or blanket full-channel read.
  {
    const { advanceBy, clock } = createFakeClock();
    const readCalls: Array<{ includeThreads?: boolean; messageId?: string }> = [];

    const controller = new ChatReadReceiptController({
      clock,
      getAuthSession: getActiveAuthSessionSnapshot,
      isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
      markChannelRead: async (channelId, input) => {
        readCalls.push(input);
        throw new ApiError(404, `/api/chat/channels/${channelId}/read`, "Channel not found");
      },
      onRefreshMissingTarget: async () => "forbidden",
      setChannelUnread: async ({ channelId }) => ({ channel: channel({ id: channelId, unreadCount: 2 }) }),
    });

    controller.commitReadTarget(mkTarget("m-002", "2026-07-11T00:02:00.000Z", 1, false), { immediate: false });
    controller.commitReadTarget(mkTarget("m-003", "2026-07-11T00:03:00.000Z", 0, true), { immediate: true });
    await flushMicrotasks();
    controller.commitReadTarget(mkTarget("m-001", "2026-07-11T00:01:00.000Z", 2, false), { immediate: true });
    await advanceBy(10_000);
    await flushMicrotasks();

    assert.deepEqual(readCalls, [{ messageId: "m-003" }]);
  }

  // 5. P2-1: m-002 observed in coalesce window -> m-003 preempts -> m-003 returns 404 -> user leaves channel
  //    (dispose/unmount before backoff) -> m-002 is still submitted cleanly without re-reading DOM!
  {
    const { advanceBy, clock } = createFakeClock();
    const readCalls: Array<{ includeThreads?: boolean; messageId?: string }> = [];
    const read003 = createDeferred<{ channel: ChatChannel }>();

    const controller = new ChatReadReceiptController({
      clock,
      getAuthSession: getActiveAuthSessionSnapshot,
      isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
      markChannelRead: async (channelId, input) => {
        readCalls.push(input);
        if (input.messageId === "m-003") return read003.promise;
        return {
          channel: channel({
            id: channelId,
            members: channel().members.map((member) => member.userId === currentUserId
              ? { ...member, lastReadAt: "2026-07-11T00:02:00.000Z", lastReadMessageId: "m-002", lastViewedAt: "2026-07-11T00:05:00.000Z", manuallyUnread: false }
              : member),
            unreadCount: 0,
          }),
        };
      },
      onRefreshMissingTarget: async () => "deleted",
      setChannelUnread: async ({ channelId }) => ({ channel: channel({ id: channelId, unreadCount: 2 }) }),
    });

    // Observe m-002 in coalesce window, then m-003 preempts before 200ms elapses.
    controller.commitReadTarget(mkTarget("m-002", "2026-07-11T00:02:00.000Z", 1, false), { immediate: false });
    await advanceBy(50);
    controller.commitReadTarget(mkTarget("m-003", "2026-07-11T00:03:00.000Z", 0, true), { immediate: true });
    await flushMicrotasks();

    // User leaves channel before m-003 fails with 404.
    controller.dispose();
    read003.reject(new ApiError(404, "/api/chat/channels/channel-1/read", "Not found"));
    await flushMicrotasks();
    await flushMicrotasks();

    assert.deepEqual(readCalls, [{ messageId: "m-003" }, { messageId: "m-002" }]);
  }

  // 5b. P2-1: user leaves channel while single-message refresh is still in flight -> resolves "deleted" and recovers m-002.
  {
    const { advanceBy, clock } = createFakeClock();
    const readCalls: Array<{ includeThreads?: boolean; messageId?: string }> = [];
    const refreshed003 = createDeferred<"deleted">();

    const controller = new ChatReadReceiptController({
      clock,
      getAuthSession: getActiveAuthSessionSnapshot,
      isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
      markChannelRead: async (channelId, input) => {
        readCalls.push(input);
        if (input.messageId === "m-003") {
          throw new ApiError(404, `/api/chat/channels/${channelId}/read`, "Not found");
        }
        return { channel: channel({ id: channelId, unreadCount: 0 }) };
      },
      onRefreshMissingTarget: async () => refreshed003.promise,
      setChannelUnread: async ({ channelId }) => ({ channel: channel({ id: channelId, unreadCount: 2 }) }),
    });

    controller.commitReadTarget(mkTarget("m-002", "2026-07-11T00:02:00.000Z", 1, false), { immediate: false });
    controller.commitReadTarget(mkTarget("m-003", "2026-07-11T00:03:00.000Z", 0, true), { immediate: true });
    await flushMicrotasks();
    controller.dispose();
    refreshed003.resolve("deleted");
    await flushMicrotasks();
    await advanceBy(10_000);
    assert.deepEqual(readCalls, [{ messageId: "m-003" }, { messageId: "m-002" }]);
  }

  // 6. P2-1 safety: external manual unread or account switch revokes saved predecessor m-002.
  {
    const { clock } = createFakeClock();
    const readCalls: Array<{ includeThreads?: boolean; messageId?: string }> = [];
    const read003 = createDeferred<{ channel: ChatChannel }>();

    const controller = new ChatReadReceiptController({
      clock,
      getAuthSession: getActiveAuthSessionSnapshot,
      isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
      markChannelRead: async (_channelId, input) => {
        readCalls.push(input);
        return read003.promise;
      },
      onRefreshMissingTarget: async () => "deleted",
      setChannelUnread: async ({ channelId }) => ({ channel: channel({ id: channelId, unreadCount: 2 }) }),
    });

    controller.commitReadTarget(mkTarget("m-002", "2026-07-11T00:02:00.000Z", 1, false), { immediate: false });
    controller.commitReadTarget(mkTarget("m-003", "2026-07-11T00:03:00.000Z", 0, true), { immediate: true });
    await flushMicrotasks();
    // External device manually marks channel unread -> bumps epoch & revokes m-002 fallback.
    controller.reconcileServerChannel(
      channel({
        members: channel().members.map((member) => member.userId === currentUserId
          ? { ...member, lastReadAt: "2026-07-11T00:00:00.000Z", lastViewedAt: "2026-07-11T00:10:00.000Z", manuallyUnread: true }
          : member),
        unreadCount: 2,
      }),
    );
    read003.reject(new ApiError(404, "/api/chat/channels/channel-1/read", "Not found"));
    await flushMicrotasks();
    await flushMicrotasks();

    assert.deepEqual(readCalls, [{ messageId: "m-003" }]);
  }
});

test("Round 14 P1-4, P1-5, P1-6, P2-2, and P2-3 behavioral regressions: per-target refresh budget, post-404 freshness, cross-team isolation, exact fallback mention counts, and channel accessibility probe", async (t) => {
  clearChatFeedSessionCache();
  setActiveAuthSessionUser(currentUserId);
  clearTabChatSyncCursors();

  const mkTarget = (
    id: string,
    createdAt: string,
    remainingMainUnreadCount: number,
    clearsAllMainUnread = remainingMainUnreadCount === 0,
  ) => ({
    baselineLastViewedAt: "2026-07-11T00:00:00.000Z",
    baselineMainMentionCount: 0,
    baselineUnreadCount: 2,
    channelId: "channel-1",
    clearsAllMainUnread,
    clearsThreads: false,
    remainingMainMentionCount: 0,
    remainingMainUnreadCount,
    targetCreatedAt: createdAt,
    targetMessageId: id,
  });

  // 1. R14 P1-4: Two 500s on the SAME single-message refresh exhaust ONLY that target's budget
  //    without tripping the channel-level circuit, so subsequent valid message m-004 executes cleanly.
  {
    const { advanceBy, clock } = createFakeClock();
    const readCalls: Array<{ includeThreads?: boolean; messageId?: string }> = [];
    const refreshCalls: string[] = [];

    const controller = new ChatReadReceiptController({
      clock,
      getAuthSession: getActiveAuthSessionSnapshot,
      isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
      markChannelRead: async (channelId, input) => {
        readCalls.push(input);
        if (input.messageId === "m-003") {
          throw new ApiError(404, `/api/chat/channels/${channelId}/read`, "Not found");
        }
        return {
          channel: channel({
            id: channelId,
            members: channel().members.map((member) => member.userId === currentUserId
              ? { ...member, lastReadAt: "2026-07-11T00:04:00.000Z", lastReadMessageId: input.messageId ?? null, lastViewedAt: "2026-07-11T00:05:00.000Z", manuallyUnread: false }
              : member),
            unreadCount: 0,
          }),
        };
      },
      onRefreshMissingTarget: async (_channelId, messageId) => {
        refreshCalls.push(messageId);
        return "failed";
      },
      setChannelUnread: async ({ channelId }) => ({ channel: channel({ id: channelId, unreadCount: 2 }) }),
    });

    controller.commitReadTarget(mkTarget("m-003", "2026-07-11T00:03:00.000Z", 0, true), { immediate: true });
    await flushMicrotasks();
    await advanceBy(10_000);
    await flushMicrotasks();
    assert.deepEqual(refreshCalls, ["m-003", "m-003"]);
    assert.deepEqual(readCalls, [{ messageId: "m-003" }]);

    // m-003 stays suppressed, while new valid m-004 executes immediately!
    controller.commitReadTarget(mkTarget("m-003", "2026-07-11T00:03:00.000Z", 0, true), { immediate: true });
    controller.commitReadTarget(mkTarget("m-004", "2026-07-11T00:04:00.000Z", 0, true), { immediate: true });
    await flushMicrotasks();
    assert.deepEqual(readCalls, [{ messageId: "m-003" }, { messageId: "m-004" }]);
    controller.destroyForSessionEnd();
  }

  // 2. R14 P1-5: Pre-404 in-flight image GET cannot satisfy post-404 read recovery; a fresh post-404 GET runs
  //    and recovers m-002; and a contradictory fresh "active" GET still preserves predecessor m-002 without looping m-003.
  {
    clearChatFeedSessionCache();
    setActiveAuthSessionUser(currentUserId);
    const firstImageGet = createDeferred<Response>();
    const secondRecoveryGet = createDeferred<Response>();
    let fetchCalls = 0;
    const fetchMock = t.mock.method(globalThis, "fetch", async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) return firstImageGet.promise;
      return secondRecoveryGet.promise;
    });

    const { clock } = createFakeClock();
    const readCalls: Array<{ includeThreads?: boolean; messageId?: string }> = [];
    const controller = new ChatReadReceiptController({
      clock,
      getAuthSession: getActiveAuthSessionSnapshot,
      isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
      markChannelRead: async (channelId, input) => {
        readCalls.push(input);
        if (input.messageId === "m-003") {
          throw new ApiError(404, `/api/chat/channels/${channelId}/read`, "Not found");
        }
        return { channel: channel({ id: channelId, unreadCount: 0 }) };
      },
      onRefreshMissingTarget: refreshChatMessageForReadRecovery,
      setChannelUnread: async ({ channelId }) => ({ channel: channel({ id: channelId, unreadCount: 2 }) }),
    });

    // 120ms: image self-heal GET 003 starts before deletion.
    const imagePromise = refreshChatAttachmentMessage({ channelId: "channel-1", id: "m-003" });
    assert.equal(fetchCalls, 1);

    // 130ms/162ms: m-002 observed, m-003 returns 404 -> recovery MUST start a fresh GET #2.
    controller.commitReadTarget(mkTarget("m-002", "2026-07-11T00:02:00.000Z", 1, false), { immediate: false });
    controller.commitReadTarget(mkTarget("m-003", "2026-07-11T00:03:00.000Z", 0, true), { immediate: true });
    await flushMicrotasks();
    assert.equal(fetchCalls, 2);

    // Pre-404 GET #1 resolves stale active; post-404 GET #2 resolves deleted -> m-002 is submitted cleanly!
    firstImageGet.resolve(
      new Response(JSON.stringify({ message: message({ id: "m-003", createdAt: "2026-07-11T00:03:00.000Z" }) }), {
        headers: { "Content-Type": "application/json" },
        status: 200,
      }),
    );
    secondRecoveryGet.resolve(
      new Response(JSON.stringify({
        message: message({
          deletedAt: "2026-07-11T00:03:10.000Z",
          id: "m-003",
          createdAt: "2026-07-11T00:03:00.000Z",
          updatedAt: "2026-07-11T00:03:10.000Z",
        }),
      }), {
        headers: { "Content-Type": "application/json" },
        status: 200,
      }),
    );
    await imagePromise;
    await flushMicrotasks();
    await flushMicrotasks();
    assert.deepEqual(readCalls, [{ messageId: "m-003" }, { messageId: "m-002" }]);
    controller.destroyForSessionEnd();
    fetchMock.mock.restore();

    // Contradictory fresh "active" response still keeps m-003 suppressed and promotes predecessor m-002.
    const readCallsContradictory: Array<{ includeThreads?: boolean; messageId?: string }> = [];
    const controller2 = new ChatReadReceiptController({
      clock,
      getAuthSession: getActiveAuthSessionSnapshot,
      isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
      markChannelRead: async (channelId, input) => {
        readCallsContradictory.push(input);
        if (input.messageId === "m-003") {
          throw new ApiError(404, `/api/chat/channels/${channelId}/read`, "Not found");
        }
        return { channel: channel({ id: channelId, unreadCount: 0 }) };
      },
      onRefreshMissingTarget: async () => "active",
      setChannelUnread: async ({ channelId }) => ({ channel: channel({ id: channelId, unreadCount: 2 }) }),
    });
    controller2.commitReadTarget(mkTarget("m-002", "2026-07-11T00:02:00.000Z", 1, false), { immediate: false });
    controller2.commitReadTarget(mkTarget("m-003", "2026-07-11T00:03:00.000Z", 0, true), { immediate: true });
    await flushMicrotasks();
    await flushMicrotasks();
    controller2.commitReadTarget(mkTarget("m-003", "2026-07-11T00:03:00.000Z", 0, true), { immediate: true });
    await flushMicrotasks();
    assert.deepEqual(readCallsContradictory, [{ messageId: "m-003" }, { messageId: "m-002" }]);
    controller2.destroyForSessionEnd();
  }

  // 3. R14 P1-6: Same-account cross-team switch (A -> B and A -> B -> A) revokes fallback read targets,
  //    refresh timers, and in-flight refreshes while preserving cold-start null -> A discovery.
  {
    clearChatFeedSessionCache();
    setActiveAuthSessionUser(currentUserId);
    setActiveChatSyncTeamId(currentUserId, "team-a");

    // 3a. Team A -> B cancels pending refresh timer & revokes predecessor m-002.
    {
      const { advanceBy, clock } = createFakeClock();
      const readCalls: Array<{ includeThreads?: boolean; messageId?: string }> = [];
      const refreshCalls: string[] = [];
      const refreshDeferred = createDeferred<"deleted">();
      const controller = new ChatReadReceiptController({
        clock,
        getAuthSession: getActiveAuthSessionSnapshot,
        isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
        markChannelRead: async (channelId, input) => {
          readCalls.push(input);
          if (input.messageId === "m-003") {
            throw new ApiError(404, `/api/chat/channels/${channelId}/read`, "Not found");
          }
          return { channel: channel({ id: channelId, unreadCount: 0 }) };
        },
        onRefreshMissingTarget: async (_channelId, messageId) => {
          refreshCalls.push(messageId);
          return refreshDeferred.promise;
        },
        setChannelUnread: async ({ channelId }) => ({ channel: channel({ id: channelId, unreadCount: 2 }) }),
      });

      controller.commitReadTarget(mkTarget("m-002", "2026-07-11T00:02:00.000Z", 1, false), { immediate: false });
      controller.commitReadTarget(mkTarget("m-003", "2026-07-11T00:03:00.000Z", 0, true), { immediate: true });
      await flushMicrotasks();
      assert.deepEqual(refreshCalls, ["m-003"]);

      // Switch same account from team-a -> team-b (and even back team-b -> team-a!): old epoch 0 is revoked.
      setActiveChatSyncTeamId(currentUserId, "team-b");
      setActiveChatSyncTeamId(currentUserId, "team-a");
      refreshDeferred.resolve("deleted");
      await flushMicrotasks();
      await advanceBy(10_000);
      await flushMicrotasks();
      assert.deepEqual(readCalls, [{ messageId: "m-003" }]);
      controller.destroyForSessionEnd();
    }

    // 3b. In-flight refreshChatMessage across team switch A -> B resolves "skipped" without mutating state.
    {
      clearChatFeedSessionCache();
      setActiveAuthSessionUser(currentUserId);
      setActiveChatSyncTeamId(currentUserId, "team-a");
      const lateGet = createDeferred<Response>();
      const fetchMock = t.mock.method(globalThis, "fetch", async () => lateGet.promise);
      const refreshPromise = refreshChatMessage({ channelId: "channel-1", id: "m-team-a" }, { force: true });
      setActiveChatSyncTeamId(currentUserId, "team-b");
      lateGet.resolve(
        new Response(JSON.stringify({ message: message({ id: "m-team-a", createdAt: "2026-07-11T00:03:00.000Z" }) }), {
          headers: { "Content-Type": "application/json" },
          status: 200,
        }),
      );
      assert.equal(await refreshPromise, "skipped");
      fetchMock.mock.restore();
    }

    // 3c. Cold-start null -> team-a preserves valid in-flight predecessor recovery.
    {
      clearChatFeedSessionCache();
      setActiveAuthSessionUser(currentUserId);
      clearTabChatSyncCursors();
      const { clock } = createFakeClock();
      const readCalls: Array<{ includeThreads?: boolean; messageId?: string }> = [];
      const refreshDeferred = createDeferred<"deleted">();
      const controller = new ChatReadReceiptController({
        clock,
        getAuthSession: getActiveAuthSessionSnapshot,
        isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
        markChannelRead: async (channelId, input) => {
          readCalls.push(input);
          if (input.messageId === "m-003") {
            throw new ApiError(404, `/api/chat/channels/${channelId}/read`, "Not found");
          }
          return { channel: channel({ id: channelId, unreadCount: 0 }) };
        },
        onRefreshMissingTarget: async () => refreshDeferred.promise,
        setChannelUnread: async ({ channelId }) => ({ channel: channel({ id: channelId, unreadCount: 2 }) }),
      });

      controller.commitReadTarget(mkTarget("m-002", "2026-07-11T00:02:00.000Z", 1, false), { immediate: false });
      controller.commitReadTarget(mkTarget("m-003", "2026-07-11T00:03:00.000Z", 0, true), { immediate: true });
      await flushMicrotasks();
      setActiveChatSyncTeamId(currentUserId, "team-a");
      refreshDeferred.resolve("deleted");
      await flushMicrotasks();
      await flushMicrotasks();
      assert.deepEqual(readCalls, [{ messageId: "m-003" }, { messageId: "m-002" }]);
      controller.destroyForSessionEnd();
    }
  }

  // 4. R14 P2-2: Predecessor fallback computes exact mention coverage (no phantom mention badge when m-002 has mention and m-003 does not).
  {
    const m002Mention = message({
      authorUserId,
      body: `请看 [@我](orf-user:${currentUserId})`,
      createdAt: "2026-07-11T00:02:00.000Z",
      id: "m-002",
    });
    const m003Plain = message({
      authorUserId,
      body: "普通后续消息",
      createdAt: "2026-07-11T00:03:00.000Z",
      id: "m-003",
    });
    const makeContainer = (ids: string[]) => ({
      clientHeight: 400,
      getBoundingClientRect: () => ({ bottom: 400, height: 400, top: 0 }),
      querySelectorAll: () => ids.map((id, idx) => ({
        dataset: { chatMessageId: id },
        getBoundingClientRect: () => ({ bottom: (idx + 1) * 80, height: 80, top: idx * 80 }),
      })),
      scrollHeight: 400,
      scrollTop: 0,
    } as unknown as HTMLElement);
    const anchor = {
      channelId: "channel-1",
      lastReadAt: "2026-07-11T00:01:00.000Z",
      lastReadMessageId: "m-001",
      mainMentionCount: 1,
      manuallyUnread: false,
      mentionCount: 1,
      threadMentionCount: 0,
      threadUnreadCount: 0,
      unreadCount: 2,
    };

    const selectionMentionIn002 = selectChatReadThroughCandidate({
      container: makeContainer(["m-002", "m-003"]),
      currentUserId,
      hasNewerMessages: false,
      messages: [m002Mention, m003Plain],
      unreadAnchor: anchor,
    });
    assert.equal(selectionMentionIn002?.candidate.id, "m-003");
    assert.equal(selectionMentionIn002?.fallbackSelection?.candidate.id, "m-002");
    assert.equal(selectionMentionIn002?.fallbackSelection?.coveredLoadedMentionCount, 1);
    assert.equal(selectionMentionIn002?.fallbackSelection?.remainingMainMentionCount, 0);
    assert.equal(selectionMentionIn002?.fallbackSelection?.coveredLoadedCount, 1);
    assert.equal(selectionMentionIn002?.fallbackSelection?.remainingMainUnreadCount, 1);

    // Reverse case: m-002 has NO mention, m-003 HAS mention -> fallback leaves remainingMainMentionCount = 1.
    const m002Plain = message({ authorUserId, body: "普通消息", createdAt: "2026-07-11T00:02:00.000Z", id: "m-002" });
    const m003Mention = message({ authorUserId, body: `[@我](orf-user:${currentUserId})`, createdAt: "2026-07-11T00:03:00.000Z", id: "m-003" });
    const selectionMentionIn003 = selectChatReadThroughCandidate({
      container: makeContainer(["m-002", "m-003"]),
      currentUserId,
      hasNewerMessages: false,
      messages: [m002Plain, m003Mention],
      unreadAnchor: anchor,
    });
    assert.equal(selectionMentionIn003?.fallbackSelection?.coveredLoadedMentionCount, 0);
    assert.equal(selectionMentionIn003?.fallbackSelection?.remainingMainMentionCount, 1);
  }

  // 5. R14 P2-3: Ambiguous GET -> 404 ("unavailable") probes channel accessibility first:
  //    inaccessible channel opens circuit immediately with ZERO m-002 probes; readable channel promotes m-002.
  {
    clearChatFeedSessionCache();
    setActiveAuthSessionUser(currentUserId);
    clearTabChatSyncCursors();

    // 5a. Inaccessible channel (reconciler returns null) -> zero fallback PATCH m-002.
    {
      const { clock } = createFakeClock();
      const readCalls: Array<{ includeThreads?: boolean; messageId?: string }> = [];
      let reconcileCalls = 0;
      const controller = new ChatReadReceiptController({
        clock,
        getAuthSession: getActiveAuthSessionSnapshot,
        isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
        markChannelRead: async (channelId, input) => {
          readCalls.push(input);
          throw new ApiError(404, `/api/chat/channels/${channelId}/read`, "Not found");
        },
        onReconcileChannel: async () => {
          reconcileCalls += 1;
          return { startedAt: nextChatReadSequence(), channel: null };
        },
        onRefreshMissingTarget: async () => "unavailable",
        setChannelUnread: async ({ channelId }) => ({ channel: channel({ id: channelId, unreadCount: 2 }) }),
      });

      controller.commitReadTarget(mkTarget("m-002", "2026-07-11T00:02:00.000Z", 1, false), { immediate: false });
      controller.commitReadTarget(mkTarget("m-003", "2026-07-11T00:03:00.000Z", 0, true), { immediate: true });
      await flushMicrotasks();
      await flushMicrotasks();
      assert.equal(reconcileCalls, 1);
      assert.deepEqual(readCalls, [{ messageId: "m-003" }]);
      controller.destroyForSessionEnd();
    }

    // 5b. Readable channel (reconciler returns channel) -> promotes m-002 cleanly.
    {
      const { clock } = createFakeClock();
      const readCalls: Array<{ includeThreads?: boolean; messageId?: string }> = [];
      const controller = new ChatReadReceiptController({
        clock,
        getAuthSession: getActiveAuthSessionSnapshot,
        isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
        markChannelRead: async (channelId, input) => {
          readCalls.push(input);
          if (input.messageId === "m-003") {
            throw new ApiError(404, `/api/chat/channels/${channelId}/read`, "Not found");
          }
          return { channel: channel({ id: channelId, unreadCount: 0 }) };
        },
        onReconcileChannel: async () => ({ startedAt: nextChatReadSequence(), channel: channel({ unreadCount: 1 }) }),
        onRefreshMissingTarget: async () => "unavailable",
        setChannelUnread: async ({ channelId }) => ({ channel: channel({ id: channelId, unreadCount: 2 }) }),
      });

      controller.commitReadTarget(mkTarget("m-002", "2026-07-11T00:02:00.000Z", 1, false), { immediate: false });
      controller.commitReadTarget(mkTarget("m-003", "2026-07-11T00:03:00.000Z", 0, true), { immediate: true });
      await flushMicrotasks();
      await flushMicrotasks();
      assert.deepEqual(readCalls, [{ messageId: "m-003" }, { messageId: "m-002" }]);
      controller.destroyForSessionEnd();
    }
  }

  clearChatFeedSessionCache();
  clearTabChatSyncCursors();
});

test("channel probe gates re-sampling, predecessor promotion and queued reads through unmount and bounded retries", async (t) => {
  setActiveAuthSessionUser(currentUserId);
  const target = (id: number) => ({
    baselineLastViewedAt: "2026-07-11T00:00:00.000Z",
    baselineMainMentionCount: 0,
    baselineUnreadCount: 4,
    channelId: "channel-1",
    clearsAllMainUnread: id >= 5,
    clearsThreads: false,
    remainingMainMentionCount: 0,
    remainingMainUnreadCount: Math.max(0, 5 - id),
    targetCreatedAt: `2026-07-11T00:0${id}:00.000Z`,
    targetMessageId: `00${id}`,
  });
  for (const scenario of ["forbidden", "missing", "retry-success", "retry-exhausted", "queued-higher", "stale proof", "equal proof"] as const) {
    await t.test(scenario, async () => {
      const { clock, advanceBy } = createFakeClock();
      const firstProbe = createDeferred<ChatChannel | null>();
      const before404 = nextChatReadSequence();
      const firstPatch = createDeferred<{ channel: ChatChannel }>();
      const reads: string[] = [];
      const evictions: string[] = [];
      let probes = 0;
      const readable = channel({ unreadCount: 3 });
      const controller = new ChatReadReceiptController({
        clock,
        getAuthSession: getActiveAuthSessionSnapshot,
        isAuthSessionCurrent: isAuthSessionSnapshotCurrent,
        markChannelRead: async (_, { messageId }) => {
          reads.push(messageId!);
          if (messageId === "005") return firstPatch.promise;
          return { channel: channel() };
        },
        onRefreshMissingTarget: async (channelId, messageId) => {
          assert.equal(controller.isAutomaticReadBlocked(channelId), true);
          evictions.push(messageId);
          // Eviction can synchronously notify the observer, before the channel GET starts.
          controller.commitReadTarget(target(4), { immediate: true });
          return "unavailable";
        },
        onReconcileChannel: async () => {
          if (++probes === 1) {
            const startedAt = scenario === "stale proof" ? before404
              : scenario === "equal proof" ? before404 + 1 : nextChatReadSequence();
            return { startedAt, channel: await firstProbe.promise };
          }
          if (scenario === "retry-exhausted") throw new TypeError("network unavailable");
          return { startedAt: nextChatReadSequence(), channel: readable };
        },
        setChannelUnread: async () => ({ channel: channel() }),
      });
      const unsubscribe = controller.subscribe({});
      controller.onChannelOpen("channel-1", readable);
      controller.commitReadTarget(target(5), { fallbackTarget: target(4), immediate: true });
      if (scenario === "queued-higher") controller.commitReadTarget(target(6), { immediate: true });
      firstPatch.reject(new ApiError(404, "/read", "not found"));
      await flushMicrotasks(15);
      for (const id of [4, 3, 2]) {
        controller.commitReadTarget(target(id), { immediate: true });
        controller.flushChannel("channel-1");
      }
      controller.onChannelOpen("channel-1", readable);
      await advanceBy(1100);
      assert.deepEqual(reads, ["005"]);
      assert.deepEqual(evictions, ["005"]);
      assert.equal(probes, 1);
      assert.equal(controller.getOptimisticEntries().size, 0);
      unsubscribe();
      controller.dispose();
      if (scenario === "stale proof" || scenario === "equal proof") firstProbe.resolve(readable);
      else if (scenario === "missing") firstProbe.resolve(null);
      else if (scenario === "forbidden") firstProbe.reject(new ApiError(403, "/bootstrap", "forbidden"));
      else firstProbe.reject(new ApiError(503, "/bootstrap", "try later"));
      await flushMicrotasks(15);
      await advanceBy(chatReadReceiptRetryMs - 1);
      assert.equal(probes, 1);
      assert.deepEqual(reads, ["005"]);
      await advanceBy(1);
      await flushMicrotasks(15);
      await advanceBy(30_000);
      if (scenario === "missing" || scenario === "forbidden") {
        controller.commitReadTarget(target(4), { immediate: true });
        assert.equal(probes, 1);
        assert.deepEqual(reads, ["005"]);
      } else {
        assert.equal(probes, 2);
        if (scenario === "retry-exhausted") {
          controller.reconcileServerChannel(readable);
          controller.reconcileServerChannels([{ ...readable, lastMessageAt: target(5).targetCreatedAt }]);
          controller.commitReadTarget(target(4), { immediate: true });
          assert.deepEqual(reads, ["005"]);
          const advanced = channel({ unreadCount: 3, lastMessageAt: target(6).targetCreatedAt });
          controller.reconcileServerChannel(advanced);
          assert.deepEqual(reads, ["005"]);
          controller.confirmAuthoritativeChannelReadable(advanced.id, nextChatReadSequence(), advanced);
        }
        assert.deepEqual(reads, ["005", scenario === "queued-higher" ? "006" : "004"]);
      }
      assert.deepEqual(evictions, ["005"]);
      controller.destroyForSessionEnd();
    });
  }
});

declare const window: Window & {
  chat: {
    bootstrap: ReturnType<typeof import("../src/features/chat/channels/useChatBootstrapState").useChatBootstrapState>;
    feed: ReturnType<typeof import("../src/features/chat/feed/useChatFeedState").useChatFeedState>;
    requests: Array<{ path: string; target?: string; resolve: (response: Response) => void }>;
    notices: unknown[];
    start(pageReconcile?: boolean): void;
    arrive(previous: ChatMessage, latest: ChatMessage): void;
    requestedMessageId: string | null;
    send(kind: "send" | "retry" | "poll"): void;
    refresh(messageId: string, options?: Parameters<typeof refreshChatMessage>[1]): void;
    lastRefresh: ReturnType<typeof refreshChatMessage>;
    openRelatedViews(): void;
    panel: ReturnType<typeof import("../src/features/chat/channels/useChatPanelState").useChatPanelState>;
    thread: ReturnType<typeof import("../src/features/chat/feed/useChatThreadState").useChatThreadState>;
    refreshedIds: string[];
    consumed: number;
    invalidateOnly(): void;
    startOldBootstrap(layer: "api" | "model"): void;
    team(id: string): void;
    reauthenticate(): void;
    open(unreadCount: number, viewed?: boolean, epoch?: number, id?: string, requestedMessageId?: string): void;
    leave(): void;
    blocked(): boolean;
    drive(id: string): void;
    seed(messages: ChatMessage[], anchor?: string): void;
    snapshot(): ReturnType<typeof createFeedSnapshot> | undefined;
    affected(): string[];
    invalidate(messageId?: string): void;
  };
};

// Run the production hooks and keyed panel under React DOM. Only transport and the login context
// are replaced. Keep the browser bundle in memory and every request local to the test page.
test("chat window and drive ownership survive late responses in React", async (t) => {
  const { build } = await import("esbuild");
  const { chromium } = await import("@playwright/test");
  const { outputFiles } = await build({
    bundle: true,
    minify: true,
    write: false,
    format: "iife",
    jsx: "automatic",
    loader: { ".css": "empty" },
    define: { "process.env.NODE_ENV": '"production"', "import.meta.env": "{}", __ORF_CLIENT_VERSION__: JSON.stringify("test") },
    plugins: [{
      name: "drive-test-login",
      setup(build) {
        build.onResolve({ filter: /state\/contexts$/ }, ({ importer }) =>
          importer.endsWith("/ChatDrivePanel.tsx") ? { namespace: "test", path: "login" } : undefined);
        build.onLoad({ filter: /^login$/, namespace: "test" }, () => ({ contents: "export const useAuthSession = () => ({ authUserId: 'reader' })" }));
      },
    }],
    stdin: {
      loader: "jsx",
      resolveDir: process.cwd(),
      contents: `
        import { createRoot } from "react-dom/client";
        import { MemoryRouter } from "react-router-dom";
        import { setActiveAuthSessionUser } from "./src/state/authSessionGuard";
        import { setActiveChatSyncTeamId } from "./src/features/chat/sync/chatSyncCursor";
        import { getChatBootstrap } from "./src/state/apiClient";
        import { invalidateChatBootstrap } from "./src/state/readModelQueries";
        import { useChatMessageActions } from "./src/features/chat/feed/useChatMessageActions";
        import { useChatFeedState } from "./src/features/chat/feed/useChatFeedState";
        import { useChatThreadState } from "./src/features/chat/feed/useChatThreadState";
        import { useChatPanelState } from "./src/features/chat/channels/useChatPanelState";
        import { subscribeChatAuthoritativeMessages } from "./src/features/chat/feed/chatMessageSyncTracker";
        import { refreshChatMessage } from "./src/features/chat/feed/chatMessageRefresh";
        import { getSessionChatReadReceiptController } from "./src/features/chat/feed/chatReadReceiptController";
        import { useChatBootstrapState } from "./src/features/chat/channels/useChatBootstrapState";
        import { ChatRightPanel } from "./src/features/chat/channels/ChatRightPanel";
        import { createReconciliationCoordinator } from "./src/features/realtime/realtimeRecoveryModel";
        import { replaceFeedMessages } from "./src/features/chat/feed/chatModels";
        import { chatFeedSessionSnapshots, invalidateChatFeedPreviews, recordChatFeedAffectedMessages,
          peekChatFeedAffectedMessages } from "./src/features/chat/feed/chatFeedSessionCache";
        const root = createRoot(document.getElementById("root"));
        const user = ${JSON.stringify(currentUserId)};
        const channel = ${JSON.stringify(channel())};
        setActiveAuthSessionUser(user);
        const noop = () => {};
        const notices = [];
        const notify = value => notices.push(value);
        const requests = [];
        window.fetch = (url, init) => new Promise(resolve => requests.push({
          path: url.split("?")[0], target: url.endsWith("/read") && JSON.parse(init.body).messageId, resolve,
        }));
        const coordinator = createReconciliationCoordinator({
          onStateChange: noop, reconcile: (_, signal) => feed.reconcileLatestMessagesPreservingPosition(signal),
        });
        let feed, actions;
        function Feed({ activeChannel, viewed, epoch, requestedMessageId = null, onReconcileChannel }) {
          window.chat.requestedMessageId = requestedMessageId;
          feed = useChatFeedState({
            onReconcileChannel,
            activeChannel, channels: activeChannel ? [activeChannel] : [], currentUserId: user, bootstrapSwitchEpoch: epoch,
            appAttentionState: { activelyViewed: viewed, visible: true, focused: true },
            requestedMessageId, notify, onChannelUpdate: noop, onUnreadSummaryRefresh: async () => {},
            onRequestedMessageLocated: notify, onRequestedMessageConsumed: expectedId => {
              if (expectedId && expectedId !== requestedMessageId) throw new Error("wrong deep link");
              window.chat.consumed++;
              if (requestedMessageId) window.chat.open(activeChannel.unreadCount, viewed, epoch, activeChannel.id);
            },
            onRequestedMessageUnavailable: () => notify("missing"),
          });
          actions = useChatMessageActions({
            ...feed, activeChannel, channels: activeChannel ? [activeChannel] : [], currentUser: { id: user },
            notify, applyChannel: noop, applyMessage: feed.applyMessageToFeed, resolveThreadPendingMessage: noop,
            markThreadPendingMessageSending: noop, markThreadPendingMessageSendError: noop,
            onMainMessageSendStart: feed.beginMainMessageSendRead, onMainMessageSent: feed.completeMainMessageSendRead,
            onMainMessageSendFailed: feed.failMainMessageSendRead,
          });
          return <div ref={feed.messageScrollRef} onScroll={feed.handleMessageScroll} style={{ height: 300, overflow: "auto" }}>
            <div className="orf-chat-message-list">{feed.messages.map(m =>
              <div key={m.id} data-chat-message-id={m.id} style={{height: feed.messages.length >= 60 ? 42 : 34}}>{m.id}</div>)}</div>
          </div>;
        }
        function Bootstrap({ pageReconcile }) {
          const state = useChatBootstrapState({ currentUserId: user, readModelInvalidations: [], notify });
          window.chat.bootstrap = state;
          return <Feed activeChannel={state.channels[0] ?? null} viewed={true} epoch={state.bootstrap?.switchEpoch}
            onReconcileChannel={pageReconcile ? state.reconcileChannelFromBootstrap : undefined}/>;
        }
        function RelatedViews() {
          window.chat.panel = useChatPanelState({ activeChannelId: channel.id, currentUserId: user, notify });
          window.chat.thread = useChatThreadState({ isThreadPanelActive: true, notify,
            onActivateThreadPanel: noop, onChannelUpdate: noop, onUnreadSummaryRefresh: async () => {} });
          return null;
        }
        window.chat = {
          start: pageReconcile => root.render(<Bootstrap pageReconcile={pageReconcile}/>),
          arrive(previous, latest) {
            const members = channel.members.map(m => m.userId !== user ? m : {
              ...m, lastReadAt: previous.createdAt, lastReadMessageId: previous.id, lastViewedAt: previous.createdAt,
            });
            root.render(<Feed activeChannel={{...channel, members, lastMessageAt: latest.createdAt, unreadCount: 1}}
              viewed={true} epoch={0} requestedMessageId={this.requestedMessageId}/>);
          },
          requests, notices, consumed: 0,
          refresh(id, options) { this.lastRefresh = refreshChatMessage({ channelId: channel.id, id }, options); },
          refreshedIds: [],
          openRelatedViews() {
            subscribeChatAuthoritativeMessages((messages, source) => {
              if (source === "refresh") this.refreshedIds.push(...messages.map(m => m.id));
            });
            root.render(<RelatedViews/>);
          },
          invalidateOnly: () => invalidateChatFeedPreviews([channel.id]),
          startOldBootstrap(layer) {
            invalidateChatBootstrap();
            if (layer === "api") void getChatBootstrap();
            else void this.bootstrap.refreshBootstrap(false);
          },
          send(kind) {
            if (kind === "retry") actions.handleRetryPendingMessage(this.snapshot().pendingMessages[0]);
            else if (kind === "poll") void actions.handleCreatePoll({ question: "Q", options: ["A", "B"] }).catch(error => notify(error.message));
            else return actions.handleSendMessage({ channelId: channel.id, attachments: [], draft: { text: "post", mentions: [] } });
          },
          team: id => setActiveChatSyncTeamId(user, id),
          reauthenticate() { setActiveAuthSessionUser(null); setActiveAuthSessionUser(user); },
          open: (unreadCount, viewed = true, epoch = 0, id = channel.id, requestedMessageId) =>
            root.render(<Feed activeChannel={{...channel, id, unreadCount}} viewed={viewed} epoch={epoch} requestedMessageId={requestedMessageId}/>),
          leave: () => root.render(null),
          blocked: () => getSessionChatReadReceiptController().isAutomaticReadBlocked(channel.id),
          drive: id => root.render(<MemoryRouter><ChatRightPanel activePanel="files" canManage canWrite
            channel={{...channel, id, displayName: id}} notify={notify} onAnnouncementMessage={notify}/></MemoryRouter>),
          seed: (messages, anchor) => chatFeedSessionSnapshots().set(channel.id, {
            ...replaceFeedMessages(undefined, messages), scrollAnchor: anchor ? { messageId: anchor, offsetTop: 0 } : null,
          }),
          snapshot: () => chatFeedSessionSnapshots().get(channel.id),
          affected: () => peekChatFeedAffectedMessages(channel.id),
          invalidate(messageId = "007") {
            invalidateChatFeedPreviews([channel.id]);
            recordChatFeedAffectedMessages(channel.id, [messageId]);
            coordinator.request({ epoch: 1, reason: "realtime-event" });
          },
          get feed() { return feed; },
        };
      `,
    },
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const rows = Array.from({ length: 7 }, (_, index) => message({
    id: `00${index + 1}`, createdAt: `2026-07-11T00:0${index + 1}:00.000Z`,
  }));
  const unread = (messages: ChatMessage[]) => ({
    target: { kind: "main", context: { messages, hasNewerMessages: false, hasOlderMessages: false, targetMessageId: messages[0].id } },
  });
  const mount = async (sub: typeof t, width = 1280) => {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    sub.after(() => page.close());
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    sub.after(() => assert.deepEqual(errors, []));
    await page.route("**/*", (route) => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }));
    await page.goto("https://chat.test/");
    await page.evaluate(outputFiles[0].text);
    for (const name of ["tokens", "foundation", "material", "controls", "primitives", "overlays", "pages/chat"]) {
      await page.addStyleTag({ path: `src/styles/${name}.css` });
    }
    const reply = async (index: number, path: string, body: unknown, status = 200) => {
      await page.waitForFunction(i => !!window.chat.requests[i], index);
      const actual = await page.evaluate(({ index, body, status }) => {
        const request = window.chat.requests[index];
        request.resolve(Response.json(body, { status }));
        return request.path;
      }, { index, body, status });
      assert.ok(actual.endsWith(path), actual);
    };
    const settle = () => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const reads = () => page.evaluate(() => window.chat.requests.flatMap(r => r.target || []));
    return { page, reply, reads, settle };
  };

  const context = (messages: ChatMessage[], targetMessageId: string, hasNewerMessages = false) => ({
    messages, targetMessageId, hasNewerMessages, hasOlderMessages: false,
  });
  const liveRows = rows.slice(0, 6);
  const afterDeletion = [...liveRows, { ...rows[6], deletedAt: rows[6].createdAt }];
  for (const kind of ["unread", "silent restore", "deep link", "jump"] as const) {
    await t.test(`invalidated ${kind} confirms the same position without resurrecting 007`, async (sub) => {
      const { page, reply, reads, settle } = await mount(sub);
      const isUnread = kind === "unread" || kind === "jump";
      const path = isUnread ? "/unread-target" : "/messages/003/context";
      const response = (items: ChatMessage[]) => isUnread ? unread(items) : context(items, "003");
      let index = 0;
      if (kind === "jump") {
        await page.evaluate(() => window.chat.open(1, false));
        await reply(index++, "/unread-target", unread(liveRows));
        await page.waitForFunction(() => !window.chat.feed.messagesLoading);
        await page.evaluate(() => { void window.chat.feed.jumpToUnread({ surface: "main", contextRequired: true }); });
      } else {
        if (kind === "silent restore") await page.evaluate(items => window.chat.seed(items, "003"), liveRows);
        await page.evaluate(kind => window.chat.open(kind === "unread" ? 7 : 0, true, 0, "channel-1",
          kind === "deep link" ? "003" : undefined), kind);
      }
      await page.waitForFunction(i => !!window.chat.requests[i], index);
      await page.evaluate(() => window.chat.invalidate());
      await page.waitForFunction(i => !!window.chat.requests[i], index + 1);
      await reply(index, path, response(rows));
      await page.waitForFunction(i => !!window.chat.requests[i], index + 2);
      await settle();
      assert.deepEqual(await page.evaluate(() => [
        window.chat.feed.messages.some(m => m.id === "007"), !!window.chat.snapshot()?.syncedAt,
      ]), [false, false]);
      assert.deepEqual(await reads(), []);
      const fresh = liveRows.map(item => ({ ...item, body: "fresh" }));
      await reply(index + 2, path, response(fresh));
      await page.waitForFunction(() => window.chat.feed.messages[0]?.body === "fresh" && !!window.chat.snapshot()?.syncedAt);
      assert.equal(await page.evaluate(() => window.chat.snapshot()?.windowKind), isUnread ? "unread" : "context");
      if (kind === "unread") await page.waitForFunction(() => window.chat.requests.some(r => r.target === "006"));
      if (kind === "deep link") await page.waitForFunction(() => window.chat.notices.includes("003"));
      await reply(index + 1, "/messages", { messages: afterDeletion, hasMore: false });
      await settle();
      assert.ok(!(await reads()).includes("007"));
      assert.equal(await page.evaluate(() => window.chat.feed.messages.some(m => m.id === "007" && !m.deletedAt)), false);
    });
  }

  await t.test("a new link supersedes the retry of an invalidated unread context", async (sub) => {
    const { page, reply, settle } = await mount(sub);
    await page.evaluate(() => window.chat.open(1, false));
    await page.waitForFunction(() => !!window.chat.requests[0]);
    await page.evaluate(() => window.chat.invalidate());
    await page.waitForFunction(() => !!window.chat.requests[1]);
    await reply(0, "/unread-target", unread(rows));
    await page.waitForFunction(() => !!window.chat.requests[2]);
    await page.evaluate(() => window.chat.open(1, false, 0, "channel-1", "003"));
    await reply(3, "/messages/003/context", context(liveRows, "003"));
    await reply(2, "/unread-target", unread(rows));
    await settle();
    assert.deepEqual(await page.evaluate(() => [window.chat.snapshot()?.windowKind, window.chat.feed.messages.at(-1)?.id]), ["context", "006"]);
  });

  await t.test("a second invalidation drops the retry without spinning or restoring the stale window", async (sub) => {
    const { page, reply, reads, settle } = await mount(sub);
    await page.evaluate(() => window.chat.open(7));
    await page.waitForFunction(() => !!window.chat.requests[0]);
    await page.evaluate(() => window.chat.invalidate());
    await page.waitForFunction(() => !!window.chat.requests[1]);
    await reply(0, "/unread-target", unread(rows));
    await page.waitForFunction(() => !!window.chat.requests[2]);
    await page.evaluate(() => window.chat.invalidate());
    await reply(2, "/unread-target", unread(rows));
    await page.waitForFunction(() => !window.chat.feed.messagesLoading);
    await settle();
    assert.deepEqual(await page.evaluate(() => [window.chat.requests.length, !!window.chat.snapshot()?.syncedAt,
      window.chat.feed.messages.length]), [3, false, 0]);
    assert.deepEqual(await reads(), []);
    // Invalidate the queued reconciliation itself without scheduling another one.
    await reply(1, "/messages", { messages: rows });
    await page.waitForFunction(() => !!window.chat.requests[3]);
    await page.evaluate(() => window.chat.invalidateOnly());
    await reply(3, "/messages", { messages: rows });
    await reply(4, "/messages", { messages: liveRows, hasMore: false });
    await page.waitForFunction(() => window.chat.requests[5]?.target === "006");
    await settle();
    assert.equal(await page.evaluate(() => window.chat.requests.length), 6);
    assert.deepEqual(await reads(), ["006"]);
  });

  for (const kind of ["deep link", "unread", "silent restore", "jump"] as const) {
    for (const count of [2, 3]) for (const early of [false, true]) {
      await t.test(`${kind} after ${count} invalidations / latest ${early ? "before" : "after"} exhaustion`, async (sub) => {
        const { page, reply, reads, settle } = await mount(sub, count === 3 ? 390 : 1280);
        const byUnread = kind === "unread" || kind === "jump";
        const path = byUnread ? "/unread-target" : "/messages/003/context";
        const stale = byUnread ? unread(rows) : context(rows, "003");
        const start = kind === "jump" ? 1 : 0;
        if (kind === "jump") {
          await page.evaluate(() => window.chat.open(1, false));
          await reply(0, "/unread-target", unread(liveRows));
          await page.waitForFunction(() => !window.chat.feed.messagesLoading);
          await page.evaluate(() => { void window.chat.feed.jumpToUnread({ surface: "main", contextRequired: true }); });
        } else {
          if (kind === "silent restore") await page.evaluate(items => window.chat.seed(items, "003"), liveRows);
          await page.evaluate(kind => window.chat.open(kind === "unread" ? 7 : 0, false, 0, "channel-1",
            kind === "deep link" ? "003" : undefined), kind);
        }
        await page.waitForFunction(i => !!window.chat.requests[i], start);
        await page.evaluate(() => window.chat.invalidate());
        await reply(start, path, stale);
        await page.waitForFunction(i => !!window.chat.requests[i], start + 2);
        await page.evaluate(count => {
          window.chat.invalidate("006");
          if (count === 3) window.chat.invalidate("005");
        }, count);
        await reply(start + 1, "/messages", { messages: rows });
        await page.waitForFunction(i => !!window.chat.requests[i], start + 3);
        const fresh = afterDeletion.map(m => ({ ...m, body: "authoritative" }));
        const latest = () => reply(start + 3, "/messages", { messages: fresh, hasMore: false });
        if (early) {
          await latest();
          await page.waitForFunction(() => !!window.chat.snapshot()?.syncedAt);
        }
        await reply(start + 2, path, stale);
        await settle();
        if (!early) {
          assert.equal(await page.evaluate(() => !!window.chat.snapshot()?.syncedAt), false);
          await latest();
        }
        await settle();
        assert.deepEqual(await page.evaluate(() => [
          window.chat.snapshot()?.windowKind, window.chat.feed.messages[0]?.body,
          window.chat.feed.messages.some(m => m.id === "007" && !m.deletedAt),
          window.chat.feed.messagesLoading, window.chat.feed.canLoadLatest,
          window.chat.consumed, window.chat.notices, window.chat.requests.length,
        ]), ["latest", "authoritative", false, false, false, kind === "deep link" ? 1 : 0, [], start + 4]);
        assert.deepEqual(await reads(), []);
      });
    }
  }

  for (const failure of ["none", "unread", "latest"] as const) {
    await t.test(`exhaustion without reconciliation fetches one page / failure ${failure}`, async (sub) => {
      const { page, reply, reads, settle } = await mount(sub);
      let i = 0;
      if (failure === "unread") {
        await page.evaluate(items => { window.chat.seed(items, "003"); window.chat.open(7); }, liveRows);
        await reply(i++, "/unread-target", {}, 500);
      } else {
        await page.evaluate(() => window.chat.open(0, true, 0, "channel-1", "003"));
      }
      for (let n = 0; n < 2; n++) {
        await page.waitForFunction(index => !!window.chat.requests[index], i);
        await page.evaluate(() => window.chat.invalidateOnly());
        await reply(i++, "/messages/003/context", context(rows, "003"));
      }
      await reply(i++, "/messages", { messages: liveRows }, failure === "latest" ? 500 : 200);
      await settle();
      assert.equal(await page.evaluate(() => window.chat.feed.messages.length), failure === "latest" ? 0 : 6);
      assert.equal(await page.evaluate(() => window.chat.feed.canLoadLatest), failure !== "none");
      if (failure !== "none") {
        await page.evaluate(() => window.chat.feed.markChannelReadOnComposerFocus());
        assert.deepEqual(await reads(), []);
      }
      assert.equal(await page.evaluate(() => window.chat.requests.filter(r => !r.target).length), i);
    });
  }

  for (const newerFirst of [false, true]) {
    for (const status of [404, 410, 500]) {
      await t.test(`unread ${status} fallback with ${newerFirst ? "fresh" : "stale"} GET first keeps the correct read permission`, async (sub) => {
        const { page, reply, reads, settle } = await mount(sub);
        await page.evaluate(() => window.chat.open(7));
        await reply(0, "/unread-target", {}, status);
        await page.waitForFunction(() => !!window.chat.requests[1]);
        await page.evaluate(() => window.chat.invalidate());
        await page.waitForFunction(() => !!window.chat.requests[2]);
        const stale = () => reply(1, "/messages", { messages: liveRows, hasMore: false });
        if (!newerFirst) await stale();
        await reply(2, "/messages", { messages: rows, hasMore: false });
        await page.waitForFunction(() => window.chat.feed.messages.length === 7 && !window.chat.feed.messagesLoading);
        if (newerFirst) await stale();
        await settle();
        await page.evaluate(() => window.chat.feed.markChannelReadOnComposerFocus());
        if (status !== 500) await page.waitForFunction(() => window.chat.requests.some(r => r.target === "007"));
        assert.deepEqual(await reads(), status === 500 ? [] : ["007"]);
        assert.equal(await page.evaluate(() => window.chat.feed.canLoadLatest), status === 500);
        assert.equal(await page.evaluate(() => window.chat.feed.messages.at(-1)?.id), "007");
      });
    }
  }

  const sequence = Array.from({ length: 201 }, (_, index) => message({
    id: String(index + 1).padStart(3, "0"), createdAt: new Date(Date.UTC(2026, 6, 11, 0, index + 1)).toISOString(),
  }));
  const first60 = sequence.slice(0, 60);
  const mount60 = async (sub: typeof t, from: "history" | "latest", viewed = false, width = from === "history" ? 1280 : 390) => {
    const view = await mount(sub, width);
    const { page, reply, settle } = view;
    await page.evaluate(({ from, items, viewed }) => {
      if (from === "history") window.chat.seed(items, "030");
      window.chat.open(0, viewed);
    }, { from, items: first60, viewed });
    if (from === "history") await reply(0, "/messages/030/context", context(first60, "030", true));
    else await reply(0, "/messages", { messages: first60, hasMore: false });
    await page.waitForFunction(() => !window.chat.feed.messagesLoading && window.chat.feed.messages.length === 60);
    await settle();
    await page.evaluate(from => {
      const element = window.chat.feed.messageScrollRef.current!;
      if (from === "history") element.dispatchEvent(new WheelEvent("wheel", { deltaY: 1002 }));
      element.scrollTop = 2220;
    }, from);
    await settle();
    assert.equal(await page.evaluate(() => window.chat.feed.messageScrollRef.current!.scrollTop), 2220);
    return view;
  };
  const scrollUp = async ({ page, settle }: Awaited<ReturnType<typeof mount>>) => {
    await page.evaluate(() => {
      const element = window.chat.feed.messageScrollRef.current!;
      const scrolled = new Promise<void>(resolve => element.addEventListener("scroll", () => resolve(), { once: true }));
      element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1320 }));
      element.scrollTop = 900;
      return scrolled;
    });
    await settle();
  };

  const followAndFocus = async ({ page, settle }: Awaited<ReturnType<typeof mount>>, items: ChatMessage[]) => {
    await page.evaluate(items => {
      window.chat.arrive(items.at(-2)!, items.at(-1)!);
      const element = window.chat.feed.messageScrollRef.current!;
      element.dispatchEvent(new WheelEvent("wheel", { deltaY: 4000 }));
      element.scrollTop = element.scrollHeight;
    }, items);
    await settle();
    await page.evaluate(() => window.chat.feed.markChannelReadOnComposerFocus());
    await settle();
  };

  for (const scenario of ["single", "retry", "exhausted", "anchor only", "failure"] as const) {
    await t.test(`silent 040 restore verifies the user's live anchor at 900 / ${scenario}`, async (sub) => {
      const view = await mount(sub, scenario === "single" ? 1280 : 390);
      const { page, reply, reads, settle } = view;
      await page.evaluate(items => { window.chat.seed(items, "040"); window.chat.open(0); }, first60);
      await page.waitForFunction(() => !!window.chat.requests[0] && window.chat.feed.messages.length === 60);
      await settle();
      const stale = context(first60.map(m => ({ ...m, body: "obsolete" })), "040");
      const top = () => page.evaluate(() => window.chat.feed.messageScrollRef.current!.scrollTop);
      const verifyPage = (i: number) => reply(i, "/messages", { messages: first60, hasMore: false });
      const duringRetry = scenario === "retry" || scenario === "exhausted";
      const hasPage = scenario !== "anchor only" && scenario !== "failure";
      if (hasPage) await page.evaluate(() => window.chat.invalidate("040"));
      if (scenario === "anchor only") await page.evaluate(() => window.chat.invalidateOnly());
      if (duringRetry) {
        await reply(0, "/messages/040/context", stale);
        await page.waitForFunction(() => !!window.chat.requests[2]);
      }
      await scrollUp(view);
      assert.equal(await top(), 900);
      if (duringRetry) await page.evaluate(() => window.chat.invalidate("041"));
      await reply(duringRetry ? 2 : 0, "/messages/040/context", stale, scenario === "failure" ? 500 : 200);
      const anchorIndex = duringRetry ? 3 : hasPage ? 2 : 1;
      await page.waitForFunction(i => !!window.chat.requests[i], anchorIndex);
      await settle();
      assert.equal(await top(), 900);
      assert.deepEqual(await reads(), []);
      assert.equal(await page.evaluate(() => window.chat.feed.messages.some(m => m.body === "obsolete")), false);
      let next = anchorIndex + 1;
      if (scenario === "failure") {
        await verifyPage(1);
      } else {
        const anchor = await page.evaluate(i => window.chat.requests[i].path.split("/").at(-2)!, anchorIndex);
        assert.ok(["022", "023"].includes(anchor), anchor);
        const answerAnchor = () => reply(anchorIndex, "/messages/" + anchor + "/context", context(first60, anchor));
        if (scenario === "exhausted") {
          await page.evaluate(() => window.chat.invalidate("042"));
          await answerAnchor();
        }
        if (hasPage) await verifyPage(1);
        if (duringRetry) await verifyPage(next++);
        if (scenario === "anchor only") await answerAnchor();
      }
      await settle();
      assert.equal(await top(), 900);
      assert.equal(await page.evaluate(() => window.chat.requests.length), next);
      const visible = sequence.slice(0, 61);
      await page.evaluate(() => window.chat.invalidate("061"));
      await reply(next, "/messages", { messages: visible, hasMore: false });
      await settle();
      assert.equal(await top(), 900);
      assert.equal(await page.evaluate(() => window.chat.feed.messages.at(-1)?.id), "061");
      await followAndFocus(view, visible);
      if (scenario !== "failure") await page.waitForFunction(() => window.chat.requests.at(-1)?.target === "061");
      assert.deepEqual(await reads(), scenario === "failure" ? [] : ["061"]);
      assert.equal(await page.evaluate(() => window.chat.feed.canLoadLatest), scenario === "failure");
      // The live page alone must suffice even while the additional anchor GET is outstanding.
      if (scenario === "single" || scenario === "retry") {
        const path = await page.evaluate(i => window.chat.requests[i].path, anchorIndex);
        await reply(anchorIndex, path, context(first60, path.split("/").at(-2)!));
        await settle();
        assert.equal(await page.evaluate(() => window.chat.feed.messages.at(-1)?.id), "061");
      }
    });
  }

  await t.test("overlap outside the current reading anchor cannot authorize a cached preview", async (sub) => {
    const view = await mount(sub, 390);
    const { page, reply, reads, settle } = view;
    await page.evaluate(items => { window.chat.seed(items, "040"); window.chat.open(0); }, first60);
    await page.waitForFunction(() => window.chat.feed.messages.length === 60);
    await settle();
    await page.evaluate(() => window.chat.invalidate("040"));
    await scrollUp(view);
    await reply(0, "/messages/040/context", context(first60, "040"));
    await page.waitForFunction(() => !!window.chat.requests[2]);
    await reply(1, "/messages", { messages: sequence.slice(30, 61), hasMore: true });
    await settle();
    assert.deepEqual(await page.evaluate(() => [window.chat.feed.messageScrollRef.current!.scrollTop,
      window.chat.feed.messages.at(-1)?.id]), [900, "061"]);
    await page.evaluate(items => window.chat.arrive(items[59], items[60]), sequence.slice(0, 61));
    await settle();
    await page.evaluate(() => window.chat.feed.markChannelReadOnComposerFocus());
    assert.deepEqual(await reads(), []);
    const anchor = await page.evaluate(() => window.chat.requests[2].path.split("/").at(-2)!);
    await reply(2, "/messages/" + anchor + "/context", context(sequence.slice(0, 61), anchor));
    await settle();
    assert.equal(await page.evaluate(() => window.chat.feed.messageScrollRef.current!.scrollTop), 900);
    await followAndFocus(view, sequence.slice(0, 61));
    await page.waitForFunction(() => window.chat.requests.at(-1)?.target === "061");
    assert.deepEqual(await reads(), ["061"]);
  });

  for (const stop of ["failure", "scroll"] as const) {
    await t.test(`post-send ${stop} retires the URL without granting preview eligibility`, async (sub) => {
      const view = await mount(sub);
      const { page, reply, reads, settle } = view;
      await page.evaluate(items => {
        window.chat.seed(items, "040");
        window.chat.open(0, true, 0, "channel-1", "030");
      }, first60);
      await page.waitForFunction(() => !!window.chat.requests[0] && window.chat.feed.messages.length === 60);
      await page.evaluate(() => window.chat.send("send"));
      await reply(1, "/messages", { channel: channel(), message: { ...sequence[70], authorUserId: currentUserId } });
      await page.waitForFunction(() => !!window.chat.requests[2]);
      if (stop === "scroll") await scrollUp(view);
      await reply(2, "/messages", {}, 500);
      await reply(0, "/messages/030/context", context(first60, "030", true));
      await settle();
      assert.deepEqual(await page.evaluate(() => [window.chat.requestedMessageId, window.chat.consumed,
        window.chat.requests.length, window.chat.feed.canLoadLatest]), [null, 1, 3, true]);
      await followAndFocus(view, first60);
      assert.deepEqual(await reads(), []);
    });
  }

  const mainSends = ["send", "retry", "poll"] as const;
  const beginHistorySend = async (
    sub: typeof t, kind: typeof mainSends[number], { linked = true, top = 2220 } = {},
  ) => {
    const view = await mount60(sub, "history", true, linked ? 1280 : 390);
    const { page, reply, settle } = view;
    if (kind === "retry") {
      await page.evaluate(() => window.chat.send("send"));
      await reply(1, "/messages", {}, 400);
      await settle();
    }
    if (top === 900) await scrollUp(view);
    const link = kind === "retry" ? 2 : 1;
    if (linked) {
      await page.evaluate(() => window.chat.open(0, true, 0, "channel-1", "030"));
      await page.waitForFunction(i => window.chat.feed.messagesLoading && !!window.chat.requests[i], link);
    }
    const postIndex = linked ? link + 1 : link;
    await page.evaluate(kind => window.chat.send(kind), kind);
    await page.waitForFunction(i => !!window.chat.requests[i], postIndex);
    assert.deepEqual(await page.evaluate(() => [window.chat.requestedMessageId, window.chat.consumed,
      window.chat.feed.messageScrollRef.current!.scrollTop]), [linked ? "030" : null, 0, top]);
    const post = { ...sequence[70], authorUserId: currentUserId };
    const through71 = [...sequence.slice(0, 70), post];
    const finishPost = (status = 200) => reply(postIndex, kind === "poll" ? "/polls" : "/messages",
      status === 200 ? { message: post, channel: channel() } : {}, status);
    const staleLink = () => linked && reply(link, "/messages/030/context", context(first60, "030", true));
    return { ...view, link, postIndex, through71, finishPost, staleLink };
  };

  const verifyReadAtTail = async (view: Awaited<ReturnType<typeof mount>>, messages: ChatMessage[]) => {
    const target = messages.at(-1)!.id;
    await followAndFocus(view, messages);
    await view.page.waitForFunction(id => window.chat.requests.at(-1)?.target === id, target);
    assert.deepEqual(await view.reads(), [target]);
  };

  const checkRecoveryTo72 = async (
    view: Awaited<ReturnType<typeof beginHistorySend>>, index: number, top: number, confirmed = view.through71,
  ) => {
    const { page, reply, reads, settle } = view;
    await settle();
    assert.deepEqual(await page.evaluate(() => [window.chat.requestedMessageId, window.chat.consumed,
      window.chat.feed.messageScrollRef.current!.scrollTop, window.chat.requests.length]), [null, 1, top, index]);
    assert.deepEqual(await reads(), []);
    // 072 arrives after the local send attempt, including any retained failed placeholder.
    const createdAt = new Date(Math.max(Date.now(), Date.parse(sequence[71].createdAt))).toISOString();
    const through72 = [...confirmed, { ...sequence[71], createdAt }];
    await page.evaluate(() => window.chat.invalidate("072"));
    await reply(index, "/messages", { messages: through72, hasMore: false });
    await settle();
    assert.equal(await page.evaluate(() => window.chat.feed.messages.at(-1)?.id), "072");
    assert.equal(await page.evaluate(() => window.chat.feed.messageScrollRef.current!.scrollTop), top);
    await verifyReadAtTail(view, through72);
  };

  for (const kind of mainSends) for (const stop of ["scroll", 400, 503] as const) {
    await t.test(`POST ${kind} / ${stop} releases 030 before any latest GET and can read 072`, async (sub) => {
      const view = await beginHistorySend(sub, kind);
      if (stop === "scroll") {
        await scrollUp(view);
        assert.deepEqual(await view.page.evaluate(() => [window.chat.requestedMessageId, window.chat.consumed,
          window.chat.feed.messageScrollRef.current!.scrollTop]), [null, 1, 900]);
      }
      await view.finishPost(stop === "scroll" ? 200 : stop);
      await view.staleLink();
      if (stop === "scroll") await checkRecoveryTo72(view, view.link + 2, 900);
      else await checkRecoveryTo72(view, view.link + 2, 2220, sequence.slice(0, 70));
    });
  }

  for (const next of ["035", "035 and late success", "035 after scroll", "channel", "team", "login", "another send"] as const) {
    await t.test(`old POST cannot consume the link owned by ${next}`, async (sub) => {
      const view = await beginHistorySend(sub, "poll");
      const { page, settle, reply, finishPost, staleLink, link } = view;
      if (next === "035 after scroll") await scrollUp(view);
      const consumed = next === "035 after scroll" ? 1 : 0;
      const expected = next.startsWith("035") ? "035" : "030";
      await page.evaluate(({ next, expected }) => {
        if (next === "another send") return window.chat.send("send");
        if (next === "login") return window.chat.reauthenticate();
        if (next === "team") { window.chat.team("A"); window.chat.team("B"); }
        window.chat.open(0, true, next === "team" ? 1 : 0, next === "channel" ? "channel-B" : "channel-1", expected);
      }, { next, expected });
      if (next !== "login") await page.waitForFunction(i => !!window.chat.requests[i], link + 2);
      await finishPost(next === "035 and late success" ? 200 : 400);
      await staleLink();
      await settle();
      assert.deepEqual(await page.evaluate(() => [window.chat.requestedMessageId, window.chat.consumed,
        window.chat.requests.length]), [expected, consumed, next === "login" ? link + 2 : link + 3]);
      if (expected === "035") {
        await reply(link + 2, "/messages/035/context", context(first60, "035", true));
        await page.waitForFunction(() => window.chat.notices.includes("035"));
        assert.equal(await page.evaluate(() => window.chat.consumed), consumed + 1);
      } else if (next === "another send") {
        await reply(link + 2, "/messages", {}, 400);
        await settle();
        assert.deepEqual(await page.evaluate(() => [window.chat.requestedMessageId, window.chat.consumed]), [null, 1]);
      }
    });
  }

  for (const [kind, action] of [
    ["send", "scroll"], ["send", "failure"], ["send", "new link and failure"],
    ["send", "new link and stale success"], ["retry", "failure"], ["poll", "scroll"],
  ] as const) {
    await t.test(`post-send cleanup owns only the preempted 030 link / ${kind}, ${action}`, async (sub) => {
      const view = await beginHistorySend(sub, kind);
      const { page, reply, settle, link, through71, finishPost, staleLink } = view;
      await finishPost();
      await page.waitForFunction(i => !!window.chat.requests[i], link + 2);
      assert.equal(await page.evaluate(() => window.chat.requestedMessageId), "030");
      if (action.startsWith("new link")) {
        await page.evaluate(() => window.chat.open(0, true, 0, "channel-1", "035"));
        await page.waitForFunction(i => !!window.chat.requests[i], link + 3);
      } else if (action === "scroll") {
        await scrollUp(view);
        assert.equal(await page.evaluate(() => window.chat.requestedMessageId), null);
      }
      await staleLink();
      await reply(link + 2, "/messages", { messages: through71, hasMore: false }, action.endsWith("failure") ? 500 : 200);
      await settle();
      if (action.startsWith("new link")) {
        assert.deepEqual(await page.evaluate(() => [window.chat.requestedMessageId, window.chat.consumed,
          window.chat.feed.messagesLoading]), ["035", 0, true]);
        await reply(link + 3, "/messages/035/context", context(first60, "035", true));
        await page.waitForFunction(() => window.chat.notices.includes("035"));
        assert.equal(await page.evaluate(() => window.chat.consumed), 1);
        return;
      }
      await checkRecoveryTo72(view, link + 3, action === "scroll" ? 900 : 2220);
    });
  }

  const deleted71 = [...sequence.slice(0, 70), { ...sequence[70], authorUserId: currentUserId,
    deletedAt: sequence[71].createdAt, body: "" }];
  const assertTail = async (
    { page, settle, reads }: Awaited<ReturnType<typeof mount>>, visible: string, staged: string | null, top = 900,
  ) => {
    await settle();
    assert.deepEqual(await page.evaluate(() => {
      const { feed, snapshot } = window.chat;
      const element = feed.messageScrollRef.current!;
      const anchor = Array.from(element.querySelectorAll("[data-chat-message-id]")).find(row =>
        row.getBoundingClientRect().bottom > element.getBoundingClientRect().top);
      return [feed.messages.at(-1)?.id, snapshot()?.latestWindowMessages.at(-1)?.id ?? null,
        feed.hasNewerMessages, element.scrollTop, anchor?.getAttribute("data-chat-message-id")];
    }), [visible, staged, !!staged, top, top === 900 ? "022" : "053"]);
    assert.deepEqual(await reads(), []);
  };

  for (const kind of mainSends) for (const linked of [true, false]) {
    for (const stop of ["POST 400", "scroll"] as const) {
      await t.test(`staged 072 settles on ${stop} / ${kind}, link=${linked}`, async (sub) => {
        const top = stop === "scroll" ? 2220 : 900;
        const view = await beginHistorySend(sub, kind, { linked, top });
        const { page, reply, finishPost, postIndex, staleLink } = view;
        const createdAt = new Date(Math.max(Date.now(), Date.parse(sequence[71].createdAt))).toISOString();
        const tail = [...sequence.slice(0, 70), { ...sequence[71], createdAt }];
        await page.evaluate(() => window.chat.invalidate("072"));
        await reply(postIndex + 1, "/messages", { messages: tail, hasMore: false });
        await assertTail(view, "060", "072", top);
        if (stop === "scroll") await scrollUp(view);
        else await finishPost(400);
        await assertTail(view, "072", null);
        assert.deepEqual(await page.evaluate(() => [window.chat.requestedMessageId, window.chat.consumed]),
          [null, Number(linked)]);
        if (stop === "scroll") await finishPost();
        await staleLink();
        await assertTail(view, "072", null);
        assert.equal(await page.evaluate(() => window.chat.requests.length), postIndex + 2);
        await verifyReadAtTail(view, tail);
      });
    }

    await t.test(`deleted 071 releases the same page and later reconciliations / ${kind}, link=${linked}`, async (sub) => {
      const view = await beginHistorySend(sub, kind, { linked, top: 900 });
      const { page, reply, finishPost, postIndex, staleLink } = view;
      await finishPost();
      await reply(postIndex + 1, "/messages", { messages: deleted71, hasMore: false });
      await assertTail(view, "071", null);
      assert.deepEqual(await page.evaluate(() => [window.chat.requestedMessageId, window.chat.consumed,
        window.chat.feed.messages.at(-1)?.deletedAt]), [null, Number(linked), deleted71.at(-1)!.deletedAt]);
      await staleLink();
      const tail = [...deleted71];
      let nextRequest = postIndex + 2;
      for (const next of sequence.slice(71, 73)) {
        tail.push(next);
        await page.evaluate(id => window.chat.invalidate(id), next.id);
        await reply(nextRequest++, "/messages", { messages: tail, hasMore: false });
        await assertTail(view, next.id, null);
      }
      await verifyReadAtTail(view, tail);
    });
  }

  for (const stop of ["GET 500", "scroll", "old deletion"] as const) {
    await t.test(`a page started before postSend must wait for ${stop}`, async (sub) => {
      const top = stop === "scroll" ? 2220 : 900;
      const view = await beginHistorySend(sub, "poll", { top });
      const { page, reply, postIndex, through71 } = view;
      await page.evaluate(() => window.chat.invalidate("072"));
      await page.waitForFunction(i => !!window.chat.requests[i], postIndex + 1);
      await view.finishPost();
      await page.waitForFunction(i => !!window.chat.requests[i], postIndex + 2);
      const tail = [...(stop === "old deletion" ? deleted71 : through71), sequence[71]];
      await reply(postIndex + 1, "/messages", { messages: tail, hasMore: false });
      await assertTail(view, "060", "072", top);
      assert.equal(await page.evaluate(() => window.chat.requestedMessageId), "030");
      if (stop === "scroll") {
        await scrollUp(view);
        await assertTail(view, "072", null);
      }
      // An older request can record the deletion, but only this newer page can settle the send.
      await reply(postIndex + 2, "/messages", { messages: [...through71, sequence[71]], hasMore: false },
        stop === "old deletion" ? 200 : 500);
      await assertTail(view, "072", null);
      if (stop === "old deletion") {
        assert.equal(await page.evaluate(() => window.chat.feed.messages.find(m => m.id === "071")?.deletedAt),
          deleted71.at(-1)!.deletedAt);
      }
      assert.deepEqual(await page.evaluate(() => [window.chat.requestedMessageId, window.chat.consumed]), [null, 1]);
      await verifyReadAtTail(view, tail);
    });
  }

  await t.test("settling a staged page after a failed poll does not authorize a cold preview", async (sub) => {
    const view = await mount(sub, 390);
    const { page, reply, settle, reads } = view;
    await page.evaluate(items => { window.chat.seed(items, "040"); window.chat.open(0); }, first60);
    await page.waitForFunction(() => !!window.chat.requests[0] && window.chat.feed.messages.length === 60);
    await settle();
    await scrollUp(view);
    await page.evaluate(() => window.chat.send("poll"));
    await page.evaluate(() => window.chat.invalidate("072"));
    const tail = sequence.slice(0, 72);
    await reply(2, "/messages", { messages: tail, hasMore: false });
    await assertTail(view, "060", "072");
    await reply(1, "/polls", {}, 400);
    await reply(0, "/messages/040/context", context(first60, "040"));
    await assertTail(view, "072", null);
    await followAndFocus(view, tail);
    assert.equal(await page.evaluate(() => window.chat.feed.canLoadLatest), true);
    assert.deepEqual(await reads(), []);
  });

  await t.test("a disjoint staged page cannot cross the gap on send cancellation", async (sub) => {
    const view = await beginHistorySend(sub, "send", { top: 900 });
    const { page, reply, postIndex } = view;
    await page.evaluate(() => window.chat.invalidate("201"));
    await reply(postIndex + 1, "/messages", { messages: sequence.slice(-80), hasMore: true });
    await assertTail(view, "060", "201");
    const path = await page.evaluate(i => window.chat.requests[i].path, postIndex + 2);
    const anchor = path.split("/").at(-2)!;
    assert.ok(["022", "023"].includes(anchor));
    await reply(postIndex + 2, "/messages/" + anchor + "/context", context(first60, anchor, true));
    await view.finishPost(400);
    await assertTail(view, "060", "201");
    assert.equal(await page.evaluate(() => window.chat.requestedMessageId), null);
    await followAndFocus(view, sequence);
    assert.deepEqual(await view.reads(), []);
  });

  for (const status of [403, 404, 410]) {
    await t.test(`single-message ${status} filters 071 and cancels its pending takeover`, async (sub) => {
      const view = await beginHistorySend(sub, "send", { top: 900 });
      const { page, reply, postIndex, through71 } = view;
      await view.finishPost();
      await page.waitForFunction(i => !!window.chat.requests[i], postIndex + 1);
      await page.evaluate(() => window.chat.refresh("071"));
      await reply(postIndex + 2, "/messages/071", {}, status);
      await page.waitForFunction(() => !window.chat.snapshot()?.latestWindowMessages.some(m => m.id === "071"));
      await reply(postIndex + 1, "/messages", { messages: [...through71, sequence[71]], hasMore: false });
      await assertTail(view, "072", null);
      assert.deepEqual(await page.evaluate(() => [window.chat.requestedMessageId, window.chat.consumed,
        window.chat.feed.messages.some(m => m.id === "071")]), [null, 1, false]);
      await verifyReadAtTail(view, [...sequence.slice(0, 70), sequence[71]]);
    });
  }

  const missing71 = [...sequence.slice(0, 70), sequence[71]];
  type SendView = Awaited<ReturnType<typeof beginHistorySend>>;
  const stageMissing71 = async (view: SendView, index: number, messages = missing71) => {
    await view.reply(index, "/messages", { messages, hasMore: messages[0].id !== "001" });
    await assertTail(view, "060", "072");
    assert.deepEqual(await view.page.evaluate(() => [window.chat.requestedMessageId, window.chat.consumed]), ["030", 0]);
  };
  const answer71 = (view: SendView, index: number, proof: 403 | 404 | 410 | "deleted") =>
    proof === "deleted"
      ? view.reply(index, "/messages/071", { message: deleted71.at(-1) })
      : view.reply(index, "/messages/071", {}, proof);
  const verifyReleased71 = async (view: SendView, next: number, deleted: boolean) => {
    const { page, reply } = view;
    await assertTail(view, "072", null);
    assert.deepEqual(await page.evaluate(() => [window.chat.requestedMessageId, window.chat.consumed,
      window.chat.feed.messages.find(m => m.id === "071")?.deletedAt, window.chat.requests.length]),
      [null, 1, deleted ? deleted71.at(-1)!.deletedAt : undefined, next]);
    const tail = [...missing71, sequence[72]];
    await page.evaluate(() => window.chat.invalidate("073"));
    await reply(next, "/messages", { messages: tail, hasMore: false });
    await assertTail(view, "073", null);
    await verifyReadAtTail(view, tail);
  };

  for (const kind of mainSends) for (const proof of [403, 404, 410, "deleted"] as const) {
    await t.test(`reconciliation stages 072 before verifying 071 / ${kind}, ${proof}`, async (sub) => {
      const view = await beginHistorySend(sub, kind, { top: 900 });
      const { page, reply, postIndex } = view;
      await view.finishPost();
      await page.waitForFunction(i => !!window.chat.requests[i], postIndex + 1);
      await page.evaluate(() => window.chat.invalidate("071"));
      await reply(postIndex + 1, "/messages", { messages: view.through71, hasMore: false });
      await stageMissing71(view, postIndex + 2);
      // The same reconciliation must recheck the affected target even when it is outside 001–060.
      await answer71(view, postIndex + 3, proof);
      await page.waitForFunction(() => !window.chat.affected().includes("071"));
      if (proof === 403) assert.equal(await page.evaluate(() => window.chat.snapshot()?.syncedAt), undefined);
      await verifyReleased71(view, postIndex + 4, proof === "deleted");
    });
  }

  for (const proof of [403, 404, 410, "deleted"] as const) {
    await t.test(`independent refresh confirms ${proof} after the postSend page omitted 071`, async (sub) => {
      const view = await beginHistorySend(sub, "send", { top: 900 });
      await view.finishPost();
      await stageMissing71(view, view.postIndex + 1);
      await view.page.evaluate(() => window.chat.refresh("071"));
      await answer71(view, view.postIndex + 2, proof);
      await verifyReleased71(view, view.postIndex + 3, proof === "deleted");
    });
  }

  await t.test("reconciliation around the live anchor can confirm the 071 deletion", async (sub) => {
    const view = await beginHistorySend(sub, "poll", { top: 900 });
    const { page, reply, postIndex } = view;
    await view.finishPost();
    await page.waitForFunction(i => !!window.chat.requests[i], postIndex + 1);
    await page.evaluate(() => window.chat.invalidate("071"));
    await stageMissing71(view, postIndex + 2, missing71.slice(30));
    const anchor = await page.evaluate(i => window.chat.requests[i].path.split("/").at(-2)!, postIndex + 3);
    assert.ok(["022", "023"].includes(anchor));
    await reply(postIndex + 3, "/messages/" + anchor + "/context", context(deleted71, anchor));
    await reply(postIndex + 1, "/messages", { messages: view.through71, hasMore: false });
    await verifyReleased71(view, postIndex + 4, true);
  });

  for (const proof of [404, "deleted"] as const) {
    await t.test(`late single-message ${proof} for 071 leaves the newer 035 link intact`, async (sub) => {
      const view = await beginHistorySend(sub, "retry", { top: 900 });
      const { page, reply, postIndex } = view;
      await view.finishPost();
      await stageMissing71(view, postIndex + 1);
      await page.evaluate(() => window.chat.refresh("071"));
      await page.evaluate(() => window.chat.open(0, true, 0, "channel-1", "035"));
      await page.waitForFunction(i => !!window.chat.requests[i], postIndex + 3);
      await answer71(view, postIndex + 2, proof);
      await assertTail(view, "060", "072");
      assert.deepEqual(await page.evaluate(() => [window.chat.requestedMessageId, window.chat.consumed,
        window.chat.feed.messagesLoading]), ["035", 0, true]);
      await reply(postIndex + 3, "/messages/035/context", context(first60, "035", true));
      await page.waitForFunction(() => window.chat.notices.includes("035"));
      assert.equal(await page.evaluate(() => window.chat.consumed), 1);
    });

    await t.test(`pre-postSend request returning ${proof} cannot settle the later send`, async (sub) => {
      const view = await beginHistorySend(sub, "send", { top: 900 });
      const { page, reply, postIndex, through71, settle } = view;
      await page.evaluate(() => window.chat.refresh("071"));
      await page.waitForFunction(i => !!window.chat.requests[i], postIndex + 1);
      await view.finishPost();
      await stageMissing71(view, postIndex + 2);
      await answer71(view, postIndex + 1, proof);
      await assertTail(view, "060", "072");
      assert.deepEqual(await page.evaluate(() => [window.chat.requestedMessageId, window.chat.consumed]), ["030", 0]);
      await page.evaluate(() => window.chat.invalidate("071"));
      const confirmed = proof === "deleted" ? deleted71 : through71;
      await reply(postIndex + 3, "/messages", { messages: [...confirmed, sequence[71]], hasMore: false });
      await settle();
      assert.deepEqual(await page.evaluate(() => [window.chat.requestedMessageId, window.chat.consumed,
        window.chat.feed.messageScrollRef.current!.scrollTop]), [null, 1, proof === "deleted" ? 900 : 72 * 42 - 300]);
      if (proof === "deleted") await assertTail(view, "072", null);
    });
  }

  const evictBeforePostPage = async (view: SendView, status: 403 | 404 | 410, oldRequests = 1) => {
    const { page, postIndex, through71 } = view;
    await page.evaluate(count => {
      for (let i = 0; i < count; i++) window.chat.refresh("071", { requireFreshAfterCall: true });
    }, oldRequests);
    const firstPage = postIndex + oldRequests + 1;
    await page.waitForFunction(i => !!window.chat.requests[i - 1], firstPage);
    await view.finishPost();
    await page.waitForFunction(i => !!window.chat.requests[i], firstPage);
    await answer71(view, postIndex + 1, status);
    await view.settle();
    return { firstPage, latest: { messages: [...through71, sequence[71]], hasMore: false } };
  };
  const assertFiltered71 = async (view: SendView, count: number) => {
    await assertTail(view, "060", "072");
    assert.deepEqual(await view.page.evaluate(() => [window.chat.requestedMessageId, window.chat.consumed,
      window.chat.snapshot()?.latestWindowMessages.some(m => m.id === "071"), window.chat.requests.length]),
      ["030", 0, false, count]);
  };
  const assertFollowing72 = async (view: SendView, count: number) => {
    await view.settle();
    assert.deepEqual(await view.page.evaluate(() => {
      const { feed, consumed, requestedMessageId, requests } = window.chat;
      const element = feed.messageScrollRef.current!;
      return [requestedMessageId, consumed, requests.length, feed.messages.slice(-2).map(m => m.id),
        feed.canLoadLatest, element.scrollHeight - element.scrollTop - element.clientHeight];
    }), [null, 1, count, ["071", "072"], false, 0]);
  };

  for (const kind of mainSends) for (const status of [403, 404, 410] as const) {
    await t.test(`old ${status} filters 071 before the postSend page / quiet ${kind}`, async (sub) => {
      const view = await beginHistorySend(sub, kind, { top: 900 });
      const { firstPage, latest } = await evictBeforePostPage(view, status);
      await view.reply(firstPage, "/messages", latest);
      await assertFiltered71(view, firstPage + 2);
      await view.reply(firstPage + 1, "/messages", latest);
      await assertFollowing72(view, firstPage + 2);
    });
  }

  for (const order of ["missing", "already reconciling"] as const) {
    await t.test(`old eviction does not trigger an extra page / ${order}`, async (sub) => {
      const view = await beginHistorySend(sub, "send", { top: 900 });
      const { firstPage, latest } = await evictBeforePostPage(view, 404);
      if (order === "already reconciling") {
        await view.page.evaluate(() => { void window.chat.feed.reconcileLatestMessagesPreservingPosition(); });
        await view.reply(firstPage, "/messages", latest);
        await assertFiltered71(view, firstPage + 2);
      } else {
        await stageMissing71(view, firstPage);
        assert.equal(await view.page.evaluate(() => window.chat.requests.length), firstPage + 1);
        await view.page.evaluate(() => window.chat.invalidate("072"));
      }
      await view.reply(firstPage + 1, "/messages", latest);
      await assertFollowing72(view, firstPage + 2);
    });
  }

  for (const proof of [403, 404, 410, "deleted"] as const) {
    await t.test(`postSend ${proof} started before the filtered page retry still cancels 071`, async (sub) => {
      const view = await beginHistorySend(sub, "send", { top: 900 });
      const { page, reply } = view;
      const { firstPage, latest } = await evictBeforePostPage(view, 404);
      await page.evaluate(() => window.chat.refresh("071", { force: true }));
      await reply(firstPage, "/messages", latest);
      await assertFiltered71(view, firstPage + 3);
      await answer71(view, firstPage + 1, proof);
      await assertTail(view, "072", null);
      assert.deepEqual(await page.evaluate(() => [window.chat.requestedMessageId, window.chat.consumed]), [null, 1]);
      await reply(firstPage + 2, "/messages", latest);
      await assertTail(view, "072", null);
      assert.equal(await page.evaluate(() => window.chat.feed.messages.some(m => m.id === "071" && !m.deletedAt)), false);
    });
  }

  await t.test("two old evictions of 071 allow only one background retry", async (sub) => {
    const view = await beginHistorySend(sub, "poll", { top: 900 });
    const { firstPage, latest } = await evictBeforePostPage(view, 403, 2);
    await view.reply(firstPage, "/messages", latest);
    await assertFiltered71(view, firstPage + 2);
    await answer71(view, firstPage - 1, 410);
    await view.reply(firstPage + 1, "/messages", latest);
    await assertFiltered71(view, firstPage + 2);
    await view.page.evaluate(() => window.chat.invalidate("072"));
    await view.reply(firstPage + 2, "/messages", latest);
    await assertFollowing72(view, firstPage + 3);
  });

  for (const stage of ["first page", "retry"] as const) {
    await t.test(`035 replaces postSend during the filtered ${stage}`, async (sub) => {
      const view = await beginHistorySend(sub, "retry", { top: 900 });
      const { page, reply } = view;
      const { firstPage, latest } = await evictBeforePostPage(view, 404);
      if (stage === "retry") await reply(firstPage, "/messages", latest);
      const current = firstPage + Number(stage === "retry");
      await page.waitForFunction(i => !!window.chat.requests[i], current);
      await page.evaluate(() => window.chat.open(0, true, 0, "channel-1", "035"));
      await page.waitForFunction(i => !!window.chat.requests[i], current + 1);
      await reply(current, "/messages", latest);
      await view.settle();
      assert.deepEqual(await page.evaluate(() => [window.chat.requestedMessageId, window.chat.consumed,
        window.chat.requests.length, window.chat.feed.messageScrollRef.current!.scrollTop]), ["035", 0, current + 2, 900]);
      await reply(current + 1, "/messages/035/context", context(first60, "035", true));
      await page.waitForFunction(() => window.chat.notices.includes("035"));
    });
  }

  await t.test("a failed retry of the filtered page releases only the interrupted 030", async (sub) => {
    const view = await beginHistorySend(sub, "send", { top: 900 });
    const { firstPage, latest } = await evictBeforePostPage(view, 410);
    await view.reply(firstPage, "/messages", latest);
    await view.reply(firstPage + 1, "/messages", {}, 500);
    await assertTail(view, "072", null);
    assert.deepEqual(await view.page.evaluate(() => [window.chat.requestedMessageId, window.chat.consumed,
      window.chat.requests.length]), [null, 1, firstPage + 2]);
  });

  const deletedPage = { messages: [...deleted71, sequence[71]], hasMore: false };
  const assertFilteredDeletion = async (view: SendView, requestCount: number) => {
    await view.page.clock.fastForward(20_000);
    await assertTail(view, "072", null);
    assert.deepEqual(await view.page.evaluate(() => {
      const { feed, snapshot, consumed, requestedMessageId, requests } = window.chat;
      return [requestedMessageId, consumed, requests.length, !!snapshot()?.syncedAt,
        feed.messages.some(m => m.id === "071"), !!document.querySelector('[data-chat-message-id="071"]')];
    }), [null, 1, requestCount, true, false, false]);
    await verifyReadAtTail(view, missing71);
    assert.equal(await view.page.evaluate(() => window.chat.requests.length), requestCount + 1);
  };

  const filteredPageIndex = async (view: SendView, status: 403 | 404 | 410, retry: boolean) => {
    const { firstPage, latest } = await evictBeforePostPage(view, status, retry ? 2 : 1);
    if (!retry) return firstPage;
    await view.reply(firstPage, "/messages", latest);
    await assertFiltered71(view, firstPage + 2);
    await answer71(view, firstPage - 1, status);
    return firstPage + 1;
  };
  const filteredLookupIndex = async (view: SendView, source: "single" | "affected" | "anchor") => {
    const { page, postIndex } = view;
    await page.evaluate(() => window.chat.refresh("071"));
    await view.finishPost();
    await stageMissing71(view, postIndex + 2);
    let index = postIndex + 3;
    if (source === "single") {
      await page.evaluate(() => window.chat.refresh("071", { requireFreshAfterCall: true }));
    } else {
      await page.evaluate(() => window.chat.invalidate("071"));
      await stageMissing71(view, index++, source === "anchor" ? missing71.slice(30) : missing71);
    }
    await page.waitForFunction(i => !!window.chat.requests[i], index);
    await answer71(view, postIndex + 1, 404);
    await assertFiltered71(view, index + 1);
    return index;
  };

  for (const kind of mainSends) for (const status of [403, 404, 410] as const) for (const retry of [false, true]) {
    await t.test(`filtered 071 deletion settles the ${retry ? "retry" : "first page"} / ${kind}, ${status}`, async (sub) => {
      const view = await beginHistorySend(sub, kind, { top: 900 });
      await view.page.clock.install();
      const index = await filteredPageIndex(view, status, retry);
      await view.reply(index, "/messages", deletedPage);
      await assertFilteredDeletion(view, index + 1);
    });
  }

  for (const kind of mainSends) for (const source of ["single", "affected", "anchor"] as const) {
    await t.test(`filtered 071 deletion releases the staged 072 / ${kind}, ${source}`, async (sub) => {
      const view = await beginHistorySend(sub, kind, { top: 900 });
      const { page, reply } = view;
      await page.clock.install();
      const index = await filteredLookupIndex(view, source);
      if (source === "anchor") {
        const anchor = await page.evaluate(i => window.chat.requests[i].path.split("/").at(-2)!, index);
        assert.ok(["022", "023"].includes(anchor));
        await reply(index, "/messages/" + anchor + "/context", context(deleted71, anchor));
      } else {
        await answer71(view, index, "deleted");
      }
      if (source === "single") {
        assert.equal(await page.evaluate(() => window.chat.lastRefresh), "unavailable");
        await page.evaluate(() => window.chat.refresh("071"));
        assert.equal(await page.evaluate(() => window.chat.lastRefresh), "skipped");
      }
      await assertFilteredDeletion(view, index + 1);
    });
  }

  await t.test("filtered 071 deletion from a pre-send lookup cannot consume 030", async (sub) => {
    const view = await beginHistorySend(sub, "poll", { top: 900 });
    const { firstPage } = await evictBeforePostPage(view, 404, 2);
    await stageMissing71(view, firstPage);
    await answer71(view, firstPage - 1, "deleted");
    await assertFiltered71(view, firstPage + 1);
    await view.page.evaluate(() => window.chat.invalidate("071"));
    await view.reply(firstPage + 1, "/messages", deletedPage);
    await assertTail(view, "072", null);
    assert.equal(await view.page.evaluate(() => window.chat.consumed), 1);
  });

  for (const reason of ["active", "wrong channel", "team switch", "login"] as const) {
    await t.test(`filtered 071 deletion needs a matching, current response / ${reason}`, async (sub) => {
      const view = await beginHistorySend(sub, "send", { top: 900 });
      const { page, reply } = view;
      const index = await filteredLookupIndex(view, "single");
      if (reason === "team switch") await page.evaluate(() => { window.chat.team("A"); window.chat.team("B"); });
      if (reason === "login") await page.evaluate(() => window.chat.reauthenticate());
      const item = reason === "active" ? view.through71.at(-1) :
        reason === "wrong channel" ? { ...deleted71.at(-1), channelId: "other" } : deleted71.at(-1);
      await reply(index, "/messages/071", { message: item });
      assert.equal(await page.evaluate(() => window.chat.lastRefresh),
        reason === "active" || reason === "wrong channel" ? "unavailable" : "skipped");
      await view.settle();
      assert.deepEqual(await page.evaluate(() => [window.chat.requestedMessageId, window.chat.consumed]), ["030", 0]);
      assert.deepEqual(await view.reads(), []);
    });
  }

  for (const source of ["page", "retry", "single"] as const) {
    await t.test(`filtered 071 deletion respects a newer 035 link / ${source}`, async (sub) => {
      const view = await beginHistorySend(sub, "retry", { top: 900 });
      const { page, reply } = view;
      const index = source === "single" ? await filteredLookupIndex(view, source)
        : await filteredPageIndex(view, 404, source === "retry");
      await page.evaluate(() => window.chat.open(0, true, 0, "channel-1", "035"));
      await page.waitForFunction(i => !!window.chat.requests[i], index + 1);
      if (source === "single") await answer71(view, index, "deleted");
      else await reply(index, "/messages", deletedPage);
      await view.settle();
      assert.deepEqual(await page.evaluate(() => [window.chat.requestedMessageId, window.chat.consumed,
        window.chat.feed.messageScrollRef.current!.scrollTop, window.chat.requests.length]), ["035", 0, 900, index + 2]);
      await reply(index + 1, "/messages/035/context", context(first60, "035", true));
      await page.waitForFunction(() => window.chat.notices.includes("035"));
    });
  }

  await t.test("filtered 071 deletion never broadcasts a row to thread, search or saved views", async (sub) => {
    const view = await mount(sub, 390);
    const { page, reply, settle } = view;
    await page.evaluate(() => window.chat.openRelatedViews());
    await page.waitForFunction(() => !!window.chat.panel && !!window.chat.thread);
    await settle();
    await page.evaluate(() => {
      void window.chat.thread.openThread("071");
      void window.chat.panel.searchMessages({ query: "071" });
      void window.chat.panel.loadSavedMessages();
    });
    const item = { ...sequence[70], savedByCurrentUser: true };
    const results = [{ message: item, channel: channel() }];
    await reply(0, "/threads/071", { thread: { rootMessage: item, replies: [], following: true } });
    await reply(1, "/search", { results });
    await reply(2, "/saved", { results });
    await page.waitForFunction(() => window.chat.thread.thread?.rootMessage.id === "071" &&
      window.chat.panel.searchResults.length === 1 && window.chat.panel.collectionResults.length === 1);
    await page.evaluate(() => {
      window.chat.refresh("071");
      window.chat.refresh("071", { requireFreshAfterCall: true });
    });
    await answer71(view, 3, 404);
    await page.waitForFunction(() => !window.chat.thread.thread && !window.chat.panel.searchResults.length &&
      !window.chat.panel.collectionResults.length);
    await answer71(view, 4, "deleted");
    assert.equal(await page.evaluate(() => window.chat.lastRefresh), "unavailable");
    await settle();
    assert.deepEqual(await page.evaluate(() => [window.chat.refreshedIds, window.chat.thread.thread,
      window.chat.panel.searchResults, window.chat.panel.collectionResults]), [[], null, [], []]);
  });

  await t.test("a missing 071 waits for page confirmation without consuming 030", async (sub) => {
    const view = await beginHistorySend(sub, "send", { top: 900 });
    const { page, reply, postIndex, through71, settle } = view;
    await view.finishPost();
    await reply(postIndex + 1, "/messages", { messages: [...sequence.slice(0, 70), sequence[71]], hasMore: false });
    await assertTail(view, "060", "072");
    assert.deepEqual(await page.evaluate(() => [window.chat.requestedMessageId, window.chat.consumed]), ["030", 0]);
    await page.evaluate(() => window.chat.invalidate("072"));
    await reply(postIndex + 2, "/messages", { messages: [...through71, sequence[71]], hasMore: false });
    await settle();
    assert.deepEqual(await page.evaluate(() => {
      const element = window.chat.feed.messageScrollRef.current!;
      return [window.chat.requestedMessageId, window.chat.consumed, window.chat.feed.messages.at(-1)?.id,
        element.scrollHeight - element.scrollTop - element.clientHeight];
    }), [null, 1, "072", 0]);
  });

  await t.test("deletion of 071 cannot cancel the newer 035 positioning", async (sub) => {
    const view = await beginHistorySend(sub, "retry", { top: 900 });
    const { page, reply, postIndex, settle } = view;
    await view.finishPost();
    await page.waitForFunction(i => !!window.chat.requests[i], postIndex + 1);
    await page.evaluate(() => window.chat.open(0, true, 0, "channel-1", "035"));
    await page.waitForFunction(i => !!window.chat.requests[i], postIndex + 2);
    await page.evaluate(() => window.chat.invalidate("071"));
    await reply(postIndex + 3, "/messages", { messages: deleted71, hasMore: false });
    await reply(postIndex + 1, "/messages", { messages: deleted71, hasMore: false });
    await settle();
    assert.deepEqual(await page.evaluate(() => [window.chat.requestedMessageId, window.chat.consumed,
      window.chat.feed.messagesLoading, window.chat.feed.messageScrollRef.current!.scrollTop]), ["035", 0, true, 900]);
    const position = context(first60, "035", true);
    await reply(postIndex + 2, "/messages/035/context", position);
    await reply(postIndex + 4, "/messages/035/context", position);
    await page.waitForFunction(() => window.chat.notices.includes("035"));
    assert.equal(await page.evaluate(() => window.chat.consumed), 1);
  });

  const posted61 = { ...sequence[60], authorUserId: currentUserId };
  const through61 = [...first60, posted61];
  await t.test("a cold latest preview cannot auto-follow optimistic layout growth before confirmation", async (sub) => {
    const { page, settle, reply, reads } = await mount(sub, 390);
    await page.evaluate(items => { window.chat.seed(items); window.chat.open(0); }, first60);
    await page.waitForFunction(() => !!window.chat.requests[0] && window.chat.feed.messages.length === 60);
    await settle();
    await page.evaluate(() => { window.chat.feed.messageScrollRef.current!.scrollTop = 2220; });
    await settle();
    const position = () => page.evaluate(() => [window.chat.feed.messageScrollRef.current!.scrollTop,
      window.chat.feed.captureFeedViewportOwnership("channel-1").viewportRevision]);
    const before = await position();
    assert.equal(before[0], 2220);
    await page.evaluate(() => window.chat.send("send"));
    await settle();
    assert.equal(await page.evaluate(() => window.chat.feed.messages.length), 61);
    assert.deepEqual(await position(), before);
    await reply(1, "/messages", { message: posted61, channel: channel() });
    await page.waitForFunction(() => !!window.chat.requests[2]);
    await settle();
    assert.deepEqual(await position(), before);
    await reply(2, "/messages", {}, 500);
    await reply(0, "/messages", { messages: first60, hasMore: false });
    await settle();
    assert.deepEqual(await position(), before);
    assert.equal(await page.evaluate(() => window.chat.feed.canLoadLatest), true);
    assert.deepEqual(await reads(), []);
  });

  const assertFollowing61 = async ({ page, settle }: Awaited<ReturnType<typeof mount>>) => {
    await settle();
    assert.deepEqual(await page.evaluate(() => {
      const element = window.chat.feed.messageScrollRef.current!;
      return [window.chat.feed.messages.at(-1)?.id, element.scrollTop, element.scrollHeight - element.clientHeight,
        window.chat.feed.canLoadLatest, window.chat.requestedMessageId];
    }), ["061", 2262, 2262, false, null]);
  };

  for (const source of ["link", "preview"] as const) for (const kind of mainSends) {
    for (const status of [500, 200] as const) {
      await t.test(`${source} at 900 holds position through ${kind} until page confirms 061 / ${status}`, async (sub) => {
        const preview = source === "preview";
        const view = preview ? await mount(sub) : await mount60(sub, "latest", true);
        const { page, reply, settle, reads } = view;
        if (preview) {
          await page.evaluate(items => { window.chat.seed(items, "040"); window.chat.open(0); }, first60);
          await page.waitForFunction(() => !!window.chat.requests[0] && window.chat.feed.messages.length === 60);
          await settle();
        }
        if (kind === "retry") {
          await page.evaluate(() => window.chat.send("send"));
          await reply(1, "/messages", {}, 400);
          await settle();
        }
        await scrollUp(view);
        const post = (preview ? 1 : 2) + Number(kind === "retry");
        if (!preview) {
          await page.evaluate(() => window.chat.open(0, true, 0, "channel-1", "030"));
          await page.waitForFunction(i => window.chat.feed.messagesLoading && !!window.chat.requests[i], post - 1);
        }
        // Every change to the viewport mode increments the revision, even before the next layout.
        const revision = await page.evaluate(() => window.chat.feed.captureFeedViewportOwnership("channel-1").viewportRevision);
        const assertHeld = async (expectedLink: string | null) => {
          await settle();
          assert.deepEqual(await page.evaluate(() => [
            window.chat.feed.captureFeedViewportOwnership("channel-1").viewportRevision,
            window.chat.feed.messageScrollRef.current!.scrollTop, window.chat.feed.hasNewerMessages,
            window.chat.requestedMessageId,
          ]), [revision, 900, false, expectedLink]);
          assert.deepEqual(await reads(), []);
        };
        await page.evaluate(kind => window.chat.send(kind), kind);
        await page.waitForFunction(i => !!window.chat.requests[i], post);
        await assertHeld(preview ? null : "030");
        await reply(post, kind === "poll" ? "/polls" : "/messages", { message: posted61, channel: channel() });
        await page.waitForFunction(i => !!window.chat.requests[i] && window.chat.feed.messages.at(-1)?.id === "061", post + 1);
        await reply(preview ? 0 : post - 1, preview ? "/messages/040/context" : "/messages/030/context", context(first60, preview ? "040" : "030"));
        await assertHeld(preview ? null : "030");
        assert.equal(await page.evaluate(() => window.chat.feed.messageScrollRef.current!.scrollHeight), 61 * 42);
        await reply(post + 1, "/messages", { messages: through61, hasMore: false }, status);
        if (status === 200) await assertFollowing61(view);
        else await assertHeld(null);
        assert.equal(await page.evaluate(() => window.chat.consumed), preview ? 0 : 1);
        if (preview) {
          const next = [...through61, sequence[61]];
          await page.evaluate(() => window.chat.invalidate("062"));
          await reply(post + 2, "/messages", { messages: next, hasMore: false });
          await settle();
          await followAndFocus(view, next);
          if (status === 200) await page.waitForFunction(() => window.chat.requests.at(-1)?.target === "062");
          assert.deepEqual(await reads(), status === 200 ? ["062"] : []);
          assert.equal(await page.evaluate(() => window.chat.feed.canLoadLatest), status === 500);
        }
      });
    }
  }

  for (const kind of mainSends) {
    await t.test(`confirmed tail follows ${kind} without an extra GET`, async (sub) => {
      const view = await mount60(sub, "latest", true);
      const { page, reply, settle } = view;
      let post = 1;
      if (kind === "retry") {
        await page.evaluate(() => window.chat.send("send"));
        await reply(post++, "/messages", {}, 400);
        await settle();
      }
      await page.evaluate(kind => window.chat.send(kind), kind);
      if (kind === "send") {
        await settle();
        assert.deepEqual(await page.evaluate(() => {
          const element = window.chat.feed.messageScrollRef.current!;
          return [window.chat.feed.messages.length, element.scrollHeight - element.clientHeight - element.scrollTop];
        }), [61, 0]);
      }
      await reply(post, kind === "poll" ? "/polls" : "/messages", { message: posted61, channel: channel() });
      await assertFollowing61(view);
      assert.equal(await page.evaluate(() => window.chat.requests.length), post + 1);
    });
  }

  for (const from of ["history", "latest"] as const) for (const kind of ["link", "jump"] as const) {
    for (const retry of [false, true]) {
      await t.test(`user takes ${from} viewport during ${kind} ${retry ? "retry" : "first request"}`, async (sub) => {
        const view = await mount60(sub, from, true);
        const { page, reply, reads, settle } = view;
        await page.evaluate(kind => {
          if (kind === "link") window.chat.open(0, true, 0, "channel-1", "150");
          else void window.chat.feed.jumpToUnread({ surface: "main", contextRequired: true });
        }, kind);
        const target = context(sequence.slice(110, 150), "150");
        const respond = (i: number) => kind === "link"
          ? reply(i, "/messages/150/context", target)
          : reply(i, "/unread-target", { target: { kind: "main", context: target } });
        await page.waitForFunction(() => window.chat.feed.messagesLoading && !!window.chat.requests[1]);
        if (retry) {
          await page.evaluate(() => window.chat.invalidateOnly());
          await respond(1);
          await page.waitForFunction(() => !!window.chat.requests[2]);
        }
        await scrollUp(view);
        assert.equal(await page.evaluate(() => window.chat.feed.messagesLoading), false);
        await respond(retry ? 2 : 1);
        await page.evaluate(() => window.chat.open(0, true));
        await settle();
        assert.deepEqual(await page.evaluate(() => [
          window.chat.feed.messages.at(-1)?.id, window.chat.feed.messageScrollRef.current!.scrollTop,
          window.chat.feed.canLoadLatest, window.chat.consumed, window.chat.notices,
        ]), ["060", 900, true, kind === "link" ? 1 : 0, []]);
        assert.ok(!(await reads()).includes("150"));
      });
    }
  }

  await t.test("silent restore keeps the new reading anchor when the first response misses it", async (sub) => {
    const view = await mount(sub, 390);
    const { page, reply, settle } = view;
    await page.evaluate(items => { window.chat.seed(items, "060"); window.chat.open(0, true); }, first60);
    await page.waitForFunction(() => !!window.chat.requests[0] && window.chat.feed.messages.length === 60);
    await settle();
    await scrollUp(view);
    await reply(0, "/messages/060/context", context(first60.slice(-10), "060"));
    await page.waitForFunction(() => !!window.chat.requests[1]);
    const anchor = await page.evaluate(() => window.chat.requests[1].path.split("/").at(-2)!);
    assert.ok(["022", "023"].includes(anchor), anchor);
    await reply(1, "/messages/" + anchor + "/context", context(first60, anchor, true));
    await settle();
    assert.equal(await page.evaluate(() => window.chat.feed.messageScrollRef.current!.scrollTop), 900);
  });

  const sent = { ...sequence[200], authorUserId: currentUserId };
  const concurrent = { ...sent, id: "202", authorUserId, createdAt: "2026-07-11T03:22:00.000Z" };
  const afterSend = { messages: [...sequence.slice(122, 200), sent, concurrent], hasMore: true };
  for (const kind of ["send", "retry", "poll"] as const) {
    const orders = kind === "send"
      ? ["stale first", "fresh first", "scroll", "missing", "URL", "send failure", "page failure"]
      : ["stale first", "fresh first"];
    for (const order of orders) {
      await t.test(`post-send takeover from 060 / ${kind}, ${order}`, async (sub) => {
        const view = await mount60(sub, "history", true);
        const { page, reply, settle, reads } = view;
        let i = 1;
        if (order === "URL") {
          await page.evaluate(() => window.chat.open(0, true, 0, "channel-1", "030"));
          // Send while the deep link is unresolved. Successful positioning would consume it itself.
          await page.waitForFunction(() => window.chat.feed.messagesLoading && !!window.chat.requests[1]);
          i++;
        }
        if (kind === "retry") {
          await page.evaluate(() => window.chat.send("send"));
          await reply(i++, "/messages", {}, 400);
          await settle();
          assert.equal(await page.evaluate(() => window.chat.feed.messages.at(-1)?.id), "060");
        }
        await page.evaluate(kind => window.chat.send(kind), kind);
        await reply(i++, kind === "poll" ? "/polls" : "/messages", { message: sent, channel: channel() },
          order === "send failure" ? 400 : 200);
        if (order === "send failure" || order === "page failure") {
          if (order === "page failure") await reply(i++, "/messages", {}, 500);
          await settle();
          assert.deepEqual(await page.evaluate(() => [window.chat.requests.length, window.chat.feed.messages.at(-1)?.id,
            window.chat.feed.hasNewerMessages]), [i, "060", true]);
          assert.deepEqual(await reads(), []);
          return;
        }
        await page.waitForFunction(index => !!window.chat.requests[index], i);
        if (order === "missing") {
          await reply(i++, "/messages", { messages: sequence.slice(120, 200), hasMore: true });
          await settle();
          assert.equal(await page.evaluate(() => window.chat.feed.messages.at(-1)?.id), "060");
        }
        await page.evaluate(() => window.chat.invalidate("202"));
        const latest = order === "missing" ? i : i + 1;
        await page.waitForFunction(index => !!window.chat.requests[index], latest);
        const stale = () => reply(i, "/messages", { messages: [...sequence.slice(121, 200), sent], hasMore: true });
        if (order === "stale first" || order === "scroll") await stale();
        if (order === "scroll") await scrollUp(view);
        if (order === "URL") {
          await reply(1, "/messages/030/context", context(first60, "030", true));
          await stale();
          await settle();
          assert.equal(await page.evaluate(() => window.chat.consumed), 0);
        }
        await reply(latest, "/messages", afterSend);
        if (order === "fresh first") await stale();
        await settle();
        if (order === "URL") assert.equal(await page.evaluate(() => window.chat.consumed), 1);
        if (order === "scroll") {
          assert.deepEqual(await page.evaluate(() => [window.chat.feed.messages.at(-1)?.id,
            window.chat.feed.messageScrollRef.current!.scrollTop, window.chat.feed.hasNewerMessages]), ["060", 900, true]);
        } else {
          assert.deepEqual(await page.evaluate(() => {
            const element = window.chat.feed.messageScrollRef.current!;
            return [window.chat.feed.messages.slice(-2).map(m => m.id), window.chat.feed.canLoadLatest,
              window.chat.snapshot()?.windowKind, element.scrollTop + element.clientHeight >= element.scrollHeight - 1];
          }), [["201", "202"], false, "latest", true]);
        }
      });
    }
  }

  const history = context(sequence.slice(0, 41), "021", true);
  const newest = { messages: sequence.slice(-80), hasMore: true };
  for (const action of ["fresh first", "stale first", "scroll", "other channel", "other team", "new link", "unread jump"] as const) {
    await t.test(`back to latest from 041 with concurrent 201 creation / ${action}`, async (sub) => {
      const { page, reply, settle } = await mount(sub);
      await page.evaluate(items => { window.chat.seed(items, "021"); window.chat.open(0); }, history.messages);
      await reply(0, "/messages/021/context", history);
      await page.waitForFunction(() => window.chat.feed.hasNewerMessages && window.chat.feed.messages.at(-1)?.id === "041");
      await settle();
      await page.evaluate(() => window.chat.feed.loadLatestOrScroll());
      await page.waitForFunction(() => !!window.chat.requests[1]);
      await page.evaluate(() => window.chat.invalidate("201"));
      await page.waitForFunction(() => !!window.chat.requests[2]);
      const stale = () => reply(1, "/messages", { messages: sequence.slice(-81, -1), hasMore: true });
      if (action === "scroll") {
        await page.evaluate(() => {
          const element = window.chat.feed.messageScrollRef.current!;
          element.dispatchEvent(new WheelEvent("wheel", { deltaY: -200 }));
          element.scrollTop -= 200;
        });
        await settle();
      } else if (action === "other channel") {
        await page.evaluate(() => window.chat.open(0, true, 0, "channel-B"));
        await reply(3, "/channel-B/messages", { messages: [], hasMore: false });
      } else if (action === "other team") {
        await page.evaluate(() => { window.chat.team("A"); window.chat.team("B"); window.chat.open(0); });
        await page.waitForFunction(() => window.chat.feed.messages.length === 0);
      } else if (action === "new link") {
        await page.evaluate(() => window.chat.open(0, true, 0, "channel-1", "012"));
        await reply(3, "/messages/012/context", context(sequence.slice(0, 20), "012", true));
      } else if (action === "unread jump") {
        await page.evaluate(() => { void window.chat.feed.jumpToUnread({ contextRequired: true, surface: "main" }); });
        await reply(3, "/unread-target", { target: { kind: "main", context: context(sequence.slice(0, 20), "012", true) } });
      }
      if (action === "stale first") await stale();
      await reply(2, "/messages", newest);
      if (action !== "stale first") await stale();
      await settle();
      if (action === "fresh first" || action === "stale first") {
        await page.waitForFunction(() => {
          const element = window.chat.feed.messageScrollRef.current!;
          return !window.chat.feed.canLoadLatest && element.scrollTop + element.clientHeight >= element.scrollHeight - 1;
        });
        assert.deepEqual(await page.evaluate(() => [window.chat.snapshot()?.windowKind, window.chat.feed.messages.at(-1)?.id]), ["latest", "201"]);
      } else {
        const expected = action === "scroll" ? "041" : action === "other channel" || action === "other team" ? undefined : "020";
        assert.equal(await page.evaluate(() => window.chat.feed.messages.at(-1)?.id), expected);
      }
    });
  }

  for (const mode of ["open", "silent preview", "explicit latest", "unread reconciliation"]) {
    await t.test(`new invalidation wins over ${mode} and trailing GET still commits`, async (sub) => {
      const { page, reply } = await mount(sub);
      const fromUnread = mode === "unread reconciliation";
      const initial = rows.slice(0, 6);
      if (mode === "silent preview") await page.evaluate(items => window.chat.seed(items), initial);
      await page.evaluate(count => window.chat.open(count, false), fromUnread ? 6 : 0);
      await page.waitForFunction(() => window.chat.requests.length === 1);
      let index = 0;
      if (fromUnread || mode === "explicit latest") {
        await reply(index++, fromUnread ? "/unread-target" : "/messages", fromUnread ? unread(initial) : { messages: initial });
        await page.waitForFunction(() => !window.chat.feed.messagesLoading && window.chat.feed.messages.length === 6);
        await page.evaluate(fromUnread => {
          if (fromUnread) window.chat.invalidate();
          else void window.chat.feed.loadLatestMessages("auto", { explicitUserLatest: true });
        }, fromUnread);
      }
      await page.evaluate(() => window.chat.invalidate());
      await reply(index++, "/messages", { messages: rows, hasMore: false });
      await page.waitForFunction(i => !!window.chat.requests[i] && !window.chat.feed.messagesLoading, index);
      const stale = await page.evaluate(() => {
        const snapshot = window.chat.snapshot();
        return [!!snapshot?.syncedAt, !!snapshot?.latestWindowSynced, window.chat.feed.messages.some(m => m.id === "007"), window.chat.affected()];
      });
      assert.deepEqual(stale, [false, false, false, ["007"]]);
      if (fromUnread) {
        await page.evaluate(() => window.chat.open(7));
        await page.waitForFunction(() => window.chat.requests.some(request => request.target));
        assert.deepEqual(await page.evaluate(() => window.chat.requests.flatMap(r => r.target || [])), ["006"]);
      }
      await reply(index, "/messages", { messages: [...initial, { ...rows[6], deletedAt: rows[6].createdAt }], hasMore: false });
      await page.waitForFunction(() => !!window.chat.snapshot()?.syncedAt && !window.chat.affected().length);
      assert.equal(await page.evaluate(() => window.chat.requests.filter(r => !r.target).length), index + 1);
    });
  }

  await t.test("a faster trailing page takes over the cold open before the invalidated GET returns", async (sub) => {
    const { page, reply } = await mount(sub);
    await page.evaluate(() => window.chat.open(0));
    await page.waitForFunction(() => !!window.chat.requests[0]);
    await page.evaluate(() => window.chat.invalidate());
    await reply(1, "/messages", { messages: rows.slice(0, 6), hasMore: false });
    await page.waitForFunction(() => !!window.chat.snapshot()?.syncedAt);
    await reply(0, "/messages", { messages: rows, hasMore: false });
    await page.waitForFunction(() => !window.chat.feed.messagesLoading);
    assert.equal(await page.evaluate(() => window.chat.feed.messages.at(-1)?.id), "006");
  });

  await t.test("bootstrap holds back A channels until team B confirms its own list", async (sub) => {
    const { page, reply } = await mount(sub);
    await page.evaluate(() => window.chat.start());
    await reply(0, "/bootstrap", { teamId: "A", users: [], permissions: {}, channels: [channel({ unreadCount: 3 })] });
    await page.waitForFunction(() => !!window.chat.requests[1]);
    await page.evaluate(() => {
      window.chat.team("B");
      void window.chat.bootstrap.refreshBootstrap(true);
    });
    await page.waitForFunction(() => window.chat.bootstrap.loading && !window.chat.bootstrap.channels.length);
    await reply(1, "/unread-target", unread(rows.slice(0, 3)));
    await reply(2, "/bootstrap", { teamId: "B", users: [], permissions: {}, channels: [channel({ id: "channel-B" })] });
    await reply(3, "/channel-B/messages", { messages: [], hasMore: false });
    assert.deepEqual(await page.evaluate(() => window.chat.bootstrap.channels.map(c => c.id)), ["channel-B"]);
  });

  for (const late of [false, true]) {
    await t.test(`old team cannot re-sample or commit an unread window (late=${late})`, async (sub) => {
      const { page, reply } = await mount(sub);
      await page.evaluate(() => window.chat.open(3));
      await page.waitForFunction(() => window.chat.requests.length === 1);
      await page.evaluate(() => window.chat.team("A"));
      if (!late) {
        await reply(0, "/unread-target", unread(rows.slice(0, 3)));
        await page.waitForFunction(() => window.chat.requests[1]?.target === "003");
      }
      await page.evaluate(() => {
        window.chat.team("B");
        window.chat.feed.markChannelReadOnComposerFocus();
        void window.chat.feed.reconcileLatestMessagesPreservingPosition();
        window.chat.open(3);
        window.dispatchEvent(new Event("resize"));
      });
      if (late) await reply(0, "/unread-target", unread(rows.slice(0, 3)));
      else await reply(1, "/read", {}, 404);
      await page.waitForFunction(() => !window.chat.feed.messagesLoading && !window.chat.feed.messages.length);
      assert.equal(await page.evaluate(() => window.chat.requests.length), late ? 1 : 2);
      await page.evaluate(() => window.chat.open(1, true, 1, "channel-B"));
      await reply(late ? 1 : 2, "/channel-B/unread-target", unread([{ ...rows[0], channelId: "channel-B" }]));
      await page.waitForFunction(() => window.chat.requests.at(-1)?.target === "001");
      assert.equal(await page.evaluate(() => window.chat.requests.at(-1)?.path), "/api/chat/channels/channel-B/read");
    });
  }

  await t.test("four visible unread messages cannot cascade while one slow channel probe is outstanding", async (sub) => {
    const { page, reply } = await mount(sub);
    await page.evaluate(() => window.chat.open(4));
    await reply(0, "/unread-target", unread(rows.slice(1, 5)));
    await reply(1, "/read", {}, 404);
    await reply(2, "/messages/005", {}, 404);
    await page.waitForFunction(() => window.chat.requests[3]?.path === "/api/chat/bootstrap");
    await page.waitForFunction(() => window.chat.feed.messages.length === 3);
    await page.evaluate(() => window.dispatchEvent(new Event("resize")));
    await page.waitForTimeout(1100);
    assert.deepEqual(await page.evaluate(() => window.chat.feed.messages.map(m => m.id)), ["002", "003", "004"]);
    assert.equal(await page.evaluate(() => window.chat.requests.length), 4);
    await reply(3, "/bootstrap", { channels: [] });
    await page.evaluate(() => window.chat.feed.markChannelReadOnComposerFocus());
    assert.equal(await page.evaluate(() => window.chat.requests.length), 4);
  });

  for (const proof of ["missing", "forbidden", "readable", "retry exhausted"] as const) {
    await t.test(`404 page probe bypasses the command menu's pre-404 bootstrap / ${proof}`, async (sub) => {
      const { page, reply, reads, settle } = await mount(sub);
      const base = new Date("2026-07-11T12:00:00.000Z");
      await page.clock.install({ time: base });
      const data = { teamId: "A", users: [], permissions: {}, channels: [channel({ unreadCount: 4 })] };
      await page.evaluate(() => window.chat.start(true));
      await reply(0, "/bootstrap", data);
      await reply(1, "/unread-target", unread(rows.slice(1, 5)));
      await page.waitForFunction(() => window.chat.requests[2]?.target === "005");
      await page.clock.pauseAt(new Date(base.getTime() + 60_000));
      await page.clock.runFor(70);
      await page.evaluate(() => window.chat.startOldBootstrap("api"));
      await page.clock.runFor(22);
      await reply(2, "/read", {}, 404);
      await reply(4, "/messages/005", {}, 404);
      await page.clock.runFor(98);
      assert.deepEqual(await page.evaluate(() => window.chat.requests.slice(3).map(r => r.path)), [
        "/api/chat/bootstrap", "/api/chat/channels/channel-1/messages/005", "/api/chat/bootstrap",
      ]);
      await reply(3, "/bootstrap", data);
      await page.clock.runFor(100);
      assert.equal(await page.evaluate(() => window.chat.blocked()), true);
      assert.deepEqual(await reads(), ["005"]);
      if (proof === "retry exhausted") {
        await reply(5, "/bootstrap", {}, 503);
        await page.clock.runFor(chatReadReceiptRetryMs);
        await reply(6, "/bootstrap", {}, 503);
      } else {
        await reply(5, "/bootstrap", proof === "missing" ? { ...data, channels: [] } : data,
          proof === "forbidden" ? 403 : 200);
      }
      await page.clock.runFor(12_000);
      await page.clock.resume();
      await settle();
      assert.deepEqual(await reads(), proof === "readable" ? ["005", "004"] : ["005"]);
      assert.equal(await page.evaluate(() => window.chat.blocked()), proof !== "readable");
      if (proof === "retry exhausted") {
        assert.equal(await page.evaluate(() => window.chat.requests.length), 7);
        await page.evaluate(() => { void window.chat.bootstrap.refreshBootstrap(true); });
        await reply(7, "/bootstrap", data);
        await page.waitForFunction(() => window.chat.requests[8]?.target === "004");
        assert.deepEqual(await reads(), ["005", "004"]);
      }
    });
  }

  for (const layer of ["model", "api"] as const) {
    await t.test(`old page and shared ${layer} bootstrap cannot release a later unverified channel`, async (sub) => {
      const { page, reply, reads, settle } = await mount(sub);
      const base = new Date("2026-07-11T12:00:00.000Z");
      await page.clock.install({ time: base });
      const data = { teamId: "A", users: [], permissions: {}, channels: [channel({ unreadCount: 4 })] };
      const pageData = { messages: rows.slice(1, 4), hasMore: false };
      await page.evaluate(() => window.chat.start());
      await reply(0, "/bootstrap", data);
      await reply(1, "/unread-target", unread(rows.slice(1, 5)));
      await page.waitForFunction(() => window.chat.requests[2]?.target === "005");
      await page.clock.pauseAt(new Date(base.getTime() + 60_000));
      await page.clock.runFor(70);
      await page.evaluate(layer => {
        void window.chat.feed.reconcileLatestMessagesPreservingPosition();
        window.chat.startOldBootstrap(layer);
      }, layer);
      await page.clock.runFor(22);
      await reply(2, "/read", {}, 404);
      await reply(5, "/messages/005", {}, 404);
      await reply(6, "/bootstrap", {}, 503);
      await page.evaluate(() => { void window.chat.feed.reconcileLatestMessagesPreservingPosition(); });
      await page.clock.runFor(chatReadReceiptRetryMs);
      await reply(8, "/bootstrap", {}, 503);
      await page.clock.runFor(4000 - 92 - chatReadReceiptRetryMs);
      await page.evaluate(() => { void window.chat.bootstrap.refreshBootstrap(false); });
      assert.equal(await page.evaluate(() => window.chat.requests.length), 9);
      // The subscriber joined after the freeze. Both old responses and the one started
      // during the probe still precede the final access failure.
      await reply(3, "/messages", pageData);
      await reply(4, "/bootstrap", data);
      await reply(7, "/messages", pageData);
      await page.clock.runFor(1000);
      await page.clock.resume();
      await settle();
      assert.equal(await page.evaluate(() => window.chat.blocked()), true);
      assert.deepEqual(await reads(), ["005"]);
      assert.equal(await page.evaluate(() => window.chat.requests.length), 9);
      if (layer === "model") {
        await page.evaluate(() => { void window.chat.bootstrap.refreshBootstrap(true); });
        await reply(9, "/bootstrap", data);
      } else {
        await page.evaluate(() => { void window.chat.feed.reconcileLatestMessagesPreservingPosition(); });
        await reply(9, "/messages", pageData);
      }
      await page.waitForFunction(() => !window.chat.blocked() && window.chat.requests[10]?.target === "004");
      assert.deepEqual(await reads(), ["005", "004"]);
    });
  }

  for (const proof of ["bootstrap", "latest", "reopen"] as const) {
    await t.test(`two 503 probes keep cached channels blocked until a fresh ${proof} confirms access`, async (sub) => {
      const { page, reply, reads, settle } = await mount(sub);
      await page.clock.install();
      const data = { teamId: "A", users: [], permissions: {}, channels: [channel({ unreadCount: 4 })] };
      await page.evaluate(() => window.chat.start());
      await reply(0, "/bootstrap", data);
      await reply(1, "/unread-target", unread(rows.slice(1, 5)));
      await reply(2, "/read", {}, 404);
      await reply(3, "/messages/005", {}, 404);
      await reply(4, "/bootstrap", {}, 503);
      await settle();
      await page.clock.fastForward(chatReadReceiptRetryMs + 1);
      await reply(5, "/bootstrap", {}, 503);
      await settle();
      await page.clock.fastForward(12_000);
      await page.evaluate(async () => {
        await window.chat.bootstrap.refreshBootstrap(false);
        window.chat.feed.markChannelReadOnComposerFocus();
      });
      await settle();
      assert.equal(await page.evaluate(() => window.chat.blocked()), true);
      assert.deepEqual(await reads(), ["005"]);
      assert.equal(await page.evaluate(() => window.chat.requests.length), 6);

      if (proof === "bootstrap") {
        await page.evaluate(() => { void window.chat.bootstrap.refreshBootstrap(true); });
        await reply(6, "/bootstrap", data);
      } else if (proof === "latest") {
        await page.evaluate(() => { void window.chat.feed.reconcileLatestMessagesPreservingPosition(); });
        await reply(6, "/messages", { messages: rows.slice(1, 4), hasMore: false });
      } else {
        await page.evaluate(() => window.chat.leave());
        await page.waitForFunction(() => !document.querySelector(".orf-chat-message-list"));
        await page.evaluate(() => window.chat.start());
        await page.waitForFunction(() => !!window.chat.requests[6]);
        assert.equal(await page.evaluate(() => window.chat.blocked()), true);
        assert.deepEqual(await reads(), ["005"]);
        await reply(6, "/unread-target", unread(rows.slice(1, 4)));
      }
      await page.waitForFunction(() => !window.chat.blocked() && window.chat.requests.some(r => r.target === "004"));
      assert.deepEqual(await reads(), ["005", "004"]);
    });
  }

  for (const state of ["visible", "same message", "unmounted", "other channel", "other team", "inactive"] as const) {
    await t.test(`exhausted single-message lookup resamples only the active view / ${state}`, async (sub) => {
      const { page, reply, reads, settle } = await mount(sub);
      await page.clock.install();
      await page.evaluate(() => { window.chat.team("A"); window.chat.open(3); });
      await reply(0, "/unread-target", unread(rows.slice(0, 3)));
      await reply(1, "/read", {}, 404);
      await reply(2, "/messages/003", {}, 500);
      await settle();
      if (state !== "same message") {
        await page.evaluate(() => window.chat.invalidate("004"));
        const updated = [...rows.slice(0, 2), { ...rows[2], deletedAt: rows[2].createdAt }, rows[3]];
        await reply(3, "/messages", { messages: updated, hasMore: false });
        await page.waitForFunction(() => !!document.querySelector('[data-chat-message-id="004"]'));
      }
      await settle();
      assert.equal(await page.evaluate(() => window.chat.blocked()), true);
      assert.deepEqual(await reads(), ["003"]);
      if (state === "unmounted") await page.evaluate(() => window.chat.leave());
      if (state === "other channel") {
        await page.evaluate(() => window.chat.open(0, true, 0, "channel-B"));
        await reply(4, "/channel-B/messages", { messages: [], hasMore: false });
        await page.waitForFunction(() => !window.chat.feed.messagesLoading);
        // B's normal opening scroll reads its own anchor on three consecutive frames.
        await page.clock.runFor(100);
      }
      if (state === "other team") await page.evaluate(() => window.chat.team("B"));
      if (state === "inactive") await page.evaluate(() => window.chat.open(3, false));
      await settle();
      // Count actual visibility scans, including any access to the old detached DOM.
      await page.evaluate(() => {
        const query = Element.prototype.querySelectorAll;
        Element.prototype.querySelectorAll = function(this: Element, selector: string) {
          if (selector === "[data-chat-message-id]") window.chat.notices.push("sample");
          return query.call(this, selector);
        } as typeof query;
      });
      const retry = await page.evaluate(() => window.chat.requests.length);
      await page.clock.fastForward(chatReadReceiptRetryMs + 1);
      if (state !== "other team") {
        await reply(retry, "/messages/003", {}, 500);
        await page.waitForFunction(() => !window.chat.blocked());
      }
      await settle();
      if (state === "visible") {
        await page.waitForFunction(() => window.chat.requests.some(r => r.target === "004"));
      }
      await page.clock.fastForward(20_000);
      await settle();
      assert.deepEqual(await reads(), state === "visible" ? ["003", "004"] : ["003"]);
      assert.equal(await page.evaluate(() => window.chat.requests.filter(r => r.path.endsWith("/messages/003")).length),
        state === "other team" ? 1 : 2);
      if (state !== "visible" && state !== "same message") {
        assert.equal(await page.evaluate(() => window.chat.notices.includes("sample")), false);
      }
    });
  }

  for (const width of [1280, 390]) {
    await t.test(`late drive unlink and upload cannot affect the next channel at ${width}px`, async (sub) => {
      const { page, reply } = await mount(sub, width);
      const folder = (id: string) => ({ id, name: id, type: "folder" });
      const drive = (id: string) => ({ drive: { root: folder("root") }, links: [{ id, node: folder(id), isDefaultUploadTarget: true }] });
      const uploads: string[] = [];
      const pendingUpload = createDeferred<void>();
      await page.route("**/drive/upload", async route => {
        const request = route.request();
        const parent = request.postDataBuffer()?.toString().match(/name="parentNodeId"\r\n\r\n([^\r]+)/)?.[1];
        uploads.push(request.url().split("/").at(-3) + "/" + parent);
        if (uploads.length === 1) await pendingUpload.promise;
        await route.fulfill({ json: { node: folder("new"), announcementMessage: { channelId: "A" } } });
      });
      await page.evaluate(() => window.chat.drive("A"));
      await reply(0, "/A/drive", drive("folder-A"));
      await reply(1, "/folder-A/children", { children: [] });
      const file = { name: "doc.txt", mimeType: "text/plain", buffer: Buffer.from("ok") };
      const input = page.locator('input[type="file"]');
      const uploadStarted = page.waitForRequest("**/A/drive/upload");
      await input.setInputFiles([file, { ...file, name: "second.txt" }]);
      await uploadStarted;
      await page.getByRole("button", { name: "更多资源操作" }).click();
      await page.getByRole("menuitem", { name: "移出频道" }).click();
      await page.waitForFunction(() => !!window.chat.requests[2]);
      await page.evaluate(() => window.chat.drive("B"));
      await page.waitForFunction(() => !!window.chat.requests[3]);
      assert.doesNotMatch(await page.locator(".orf-chat-resource-panel").innerText(), /folder-A/);
      await reply(3, "/B/drive", drive("folder-B"));
      await reply(4, "/folder-B/children", { children: [] });
      await reply(2, "/A/drive/links/folder-A", drive("folder-A2"));
      const completed = page.waitForResponse("**/A/drive/upload");
      pendingUpload.resolve();
      await completed;
      await input.setInputFiles(file);
      await page.waitForFunction(() => document.querySelector(".orf-chat-resource-panel")?.textContent.includes("new"));
      assert.match(await page.locator(".orf-chat-resource-topline").innerText(), /folder-B/);
      assert.deepEqual(uploads, ["A/folder-A", "B/folder-B"]);
      assert.deepEqual(await page.evaluate(() => window.chat.notices), []);
      await page.evaluate(() => window.chat.drive("A"));
      await page.waitForFunction(() => document.querySelector(".orf-chat-resource-topline strong")?.getAttribute("title") === "A");
      assert.doesNotMatch(await page.locator(".orf-chat-resource-panel").innerText(), /new|folder-B/);
    });
  }
});
