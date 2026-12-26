import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { canCreateTeamFeedback, canImportExportTeamFeedback } from "@orf/feedback-module/contracts";
import {
  emptyFeedbackFollowUpDraft,
  feedbackFollowUpDraftHasCommand,
  submitFeedbackFollowUpForTesting,
} from "@orf/feedback-module/testing";
import type { OrfUser } from "../src/types/orf";

test("feedback creation follows the active-user frontend gate", () => {
  assert.equal(canCreateTeamFeedback(user({ id: "member-1", role: "member" })), true);
  assert.equal(canCreateTeamFeedback(user({ id: "admin-1", role: "admin" })), true);
  assert.equal(canCreateTeamFeedback(user({ id: "disabled-1", role: "member", status: "disabled" })), false);
  assert.equal(canCreateTeamFeedback(user({ id: "pending-1", role: "member", status: "pending" })), false);
  assert.equal(canCreateTeamFeedback(null), false);
  for (const authLinked of [false, undefined]) {
    const unlinked = { ...user({ id: "integration", role: "admin" }), authLinked };
    assert.equal(canCreateTeamFeedback(unlinked), false);
    assert.equal(canImportExportTeamFeedback(unlinked), false);
  }
  assert.equal(canImportExportTeamFeedback(user({ id: "member-1", role: "member" })), true);
});

test("feedback follow-up sends comment, lifecycle, and assignee through one endpoint", async (t) => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ body: string | null; method: string; url: string }> = [];

  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({
      body: typeof init?.body === "string" ? init.body : null,
      method: init?.method ?? "GET",
      url: String(input),
    });
    return new Response(null, { status: 204 });
  }) as typeof fetch;

  const body = {
    expectedVersion: 7,
    comment: { body: "已分配并开始处理。" },
    assigneeUserId: "user-2",
    transition: { type: "start" as const },
  };
  await submitFeedbackFollowUpForTesting("feedback 1", body);

  assert.deepEqual(requests, [{
    body: JSON.stringify(body),
    method: "POST",
    url: "/api/feedback/feedback%201/follow-ups",
  }]);
});

test("feedback follow-up command state is the single display fact for composer controls", () => {
  const emptyDraft = emptyFeedbackFollowUpDraft();
  assert.equal(feedbackFollowUpDraftHasCommand({ draft: emptyDraft, hasAssigneeChange: false }), false);
  assert.equal(feedbackFollowUpDraftHasCommand({ draft: emptyDraft, hasAssigneeChange: true }), true);
  assert.equal(
    feedbackFollowUpDraftHasCommand({
      draft: { ...emptyDraft, lifecycle: "submit_verification" },
      hasAssigneeChange: false,
    }),
    true,
  );

  const pageSource = readFileSync(new URL("../modules/feedback/src/web/pages/FeedbackIssuePage.tsx", import.meta.url), "utf8");
  const cssSource = readFileSync(new URL("../modules/feedback/src/web/feedback.css", import.meta.url), "utf8");

  assert.match(pageSource, /feedbackFollowUpDraftHasCommand/);
  assert.match(pageSource, /data-follow-up-command-active=\{hasFollowUpCommand \? "true" : "false"\}/);
  assert.match(cssSource, /\[data-follow-up-command-active="true"\]/);
  assert.match(cssSource, /:not\(\[data-follow-up-command-active="true"\]\):not\(:focus-within\):not\(:has\(\.orf-rich-text-editor-content:not\(:placeholder-shown\)\)\)/);
});

test("feedback follow-up keeps the comment UnitOfWork active until target commit finishes", () => {
  const repositorySource = readFileSync(new URL("../server/modules/comments/repository.ts", import.meta.url), "utf8");

  assert.doesNotMatch(repositorySource, /return finish\(/);
  assert.match(repositorySource, /return await finish\(null\)/);
  assert.match(repositorySource, /return await finish\(\{\s*body,/);
});

function user(input: Pick<OrfUser, "id" | "role"> & Partial<Pick<OrfUser, "status">>): OrfUser {
  return {
    authLinked: true,
    email: `${input.id}@example.com`,
    id: input.id,
    name: input.id,
    role: input.role,
    status: input.status ?? "active",
  };
}
