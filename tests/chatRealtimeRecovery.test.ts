import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setImmediate as waitForImmediate } from "node:timers/promises";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { feedbackIssueIdsFromText } from "@orf/feedback-module/contracts";
import { feedbackChatReferenceCardRegistration } from "../src/feedback/feedbackChatReferenceCardProvider";
import { ChatMarkdown } from "../src/features/chat/chatMarkdown";
import {
  createChatReferenceCache,
  defineChatReferenceCardRegistration,
  resolveChatReferenceCard,
} from "../src/features/chat/chatReferenceCardProvider";
import {
  applyFeedMessage,
  createFeedSnapshot,
  evictUnavailableMessagesFromThread,
  feedPreviewMessages,
  mergeBootstrapChannels,
  mergePositionedFeedTail,
  promoteReconciledLatestWindow,
  reconcileFeedLatestWindow,
  replaceFeedMessages,
} from "../src/features/chat/chatModels";
import {
  captureChatFeedAffectedMessages,
  chatFeedInvalidationGeneration,
  chatFeedSessionPrefetchRequests,
  chatFeedSessionSnapshots,
  clearChatFeedAffectedMessages,
  clearChatFeedSessionCache,
  evictChatFeedChannelSnapshot,
  evictUnavailableChatFeedMessages,
  invalidateChatFeedPreviews,
  peekChatFeedAffectedMessages,
  recordChatFeedAffectedMessages,
  subscribeChatFeedSnapshotChanges,
} from "../src/features/chat/chatFeedSessionCache";
import {
  clearTabChatSyncCursors,
  getActiveChatSyncTeamId,
  getActiveChatSyncTeamSwitchEpoch,
  readChatSyncCursor,
  setActiveChatSyncTeamId,
  shouldCommitChatSyncResult,
  subscribeActiveChatSyncTeam,
  writeChatSyncCursor,
} from "../src/features/chat/chatSyncCursor";
import {
  applyChatSyncRecoveryInvalidations,
  resolveChatSyncRecovery,
} from "../src/features/chat/chatSyncRecovery";
import { CHAT_SYNC_PROTOCOL_VERSION } from "../src/domain/chatSync";
import { apiJson, ApiError, isAbortLikeError } from "../src/state/api/httpClient";
import { refreshChatAttachmentMessage, refreshChatMessage } from "../src/features/chat/feed/chatMessageRefresh";
import {
  beginChatMessageSyncRequest,
  filterChatMessagesUnavailableForSyncRequest,
  finishChatMessageSyncRequest,
  isChatMessageUnavailableForSyncRequest,
  publishChatMessageRefresh,
  publishChatUnavailableMessages,
  subscribeChatAuthoritativeMessages,
  subscribeChatUnavailableMessages,
} from "../src/features/chat/feed/chatMessageSyncTracker";
import { setActiveAuthSessionUser } from "../src/state/authSessionGuard";
import { connectRealtimeStream } from "../src/features/realtime/useRealtimeEvents";
import { REALTIME_HEARTBEAT_EVENT } from "../src/types/realtime";
import { attachmentNativeVideoContentType, attachmentPreviewKind } from "../src/domain/attachmentPreviewKind";
import { fetchChatAttachmentTextPreview } from "../src/features/chat/preview/chatAttachmentTextPreview";
import { chatRealtimeReconciliationScope } from "../src/features/chat/chatRealtimeReconciliation";
import {
  chatFeedViewportModeAfterScroll,
  isChatFeedScrollAnchorRestored,
  isChatFeedAtLatest,
  isChatFeedNearLatest,
  restoreChatFeedPrependedWindowPosition,
  restoreChatFeedScrollAnchor,
} from "../src/features/chat/chatFeedScroll";
import {
  buildChatRealtimeRecoveryState,
  createReconciliationCoordinator,
  initialRealtimeConnectionState,
  initialReconciliationState,
  mergePendingRequest,
  reduceRealtimeConnectionState,
  type ReconciliationState,
} from "../src/features/realtime/realtimeRecoveryModel";
import type { ChatChannel, ChatMessage } from "../src/types/orf";
import {
  closeRealtimeConnections,
  realtimeConnectionCount,
  registerRealtimeConnectionCloser,
} from "../server/realtime/realtimeConnectionRegistry";

function message(id: string, createdAt: string): ChatMessage {
  return {
    attachments: [],
    authorName: "发送人",
    authorUserId: "user-1",
    body: id,
    channelId: "channel-1",
    createdAt,
    deletedAt: null,
    deletedBy: null,
    editedAt: null,
    id,
    lastReplyAt: null,
    parentMessageId: null,
    pinnedAt: null,
    pinnedBy: null,
    reactions: [],
    replyCount: 0,
    rootMessageId: null,
    savedByCurrentUser: false,
    source: "user",
    updatedAt: createdAt,
  };
}

test("聊天识别中文正文中的团队短编号，保留外部 #123、链接、代码及旧主键引用", () => {
  const body = "请处理ORF-123，回复 orf-123。#123 #456 /feedback/fb-2 /issues/ORF-4";
  assert.deepEqual(feedbackIssueIdsFromText(body), ["ORF-123", "fb-2", "ORF-4"]);
  assert.deepEqual(feedbackIssueIdsFromText("ORF-0 ORF-01 xORF-1 ORF-2a ORF-3.2.1 ORF-2147483648 https://example.com/ORF-3"), []);
  const html = renderToStaticMarkup(createElement(MemoryRouter, {}, createElement(ChatMarkdown, {
    body: "进展ORF-9详情 #123 [ORF-4](https://example.com) `ORF-8`",
    feedbackItems: [{ id: "ORF-9", title: "问题标题", statusLabel: "处理中" }],
    usersById: new Map(),
  })));
  assert.match(html, /href="\/issues\/ORF-9"/);
  assert.match(html, /title="问题标题"/);
  assert.match(html, /ORF-9<span>处理中<\/span>/);
  assert.match(html, /#123/);
  assert.doesNotMatch(html, /href="\/issues\/(ORF-4|ORF-8|ORF-123)"/);
});

test("仅单独发送的短编号展示问题卡片，通知和重新登录不复用旧内容", () => {
  const issue = message("ORF-42", "2026-12-26T01:00:00Z");
  const registrations = [defineChatReferenceCardRegistration(feedbackChatReferenceCardRegistration)];
  const resolved = resolveChatReferenceCard(issue, registrations);
  assert.deepEqual(resolved?.reference, { kind: "issue", feedbackId: "ORF-42" });
  assert.equal(resolved?.registration.placeholder(resolved.reference).action?.href, "/issues/ORF-42");
  assert.equal(resolveChatReferenceCard({ ...issue, body: "#42" }, registrations), null);
  assert.equal(resolveChatReferenceCard({ ...issue, body: "处理 ORF-42" }, registrations), null);
  assert.equal(resolveChatReferenceCard({ ...issue, source: "system" }, registrations), null);
  assert.equal(resolveChatReferenceCard({ ...issue, deletedAt: issue.createdAt }, registrations), null);
  const previous = createChatReferenceCache("team:user:1");
  previous.cards.set("feedback:ORF-42", { cachedAt: Date.now(), status: "ready", model: { title: "旧账号标题" } });
  assert.equal(createChatReferenceCache("team:other:1").cards.size, 0);
  assert.equal(createChatReferenceCache("other:user:1").cards.size, 0);
  assert.equal(createChatReferenceCache("team:user:2").cards.size, 0);
});

function withRequestAnimationFrame(run: () => void) {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      requestAnimationFrame: (callback: FrameRequestCallback) => {
        callback(0);
        return 1;
      },
    },
  });
  try {
    run();
  } finally {
    if (previousWindow) {
      Object.defineProperty(globalThis, "window", previousWindow);
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
  }
}

test("first realtime open creates an epoch and every reconnect creates a newer epoch", () => {
  const connecting = reduceRealtimeConnectionState(initialRealtimeConnectionState, { type: "connecting" });
  const firstOpen = reduceRealtimeConnectionState(connecting, { at: "2026-07-11T01:00:00.000Z", type: "connected" });
  const disconnected = reduceRealtimeConnectionState(firstOpen, { at: "2026-07-11T01:01:00.000Z", type: "disconnected" });
  const secondOpen = reduceRealtimeConnectionState(disconnected, { at: "2026-07-11T01:02:00.000Z", type: "connected" });

  assert.equal(firstOpen.connectionEpoch, 1);
  assert.equal(firstOpen.status, "connected");
  assert.equal(secondOpen.connectionEpoch, 2);
  assert.equal(secondOpen.status, "connected");
});

test("attachment preview kind keeps markdown renderable and unsafe text downloadable", () => {
  assert.equal(attachmentPreviewKind({ fileName: "report.md", mimeType: "text/plain" }), "markdown");
  assert.equal(attachmentPreviewKind({ fileName: "notes.markdown", mimeType: "application/octet-stream" }), "markdown");
  assert.equal(attachmentPreviewKind({ fileName: "raw.svg", mimeType: "text/plain" }), "download");
  assert.equal(attachmentPreviewKind({ fileName: "data.json", mimeType: "application/json; charset=utf-8" }), "text");
  assert.equal(attachmentPreviewKind({ fileName: "scan.pdf", mimeType: "application/pdf" }), "pdf");
  assert.equal(attachmentPreviewKind({ fileName: "demo.mp4", mimeType: "video/mp4" }), "video");
  assert.equal(attachmentPreviewKind({ fileName: "recording.mp4", mimeType: "application/octet-stream" }), "video");
  assert.equal(attachmentNativeVideoContentType({ fileName: "recording.mp4", mimeType: "application/octet-stream" }), "video/mp4");
  assert.equal(attachmentPreviewKind({ fileName: "spoof.mp4", mimeType: "text/html" }), "download");
});

