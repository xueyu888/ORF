import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  computeChatFeedScrollTopForAnchor,
  isChatFeedAnchorAtBottom,
  resolveChatFeedAnchorForLayoutToggle,
  resolveChatFeedProtectedMessageIdForAnchor,
  resolveChatFeedScrolledAwayFromLatest,
  resolveChatFeedViewportModeAfterLayoutToggle,
  restoreChatFeedScrollAnchor,
} from "../src/features/chat/feed/chatFeedScroll";
import {
  chatFeedSessionSnapshots,
  clearChatFeedSessionCache,
  invalidateChatFeedPreviews,
} from "../src/features/chat/feed/chatFeedSessionCache";
import {
  createFeedSnapshot,
  mergePositionedFeedTail,
  reconcileFeedLatestWindow,
  replaceFeedMessages,
  resolveChatFeedPositionSettleTail,
} from "../src/features/chat/feed/chatModels";
import { selectChatReadThroughCandidate } from "../src/features/chat/feed/chatReadObserver";
import {
  chatLayoutBlockAttribute,
  chatLayoutToggleAttribute,
  classifyChatScrollEvent,
  hasRecentChatScrollUserIntent,
  hasUserDisplacedPendingScroll,
  isChatLayoutCollapseToggle,
  isChatLayoutToggleElement,
  resolveClampedPendingScrollBaseline,
  shouldIgnoreChatScrollKeyForTarget,
  shouldRecordChatFeedReadingPosition,
} from "../src/features/chat/feed/chatScrollController";
import type { ChatMessage } from "../src/types/orf";

function mockElement(
  ElementCtor: new () => object,
  input: {
    attributes?: Record<string, string>;
    disabled?: boolean;
    selectorMatches?: readonly string[];
  },
) {
  const attrs = input.attributes ?? {};
  const matchedSelectors = new Set(input.selectorMatches ?? []);
  const element = Object.assign(new ElementCtor(), {
    closest(selector: string) {
      for (const token of selector.split(",").map((part) => part.trim())) {
        if (matchedSelectors.has(token)) return element;
      }
      return null;
    },
    getAttribute(name: string) {
      return name in attrs ? attrs[name] : null;
    },
    matches(selector: string) {
      if (selector === ":disabled") return Boolean(input.disabled);
      return matchedSelectors.has(selector);
    },
  });
  return element;
}

