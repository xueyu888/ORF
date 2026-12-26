import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { canCreateTeamFeedback, canImportExportTeamFeedback } from "@orf/feedback-module/contracts";
import {
  createComposedIssue,
  createFeedbackCommand,
  getChatDraft,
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

  const pageSource = readFileSync(new URL("../modules/feedback/src/web/IssueDiscussion.tsx", import.meta.url), "utf8");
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

test("聊天转问题默认只保留来源，复制正文、复制附件、回发均单独确认", async (t) => {
  const sourceRef = { kind: "chat_message", messageId: "msg-1", channelId: "private" };
  const originalFetch = globalThis.fetch;
  const requests: FormData[] = [];
  let fileReads = 0;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (url, init) => {
    if (url === "/api/chat/messages/msg-1/issue-draft") {
      return Response.json({
        sourceRef,
        source: { authorName: "报告人", rootMessageId: "topic-1" },
        draft: {
          description: "敏感正文 ![附件名](orf-attachment:source-1)",
          attachments: [{ id: "source-1", fileName: "附件名", fileSize: 3, mimeType: "text/plain" }],
        },
      });
    }
    if (url === "/api/chat/attachments/source-1/content") {
      fileReads++;
      return new Response("abc");
    }
    assert.equal(url, "/api/feedback");
    assert.ok(init?.body instanceof FormData);
    requests.push(init.body);
    return Response.json({ feedbackId: "fb-44", issueKey: "ORF-44" });
  };

  const signal = new AbortController().signal;
  const source = await getChatDraft("msg-1", signal);
  const draft = { requestId: "1".repeat(32), description: "人工描述", causeCategories: ["技术问题"], title: "问题" };
  await createComposedIssue(draft, signal, { source, copyText: false, copyFiles: false, postBack: false });
  assert.deepEqual(JSON.parse(String(requests[0].get("sourceRef"))), sourceRef);
  assert.equal(requests[0].get("requestId"), draft.requestId);
  assert.equal(requests[0].get("description"), draft.description);
  assert.equal(requests[0].has("postBackToChannel"), false);
  assert.equal(requests[0].has("attachment:chat-0"), false);
  assert.equal(fileReads, 0);
  await createComposedIssue(draft, signal, { source, copyText: true, copyFiles: false, postBack: true });
  assert.equal(requests[1].get("description"), "人工描述\n\n敏感正文");
  assert.equal(requests[1].get("postBackToChannel"), "true");
  assert.equal(fileReads, 0);
  await createComposedIssue(draft, signal, { source, copyText: false, copyFiles: true, postBack: false });
  assert.equal(fileReads, 1);
  assert.equal(requests[2].get("description"), draft.description);
  const file = requests[2].get("attachment:chat-0");
  assert.ok(file instanceof File);
  assert.equal(await file.text(), "abc");
});

test("新建问题重试按团队、用户和请求 ID 去重，回发失败与暂存附件不重复写入", async () => {
  const inserted = new Set<string>();
  const cleaned: string[] = [];
  const broadcasts: string[] = [];
  const posts: string[] = [];
  const events: string[] = [];
  let preparing = 0;
  let authorized = true;
  const actor = {
    authLinked: true, id: "user-1", name: "创建人", role: "member", status: "active",
    scope: { storageScopeId: "team-1" },
  } as const;
  const database = {
    select(fields: Record<string, unknown>) {
      return { from: () => ({ where: async () => "issueNumber" in fields ? [{ issueNumber: 44 }] : [] }) };
    },
    insert() {
      return {
        values(row: { id: string; activityType?: string }) {
          if (row.activityType) events.push(row.activityType);
          return {
            onConflictDoUpdate() {},
            onConflictDoNothing() {
              return { returning() {
                if (inserted.has(row.id)) return [];
                inserted.add(row.id);
                return [{ issueNumber: 44 }];
              } };
            },
          };
        },
      };
    },
    transaction(run: (tx: unknown) => unknown) { return run(database); },
  };
  const ports = {
    database,
    limits: { async readReportAttachmentMaxBytes() { return 100; } },
    userDirectory: {
      async listActiveMembers({ storageScopeId }: { storageScopeId: string }, _tx: unknown, ids: string[]) {
        return ids.map((id) => ({ ...actor, id, teamId: storageScopeId }));
      },
      async getActiveAdminUserIds() { return []; },
      async getActiveMemberUserIdsByIds(_scope: unknown, ids: string[]) { return ids; },
    },
    reportAttachments: {
      async prepareReport({ description }: { description: string }) {
        const id = `file-${++preparing}`;
        const attachments = [{ id, objectKey: id, fileName: id, fileSize: 10, mimeType: "image/png" }];
        return { status: "ok", report: { description, attachments } };
      },
      async deletePrepared(files: { id: string }[]) { cleaned.push(...files.map((file) => file.id)); },
    },
    realtime: { async publishFeedbackChanged({ feedbackId }: { feedbackId: string }) { broadcasts.push(feedbackId); } },
    chat: {
      async readSource() { return authorized; },
      async postBack(_scope: unknown, _userId: string, _source: unknown, issueKey: string) {
        posts.push(issueKey);
        throw new Error("频道已关闭");
      },
    },
  } as unknown as Parameters<typeof createFeedbackCommand>[0];
  const input = {
    requestId: "a".repeat(32), title: "标题", description: "说明", causeCategories: ["体验问题"],
    createIntent: "personal", postBackToChannel: true,
    sourceRef: { kind: "chat_message", channelId: "private", messageId: "msg" },
  } as const;
  const [first, retry] = await Promise.all([createFeedbackCommand(ports, input, actor), createFeedbackCommand(ports, input, actor)]);
  assert.equal(first.status, "ok");
  assert.equal(retry.status, "ok");
  assert.match(first.postBackWarning || "", /问题已创建/);
  assert.equal(retry.replayed, true);
  assert.equal(first.feedbackId, retry.feedbackId);
  assert.deepEqual(events, ["feedback.created"]);
  assert.deepEqual(posts, ["ORF-44"]);
  assert.deepEqual(broadcasts, [first.feedbackId]);
  assert.deepEqual(cleaned, ["file-2"]);
  await createFeedbackCommand(ports, input, { ...actor, id: "user-2" });
  await createFeedbackCommand(ports, input, { ...actor, scope: { storageScopeId: "team-2" } });
  await createFeedbackCommand(ports, { ...input, requestId: "b".repeat(32) }, actor);
  assert.equal(inserted.size, 4);
  authorized = false;
  assert.deepEqual(await createFeedbackCommand(ports, input, actor), { status: "forbidden" });
  assert.equal(preparing, 5);
});