test("chat text previews request the first 512 KiB and drop only an incomplete trailing UTF-8 character", async (t) => {
  const contentUrl = "/api/chat/attachments/example/content";
  const signal = new AbortController().signal;
  const prefix = "a".repeat(524283);
  const bytes = new TextEncoder().encode(prefix + "中文");
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, contentUrl);
    assert.equal(init.signal, signal);
    assert.equal(init.credentials, "include");
    assert.equal(init.cache, "no-store");
    assert.equal(new Headers(init.headers).get("Range"), "bytes=0-524287");
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 524284));
        controller.enqueue(bytes.subarray(524284, 524288));
        controller.close();
      },
    }), { status: 206, headers: { "Content-Range": "bytes 0-524287/524289" } });
  });
  const preview = await fetchChatAttachmentTextPreview({ contentUrl, fileSize: bytes.length }, signal);
  assert.equal(preview.truncated, true);
  assert.equal(preview.text, prefix + "中");
});

test("chat text previews cancel an oversized full response even when Range is ignored", async (t) => {
  let cancelled = false;
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(524290).fill(97));
    },
    cancel() { cancelled = true; },
  })));
  const preview = await fetchChatAttachmentTextPreview({ contentUrl: "/large", fileSize: 524290 }, new AbortController().signal);
  assert.equal(cancelled, true);
  assert.equal(preview.truncated, true);
  assert.equal(preview.text.length, 524288);
});

test("chat text previews detect another chunk after exactly 512 KiB without length headers", async (t) => {
  const prefix = "a".repeat(524287);
  const bytes = new TextEncoder().encode(prefix + "文");
  let cancelled = false;
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.subarray(0, 524288));
      controller.enqueue(bytes.subarray(524288));
    },
    cancel() { cancelled = true; },
  })));
  const preview = await fetchChatAttachmentTextPreview({ contentUrl: "/chunked", fileSize: 524288 }, new AbortController().signal);
  assert.equal(cancelled, true);
  assert.equal(preview.truncated, true);
  assert.equal(preview.text, prefix);
});

test("chat text previews retain a complete 512 KiB file and reject failed downloads", async (t) => {
  const text = "a".repeat(524285) + "文";
  const signal = new AbortController().signal;
  t.mock.method(globalThis, "fetch", async (url: string) => url === "/full"
    ? new Response(text, { status: 206, headers: { "Content-Range": "bytes 0-524287/524288" } })
    : new Response("Forbidden", { status: 403 }));
  const preview = await fetchChatAttachmentTextPreview({ contentUrl: "/full", fileSize: 524288 }, signal);
  assert.deepEqual(preview, { text, truncated: false });
  await assert.rejects(fetchChatAttachmentTextPreview({ contentUrl: "/failed", fileSize: 1 }, signal), /403/);
});

test("chat recovery exposes connected, reconciling and ready as one explicit state chain", () => {
  const connected = reduceRealtimeConnectionState(initialRealtimeConnectionState, { type: "connected" });
  assert.deepEqual(buildChatRealtimeRecoveryState(connected, initialReconciliationState), {
    connected: true,
    connectionEpoch: 1,
    error: null,
    reconciledEpoch: 0,
    status: "connected",
  });
  assert.equal(buildChatRealtimeRecoveryState(connected, {
    ...initialReconciliationState,
    reconcilingEpoch: 1,
    status: "reconciling",
  }).status, "reconciling");
  assert.equal(buildChatRealtimeRecoveryState(connected, {
    ...initialReconciliationState,
    reconciledEpoch: 1,
    reconcilingEpoch: 1,
    status: "ready",
  }).status, "ready");
});

test("reconciliation is single-flight and runs one trailing request instead of dropping it", async () => {
  const requests: string[] = [];
  const releases: Array<() => void> = [];
  const coordinator = createReconciliationCoordinator({
    onStateChange: () => undefined,
    reconcile: async (request) => {
      requests.push(`${request.epoch}:${request.reason}`);
      await new Promise<void>((resolve) => releases.push(resolve));
    },
  });

  coordinator.request({ epoch: 1, reason: "connection" });
  await waitForImmediate();
  coordinator.request({ epoch: 1, reason: "focus" });
  coordinator.request({ epoch: 1, reason: "realtime-event" });
  assert.deepEqual(requests, ["1:connection"]);
  releases.shift()?.();
  await waitForImmediate();
  // Foreground recovery ("focus") takes priority over incremental "realtime-event" at the same epoch.
  assert.deepEqual(requests, ["1:connection", "1:focus"]);
  releases.shift()?.();
  await waitForImmediate();
  assert.equal(coordinator.snapshot().status, "ready");

  // Conversely, a foreground recovery reason upgrades a pending "realtime-event" request.
  coordinator.request({ epoch: 1, reason: "realtime-event" });
  await waitForImmediate();
  coordinator.request({ epoch: 1, reason: "realtime-event" });
  coordinator.request({ epoch: 1, reason: "online" });
  releases.shift()?.();
  await waitForImmediate();
  assert.deepEqual(requests, ["1:connection", "1:focus", "1:realtime-event", "1:online"]);
  releases.shift()?.();
  await waitForImmediate();
  coordinator.dispose();
});

test("reconciliation allows epoch 0 HTTP recovery and aborts in-flight requests on dispose", async () => {
  const seen: string[] = [];
  let abortedOnDispose = false;
  const coordinator = createReconciliationCoordinator({
    onStateChange: () => undefined,
    reconcile: async (request, signal) => {
      seen.push(`${request.epoch}:${request.reason}`);
      await new Promise<void>((_, reject) => {
        signal.addEventListener("abort", () => {
          abortedOnDispose = true;
          reject(new Error("aborted"));
        }, { once: true });
      });
    },
  });

  coordinator.request({ epoch: -1, reason: "focus" });
  assert.deepEqual(seen, []);
  coordinator.request({ epoch: 0, reason: "online" });
  await waitForImmediate();
  assert.deepEqual(seen, ["0:online"]);
  coordinator.dispose();
  assert.equal(abortedOnDispose, true);
});

test("failed reconciliation remains retryable and advances to ready after retry", async () => {
  const scheduled: Array<() => void> = [];
  const states: ReconciliationState[] = [];
  let attempts = 0;
  const coordinator = createReconciliationCoordinator({
    cancelSchedule: () => undefined,
    onStateChange: (state) => states.push(state),
    reconcile: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("temporary failure");
    },
    retryDelaysMs: [10],
    schedule: (run) => {
      scheduled.push(run);
      return 1 as unknown as ReturnType<typeof setTimeout>;
    },
  });

  coordinator.request({ epoch: 3, reason: "page-mounted" });
  await waitForImmediate();
  assert.equal(coordinator.snapshot().status, "retrying");
  assert.equal(coordinator.snapshot().error, "temporary failure");
  assert.equal(scheduled.length, 1);
  scheduled.shift()?.();
  await waitForImmediate();
  assert.equal(coordinator.snapshot().status, "ready");
  assert.equal(coordinator.snapshot().reconciledEpoch, 3);
  assert.ok(states.some((state) => state.status === "retrying"));
  coordinator.dispose();
});

test("chat realtime events reconcile only the projections they own without feeding read receipts back into thread reads", () => {
  assert.deepEqual(chatRealtimeReconciliationScope("read.changed"), {
    bootstrap: true,
    feed: false,
    thread: false,
  });
  assert.deepEqual(chatRealtimeReconciliationScope("channel.read.changed"), {
    bootstrap: true,
    feed: false,
    thread: false,
  });
  assert.deepEqual(chatRealtimeReconciliationScope("thread.read.changed"), {
    bootstrap: true,
    feed: false,
    thread: false,
  });
  assert.deepEqual(chatRealtimeReconciliationScope("message.created"), {
    bootstrap: true,
    feed: true,
    thread: true,
  });
  assert.deepEqual(chatRealtimeReconciliationScope("message.deleted"), {
    bootstrap: true,
    feed: true,
    thread: true,
  });
  assert.deepEqual(chatRealtimeReconciliationScope("thread.follow.changed"), {
    bootstrap: true,
    feed: false,
    thread: true,
  });
  assert.deepEqual(chatRealtimeReconciliationScope("reaction.changed"), {
    bootstrap: false,
    feed: true,
    thread: true,
  });
  assert.deepEqual(chatRealtimeReconciliationScope("channel.updated"), {
    bootstrap: true,
    feed: false,
    thread: false,
  });
  for (const type of ["member.changed", "channel.member.changed"] as const) {
    assert.deepEqual(chatRealtimeReconciliationScope(type), { bootstrap: true, feed: true, thread: false });
  }
  assert.deepEqual(chatRealtimeReconciliationScope("typing"), {
    bootstrap: false,
    feed: false,
    thread: false,
  });
});

test("user scrolling upward leaves latest-following mode even inside the near-latest range", () => {
  assert.equal(chatFeedViewportModeAfterScroll({
    atLatest: true,
    currentMode: "followingLatest",
    previousScrollTop: 1_000,
    programmatic: false,
    scrollTop: 990,
  }), "browsingHistory");
});

test("latest-following uses a strict boundary independent from the near-latest UI range", () => {
  const element = {
    clientHeight: 500,
    scrollHeight: 1_000,
    scrollTop: 450,
  } as HTMLElement;
  assert.equal(isChatFeedNearLatest(element), true);
  assert.equal(isChatFeedAtLatest(element), false);
});

test("programmatic scrolling does not redefine user viewport intent", () => {
  assert.equal(chatFeedViewportModeAfterScroll({
    atLatest: true,
    currentMode: "browsingHistory",
    previousScrollTop: 500,
    programmatic: true,
    scrollTop: 900,
  }), "browsingHistory");
  assert.equal(chatFeedViewportModeAfterScroll({
    atLatest: true,
    currentMode: "browsingHistory",
    previousScrollTop: 900,
    programmatic: false,
    scrollTop: 1_000,
  }), "followingLatest");
});