function makeMessage(id: string, createdAt: string, authorUserId = "user-author"): ChatMessage {
  return {
    attachments: [],
    authorName: "成员",
    authorUserId,
    body: `消息 ${id}`,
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

test("history distance uses hysteresis and never overrides following or a pending latest scroll", () => {
  const browsing = { mode: "browsingHistory", latestScrollPending: false } as const;
  let previouslyAway = false;
  for (const [distanceFromBottom, expected] of [[180, false], [181, true], [180, true], [49, true], [48, false], [90, false]] as const) {
    previouslyAway = resolveChatFeedScrolledAwayFromLatest({ ...browsing, distanceFromBottom, previouslyAway });
    assert.equal(previouslyAway, expected);
  }
  const away = { ...browsing, distanceFromBottom: 500, previouslyAway: true };
  assert.equal(resolveChatFeedScrolledAwayFromLatest({ ...away, mode: "followingLatest" }), false);
  assert.equal(resolveChatFeedScrolledAwayFromLatest({ ...away, latestScrollPending: true }), false);
});

test("message side survives delivery and deletion, system actors stay left, and cards need no empty bubble", async () => {
  // The feedback contribution imported by the item normally gets this constant from Vite.
  const runtime = globalThis as typeof globalThis & { __ORF_CLIENT_VERSION__?: string };
  const original = runtime.__ORF_CLIENT_VERSION__;
  runtime.__ORF_CLIENT_VERSION__ ??= "test";
  const { ChatMessageItem } = await import("../src/features/chat/feed/ChatMessageItem").finally(() => {
    if (original === undefined) delete runtime.__ORF_CLIENT_VERSION__;
  });
  const noop = () => {};
  const render = (message: ChatMessage, currentUserId?: string) => renderToStaticMarkup(createElement(ChatMessageItem, {
    currentUserId, message, mentionableUsers: [], usersById: new Map(),
    onAttachmentPreview: noop, onCancelEdit: noop, onCopyLink: noop, onCopyMessage: noop,
    onDelete: noop, onEdit: noop, onReaction: noop, onSaveEdit: async () => {},
    renderReferenceCard: () => createElement("section", {}, "卡片"),
  }));
  const own = makeMessage("1", "2026-07-11T00:00:00.000Z", "me");
  const system = { ...own, source: "system" as const };
  for (const item of [own, ...["sending", "failed", "unconfirmed"].map((sendStatus) => ({ ...own, sendStatus }))]) {
    assert.match(render(item, "me"), /orf-chat-message-own.*data-chat-message-side="own"/);
  }
  assert.match(render({ ...own, deletedAt: own.createdAt }, "me"), /data-chat-message-side="own".*orf-chat-message-bubble orf-chat-message-deleted/);
  assert.match(render(own, "someone"), /orf-chat-message-other.*data-chat-message-side="other"/);
  assert.match(render(own), /data-chat-message-side="other"/);
  assert.match(render(system, "me"), /data-chat-message-side="other"/);
  assert.match(render({ ...system, system: { actorName: "本人", actorUserId: "me" } }, "me"), /data-chat-message-side="other".*系统事件/);
  const card = render({ ...own, body: "   " }, "me");
  assert.match(card, /<section>卡片<\/section>/);
  assert.doesNotMatch(card, /orf-chat-message-bubble/);
});

test("latest action stays outside the scrollport and compact spacing is independent of toolbar height", () => {
  const feed = readFileSync(new URL("../src/features/chat/feed/ChatMessageFeed.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("../src/styles/pages/chat.css", import.meta.url), "utf8");
  assert.match(feed, /className="orf-chat-feed-stage">\s*<div className="orf-chat-message-scroll" ref=\{scrollRef\}/);
  assert.match(feed, /<\/div>\s*\{canLoadLatest && \(\s*<button className="orf-chat-scroll-latest"/);
  assert.match(css, /\.orf-chat-scroll-latest \{\s*position: absolute/);
  assert.match(css, /\.orf-chat-message-compact \{\s*margin-top: var\(--orf-chat-compact-gap\);\s*padding-block: var\(--orf-chat-compact-py\)/);
  assert.doesNotMatch(css, /margin-top:[^;]*--orf-chat-action-lift|\.orf-chat-message(?:-compact)? \{[^}]*min-height: var\(--orf-touch-target-size\)/);
});

test("chat scroll controller classifies programmatic scrolls as their own source", () => {
  const source = classifyChatScrollEvent({
    activelyViewed: true,
    now: 1_000,
    programmatic: true,
    userIntentUntil: 0,
  });

  assert.equal(source, "programmatic");
  assert.equal(shouldRecordChatFeedReadingPosition(source), false);
});

test("chat scroll controller treats hidden-window scroll events as ambient", () => {
  const source = classifyChatScrollEvent({
    activelyViewed: false,
    now: 1_000,
    programmatic: false,
    userIntentUntil: 0,
  });

  assert.equal(source, "ambient");
  assert.equal(shouldRecordChatFeedReadingPosition(source), false);
});

test("chat scroll controller treats active scroll events without user intent as ambient", () => {
  const source = classifyChatScrollEvent({
    activelyViewed: true,
    now: 1_000,
    programmatic: false,
    userIntentUntil: 0,
  });

  assert.equal(source, "ambient");
  assert.equal(shouldRecordChatFeedReadingPosition(source), false);
});

test("chat scroll controller accepts scroll events with explicit user intent", () => {
  assert.equal(hasRecentChatScrollUserIntent(1_000, 1_200), true);

  const source = classifyChatScrollEvent({
    activelyViewed: true,
    now: 1_000,
    programmatic: false,
    userIntentUntil: 1_200,
  });

  assert.equal(source, "user");
  assert.equal(shouldRecordChatFeedReadingPosition(source), true);
});

test("chat scroll controller expires old user intent", () => {
  assert.equal(hasRecentChatScrollUserIntent(1_201, 1_200), false);

  const source = classifyChatScrollEvent({
    activelyViewed: true,
    now: 1_201,
    programmatic: false,
    userIntentUntil: 1_200,
  });

  assert.equal(source, "ambient");
  assert.equal(shouldRecordChatFeedReadingPosition(source), false);
});

test("chat scroll keyboard filter ignores Space on interactive toggles but allows Space scrolling on plain links", (t) => {
  const previousElement = globalThis.Element;
  class FakeElement {}
  globalThis.Element = FakeElement as unknown as typeof Element;
  t.after(() => {
    globalThis.Element = previousElement;
  });

  const makeTarget = (config: Parameters<typeof mockElement>[1]) =>
    mockElement(FakeElement, config) as unknown as EventTarget;

  const plainLink = makeTarget({ selectorMatches: ["a"] });
  const button = makeTarget({ selectorMatches: ["button"] });
  const radioOption = makeTarget({ selectorMatches: ["[role='radio']"] });
  const expandToggle = makeTarget({
    attributes: { [chatLayoutToggleAttribute]: "expand" },
    selectorMatches: [`[${chatLayoutToggleAttribute}="expand"]`, `[${chatLayoutToggleAttribute}='expand']`],
  });
  const collapseToggle = makeTarget({
    attributes: { [chatLayoutToggleAttribute]: "collapse" },
    selectorMatches: [`[${chatLayoutToggleAttribute}="collapse"]`, `[${chatLayoutToggleAttribute}='collapse']`],
  });
  const disabledToggle = makeTarget({
    attributes: { [chatLayoutToggleAttribute]: "collapse" },
    disabled: true,
    selectorMatches: [`[${chatLayoutToggleAttribute}="collapse"]`],
  });
  const textInput = makeTarget({ selectorMatches: ["input"] });

  // Plain links still scroll the feed on Space / Shift+Space.
  assert.equal(shouldIgnoreChatScrollKeyForTarget(" ", plainLink), false);
  // Buttons, radios and layout toggles consume Space instead of scrolling.
  assert.equal(shouldIgnoreChatScrollKeyForTarget(" ", button), true);
  assert.equal(shouldIgnoreChatScrollKeyForTarget(" ", radioOption), true);
  assert.equal(shouldIgnoreChatScrollKeyForTarget(" ", expandToggle), true);
  assert.equal(shouldIgnoreChatScrollKeyForTarget("ArrowDown", button), false);
  assert.equal(shouldIgnoreChatScrollKeyForTarget("ArrowDown", textInput), true);

  assert.equal(isChatLayoutToggleElement(expandToggle), expandToggle);
  assert.equal(isChatLayoutCollapseToggle(expandToggle as unknown as Element), false);
  assert.equal(isChatLayoutToggleElement(collapseToggle), collapseToggle);
  assert.equal(isChatLayoutCollapseToggle(collapseToggle as unknown as Element), true);
  assert.equal(isChatLayoutToggleElement(disabledToggle), null);
});

test("chat layout toggle anchor preserves visible message position and rescues off-screen collapsed tops", () => {
  // Expanding keeps exact message position whether its top is visible or slightly above viewport.
  assert.deepEqual(
    resolveChatFeedAnchorForLayoutToggle({
      messageId: "msg-5",
      offsetTop: 240,
      wasExpanded: false,
    }),
    { messageId: "msg-5", offsetTop: 240 },
  );
  assert.deepEqual(
    resolveChatFeedAnchorForLayoutToggle({
      messageId: "msg-5",
      offsetTop: -40,
      wasExpanded: false,
    }),
    { messageId: "msg-5", offsetTop: -40 },
  );

  // Collapsing keeps exact position when the collapsible block top is visible.
  assert.deepEqual(
    resolveChatFeedAnchorForLayoutToggle({
      messageId: "msg-5",
      offsetTop: 180,
      wasExpanded: true,
    }),
    { messageId: "msg-5", offsetTop: 180 },
  );

  // Collapsing a tall message whose top scrolled above viewport brings its top cleanly into view.
  assert.deepEqual(
    resolveChatFeedAnchorForLayoutToggle({
      messageId: "msg-5",
      offsetTop: -800,
      wasExpanded: true,
    }),
    { messageId: "msg-5", offsetTop: 16 },
  );

  // Collapsing a reference card inside a tall message keeps the card in place if the card top is visible.
  assert.deepEqual(
    resolveChatFeedAnchorForLayoutToggle({
      blockOffsetTop: 200,
      messageId: "msg-5",
      offsetTop: -800,
      wasExpanded: true,
    }),
    { messageId: "msg-5", offsetTop: -800 },
  );

  // Collapsing a tall reference card whose own top scrolled off-screen brings the card top to 16px.
  assert.deepEqual(
    resolveChatFeedAnchorForLayoutToggle({
      blockOffsetTop: -600,
      messageId: "msg-5",
      offsetTop: -1400,
      wasExpanded: true,
    }),
    { messageId: "msg-5", offsetTop: -784 },
  );
});

test("chat layout toggle viewport mode preserves single-screen followingLatest without promoting browsingHistory", () => {
  assert.equal(
    resolveChatFeedViewportModeAfterLayoutToggle({
      clientHeight: 800,
      modeBeforeToggle: "followingLatest",
      scrollHeight: 520,
    }),
    "followingLatest",
  );
  assert.equal(
    resolveChatFeedViewportModeAfterLayoutToggle({
      clientHeight: 800,
      modeBeforeToggle: "followingLatest",
      scrollHeight: 1400,
    }),
    "browsingHistory",
  );
  assert.equal(
    resolveChatFeedViewportModeAfterLayoutToggle({
      clientHeight: 800,
      modeBeforeToggle: "browsingHistory",
      scrollHeight: 520,
    }),
    "browsingHistory",
  );
  assert.equal(
    resolveChatFeedViewportModeAfterLayoutToggle({
      clientHeight: 800,
      modeBeforeToggle: "browsingHistory",
      scrollHeight: 1400,
    }),
    "browsingHistory",
  );
});

test("collapsing a tall earlier message restores scrollTop and keeps off-screen unread messages unread once settled", () => {
  // Simulate msg-5 at y=2000..2260 after collapsing from 1500px; unread msg-last sits at y=3744..3800.
  // Before anchor restore, browser temporarily clamped scrollTop to 3000 (bottom), exposing msg-last.
  const scrollContainer = {
    clientHeight: 800,
    getBoundingClientRect: () => ({ bottom: 800, height: 800, left: 0, right: 400, top: 0, width: 400 }),
    querySelectorAll: () => [
      {
        dataset: { chatMessageId: "msg-5" },
        getBoundingClientRect: () => ({
          bottom: 2260 - scrollContainer.scrollTop,
          height: 260,
          left: 0,
          right: 400,
          top: 2000 - scrollContainer.scrollTop,
          width: 400,
        }),
      },
      {
        dataset: { chatMessageId: "msg-last" },
        getBoundingClientRect: () => ({
          bottom: 3800 - scrollContainer.scrollTop,
          height: 56,
          left: 0,
          right: 400,
          top: 3744 - scrollContainer.scrollTop,
          width: 400,
        }),
      },
    ],
    scrollHeight: 3800,
    scrollTo: ({ top }: { top: number }) => {
      scrollContainer.scrollTop = top;
    },
    scrollTop: 3000,
    style: { scrollBehavior: "" },
  };
  const messages = [
    makeMessage("msg-5", "2026-07-11T00:05:00.000Z"),
    makeMessage("msg-last", "2026-07-11T00:06:00.000Z"),
  ];
  const unreadAnchor = {
    channelId: "channel-1",
    lastReadAt: "2026-07-11T00:05:00.000Z",
    lastReadMessageId: "msg-5",
    mainMentionCount: 0,
    manuallyUnread: false,
    mentionCount: 0,
    threadMentionCount: 0,
    threadUnreadCount: 0,
    unreadCount: 1,
  };

  // At the transient clamped bottom, sampling WOULD falsely mark msg-last read (why toggle gating is required).
  const transientRead = selectChatReadThroughCandidate({
    container: scrollContainer as unknown as HTMLElement,
    currentUserId: "user-reader",
    hasNewerMessages: false,
    messages,
    unreadAnchor,
  });
  assert.equal(transientRead?.coversAllMainUnread, true);

  // After restoring the toggle anchor, msg-last is off-screen again and must not be marked read.
  const anchor = resolveChatFeedAnchorForLayoutToggle({
    messageId: "msg-5",
    offsetTop: -1400,
    wasExpanded: true,
  });
  // Before restore runs, computing scrollTop for the pending anchor already yields 1984 instead of clamped 3000.
  assert.equal(computeChatFeedScrollTopForAnchor(scrollContainer as unknown as HTMLElement, anchor), 1984);
  assert.equal(restoreChatFeedScrollAnchor(scrollContainer as unknown as HTMLElement, anchor), true);
  assert.equal(scrollContainer.scrollTop, 1984);

  const settledRead = selectChatReadThroughCandidate({
    container: scrollContainer as unknown as HTMLElement,
    currentUserId: "user-reader",
    hasNewerMessages: false,
    messages,
    unreadAnchor,
  });
  assert.equal(settledRead, null);

  // If a late background edit above msg-5 shrinks layout by 400px right before settlement,
  // browser clamps scrollTop; computeChatFeedScrollTopForAnchor detects the drift (364 vs 104)
  // so settlement re-restores instead of releasing protection early.
  const driftedContainer = {
    clientHeight: 800,
    getBoundingClientRect: () => ({ bottom: 800, height: 800, left: 0, right: 400, top: 0, width: 400 }),
    querySelectorAll: () => [
      {
        dataset: { chatMessageId: "msg-5" },
        getBoundingClientRect: () => ({
          bottom: 380 - driftedContainer.scrollTop,
          height: 260,
          left: 0,
          right: 400,
          top: 120 - driftedContainer.scrollTop,
          width: 400,
        }),
      },
    ],
    scrollHeight: 1164,
    scrollTo: ({ top }: { top: number }) => {
      driftedContainer.scrollTop = top;
    },
    scrollTop: 364,
    style: { scrollBehavior: "" },
  };
  assert.equal(computeChatFeedScrollTopForAnchor(driftedContainer as unknown as HTMLElement, anchor), 104);
  assert.equal(restoreChatFeedScrollAnchor(driftedContainer as unknown as HTMLElement, anchor), true);
  assert.equal(driftedContainer.scrollTop, 104);
});

test("hasUserDisplacedPendingScroll ignores consecutive browser clamps while allowing genuine reverse and tiny bottom scrolls", () => {
  assert.equal(resolveClampedPendingScrollBaseline(undefined, 3000, 800), undefined);
  assert.equal(resolveClampedPendingScrollBaseline(2244, 2944, 800), 2144);

  // Double browser clamp: 3400 -> 2244, pointerdown records 2244, concurrent edit shrinks maxScrollTop to 2144.
  assert.equal(
    hasUserDisplacedPendingScroll({
      clientHeight: 800,
      expectedScrollTop: undefined,
      firstUserInputScrollTop: 2244,
      previousScrollTop: 2244,
      scrollHeight: 2944,
      scrollTop: 2144,
    }),
    false,
  );

  // Genuine upward scroll after pointerdown (even while maxScrollTop shrank to 2144) is recognized as user displacement.
  assert.equal(
    hasUserDisplacedPendingScroll({
      clientHeight: 800,
      expectedScrollTop: undefined,
      firstUserInputScrollTop: 2244,
      previousScrollTop: 2244,
      scrollHeight: 2944,
      scrollTop: 2000,
    }),
    true,
  );

  // Post-restore 2px expand + immediate downward wheel to physical bottom (maxScrollTop = 2498) hands over to user.
  assert.equal(
    hasUserDisplacedPendingScroll({
      clientHeight: 500,
      expectedScrollTop: 2496,
      firstUserInputScrollTop: 2496,
      previousScrollTop: 2496,
      scrollHeight: 2998,
      scrollTop: 2498,
    }),
    true,
  );

  // Sub-pixel rounding jitter (< 1px) near bottom does not falsely interrupt programmatic restore.
  assert.equal(
    hasUserDisplacedPendingScroll({
      clientHeight: 500,
      expectedScrollTop: 2496,
      firstUserInputScrollTop: 2496,
      previousScrollTop: 2496,
      scrollHeight: 2998,
      scrollTop: 2496.5,
    }),
    false,
  );

  // Post-restore browser clamp when content below shrinks is not misclassified as user scroll.
  assert.equal(
    hasUserDisplacedPendingScroll({
      clientHeight: 800,
      expectedScrollTop: 1984,
      firstUserInputScrollTop: 1984,
      previousScrollTop: 1984,
      scrollHeight: 2700,
      scrollTop: 1900,
    }),
    false,
  );
});

test("resolveChatFeedProtectedMessageIdForAnchor protects the earliest visible preceding message required for offset preservation", () => {
  const mkContainer = (items: Array<{ bottom: number; id: string; top: number }>) => ({
    querySelectorAll: () => items.map((item) => ({
      dataset: { chatMessageId: item.id },
      getBoundingClientRect: () => ({
        bottom: item.bottom,
        height: item.bottom - item.top,
        left: 0,
        right: 400,
        top: item.top,
        width: 400,
      }),
    })),
  }) as unknown as HTMLElement;

  // msg-1 spans -250..170 above viewport top; msg-2 starts at +170. Keeping msg-2 at +170 requires protecting msg-1.
  const expandedContainer = mkContainer([
    { bottom: 170, id: "msg-1", top: -250 },
    { bottom: 320, id: "msg-2", top: 170 },
  ]);
  assert.equal(
    resolveChatFeedProtectedMessageIdForAnchor(expandedContainer, { messageId: "msg-2", offsetTop: 170 }),
    "msg-1",
  );

  // Rescuing tall msg-2 from -800 to +16 needs msg-1 above it covering the 16px band.
  const rescuedContainer = mkContainer([
    { bottom: -800, id: "msg-1", top: -1100 },
    { bottom: 400, id: "msg-2", top: -800 },
  ]);
  assert.equal(
    resolveChatFeedProtectedMessageIdForAnchor(rescuedContainer, { messageId: "msg-2", offsetTop: 16 }),
    "msg-1",
  );

  // When offsetTop <= 0 or target is the first message, protecting the target itself suffices.
  assert.equal(
    resolveChatFeedProtectedMessageIdForAnchor(expandedContainer, { messageId: "msg-2", offsetTop: -40 }),
    "msg-2",
  );
  assert.equal(
    resolveChatFeedProtectedMessageIdForAnchor(expandedContainer, { messageId: "msg-1", offsetTop: 16 }),
    "msg-1",
  );
});

test("reconcileFeedLatestWindow stages newer tail and preserves overlapping metadata updates when protecting an anchored message", () => {
  const mkTimestamp = (index: number) => new Date(Date.UTC(2026, 6, 11, 0, 0, index)).toISOString();
  const initialMessages = Array.from({ length: 320 }, (_, i) => makeMessage(`msg-${i + 1}`, mkTimestamp(i + 1)));
  const current = createFeedSnapshot({
    hasNewerMessages: false,
    hasOlderMessages: true,
    latestPageSyncedMessageAt: initialMessages.at(-1)?.createdAt ?? null,
    messages: initialMessages,
    visiblePageSyncedThroughAt: initialMessages.at(-1)?.createdAt ?? null,
    windowKind: "latest",
  });
  const msg320Updated: ChatMessage = {
    ...initialMessages[319],
    pinnedAt: "2026-07-11T00:10:00.000Z",
    pinnedBy: "user-admin",
    reactions: [{ count: 1, emojiName: "thumbsup", reactedByCurrentUser: true, userIds: ["user-admin"] }],
  };
  const latestWithTwoNew = [
    ...initialMessages.slice(-79, -1),
    msg320Updated,
    makeMessage("msg-321", mkTimestamp(321)),
    makeMessage("msg-322", mkTimestamp(322)),
  ];

  // Protecting msg-1 (needed to keep msg-2 at +170px) preserves visible window AND updates overlapping msg-320 metadata.
  const preserved = reconcileFeedLatestWindow(current, latestWithTwoNew, 80, {
    protectedMessageId: "msg-1",
  });
  assert.equal(preserved.mergedIntoVisibleWindow, false);
  assert.equal(preserved.snapshot.messages.some((item) => item.id === "msg-1"), true);
  assert.equal(preserved.snapshot.hasNewerMessages, true);
  assert.equal(preserved.snapshot.latestWindowMessages.some((item) => item.id === "msg-322"), true);
  const visibleMsg320 = preserved.snapshot.messages.find((item) => item.id === "msg-320");
  assert.equal(visibleMsg320?.pinnedAt, "2026-07-11T00:10:00.000Z");
  assert.equal(visibleMsg320?.reactions.length, 1);

  // Protecting msg-3 (which survives the 2-message trim) still merges cleanly into the visible window.
  const merged = reconcileFeedLatestWindow(current, latestWithTwoNew, 80, {
    protectedMessageId: "msg-3",
  });
  assert.equal(merged.mergedIntoVisibleWindow, true);
  assert.equal(merged.snapshot.messages.some((item) => item.id === "msg-3"), true);
  assert.equal(merged.snapshot.messages.some((item) => item.id === "msg-322"), true);
});

test("chat layout toggles opt into viewport anchor preservation and keep viewportModeRef single-writer", () => {
  const messageItemSource = readFileSync(new URL("../src/features/chat/feed/ChatMessageItem.tsx", import.meta.url), "utf8");
  const referenceCardSource = readFileSync(new URL("../src/features/chat/references/ChatReferenceCard.tsx", import.meta.url), "utf8");
  const pollCardSource = readFileSync(new URL("../src/features/chat/polls/ChatPollCard.tsx", import.meta.url), "utf8");
  const stickinessSource = readFileSync(new URL("../src/features/chat/feed/useChatLatestScrollStickiness.ts", import.meta.url), "utf8");

  assert.match(messageItemSource, new RegExp(`aria-expanded=\\{expanded\\}[\\s\\S]*${chatLayoutToggleAttribute}=\\{expanded \\? "collapse" : "expand"\\}`));
  assert.match(referenceCardSource, new RegExp(`aria-expanded=\\{expanded\\}[\\s\\S]*${chatLayoutToggleAttribute}=\\{expanded \\? "collapse" : "expand"\\}`));
  assert.match(referenceCardSource, new RegExp(`${chatLayoutBlockAttribute}="true"`));
  assert.match(pollCardSource, new RegExp(`${chatLayoutBlockAttribute}="true"`));
  assert.match(pollCardSource, new RegExp(`${chatLayoutToggleAttribute}="expand"`));
  assert.match(pollCardSource, new RegExp(`${chatLayoutToggleAttribute}="collapse"`));
  // All viewportModeRef writes must go through setViewportMode (single writer).
  assert.equal(stickinessSource.match(/viewportModeRef\.current\s*=(?!=)/g)?.length, 1);
});

test("resolveChatFeedPositionSettleTail restores followingLatest when a live tail arrives during bottom-aligned unread settle", () => {
  const mkTimestamp = (index: number) => new Date(Date.UTC(2026, 6, 11, 0, 0, index)).toISOString();
  const baseMessages = Array.from({ length: 12 }, (_, i) => makeMessage(`msg-${i + 1}`, mkTimestamp(i + 1)));
  const unreadWindow = replaceFeedMessages(undefined, baseMessages, 80, {
    hasNewerMessages: false,
    hasOlderMessages: false,
    windowKind: "unread",
  });
  const followUp = makeMessage("msg-13", mkTimestamp(13));
  // Live SSE reconciliation arrives during the 240ms settle window while pendingPositioning is active.
  const deferredDuringSettle = reconcileFeedLatestWindow(unreadWindow, [...baseMessages, followUp], 80, {
    hasOlderMessages: false,
    preserveVisibleWindow: true,
  });
  assert.equal(deferredDuringSettle.mergedIntoVisibleWindow, false);
  assert.equal(deferredDuringSettle.snapshot.hasNewerMessages, true);
  assert.equal(deferredDuringSettle.snapshot.latestWindowMessages.at(-1)?.id, "msg-13");

  // 1. Scenario 3c immediate-0ms: single-screen unread started at live tail, settled at strict bottom -> merge and follow latest.
  const immediateFollow = resolveChatFeedPositionSettleTail({
    allowFollowMergedTail: true,
    atBottom: true,
    interrupted: false,
    protectedMessageId: "msg-8",
    snapshot: deferredDuringSettle.snapshot,
  });
  assert.equal(immediateFollow.outcome, "followed");
  assert.equal(immediateFollow.shouldFollowLatest, true);
  assert.equal(immediateFollow.snapshot?.hasNewerMessages, false);
  assert.equal(immediateFollow.snapshot?.messages.at(-1)?.id, "msg-13");

  // 2. Multi-screen unread (not at bottom) -> merge tail quietly but keep browsingHistory anchored.
  const multiScreen = resolveChatFeedPositionSettleTail({
    allowFollowMergedTail: true,
    atBottom: false,
    interrupted: false,
    protectedMessageId: "msg-8",
    snapshot: deferredDuringSettle.snapshot,
  });
  assert.equal(multiScreen.outcome, "merged");
  assert.equal(multiScreen.shouldFollowLatest, false);
  assert.equal(multiScreen.snapshot?.messages.at(-1)?.id, "msg-13");

  // 3. User scrolled up during the 240ms settle window -> interrupted positioning must never jump to latest.
  const interrupted = resolveChatFeedPositionSettleTail({
    allowFollowMergedTail: true,
    atBottom: true,
    interrupted: true,
    protectedMessageId: "msg-8",
    snapshot: deferredDuringSettle.snapshot,
  });
  assert.equal(interrupted.outcome, "merged");
  assert.equal(interrupted.shouldFollowLatest, false);

  // 4. Historical context deep-link (started with hasNewerMessages=true -> allowFollowMergedTail=false)
  //    clamped to bottom of its partial window must keep its anchor instead of jumping to the newer tail.
  const historicalDeepLink = resolveChatFeedPositionSettleTail({
    allowFollowMergedTail: false,
    atBottom: true,
    interrupted: false,
    protectedMessageId: "msg-8",
    snapshot: deferredDuringSettle.snapshot,
  });
  assert.equal(historicalDeepLink.outcome, "merged");
  assert.equal(historicalDeepLink.shouldFollowLatest, false);

  // 5. Disjoint tail (e.g. >80 messages arrived during settle) cannot merge -> preserve gap and never follow latest.
  const disjointTail = Array.from({ length: 80 }, (_, i) => makeMessage(`msg-${i + 50}`, mkTimestamp(i + 50)));
  const deferredDisjoint = reconcileFeedLatestWindow(unreadWindow, disjointTail, 80, {
    hasOlderMessages: true,
    preserveVisibleWindow: true,
  });
  const disjointSettle = resolveChatFeedPositionSettleTail({
    allowFollowMergedTail: true,
    atBottom: true,
    interrupted: false,
    protectedMessageId: "msg-8",
    snapshot: deferredDisjoint.snapshot,
  });
  assert.equal(disjointSettle.outcome, "none");
  assert.equal(disjointSettle.shouldFollowLatest, false);
  assert.equal(disjointSettle.snapshot?.hasNewerMessages, true);

  // 6. Edit/reaction on existing tail message during settle also restores followingLatest cleanly.
  const editedTail = baseMessages.map((item) => (
    item.id === "msg-12" ? { ...item, body: "edited", editedAt: mkTimestamp(14), updatedAt: mkTimestamp(14) } : item
  ));
  const deferredEdit = reconcileFeedLatestWindow(unreadWindow, editedTail, 80, {
    hasOlderMessages: false,
    preserveVisibleWindow: true,
  });
  const editSettle = resolveChatFeedPositionSettleTail({
    allowFollowMergedTail: true,
    atBottom: true,
    interrupted: false,
    protectedMessageId: "msg-8",
    snapshot: deferredEdit.snapshot,
  });
  assert.equal(editSettle.outcome, "followed");
  assert.equal(editSettle.shouldFollowLatest, true);

  // 7. P1-1: Two consecutive realtime events spanning the 240ms settle window (2nd event clears syncedAt)
  //    must NOT promote stale tail without syncedAt, and MUST return outcome="deferred" so the next
  //    authoritative tail reconcile re-evaluates bottom-follow cleanly.
  const invalidatedDuringSettle = { ...deferredDuringSettle.snapshot, syncedAt: undefined };
  const deferredForSecondEvent = resolveChatFeedPositionSettleTail({
    allowFollowMergedTail: true,
    atBottom: true,
    interrupted: false,
    protectedMessageId: "msg-8",
    snapshot: invalidatedDuringSettle,
  });
  assert.equal(deferredForSecondEvent.outcome, "deferred");
  assert.equal(deferredForSecondEvent.shouldFollowLatest, false);
  assert.equal(deferredForSecondEvent.snapshot?.hasNewerMessages, true);
  // User interruption or non-bottom or historical deep-link never defers bottom-follow.
  assert.equal(
    resolveChatFeedPositionSettleTail({
      allowFollowMergedTail: true,
      atBottom: true,
      interrupted: true,
      protectedMessageId: "msg-8",
      snapshot: invalidatedDuringSettle,
    }).outcome,
    "none",
  );
  assert.equal(
    resolveChatFeedPositionSettleTail({
      allowFollowMergedTail: false,
      atBottom: true,
      interrupted: false,
      protectedMessageId: "msg-8",
      snapshot: invalidatedDuringSettle,
    }).outcome,
    "none",
  );

  // 8. P1-2: Late authoritative context arriving behind an already verified full-page latest tail
  //    preserves latestPageSyncedMessageAt/Id so follow-up merge stays promotable without losing newer messages.
  const verifiedLatestWithFollowUp = replaceFeedMessages(undefined, [...baseMessages, followUp], 80, {
    hasNewerMessages: false,
    hasOlderMessages: false,
    windowKind: "latest",
  });
  const lateContextBehindVerifiedTail = replaceFeedMessages(verifiedLatestWithFollowUp, baseMessages, 80, {
    hasNewerMessages: false,
    hasOlderMessages: false,
    windowKind: "context",
  });
  assert.equal(lateContextBehindVerifiedTail.hasNewerMessages, true);
  assert.equal(lateContextBehindVerifiedTail.latestWindowMessages.at(-1)?.id, "msg-13");
  assert.equal(lateContextBehindVerifiedTail.latestPageSyncedMessageId, "msg-13");
  const settledAfterLateContext = resolveChatFeedPositionSettleTail({
    allowFollowMergedTail: true,
    atBottom: true,
    interrupted: false,
    protectedMessageId: "msg-8",
    snapshot: lateContextBehindVerifiedTail,
  });
  assert.equal(settledAfterLateContext.outcome, "followed");
  assert.equal(settledAfterLateContext.shouldFollowLatest, true);
  assert.equal(settledAfterLateContext.snapshot?.messages.at(-1)?.id, "msg-13");
  assert.equal(settledAfterLateContext.snapshot?.hasNewerMessages, false);

  // Source wiring invariants for P1-1 deferred follow-latest and P1-2 silent preview restore revision binding.
  const feedStateSource = readFileSync(new URL("../src/features/chat/feed/useChatFeedState.ts", import.meta.url), "utf8");
  const anchorControllerSource = readFileSync(new URL("../src/features/chat/feed/useChatFeedAnchorController.ts", import.meta.url), "utf8");
  assert.match(feedStateSource, /pendingDeferredFollowLatestRef/);
  assert.match(feedStateSource, /awaitingAuthoritativeRestoreOpen/);
  assert.match(feedStateSource, /isPreview: true,\s*viewportRevision: openStartViewport\.revision/);
  assert.match(anchorControllerSource, /if \(options\.isPreview && !interrupted\) return false;/);

  // 9. R14 P1-1: Silent preview restore at strict bottom on live tail still restores followingLatest
  //    even when the authoritative context response ALREADY includes the new message (001-007).
  const createAnchorDom = (scrollTop: number, scrollHeight: number, clientHeight: number, rowTops: Record<string, number>) => {
    const rows = Object.entries(rowTops).map(([id, top]) => ({
      dataset: { chatMessageId: id },
      getBoundingClientRect: () => ({ top: top - scrollTop }),
    }));
    return {
      clientHeight,
      getBoundingClientRect: () => ({ top: 0 }),
      querySelector: (selector: string) => {
        const match = /data-chat-message-id="([^"]+)"/.exec(selector);
        return match ? (rows.find((row) => row.dataset.chatMessageId === match[1]) ?? null) : null;
      },
      querySelectorAll: () => rows,
      scrollHeight,
      scrollTop,
    } as unknown as HTMLElement;
  };
  assert.equal(
    isChatFeedAnchorAtBottom(
      createAnchorDom(0, 1000, 600, { "msg-1": 0, "msg-6": 400 }),
      { messageId: "msg-6", offsetTop: 0 },
      1,
    ),
    true,
  );
  assert.equal(
    isChatFeedAnchorAtBottom(
      createAnchorDom(0, 1000, 600, { "msg-1": 0, "msg-6": 400 }),
      { messageId: "msg-1", offsetTop: 0 },
      1,
    ),
    false,
  );
  const contextIncludingFollowUp = replaceFeedMessages(
    deferredDuringSettle.snapshot,
    [...baseMessages, followUp],
    80,
    { hasNewerMessages: false, hasOlderMessages: false, windowKind: "context" },
  );
  assert.equal(contextIncludingFollowUp.latestWindowMessages.length, 0);
  assert.equal(contextIncludingFollowUp.hasNewerMessages, false);
  const settledFromPreReplaceBottom = resolveChatFeedPositionSettleTail({
    allowFollowMergedTail: true,
    atBottom: true,
    interrupted: false,
    protectedMessageId: "msg-12",
    snapshot: contextIncludingFollowUp,
  });
  assert.equal(settledFromPreReplaceBottom.outcome, "none");
  assert.equal(settledFromPreReplaceBottom.shouldFollowLatest, true);

  // 10. R14 P1-2: Stale context response returning after delete invalidation must NEVER re-authorize
  //     the invalidated deferred background tail (latestWindowSynced stays false until a fresh reconcile).
  clearChatFeedSessionCache();
  chatFeedSessionSnapshots().set("ch-r14-p1-2", deferredDuringSettle.snapshot);
  invalidateChatFeedPreviews(["ch-r14-p1-2"]);
  const invalidatedSnapshot = chatFeedSessionSnapshots().get("ch-r14-p1-2")!;
  assert.equal(invalidatedSnapshot.syncedAt, undefined);
  assert.equal(invalidatedSnapshot.latestWindowSynced, false);

  const olderContextAfterInvalidation = replaceFeedMessages(invalidatedSnapshot, baseMessages, 80, {
    hasNewerMessages: false,
    hasOlderMessages: false,
    windowKind: "context",
  });
  assert.ok(olderContextAfterInvalidation.syncedAt);
  assert.equal(olderContextAfterInvalidation.latestWindowSynced, false);
  assert.equal(olderContextAfterInvalidation.latestWindowMessages.at(-1)?.id, "msg-13");
  assert.equal(mergePositionedFeedTail(olderContextAfterInvalidation), olderContextAfterInvalidation);
  const deferredInvalidatedTail = resolveChatFeedPositionSettleTail({
    allowFollowMergedTail: true,
    atBottom: true,
    interrupted: false,
    protectedMessageId: "msg-12",
    snapshot: olderContextAfterInvalidation,
  });
  assert.equal(deferredInvalidatedTail.outcome, "deferred");
  assert.equal(deferredInvalidatedTail.shouldFollowLatest, false);
  // Even a second stale context must not resurrect latestWindowSynced.
  const secondOlderContext = replaceFeedMessages(olderContextAfterInvalidation, baseMessages, 80, {
    hasNewerMessages: false,
    hasOlderMessages: false,
    windowKind: "context",
  });
  assert.equal(secondOlderContext.latestWindowSynced, false);
  assert.equal(mergePositionedFeedTail(secondOlderContext), secondOlderContext);
  // Only a subsequent authoritative latest reconcile (e.g. confirming msg-13 deleted) restores promotability.
  const deletedFollowUp: ChatMessage = {
    ...followUp,
    body: "",
    deletedAt: mkTimestamp(14),
    updatedAt: mkTimestamp(14),
  };
  const authoritativeReconcile = reconcileFeedLatestWindow(secondOlderContext, [...baseMessages, deletedFollowUp], 80, {
    hasOlderMessages: false,
    preserveVisibleWindow: false,
  });
  assert.equal(authoritativeReconcile.mergedIntoVisibleWindow, true);
  assert.equal(authoritativeReconcile.snapshot.messages.at(-1)?.deletedAt, mkTimestamp(14));
  clearChatFeedSessionCache();

  // 11. R14 P1-3 & P2-1 invariants: cold-start unread upgrade preserves user scroll-up anchor,
  //     and evicted unread positioning target settles immediately instead of waiting 10s.
  assert.match(feedStateSource, /previewPositionedAtLiveBottom/);
  assert.match(feedStateSource, /userBrowsedDuringUnreadLoad/);
  assert.match(feedStateSource, /viewportRevision: openStartViewport\.revision/);
  assert.match(anchorControllerSource, /!messages\.some\(\(message\) => message\.id === targetMessageId\)/);
});

test("image attachment filename caption CSS does not bleed padding into the error card", () => {
  const css = readFileSync(new URL("../src/styles/pages/chat.css", import.meta.url), "utf8");
  assert.doesNotMatch(css, /(?:^|\n)\.orf-chat-image-attachment span\b/);
  assert.match(css, /button\.orf-chat-image-attachment > span \{\s*padding: 6px 8px;\s*font-size: var\(--orf-text-xs\);\s*\}/);
});
