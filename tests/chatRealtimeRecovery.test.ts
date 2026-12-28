import assert from "node:assert/strict";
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
  createFeedSnapshot,
  promoteReconciledLatestWindow,
  reconcileFeedLatestWindow,
} from "../src/features/chat/chatModels";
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
  reduceRealtimeConnectionState,
  type ReconciliationState,
} from "../src/features/realtime/realtimeRecoveryModel";
import type { ChatMessage } from "../src/types/orf";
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
  assert.deepEqual(requests, ["1:connection", "1:realtime-event"]);
  releases.shift()?.();
  await waitForImmediate();
  assert.equal(coordinator.snapshot().status, "ready");
  coordinator.dispose();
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
  assert.deepEqual(chatRealtimeReconciliationScope("message.created"), {
    bootstrap: true,
    feed: true,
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