test("chat feed anchor restore bypasses smooth scrolling", () => {
  withRequestAnimationFrame(() => {
    const scrollCalls: ScrollToOptions[] = [];
    const messageElement = {
      dataset: { chatMessageId: "message-2" },
      getBoundingClientRect: () => ({ bottom: 320, top: 260 }),
    };
    const container = {
      scrollHeight: 2_000,
      scrollTop: 100,
      style: { scrollBehavior: "smooth" },
      getBoundingClientRect: () => ({ bottom: 510, top: 10 }),
      querySelectorAll: () => [messageElement],
      scrollTo: (options: ScrollToOptions) => {
        scrollCalls.push(options);
        container.scrollTop = Number(options.top ?? 0);
      },
    };

    assert.equal(
      restoreChatFeedScrollAnchor(container as unknown as HTMLElement, { messageId: "message-2", offsetTop: 30 }),
      true,
    );
    assert.deepEqual(scrollCalls, [{ behavior: "auto", top: 320 }]);
    assert.equal(container.scrollTop, 320);
    assert.equal(container.style.scrollBehavior, "smooth");
  });
});

test("prepended history restore keeps the reading anchor through chat layout changes", () => {
  const scrollCalls: ScrollToOptions[] = [];
  let messageTop = 420;
  const messageElement = {
    dataset: { chatMessageId: "message-2" },
    getBoundingClientRect: () => ({ bottom: messageTop + 60, top: messageTop }),
  };
  const container = {
    clientHeight: 500,
    scrollHeight: 2_400,
    scrollTop: 100,
    style: { scrollBehavior: "smooth" },
    getBoundingClientRect: () => ({ bottom: 510, top: 20 }),
    querySelectorAll: () => [messageElement],
    scrollTo: (options: ScrollToOptions) => {
      scrollCalls.push(options);
      container.scrollTop = Number(options.top ?? 0);
    },
  };

  assert.equal(
    restoreChatFeedPrependedWindowPosition(
      container as unknown as HTMLElement,
      { messageId: "message-2", offsetTop: 80 },
      { scrollHeight: 1_600, scrollTop: 100 },
    ),
    true,
  );
  assert.equal(container.scrollTop, 420);
  messageTop = 100;
  assert.equal(
    isChatFeedScrollAnchorRestored(
      container as unknown as HTMLElement,
      { messageId: "message-2", offsetTop: 80 },
    ),
    true,
  );
  assert.deepEqual(scrollCalls, [{ behavior: "auto", top: 420 }]);
});

test("prepended history restore falls back to scroll-height delta when the reading anchor is missing", () => {
  const scrollCalls: ScrollToOptions[] = [];
  const container = {
    clientHeight: 500,
    scrollHeight: 2_400,
    scrollTop: 100,
    style: { scrollBehavior: "smooth" },
    getBoundingClientRect: () => ({ bottom: 510, top: 20 }),
    querySelectorAll: () => [],
    scrollTo: (options: ScrollToOptions) => {
      scrollCalls.push(options);
      container.scrollTop = Number(options.top ?? 0);
    },
  };

  assert.equal(
    restoreChatFeedPrependedWindowPosition(
      container as unknown as HTMLElement,
      { messageId: "message-2", offsetTop: 80 },
      { scrollHeight: 1_600, scrollTop: 100 },
    ),
    true,
  );
  assert.equal(container.scrollTop, 900);
  assert.deepEqual(scrollCalls, [{ behavior: "auto", top: 900 }]);
});

test("history feed reconciles latest data without replacing the visible reading window", () => {
  const historical = createFeedSnapshot({
    hasNewerMessages: true,
    messages: [message("old-1", "2026-07-11T01:00:00.000Z")],
    windowKind: "context",
  });
  const latest = [
    message("new-1", "2026-07-11T02:00:00.000Z"),
    message("new-2", "2026-07-11T02:01:00.000Z"),
  ];

  const reconciliation = reconcileFeedLatestWindow(historical, latest);
  assert.equal(reconciliation.mergedIntoVisibleWindow, false);
  assert.equal(Object.hasOwn(reconciliation, "newMessageCount"), false);
  assert.deepEqual(reconciliation.snapshot.messages.map((item) => item.id), ["old-1"]);
  assert.deepEqual(reconciliation.snapshot.latestWindowMessages.map((item) => item.id), ["new-1", "new-2"]);

  const promoted = promoteReconciledLatestWindow(reconciliation.snapshot);
  assert.deepEqual(promoted?.messages.map((item) => item.id), ["new-1", "new-2"]);
  assert.equal(promoted?.hasNewerMessages, false);
});

test("history feed caches latest window without deriving an unread-style count", () => {
  const cachedLatest = [
    message("known-1", "2026-07-11T02:00:00.000Z"),
    message("known-2", "2026-07-11T02:01:00.000Z"),
  ];
  const historical = createFeedSnapshot({
    hasNewerMessages: true,
    latestWindowMessages: cachedLatest,
    messages: [message("old-1", "2026-07-11T01:00:00.000Z")],
    windowKind: "context",
  });
  const latest = [
    ...cachedLatest,
    {
      ...message("reply-1", "2026-07-11T02:02:00.000Z"),
      parentMessageId: "known-2",
      rootMessageId: "known-2",
    },
    message("new-1", "2026-07-11T02:03:00.000Z"),
  ];

  const reconciliation = reconcileFeedLatestWindow(historical, latest);
  assert.equal(reconciliation.mergedIntoVisibleWindow, false);
  assert.equal(Object.hasOwn(reconciliation, "newMessageCount"), false);
  assert.deepEqual(reconciliation.snapshot.messages.map((item) => item.id), ["old-1"]);
  assert.deepEqual(reconciliation.snapshot.latestWindowMessages.map((item) => item.id), [
    "known-1",
    "known-2",
    "reply-1",
    "new-1",
  ]);
});

test("latest feed merges recovered messages by message id without duplicates", () => {
  const current = createFeedSnapshot({
    messages: [message("message-1", "2026-07-11T01:00:00.000Z")],
    windowKind: "latest",
  });
  const reconciliation = reconcileFeedLatestWindow(current, [
    message("message-1", "2026-07-11T01:00:00.000Z"),
    message("message-2", "2026-07-11T01:01:00.000Z"),
  ]);

  assert.equal(reconciliation.mergedIntoVisibleWindow, true);
  assert.equal(Object.hasOwn(reconciliation, "newMessageCount"), false);
  assert.deepEqual(reconciliation.snapshot.messages.map((item) => item.id), ["message-1", "message-2"]);
  assert.equal(reconciliation.snapshot.hasNewerMessages, false);
});

test("backend shutdown closes every registered realtime stream exactly once", () => {
  const closed: string[] = [];
  const unregisterFirst = registerRealtimeConnectionCloser(() => closed.push("first"));
  registerRealtimeConnectionCloser(() => closed.push("second"));
  assert.equal(realtimeConnectionCount(), 2);
  assert.equal(closeRealtimeConnections(), 2);
  assert.deepEqual(closed.sort(), ["first", "second"]);
  assert.equal(realtimeConnectionCount(), 0);
  assert.equal(closeRealtimeConnections(), 0);
  assert.equal(unregisterFirst(), false);
});

