import assert from "node:assert/strict";
import test from "node:test";
import {
  feedbackDailyDigestListHref,
  feedbackDailyDigestTargetId,
  feedbackServerMinimumPollIntervalMs,
  feedbackServerPollIntervalMs,
  formatFeedbackDailyDigestBody,
  shouldRunFeedbackDailyDigest,
  sortFeedbackDailyDigestItems,
} from "@orf/feedback-module/testing";

test("feedback daily digest becomes due at the configured local 08:00 boundary", () => {
  assert.deepEqual(shouldRunFeedbackDailyDigest({
    hour: 8,
    minute: 0,
    now: new Date("2026-08-05T00:00:00.000Z"),
    timeZone: "Asia/Shanghai",
  }), {
    due: true,
    localDate: "2026-08-05",
  });

  assert.deepEqual(shouldRunFeedbackDailyDigest({
    hour: 8,
    minute: 0,
    now: new Date("2026-08-04T23:59:00.000Z"),
    timeZone: "Asia/Shanghai",
  }), {
    due: false,
    localDate: "2026-08-05",
  });
});

test("feedback server poll interval keeps database polling above the module minimum", () => {
  assert.equal(
    feedbackServerPollIntervalMs({ configuredPollIntervalMs: 1, defaultPollIntervalMs: 60_000 }),
    feedbackServerMinimumPollIntervalMs,
  );
  assert.equal(
    feedbackServerPollIntervalMs({ configuredPollIntervalMs: 60_000, defaultPollIntervalMs: 30_000 }),
    60_000,
  );
  assert.equal(
    feedbackServerPollIntervalMs({ defaultPollIntervalMs: 30_000 }),
    30_000,
  );
});

test("feedback daily digest target id is unique by date and assignee inside the team boundary", () => {
  assert.equal(
    feedbackDailyDigestTargetId("user-1", "2026-08-05"),
    "feedback-daily-digest:user-1:2026-08-05",
  );
});

test("feedback daily digest list href uses the feedback route contribution link contract", () => {
  assert.equal(
    feedbackDailyDigestListHref("user 1"),
    "/feedback?assignee=user+1&sort=priority&view=assigned",
  );
});

test("feedback daily digest sorts by priority then oldest update and formats feedback links", () => {
  const items = sortFeedbackDailyDigestItems([
    { id: "fb-none", priority: null, title: "待排期", updatedAt: "2026-08-01" },
    { id: "fb-low", priority: "p3", title: "低优先级", updatedAt: "2026-08-03" },
    { id: "fb-high-new", priority: "p1", title: "高优先级新", updatedAt: "2026-08-04" },
    { id: "fb-high-old", priority: "p1", title: "高优先级旧", updatedAt: "2026-08-01" },
  ]);

  assert.deepEqual(items.map((item) => item.id), ["fb-high-old", "fb-high-new", "fb-low", "fb-none"]);
  assert.equal(formatFeedbackDailyDigestBody({
    items,
  }), [
    "你有 4 条待处理反馈。",
    "1. [P1] [高优先级旧](/feedback/fb-high-old)",
    "2. [P1] [高优先级新](/feedback/fb-high-new)",
    "3. [P3] [低优先级](/feedback/fb-low)",
    "4. [未设置] [待排期](/feedback/fb-none)",
  ].join("\n"));
});

test("feedback daily digest keeps two digit ordered list markers in the markdown source", () => {
  const body = formatFeedbackDailyDigestBody({
    items: Array.from({ length: 22 }, (_, index) => ({
      id: `fb-${String(index + 1).padStart(2, "0")}`,
      priority: "p2",
      title: `反馈标题 ${index + 1}`,
      updatedAt: `2026-08-${String(index + 1).padStart(2, "0")}`,
    })),
  });

  assert.match(body, /^10\. \[P2\] \[反馈标题 10\]\(\/feedback\/fb-10\)$/m);
  assert.match(body, /^20\. \[P2\] \[反馈标题 20\]\(\/feedback\/fb-20\)$/m);
  assert.doesNotMatch(body, /^0\. \[P2\]/m);
  assert.match(body, /^还有 2 条未展开。$/m);
});
