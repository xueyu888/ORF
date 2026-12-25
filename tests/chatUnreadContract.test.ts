import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  chatThreadReadThroughAt,
  resolveThreadMentionRecipientIds,
} from "../server/repositories/chatRepositoryModel";
import {
  buildUnreadAnchor,
  chatUnreadControlKind,
  hasMainFeedUnread,
  resolveUnreadJumpTarget,
  selectChatFeedPrefetchChannelIds,
  upsertChannel,
} from "../src/features/chat/chatModels";
import { buildChatSidebarNavigation } from "../src/features/chat/chatSidebarModel";
import { resolveChatFeedOpenIntent } from "../src/features/chat/chatFeedOpenIntent";
import {
  chatReadReceiptCoalesceMs,
  chatReadReceiptRetryMs,
  chatReadReceiptVisibleRatio,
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
import { getChatUnreadTarget } from "../src/state/apiClient";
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
  assert.match(threadStateSource, /!options\.revalidate &&\s+currentThread\?\.rootMessage\.id === rootMessageId/);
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
    readFileSync(new URL("../server/repositories/orfRepository.ts", import.meta.url), "utf8"),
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

test("selectChatReadThroughCandidate distinguishes single-screen clear from multi-screen progress", () => {
  const anchor = buildUnreadAnchor(channel({ mainMentionCount: 1, mentionCount: 1, unreadCount: 3 }), currentUserId);
  const messages = [
    message({ createdAt: "2026-07-11T00:01:00.000Z", id: "m-1" }),
    message({ createdAt: "2026-07-11T00:02:00.000Z", id: "m-2" }),
    message({ createdAt: "2026-07-11T00:03:00.000Z", id: "m-3" }),
  ];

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
  assert.equal(partial?.remainingMainMentionCount, 1);

  const withUnloadedNewer = selectChatReadThroughCandidate({
    container: allVisibleContainer,
    currentUserId,
    hasNewerMessages: true,
    messages,
    unreadAnchor: buildUnreadAnchor(channel({ unreadCount: 10 }), currentUserId),
  });
  assert.equal(withUnloadedNewer?.coversAllMainUnread, false);
  assert.equal(withUnloadedNewer?.remainingMainUnreadCount, 7);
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

test("composer interaction read plan respects unloaded newer pages on focus and clears on main send", () => {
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
    { kind: "mark-channel-main-read", targetCreatedAt: "2026-07-11T00:02:00.000Z", targetMessageId: "m-2" },
  );
  assert.deepEqual(
    resolveComposerInteractionReadPlan({ hasNewerMessages: true, interaction: "message-send", messages }),
    { kind: "mark-channel-main-read", targetCreatedAt: null, targetMessageId: null },
  );
  assert.deepEqual(
    resolveComposerInteractionReadPlan({ hasNewerMessages: false, interaction: "message-send", messages: [] }),
    { kind: "mark-channel-main-read", targetCreatedAt: null, targetMessageId: null },
  );
});

test("unread anchor controller settles on positioned message fallback and feed flushes observed progress on leave", () => {
  const anchorControllerSource = readFileSync(new URL("../src/features/chat/feed/useChatFeedAnchorController.ts", import.meta.url), "utf8");
  const feedStateSource = readFileSync(new URL("../src/features/chat/feed/useChatFeedState.ts", import.meta.url), "utf8");
  const readObserverSource = readFileSync(new URL("../src/features/chat/feed/useChatFeedReadObserver.ts", import.meta.url), "utf8");
  const chatPageSource = readFileSync(new URL("../src/pages/ChatPage.tsx", import.meta.url), "utf8");

  assert.match(anchorControllerSource, /isChatFeedMessagePositioned\(messageScrollRef\.current, pendingUnreadScroll\.messageId/);
  assert.match(anchorControllerSource, /pendingUnreadScroll\.positioned = true/);
  assert.match(feedStateSource, /flushPendingReadReceipt\(channelId\)/);
  assert.doesNotMatch(readObserverSource, /chatReadReceiptStableMs/);
  assert.match(readObserverSource, /getActiveAuthSessionSnapshot/);
  assert.match(readObserverSource, /enqueueChannelMutation/);
  assert.match(chatPageSource, /projectChannelsWithOptimisticRead/);
  assert.match(chatPageSource, /markChannelReadOnInteraction\("composer-focus"\)/);
  assert.match(chatPageSource, /markChannelReadOnInteraction\("message-send", channelId\)/);
});