test("realtime stream watchdog, exponential backoff, offline recovery, and focus backoff guard", () => {
  type Listener = (event?: unknown) => void;
  class FakeTarget {
    listeners = new Map<string, Set<Listener>>();
    addEventListener(type: string, listener: Listener) {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(listener);
    }
    removeEventListener(type: string, listener: Listener) {
      this.listeners.get(type)?.delete(listener);
    }
    emit(type: string, event?: unknown) {
      for (const listener of Array.from(this.listeners.get(type) ?? [])) listener(event);
    }
  }
  class FakeEventSource extends FakeTarget {
    closed = false;
    readyState = 1;
    close() {
      this.closed = true;
      this.readyState = 2;
    }
  }

  let nowMs = 0;
  let online = true;
  let nextTimerId = 1;
  const timers = new Map<number, { delayMs: number; run: () => void; runAt: number }>();
  const sources: FakeEventSource[] = [];
  const actions: string[] = [];
  const windowTarget = new FakeTarget();
  const documentTarget = Object.assign(new FakeTarget(), { visibilityState: "visible" as DocumentVisibilityState });

  const advance = (ms: number) => {
    nowMs += ms;
    while (true) {
      let nextEntry: [number, { delayMs: number; run: () => void; runAt: number }] | null = null;
      for (const entry of timers.entries()) {
        if (entry[1].runAt <= nowMs && (!nextEntry || entry[1].runAt < nextEntry[1].runAt)) {
          nextEntry = entry;
        }
      }
      if (!nextEntry) break;
      timers.delete(nextEntry[0]);
      nextEntry[1].run();
    }
  };

  const cleanup = connectRealtimeStream({
    cancelSchedule: (timer) => { timers.delete(timer as unknown as number); },
    closedReadyState: 2,
    createEventSource: () => {
      const source = new FakeEventSource();
      sources.push(source);
      return source as unknown as EventSource;
    },
    dispatch: (action) => actions.push(action.type),
    documentTarget: documentTarget as unknown as Document,
    getHandlers: () => ({ onNotification: () => undefined, onReadModelInvalidation: () => undefined }),
    isOnline: () => online,
    jitter: (delayMs) => delayMs,
    now: () => nowMs,
    reconnectDelaysMs: [3_000, 6_000, 12_000],
    schedule: (run, delayMs) => {
      const id = nextTimerId++;
      timers.set(id, { delayMs, run, runAt: nowMs + delayMs });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    silenceTimeoutMs: 70_000,
    url: "/api/events?clientId=test",
    windowTarget: windowTarget as unknown as Window,
  });

  assert.equal(sources.length, 1);
  sources[0]!.emit("open");
  // Heartbeat extends the silence watchdog so an active stream stays open.
  advance(50_000);
  sources[0]!.emit(REALTIME_HEARTBEAT_EVENT);
  advance(50_000);
  assert.equal(sources.length, 1);

  // Silence beyond 70s tears down and recreates the EventSource.
  advance(25_000);
  assert.equal(sources.length, 2);
  assert.equal(sources[0]!.closed, true);

  // Transient open without heartbeat followed by CLOSED error advances backoff [3s -> 6s].
  sources[1]!.emit("open");
  sources[1]!.readyState = 2;
  sources[1]!.emit("error");
  assert.equal(sources.length, 2);

  // Focus and visibilitychange MUST NOT bypass or cancel an active backoff reconnect timer.
  windowTarget.emit("focus");
  documentTarget.emit("visibilitychange");
  assert.equal(sources.length, 2);
  advance(2_999);
  assert.equal(sources.length, 2);
  advance(1);
  assert.equal(sources.length, 3);

  // Second CLOSED error without heartbeat uses next backoff step (6s).
  sources[2]!.emit("open");
  sources[2]!.readyState = 2;
  sources[2]!.emit("error");
  advance(5_999);
  assert.equal(sources.length, 3);
  advance(1);
  assert.equal(sources.length, 4);

  // Valid heartbeat resets attempt counter back to 3s.
  sources[3]!.emit(REALTIME_HEARTBEAT_EVENT);
  sources[3]!.readyState = 2;
  sources[3]!.emit("error");
  advance(3_000);
  assert.equal(sources.length, 5);

  // Offline closes stream and pauses retries; online forces immediate fresh reconnect.
  online = false;
  windowTarget.emit("offline");
  assert.equal(sources[4]!.closed, true);
  advance(100_000);
  assert.equal(sources.length, 5);
  online = true;
  windowTarget.emit("online");
  assert.equal(sources.length, 6);

  cleanup();
  assert.equal(sources[5]!.closed, true);
  assert.ok(actions.includes("connected"));
  assert.ok(actions.includes("disconnected"));
});

test("feed preview invalidation revokes stale preview and tail promotion while preserving pending sends", () => {
  clearChatFeedSessionCache();
  const pending = {
    ...message("pending-1", "2026-07-11T03:00:00.000Z"),
    pendingSend: { attachmentIds: [], body: "draft", channelId: "ch-1", messageId: "pending-1" },
    sendStatus: "sending" as const,
  };
  const snapshot = createFeedSnapshot({
    hasNewerMessages: true,
    latestPageSyncedMessageAt: "2026-07-11T02:01:00.000Z",
    latestWindowMessages: [message("m-2", "2026-07-11T02:01:00.000Z")],
    messages: [message("m-1", "2026-07-11T02:00:00.000Z"), pending],
    pendingMessages: [pending],
    syncedAt: "2026-07-11T02:01:05.000Z",
    visiblePageSyncedThroughAt: "2026-07-11T02:00:00.000Z",
    windowKind: "context",
  });
  chatFeedSessionSnapshots().set("ch-1", snapshot);

  assert.equal(feedPreviewMessages(snapshot).length, 2);
  invalidateChatFeedPreviews(["ch-1"]);
  const invalidated = chatFeedSessionSnapshots().get("ch-1");
  assert.equal(invalidated?.syncedAt, undefined);
  assert.deepEqual(feedPreviewMessages(invalidated).map((item) => item.id), ["pending-1"]);
  assert.equal(promoteReconciledLatestWindow(invalidated), invalidated);
  assert.equal(mergePositionedFeedTail(invalidated!), invalidated);

  // When syncedAt is valid and tail overlaps, mergePositionedFeedTail merges deferred tail cleanly.
  const overlapping = createFeedSnapshot({
    hasNewerMessages: true,
    latestPageSyncedMessageAt: "2026-07-11T02:02:00.000Z",
    latestWindowMessages: [
      message("m-1", "2026-07-11T02:00:00.000Z"),
      message("m-2", "2026-07-11T02:02:00.000Z"),
    ],
    messages: [message("m-1", "2026-07-11T02:00:00.000Z")],
    syncedAt: "2026-07-11T02:02:05.000Z",
    visiblePageSyncedThroughAt: "2026-07-11T02:00:00.000Z",
    windowKind: "unread",
  });
  const merged = mergePositionedFeedTail(overlapping, "m-1");
  assert.equal(merged.hasNewerMessages, false);
  assert.deepEqual(merged.messages.map((item) => item.id), ["m-1", "m-2"]);

  evictChatFeedChannelSnapshot("ch-1");
  assert.equal(chatFeedSessionSnapshots().has("ch-1"), false);
  clearChatFeedSessionCache();
});

test("attachment refresh heals deleted message via authoritative refresh broadcast and dedupes per session", async (t) => {
  clearChatFeedSessionCache();
  setActiveAuthSessionUser("user-1");
  const refreshed: ChatMessage[] = [];
  const unsubscribe = subscribeChatAuthoritativeMessages((messages, sourceView) => {
    if (sourceView === "refresh") refreshed.push(...messages);
  });
  let fetchCount = 0;
  t.mock.method(globalThis, "fetch", async () => {
    fetchCount += 1;
    return new Response(JSON.stringify({
      message: {
        ...message("msg-img", "2026-07-11T02:00:00.000Z"),
        body: "",
        deletedAt: "2026-07-11T02:05:00.000Z",
        updatedAt: "2026-07-11T02:05:00.000Z",
      },
    }), { headers: { "Content-Type": "application/json" }, status: 200 });
  });

  try {
    await refreshChatAttachmentMessage({ channelId: "channel-1", id: "msg-img" });
    await refreshChatAttachmentMessage({ channelId: "channel-1", id: "msg-img" });
    assert.equal(fetchCount, 1);
    assert.equal(refreshed.length, 1);
    assert.equal(refreshed[0]?.deletedAt, "2026-07-11T02:05:00.000Z");

    await refreshChatAttachmentMessage({ channelId: "channel-1", id: "msg-img" }, { force: true });
    assert.equal(fetchCount, 2);
  } finally {
    unsubscribe();
    clearChatFeedSessionCache();
    setActiveAuthSessionUser(null);
  }
});

test("decoupled chat sync coordinator runs subsequent syncs immediately even while notification summary hangs or fails", async () => {
  const providerSource = readFileSync(new URL("../src/state/contexts/AttentionRealtimeContext.tsx", import.meta.url), "utf8");
  const notificationsApiSource = readFileSync(new URL("../src/state/api/integrationsAndUpdatesApi.ts", import.meta.url), "utf8");
  assert.match(providerSource, /const chatSyncReconciliation = useRealtimeReconciliation\(/);
  assert.match(providerSource, /const chatAttentionReconciliation = useRealtimeReconciliation\(/);
  const syncFnStart = providerSource.indexOf("const reconcileChatSyncState");
  const syncFnEnd = providerSource.indexOf("const reserveChatNotification", syncFnStart);
  assert.ok(syncFnStart >= 0 && syncFnEnd > syncFnStart);
  assert.doesNotMatch(
    providerSource.slice(syncFnStart, syncFnEnd),
    /refreshNotifications|refreshChatUnreadSummary/,
  );
  assert.match(notificationsApiSource, /getNotifications\(options: \{ signal\?: AbortSignal \} = \{\}\)[\s\S]*reconciliationReadOptions\(options\.signal\)/);

  const syncCalls: string[] = [];
  let rejectHungNotification!: (error: Error) => void;
  const hungNotifications = new Promise<void>((_, reject) => {
    rejectHungNotification = reject;
  });

  const chatSync = createReconciliationCoordinator({
    onStateChange: () => undefined,
    reconcile: async (request) => {
      syncCalls.push(`${request.epoch}:${request.reason}`);
    },
  });
  const chatAttention = createReconciliationCoordinator({
    onStateChange: () => undefined,
    reconcile: async () => {
      await hungNotifications;
    },
    retryDelaysMs: [10_000],
    schedule: () => 1 as unknown as ReturnType<typeof setTimeout>,
    cancelSchedule: () => undefined,
  });

  chatSync.request({ epoch: 1, reason: "focus" });
  chatAttention.request({ epoch: 1, reason: "focus" });
  await waitForImmediate();
  assert.deepEqual(syncCalls, ["1:focus"]);
  assert.equal(chatSync.snapshot().status, "ready");
  assert.equal(chatAttention.snapshot().status, "reconciling");

  // Second chat sync completes immediately while /api/notifications is still hung.
  chatSync.request({ epoch: 1, reason: "visibility" });
  await waitForImmediate();
  assert.deepEqual(syncCalls, ["1:focus", "1:visibility"]);
  assert.equal(chatSync.snapshot().status, "ready");

  // Notification failure enters retry only on chatAttention and never triggers chatSync retry.
  rejectHungNotification(new Error("notifications down"));
  await waitForImmediate();
  assert.equal(chatAttention.snapshot().status, "retrying");
  assert.equal(chatSync.snapshot().status, "ready");
  assert.deepEqual(syncCalls, ["1:focus", "1:visibility"]);

  chatSync.dispose();
  chatAttention.dispose();
});

test("apiJson keeps timeout and parent abort active while response body hangs on both success and error responses", async (t) => {
  const cancelledStreams: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    const cancel = async () => {
      cancelledStreams.push(String(url));
    };
    if (String(url).includes("/ok-hang")) {
      return {
        body: { cancel },
        headers: new Headers({ "content-type": "application/json" }),
        json: () => new Promise(() => undefined),
        ok: true,
        status: 200,
      } as unknown as Response;
    }
    if (String(url).includes("/err-hang")) {
      return {
        body: { cancel },
        headers: new Headers({ "content-type": "text/plain" }),
        ok: false,
        status: 500,
        text: () => new Promise(() => undefined),
      } as unknown as Response;
    }
    return {
      body: { cancel },
      headers: new Headers({ "content-type": "text/plain" }),
      ok: false,
      status: 500,
      text: () => new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        }, { once: true });
      }),
    } as unknown as Response;
  });

  // 1) HTTP 200 headers with stalled body times out to ApiError(408).
  await assert.rejects(
    () => apiJson("/api/ok-hang", { timeoutMs: 25 }),
    (error: unknown) => error instanceof ApiError && error.status === 408,
  );
  assert.ok(cancelledStreams.includes("/api/ok-hang"));

  // 2) HTTP 200 headers with stalled body aborts immediately on parent signal.
  const parentAbortOk = new AbortController();
  const okPromise = apiJson("/api/ok-hang?case=abort", { signal: parentAbortOk.signal, timeoutMs: 5_000 });
  await waitForImmediate();
  parentAbortOk.abort();
  await assert.rejects(() => okPromise, (error: unknown) => isAbortLikeError(error));

  // 3) HTTP 500 headers with stalled error body times out to ApiError(408), NOT ApiError(500).
  await assert.rejects(
    () => apiJson("/api/err-hang", { timeoutMs: 25 }),
    (error: unknown) => error instanceof ApiError && error.status === 408,
  );

  // 4) HTTP 500 headers where native text() rejects AbortError on parent abort propagates AbortError, NOT ApiError(500).
  const parentAbortErr = new AbortController();
  const errPromise = apiJson("/api/err-native-abort", { signal: parentAbortErr.signal, timeoutMs: 5_000 });
  await waitForImmediate();
  parentAbortErr.abort();
  await assert.rejects(() => errPromise, (error: unknown) => isAbortLikeError(error));
});

test("sync recovery preserves per-channel affected messageIds, narrows thread fan-out, and heals loaded historical deletions", async () => {
  clearChatFeedSessionCache();
  const syncResult = await resolveChatSyncRecovery({
    fetchPage: async () => ({
      events: [
        {
          channelId: "ch-1",
          createdAt: "2026-07-11T03:00:00.000Z",
          eventType: "message.deleted",
          metadata: null,
          objectId: "m-060",
          objectType: "message",
          seq: "101",
        },
        {
          channelId: "ch-1",
          createdAt: "2026-07-11T03:00:01.000Z",
          eventType: "message.created",
          metadata: null,
          objectId: "m-241",
          objectType: "message",
          seq: "102",
        },
        {
          channelId: "ch-2",
          createdAt: "2026-07-11T03:00:02.000Z",
          eventType: "message.created",
          metadata: null,
          objectId: "m-999",
          objectType: "message",
          seq: "103",
        },
        {
          channelId: "ch-3",
          createdAt: "2026-07-11T03:00:03.000Z",
          eventType: "reaction.changed",
          metadata: null,
          objectId: "m-300",
          objectType: "message",
          seq: "104",
        },
        {
          channelId: "ch-4",
          createdAt: "2026-07-11T03:00:04.000Z",
          eventType: "message.pin.changed",
          metadata: null,
          objectId: "reply-1",
          objectType: "message",
          seq: "105",
        },
        {
          channelId: "ch-5",
          createdAt: "2026-07-11T03:00:05.000Z",
          eventType: "message.save.changed",
          metadata: null,
          objectId: "reply-2",
          objectType: "message",
          seq: "106",
        },
      ],
      hasMore: false,
      mode: "incremental",
      nextCursor: "106",
      permissionFingerprint: "a".repeat(64),
      protocolVersion: CHAT_SYNC_PROTOCOL_VERSION,
      teamId: "team-1",
    }),
    storedCursor: {
      cursor: "100",
      permissionFingerprint: "a".repeat(64),
      protocolVersion: CHAT_SYNC_PROTOCOL_VERSION,
      teamId: "team-1",
    },
  });

  const ch1 = syncResult.changes.channels?.get("ch-1");
  assert.ok(ch1);
  assert.deepEqual(Array.from(ch1.messageIds).sort(), ["m-060", "m-241"]);
  // Main deletion only targets open thread rooted at m-060, never unrelated threads.
  assert.equal(ch1.thread, true);
  assert.deepEqual(Array.from(ch1.threadRootMessageIds ?? []), ["m-060"]);
  // Pure main message.created on ch-2 must NOT fan out to threads.
  assert.equal(syncResult.changes.channels?.get("ch-2")?.thread, false);
  // reaction.changed, message.pin.changed, and message.save.changed omit rootMessageId and match threads channel-wide.
  assert.equal(syncResult.changes.channels?.get("ch-3")?.thread, true);
  assert.equal(syncResult.changes.channels?.get("ch-3")?.threadRootMessageIds, null);
  assert.equal(syncResult.changes.channels?.get("ch-4")?.thread, true);
  assert.equal(syncResult.changes.channels?.get("ch-4")?.threadRootMessageIds, null);
  assert.equal(syncResult.changes.channels?.get("ch-5")?.thread, true);
  assert.equal(syncResult.changes.channels?.get("ch-5")?.threadRootMessageIds, null);

  // P1-1: online and reconnect (forceFull=true) MUST preserve exact affected messageIds before widening to full.
  for (const forceFull of [false, true]) {
    clearChatFeedSessionCache();
    let publishedChannels: Map<string, unknown> | null | undefined;
    let previewArg: string[] | null | undefined;
    applyChatSyncRecoveryInvalidations({
      evictChannel: evictChatFeedChannelSnapshot,
      forceFull,
      invalidateBootstrap: () => undefined,
      invalidatePreviews: (ids) => {
        previewArg = ids;
        invalidateChatFeedPreviews(ids);
      },
      publishSync: (changes) => {
        publishedChannels = changes.channels;
      },
      recordAffectedMessages: recordChatFeedAffectedMessages,
      syncChanges: syncResult.changes,
    });
    assert.deepEqual(peekChatFeedAffectedMessages("ch-1").sort(), ["m-060", "m-241"]);
    if (forceFull) {
      assert.equal(publishedChannels, null);
      assert.equal(previewArg, null);
    } else {
      assert.ok(publishedChannels instanceof Map);
      assert.ok(Array.isArray(previewArg) && previewArg.includes("ch-1"));
    }
  }

  // P1-2: concurrent edit -> delete on same ID cannot be cleared by older in-flight GET.
  clearChatFeedSessionCache();
  recordChatFeedAffectedMessages("ch-1", ["m-060"]);
  const editBatch = captureChatFeedAffectedMessages("ch-1");
  recordChatFeedAffectedMessages("ch-1", ["m-060"]);
  clearChatFeedAffectedMessages("ch-1", editBatch);
  assert.deepEqual(peekChatFeedAffectedMessages("ch-1"), ["m-060"]);
  const deleteBatch = captureChatFeedAffectedMessages("ch-1");
  clearChatFeedAffectedMessages("ch-1", deleteBatch);
  assert.deepEqual(peekChatFeedAffectedMessages("ch-1"), []);

  // Loaded historical window 1..240 receives latest 161..240; m-060 is outside latest page and healed via affected-id queue.
  const loaded = Array.from({ length: 240 }, (_, idx) => {
    const n = idx + 1;
    return message(`m-${String(n).padStart(3, "0")}`, `2026-07-11T00:${String(Math.floor(idx / 60)).padStart(2, "0")}:${String(idx % 60).padStart(2, "0")}.000Z`);
  });
  let snapshot = replaceFeedMessages(undefined, loaded, 80, { hasOlderMessages: false });
  chatFeedSessionSnapshots().set("ch-1", snapshot);
  recordChatFeedAffectedMessages("ch-1", ch1.messageIds);
  const captured = captureChatFeedAffectedMessages("ch-1");
  const latestCovered = new Set(loaded.slice(160).map((item) => item.id));
  const uncovered = Array.from(captured.keys()).filter(
    (id) => !latestCovered.has(id) && snapshot.messages.some((item) => item.id === id),
  );
  assert.deepEqual(uncovered, ["m-060"]);
  const deletedM60 = {
    ...loaded[59]!,
    body: "",
    deletedAt: "2026-07-11T03:00:00.000Z",
    updatedAt: "2026-07-11T03:00:00.000Z",
  };
  snapshot = applyFeedMessage(snapshot, deletedM60)!;
  chatFeedSessionSnapshots().set("ch-1", snapshot);
  clearChatFeedAffectedMessages("ch-1", captured);
  assert.equal(snapshot.messages.find((item) => item.id === "m-060")?.deletedAt, "2026-07-11T03:00:00.000Z");
  assert.equal(snapshot.messages.find((item) => item.id === "m-060")?.body, "");
  assert.deepEqual(peekChatFeedAffectedMessages("ch-1"), []);

  // P1-3: 403/404/410 on single-message refresh evicts stale body & attachments and notifies active feed.
  const notifiedChannels: string[] = [];
  const unsubChange = subscribeChatFeedSnapshotChanges((channelId) => {
    notifiedChannels.push(channelId);
    return true;
  });
  try {
    assert.equal(evictUnavailableChatFeedMessages("ch-1", ["m-061"], { revokeSync: false }), true);
    assert.equal(chatFeedSessionSnapshots().get("ch-1")?.messages.some((item) => item.id === "m-061"), false);
    assert.ok(chatFeedSessionSnapshots().get("ch-1")?.syncedAt);
    assert.deepEqual(notifiedChannels, ["ch-1"]);

    assert.equal(evictUnavailableChatFeedMessages("ch-1", ["m-062"], { revokeSync: true }), true);
    assert.equal(chatFeedSessionSnapshots().get("ch-1")?.messages.some((item) => item.id === "m-062"), false);
    assert.equal(chatFeedSessionSnapshots().get("ch-1")?.syncedAt, undefined);
  } finally {
    unsubChange();
  }
  clearChatFeedSessionCache();
});

test("attachment refresh evicts unavailable message across feed and open thread on 403/404/410 and partial 503 preserves sibling eviction", async (t) => {
  clearChatFeedSessionCache();
  setActiveAuthSessionUser("user-1");
  const rootMsg = message("root-1", "2026-07-11T02:00:00.000Z");
  const replyGone = {
    ...message("reply-gone", "2026-07-11T02:01:00.000Z"),
    attachments: [{
      contentUrl: "/api/chat/attachments/att-1/content",
      fileName: "broken.png",
      fileSize: 128,
      id: "att-1",
      mimeType: "image/png",
      previewKind: "image" as const,
    }],
    parentMessageId: rootMsg.id,
    rootMessageId: rootMsg.id,
  };
  const replyKept = {
    ...message("reply-kept", "2026-07-11T02:02:00.000Z"),
    parentMessageId: rootMsg.id,
    rootMessageId: rootMsg.id,
  };
  let openThread: {
    channelId: string;
    following: boolean;
    replies: ChatMessage[];
    rootMessage: ChatMessage;
  } | null = {
    channelId: "ch-1",
    following: true,
    replies: [replyGone, replyKept],
    rootMessage: { ...rootMsg, replyCount: 2 },
  };
  let threadUpdates = 0;
  let threadClosed = false;
  const unsubUnavailable = subscribeChatUnavailableMessages((event) => {
    const outcome = evictUnavailableMessagesFromThread(openThread, event.messageIds);
    if (outcome.closed || outcome.thread !== openThread) {
      threadUpdates += 1;
      if (outcome.closed) threadClosed = true;
      openThread = outcome.thread;
    }
  });
  const snap = replaceFeedMessages(undefined, [
    rootMsg,
    message("msg-gone", "2026-07-11T02:03:00.000Z"),
    message("msg-503", "2026-07-11T02:04:00.000Z"),
  ], 80, { hasOlderMessages: false });
  chatFeedSessionSnapshots().set("ch-1", snap);

  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (String(url).includes("root-1")) {
      return new Response(JSON.stringify({ error: "forbidden" }), {
        headers: { "Content-Type": "application/json" },
        status: 403,
      });
    }
    return new Response(JSON.stringify({ error: "not found" }), {
      headers: { "Content-Type": "application/json" },
      status: 404,
    });
  });

  try {
    // P1-2: In-flight stale thread/search GETs started BEFORE 404/403 eviction must NOT resurrect evicted rows.
    const staleThreadReadSeq = beginChatMessageSyncRequest();
    const staleSearchReadSeq = beginChatMessageSyncRequest();

    // Thread-reply broken-image 404 evicts reply text + attachment from open thread.replies.
    await refreshChatAttachmentMessage({ channelId: "ch-1", id: "reply-gone" });
    assert.equal(threadUpdates, 1);
    assert.equal(threadClosed, false);
    assert.deepEqual(openThread?.replies.map((reply) => reply.id), ["reply-kept"]);
    assert.equal(openThread?.rootMessage.replyCount, 1);

    // Older in-flight thread and search responses filter out reply-gone instead of resurrecting it.
    assert.deepEqual(
      filterChatMessagesUnavailableForSyncRequest([replyGone, replyKept], (item) => item.id, staleThreadReadSeq).map((item) => item.id),
      ["reply-kept"],
    );
    assert.deepEqual(
      filterChatMessagesUnavailableForSyncRequest([replyGone, replyKept], (item) => item.id, staleSearchReadSeq).map((item) => item.id),
      ["reply-kept"],
    );

    // Unavailable root message 403 closes open thread, revokes main feed syncedAt, and blocks stale thread GET resurrection.
    await refreshChatAttachmentMessage({ channelId: "ch-1", id: "root-1" });
    assert.equal(threadClosed, true);
    assert.equal(openThread, null);
    assert.equal(chatFeedSessionSnapshots().get("ch-1")?.messages.some((item) => item.id === "root-1"), false);
    assert.equal(chatFeedSessionSnapshots().get("ch-1")?.syncedAt, undefined);
    assert.equal(isChatMessageUnavailableForSyncRequest("root-1", staleThreadReadSeq), true);

    // P1-2: Eviction MUST cancel any in-flight prefetch even when no cached snapshot exists yet,
    // AND publishChatMessageRefresh MUST NOT broadcast evicted messages from stale single-message GETs.
    const prefetchPromise = Promise.resolve(true);
    chatFeedSessionPrefetchRequests().set("ch-no-snap", prefetchPromise);
    const staleRefreshSeq = beginChatMessageSyncRequest();
    const leakedBroadcasts: ChatMessage[] = [];
    const unsubBroadcast = subscribeChatAuthoritativeMessages((msgs) => {
      leakedBroadcasts.push(...msgs);
    });
    try {
      publishChatUnavailableMessages("ch-no-snap", ["m-evicted"]);
      assert.equal(chatFeedSessionPrefetchRequests().has("ch-no-snap"), false);
      publishChatMessageRefresh(
        [message("m-evicted", "2026-07-11T02:05:00.000Z")],
        staleRefreshSeq,
        { actorUserId: "user-1", channelId: "ch-no-snap" },
      );
      assert.deepEqual(leakedBroadcasts, []);
    } finally {
      unsubBroadcast();
      finishChatMessageSyncRequest(staleRefreshSeq);
    }

    // A newer request started AFTER eviction is not blocked, and finishing older leases releases eviction tracking.
    const newerReadSeq = beginChatMessageSyncRequest();
    assert.equal(isChatMessageUnavailableForSyncRequest("reply-gone", newerReadSeq), false);
    finishChatMessageSyncRequest(staleThreadReadSeq);
    finishChatMessageSyncRequest(staleSearchReadSeq);
    finishChatMessageSyncRequest(newerReadSeq);
    assert.equal(isChatMessageUnavailableForSyncRequest("reply-gone", staleThreadReadSeq), false);

    // P1-1: Partial batch where msg-gone returns 404 and msg-503 returns 503 via Promise.allSettled
    // evicts & settles msg-gone immediately while keeping msg-503 pending for retry.
    recordChatFeedAffectedMessages("ch-1", ["msg-gone", "msg-503"]);
    const captured = captureChatFeedAffectedMessages("ch-1");
    const unavailableIds = new Set<string>();
    const settled = new Map<string, number>();
    let retryableError: unknown = null;
    const results = await Promise.allSettled(
      Array.from(captured.entries()).map(async ([id, seq]) => {
        if (id === "msg-gone") {
          unavailableIds.add(id);
          settled.set(id, seq);
          return;
        }
        throw new ApiError(503, `/api/chat/channels/ch-1/messages/${id}`, "retry");
      }),
    );
    for (const res of results) {
      if (res.status === "rejected" && retryableError === null) retryableError = res.reason;
    }
    publishChatUnavailableMessages("ch-1", unavailableIds, { actorUserId: "user-1" });
    clearChatFeedAffectedMessages("ch-1", settled);
    assert.equal(chatFeedSessionSnapshots().get("ch-1")?.messages.some((item) => item.id === "msg-gone"), false);
    assert.equal(chatFeedSessionSnapshots().get("ch-1")?.messages.some((item) => item.id === "msg-503"), true);
    assert.deepEqual(peekChatFeedAffectedMessages("ch-1"), ["msg-503"]);
    assert.ok(retryableError instanceof ApiError && retryableError.status === 503);

    const feedStateSource = readFileSync(new URL("../src/features/chat/feed/useChatFeedState.ts", import.meta.url), "utf8");
    assert.match(feedStateSource, /Promise\.allSettled\(/);
    assert.match(feedStateSource, /publishChatUnavailableMessages\(channelId, unavailableIds/);
  } finally {
    unsubUnavailable();
    clearChatFeedSessionCache();
    setActiveAuthSessionUser(null);
  }
});

test("cold-start null sync cursor is memoized per tab, host-scoped, and validates seed permissionFingerprint continuity", async () => {
  const backing = new Map<string, string>();
  const fakeStorage = {
    getItem: (key: string) => backing.get(key) ?? null,
    setItem: (key: string, value: string) => { backing.set(key, value); },
    removeItem: (key: string) => { backing.delete(key); },
    clear: () => { backing.clear(); },
    key: (index: number) => Array.from(backing.keys())[index] ?? null,
    get length() { return backing.size; },
  };
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const mockLocation = { host: "host-a.example" };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: fakeStorage });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { localStorage: fakeStorage, location: mockLocation },
  });
  try {
    clearTabChatSyncCursors();
    // Unseeded init when authenticated team is not yet known.
    assert.equal(getActiveChatSyncTeamId("user-cold"), null);
    assert.equal(readChatSyncCursor("user-cold"), null);

    // Tab 1 writes cursor 200 to localStorage under team-1.
    writeChatSyncCursor("user-cold", {
      cursor: "200",
      mode: "full",
      permissionFingerprint: "a".repeat(64),
      teamId: "team-1",
    }, { teamId: "team-1" });
    const writtenKey = Array.from(backing.keys()).find(
      (k) => k.includes("user-cold") && k.includes("host-a.example") && k.includes("team-1"),
    )!;
    assert.ok(writtenKey);

    // Simulate Tab 2 cold-start for team-1 BEFORE Tab 1 wrote: remove key, read null, then restore Tab 1's write.
    const savedValue = backing.get(writtenKey)!;
    backing.delete(writtenKey);
    clearTabChatSyncCursors();
    assert.equal(readChatSyncCursor("user-cold", { teamId: "team-1" }), null);
    backing.set(writtenKey, savedValue);
    // After Tab 2's first sync fails, retry STILL reads null (never inherits Tab 1's cursor 200).
    assert.equal(readChatSyncCursor("user-cold", { teamId: "team-1" }), null);

    // P2-1: Active team ownership is separated from cursor writeback, switches reactively A -> B
    // (without spurious cold-start null -> A epoch reset), and rejects late old-team responses.
    clearTabChatSyncCursors();
    let teamSwitchNotifications = 0;
    const unsubTeam = subscribeActiveChatSyncTeam(() => {
      teamSwitchNotifications += 1;
    });
    try {
      // Cold-start null -> team-A discovery keeps switchEpoch at 0 and emits 0 resets.
      setActiveChatSyncTeamId("user-teams", "team-A");
      assert.equal(getActiveChatSyncTeamId("user-teams"), "team-A");
      assert.equal(getActiveChatSyncTeamSwitchEpoch("user-teams"), 0);
      assert.equal(teamSwitchNotifications, 0);
      writeChatSyncCursor("user-teams", {
        cursor: "100",
        mode: "full",
        permissionFingerprint: "a".repeat(64),
        teamId: "team-A",
      }, { teamId: "team-A" });

      // Team A sync starts in flight; Team B bootstrap switches active team -> epoch 1 + notification.
      const startTeamId = getActiveChatSyncTeamId("user-teams");
      const startTeamSwitchEpoch = getActiveChatSyncTeamSwitchEpoch("user-teams");
      setActiveChatSyncTeamId("user-teams", "team-B");
      assert.equal(getActiveChatSyncTeamId("user-teams"), "team-B");
      assert.equal(getActiveChatSyncTeamSwitchEpoch("user-teams"), 1);
      assert.equal(teamSwitchNotifications, 1);

      // Late Team A response is rejected by commit guard AND writeChatSyncCursor never hijacks team-B.
      assert.equal(
        shouldCommitChatSyncResult({
          currentTeamId: getActiveChatSyncTeamId("user-teams"),
          currentTeamSwitchEpoch: getActiveChatSyncTeamSwitchEpoch("user-teams"),
          responseTeamId: "team-A",
          startTeamId,
          startTeamSwitchEpoch,
        }),
        false,
      );
      writeChatSyncCursor("user-teams", {
        cursor: "101",
        mode: "incremental",
        permissionFingerprint: "a".repeat(64),
        teamId: "team-A",
      }, { teamId: "team-A" });
      assert.equal(getActiveChatSyncTeamId("user-teams"), "team-B");
      assert.equal(getActiveChatSyncTeamSwitchEpoch("user-teams"), 1);

      writeChatSyncCursor("user-teams", {
        cursor: "50",
        mode: "full",
        permissionFingerprint: "b".repeat(64),
        teamId: "team-B",
      }, { teamId: "team-B" });
      assert.equal(readChatSyncCursor("user-teams", { teamId: "team-B" })?.cursor, "50");

      // Switching back Team B -> Team A bumps epoch 1 -> 2 and restores Team A's independent checkpoint.
      setActiveChatSyncTeamId("user-teams", "team-A");
      assert.equal(getActiveChatSyncTeamSwitchEpoch("user-teams"), 2);
      assert.equal(teamSwitchNotifications, 2);
      assert.equal(readChatSyncCursor("user-teams")?.cursor, "101");
      assert.equal(readChatSyncCursor("user-teams", { teamId: "team-B" })?.cursor, "50");
    } finally {
      unsubTeam();
    }

    // Different host gets an isolated storage scope.
    mockLocation.host = "host-b.example";
    clearTabChatSyncCursors();
    assert.equal(readChatSyncCursor("user-cold", { teamId: "team-1" }), null);

    // Production AttentionRealtimeContext & useChatBootstrapState use reactive team switch epoch + commit guard + team-scoped cursors.
    const providerSource = readFileSync(new URL("../src/state/contexts/AttentionRealtimeContext.tsx", import.meta.url), "utf8");
    const bootstrapStateSource = readFileSync(new URL("../src/features/chat/channels/useChatBootstrapState.ts", import.meta.url), "utf8");
    assert.match(providerSource, /readChatSyncCursor\(requestUserId, \{ teamId: startTeamId \}\)/);
    assert.match(providerSource, /shouldCommitChatSyncResult\(/);
    assert.match(providerSource, /writeChatSyncCursor\(\s*requestUserId,\s*\{ \.\.\.syncResult\.checkpoint, mode: syncResult\.mode \},\s*\{ teamId: syncResult\.checkpoint\.teamId \}/);
    assert.match(providerSource, /useSyncExternalStore\(\s*subscribeActiveChatSyncTeam/);
    assert.match(providerSource, /reconcilerSessionKey = authUserId[\s\S]*activeTeamSwitchEpoch/);
    assert.match(bootstrapStateSource, /bootstrapRequestIdRef\.current === requestId/);
    assert.match(bootstrapStateSource, /shouldCommitChatSyncResult\([\s\S]*responseTeamId: data\.teamId/);
    assert.doesNotMatch(bootstrapStateSource, /\.finally\(\(\) => \{\s*if \(!cancelled\) setLoading\(false\)/);
    assert.doesNotMatch(bootstrapStateSource, /\.finally\(\(\) => setLoading\(false\)\)/);
  } finally {
    clearTabChatSyncCursors();
    if (previousStorage) Object.defineProperty(globalThis, "localStorage", previousStorage);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else delete (globalThis as { window?: unknown }).window;
  }

  // Seed permissionFingerprint mismatch on an incremental response resets cleanly to full resync.
  const calls: Array<{ cursor?: string; permissionFingerprint?: string }> = [];
  const resyncResult = await resolveChatSyncRecovery({
    fetchPage: async (params) => {
      calls.push({ cursor: params.cursor, permissionFingerprint: params.permissionFingerprint });
      if (calls.length === 1) {
        return {
          events: [],
          hasMore: false,
          mode: "incremental",
          nextCursor: "55",
          permissionFingerprint: "b".repeat(64),
          protocolVersion: CHAT_SYNC_PROTOCOL_VERSION,
          teamId: "team-1",
        };
      }
      return {
        events: [],
        hasMore: false,
        mode: "full",
        nextCursor: "56",
        permissionFingerprint: "b".repeat(64),
        protocolVersion: CHAT_SYNC_PROTOCOL_VERSION,
        teamId: "team-1",
      };
    },
    storedCursor: {
      cursor: "50",
      permissionFingerprint: "a".repeat(64),
      protocolVersion: CHAT_SYNC_PROTOCOL_VERSION,
      teamId: "team-1",
    },
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], { cursor: undefined, permissionFingerprint: undefined });
  assert.equal(resyncResult.mode, "full");
  assert.equal(resyncResult.checkpoint.cursor, "56");
});

test("trailing thread reconcile waits for in-flight openThread and stays retryable in coordinator on 503", async () => {
  let resolveInitialOpen!: () => void;
  const initialOpenDone = new Promise<void>((resolve) => {
    resolveInitialOpen = resolve;
  });
  const scheduledRetries: Array<() => void> = [];
  let trailingAttempts = 0;

  const threadCoordinator = createReconciliationCoordinator({
    cancelSchedule: () => undefined,
    onStateChange: () => undefined,
    reconcile: async () => {
      await initialOpenDone;
      trailingAttempts += 1;
      if (trailingAttempts === 1) {
        throw new ApiError(503, "/api/chat/threads/root-1", "服务暂时不可用，请稍后重试");
      }
    },
    retryDelaysMs: [10],
    schedule: (run) => {
      scheduledRetries.push(run);
      return 1 as unknown as ReturnType<typeof setTimeout>;
    },
  });

  // Realtime reply arrives while initial openThread GET is still in flight.
  threadCoordinator.request({ epoch: 1, reason: "realtime-event" });
  await waitForImmediate();
  assert.equal(trailingAttempts, 0);
  assert.equal(threadCoordinator.snapshot().status, "reconciling");

  // Initial openThread completes (without new reply); trailing GET fails with 503 -> coordinator enters retrying.
  resolveInitialOpen();
  await waitForImmediate();
  assert.equal(trailingAttempts, 1);
  assert.equal(threadCoordinator.snapshot().status, "retrying");
  assert.equal(scheduledRetries.length, 1);

  // Scheduled retry runs and succeeds -> coordinator reaches ready.
  scheduledRetries.shift()?.();
  await waitForImmediate();
  assert.equal(trailingAttempts, 2);
  assert.equal(threadCoordinator.snapshot().status, "ready");
  threadCoordinator.dispose();
});

test("mergeBootstrapChannels preserves monotonic read/unread state and resets on team switch", () => {
  const userId = "user-1";
  const makeChannel = (overrides: Partial<ChatChannel> = {}): ChatChannel => ({
    archivedAt: null,
    createdAt: "2026-07-11T00:00:00.000Z",
    createdBy: "user-admin",
    displayName: "频道 A",
    header: "",
    id: "ch-1",
    lastMessageAt: "2026-07-11T00:05:00.000Z",
    lastMessagePreview: "最新消息",
    mainMentionCount: 0,
    memberCount: 1,
    members: [
      {
        favorite: false,
        joinedAt: "2026-07-11T00:00:00.000Z",
        lastReadAt: "2026-07-11T00:05:00.000Z",
        lastReadMessageId: "m-5",
        lastViewedAt: "2026-07-11T00:06:00.000Z",
        manuallyUnread: false,
        muted: false,
        role: "member",
        userId,
      },
    ],
    mentionCount: 0,
    name: "ch-1",
    projectId: null,
    purpose: "",
    systemKind: null,
    threadMentionCount: 0,
    threadReadAt: "2026-07-11T00:06:00.000Z",
    threadUnreadCount: 0,
    type: "public",
    unreadCount: 0,
    updatedAt: "2026-07-11T00:05:00.000Z",
    ...overrides,
  });

  // Newer in-memory cleared read state must NOT be regressed by a stale in-flight bootstrap snapshot.
  const current = [
    makeChannel({ id: "ch-1", unreadCount: 0, threadUnreadCount: 0 }),
    makeChannel({ id: "ch-removed", displayName: "已归档" }),
  ];
  const staleIncoming = [
    makeChannel({
      id: "ch-1",
      mainMentionCount: 1,
      members: [
        {
          favorite: false,
          joinedAt: "2026-07-11T00:00:00.000Z",
          lastReadAt: "2026-07-11T00:01:00.000Z",
          lastReadMessageId: "m-1",
          lastViewedAt: "2026-07-11T00:02:00.000Z",
          manuallyUnread: false,
          muted: false,
          role: "member",
          userId,
        },
      ],
      mentionCount: 2,
      threadMentionCount: 1,
      threadReadAt: "2026-07-11T00:02:00.000Z",
      threadUnreadCount: 3,
      unreadCount: 4,
    }),
  ];

  const merged = mergeBootstrapChannels(current, staleIncoming, userId);
  assert.deepEqual(merged.map((item) => item.id), ["ch-1"]);
  assert.equal(merged[0]?.unreadCount, 0);
  assert.equal(merged[0]?.mainMentionCount, 0);
  assert.equal(merged[0]?.threadUnreadCount, 0);
  assert.equal(merged[0]?.threadMentionCount, 0);
  assert.equal(merged[0]?.mentionCount, 0);
  assert.equal(merged[0]?.members[0]?.lastViewedAt, "2026-07-11T00:06:00.000Z");

  // Newer incoming manual unread DOES advance over older in-memory read state.
  const newerManualUnread = [
    makeChannel({
      id: "ch-1",
      members: [
        {
          favorite: false,
          joinedAt: "2026-07-11T00:00:00.000Z",
          lastReadAt: "2026-07-11T00:03:00.000Z",
          lastReadMessageId: "m-3",
          lastViewedAt: "2026-07-11T00:09:00.000Z",
          manuallyUnread: true,
          muted: false,
          role: "member",
          userId,
        },
      ],
      unreadCount: 2,
    }),
  ];
  const mergedManualUnread = mergeBootstrapChannels(current, newerManualUnread, userId);
  assert.equal(mergedManualUnread[0]?.unreadCount, 2);
  assert.equal(mergedManualUnread[0]?.members[0]?.manuallyUnread, true);
  assert.equal(mergedManualUnread[0]?.members[0]?.lastViewedAt, "2026-07-11T00:09:00.000Z");

  // Cold-start / empty current list accepts incoming channels as-is without merging prior state.
  const fresh = mergeBootstrapChannels([], staleIncoming, userId);
  assert.equal(fresh[0]?.unreadCount, 4);
});

test("mergePendingRequest never downgrades online/connection disconnect recovery to focus or visibility at the same epoch", () => {
  assert.deepEqual(
    mergePendingRequest({ epoch: 2, reason: "online" }, { epoch: 2, reason: "focus" }),
    { epoch: 2, reason: "online" },
  );
  assert.deepEqual(
    mergePendingRequest({ epoch: 2, reason: "connection" }, { epoch: 2, reason: "visibility" }),
    { epoch: 2, reason: "connection" },
  );
  assert.deepEqual(
    mergePendingRequest({ epoch: 2, reason: "online" }, { epoch: 2, reason: "realtime-event" }),
    { epoch: 2, reason: "online" },
  );
  assert.deepEqual(
    mergePendingRequest({ epoch: 2, reason: "focus" }, { epoch: 2, reason: "online" }),
    { epoch: 2, reason: "online" },
  );
  assert.deepEqual(
    mergePendingRequest({ epoch: 2, reason: "online" }, { epoch: 3, reason: "focus" }),
    { epoch: 3, reason: "focus" },
  );
});

test("latest-page invalidation also covers uncached channels without expiring unrelated requests", () => {
  clearChatFeedSessionCache();
  const firstA = chatFeedInvalidationGeneration("a");
  const firstB = chatFeedInvalidationGeneration("b");
  invalidateChatFeedPreviews(["a"]);
  const secondA = chatFeedInvalidationGeneration("a");
  assert.ok(secondA > firstA);
  assert.equal(chatFeedInvalidationGeneration("b"), firstB);
  invalidateChatFeedPreviews(null);
  assert.ok(chatFeedInvalidationGeneration("a") > secondA);
  assert.ok(chatFeedInvalidationGeneration("b") > firstB);
  const beforeEvict = chatFeedInvalidationGeneration("a");
  evictChatFeedChannelSnapshot("a");
  assert.ok(chatFeedInvalidationGeneration("a") > beforeEvict);
});

test("active image refresh deduplicates in flight and discovers missed deletion 15s after completion", async (t) => {
  clearChatFeedSessionCache();
  setActiveAuthSessionUser("reader");
  const item = message("image", "2026-07-11T00:01:00.000Z");
  const observed: ChatMessage[] = [];
  t.after(subscribeChatAuthoritativeMessages((messages) => { observed.push(...messages); }));
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let resolveFirst!: (response: Response) => void;
  const first = new Promise<Response>(resolve => { resolveFirst = resolve; });
  let attempts = 0;
  const fetch = t.mock.method(globalThis, "fetch", async () => ++attempts === 1
    ? first
    : Response.json({ message: { ...item, deletedAt: "2026-07-11T00:02:00.000Z" } }));
  const request = refreshChatMessage(item);
  now += 20_000;
  assert.equal(refreshChatMessage(item), request);
  resolveFirst(Response.json({ message: item }));
  assert.equal(await request, "active");
  now += 14_999;
  assert.equal(await refreshChatMessage(item), "skipped");
  assert.equal(fetch.mock.callCount(), 1);
  now += 2;
  assert.equal(await refreshChatMessage(item), "deleted");
  assert.equal(fetch.mock.callCount(), 2);
  assert.deepEqual(observed.map((message) => message.deletedAt), [null, "2026-07-11T00:02:00.000Z"]);
  clearChatFeedSessionCache();
});

test("refreshChatMessage does not permanently blacklist a message after a transient 5xx failure", async (t) => {
  clearChatFeedSessionCache();
  setActiveAuthSessionUser("user-refresh-cooldown");
  let fetchCount = 0;
  t.mock.method(globalThis, "fetch", async () => {
    fetchCount += 1;
    if (fetchCount === 1) {
      return new Response(JSON.stringify({ message: "server error" }), { status: 503 });
    }
    return new Response(JSON.stringify({ message: { ...message("m-transient", "2026-07-11T00:01:00.000Z"), deletedAt: "2026-07-11T00:02:00.000Z" } }), {
      headers: { "Content-Type": "application/json" },
      status: 200,
    });
  });

  const first = await refreshChatMessage({ channelId: "ch-1", id: "m-transient" });
  assert.equal(first, "failed");
  // Immediate passive duplicate within cooldown is throttled.
  const throttled = await refreshChatMessage({ channelId: "ch-1", id: "m-transient" });
  assert.equal(throttled, "skipped");
  // Explicit retry (force: true) recovers immediately and confirms deletion.
  const retried = await refreshChatMessage({ channelId: "ch-1", id: "m-transient" }, { force: true });
  assert.equal(retried, "deleted");
  assert.equal(fetchCount, 2);
  clearChatFeedSessionCache();
});

test("frontend audit P0/P1 invariants hold across bootstrap, realtime, feed mutations, typing, thread composer, drive, panels, and link titles", () => {
  const bootstrapSource = readFileSync(new URL("../src/features/chat/channels/useChatBootstrapState.ts", import.meta.url), "utf8");
  const attentionSource = readFileSync(new URL("../src/state/contexts/AttentionRealtimeContext.tsx", import.meta.url), "utf8");
  const feedStateSource = readFileSync(new URL("../src/features/chat/feed/useChatFeedState.ts", import.meta.url), "utf8");
  const typingSource = readFileSync(new URL("../src/features/chat/feed/useChatTypingState.ts", import.meta.url), "utf8");
  const messageItemSource = readFileSync(new URL("../src/features/chat/feed/ChatMessageItem.tsx", import.meta.url), "utf8");
  const rightPanelSource = readFileSync(new URL("../src/features/chat/channels/ChatRightPanel.tsx", import.meta.url), "utf8");
  const threadPanelSource = readFileSync(new URL("../src/features/chat/feed/ChatThreadPanel.tsx", import.meta.url), "utf8");
  const mutationsSource = readFileSync(new URL("../src/features/chat/feed/useChatFeedMessageMutations.ts", import.meta.url), "utf8");
  const linkTitleSource = readFileSync(new URL("../src/features/chat/references/ChatWebLinkTitle.tsx", import.meta.url), "utf8");
  const drivePanelSource = readFileSync(new URL("../src/features/chat/channels/ChatDrivePanel.tsx", import.meta.url), "utf8");
  const panelStateSource = readFileSync(new URL("../src/features/chat/channels/useChatPanelState.ts", import.meta.url), "utf8");

  assert.match(bootstrapSource, /const sameTeam = bootstrapRef\.current\?\.teamId === data\.teamId;/);
  assert.match(bootstrapSource, /sameTeam\s*\?\s*mergeBootstrapChannels\(current, data\.channels, currentUserId\)\s*:\s*sortChannels\(data\.channels, currentUserId\)/);
  assert.match(bootstrapSource, /refreshChatUsers[\s\S]*isAuthSessionSnapshotCurrent\(authSession\)/);
  assert.match(attentionSource, /useRealtimeEvents\(\{[\s\S]*sessionKey: reconcilerSessionKey/);
  assert.match(feedStateSource, /getChatMessageContext\(\{[\s\S]*messageId: anchor\.messageId[\s\S]*catch \(error\)[\s\S]*\[403, 404, 410\]\.includes\(error\.status\)[\s\S]*publishChatUnavailableMessages\(channelId, \[anchor\.messageId\]/);
  assert.match(typingSource, /if \(items\.size === 0\) return items;/);
  assert.match(typingSource, /if \(!hasExpired\) return items;/);
  assert.match(messageItemSource, /usersByIdRef\.current = usersById;[\s\S]*draftFromStoredBody\(message\.body, usersByIdRef\.current\)[\s\S]*\}, \[editing, message\.body, message\.id\]\);/);
  assert.match(rightPanelSource, /<ChatThreadPanel[\s\S]*canWrite=\{props\.canWrite\}/);
  assert.match(threadPanelSource, /<ChatComposer[\s\S]*disabled=\{!canWrite\}/);
  assert.match(mutationsSource, /setHasOlderMessages\(snapshot\.hasOlderMessages\)/);
  assert.match(mutationsSource, /messages: base\.hasNewerMessages \? base\.messages : upsertChannelMessage\(base\.messages, message\)/);
  assert.match(mutationsSource, /prefetchChannelMessages[\s\S]*collectChatMessageProtectedFields[\s\S]*observeChatAuthoritativeMessages/);
  assert.doesNotMatch(linkTitleSource, /AbortSignal\.timeout/);
  assert.match(linkTitleSource, /timeoutMs: webLinkTitleTimeoutMs \+ 2_000/);
  assert.match(linkTitleSource, /registerChatSessionResetHandler/);
  assert.match(rightPanelSource, /<ChatDrivePanel\s+key=\{props\.channel\.id\}/);
  assert.match(drivePanelSource, /const \[sessionNodes, setSessionNodes\] = useState<DriveNode\[\]>\(\[\]\)/);
  assert.match(panelStateSource, /setActivePanel\("saved"\);\s*setCollectionResults\(\[\]\);/);
});
