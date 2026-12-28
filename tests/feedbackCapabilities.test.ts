import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { canCreateTeamFeedback, canImportExportTeamFeedback } from "@orf/feedback-module/contracts";
import {
  applyFeedbackAssignment,
  applyIssueOptimisticWrites,
  beginIssueCommentRequest,
  bulkActionPatch,
  clearIssueCommentDraftIfMatches,
  clearIssueCommentRequestId,
  clearIssueWriteQueue,
  completeIssueCommentRequest,
  createComposedIssue,
  createFeedbackCommand,
  deriveFeedbackCapabilities,
  enqueueIssueWrite,
  feedbackActorFixture,
  feedbackEntityFixture,
  finishIssueCommentRequest,
  getCachedIssueDetail,
  getChatDraft,
  getOrCreateIssueCommentRequestId,
  initialIssueState,
  invalidateCachedIssue,
  isIssueCommentRequestInFlight,
  isIssueContentDraftCompatible,
  patchCachedIssueAtVersion,
  readIssueCommentDraft,
  runSerializedBulkWrite,
  runSerializedIssueWrite,
  setCachedIssueDetail,
  submitFeedbackFollowUpForTesting,
  subscribeIssueCommentDraft,
  undoLabelChange,
  undoMetadata,
  writeIssueCommentDraft,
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
    return Response.json({ ok: true, changed: true, stage: "in_progress", version: 8 });
  }) as typeof fetch;

  const body = {
    expectedVersion: 7,
    comment: { body: "已分配并开始处理。" },
    assigneeUserId: "user-2",
    transition: { type: "start" as const },
  };
  const receipt = await submitFeedbackFollowUpForTesting("feedback 1", body);

  assert.equal(receipt.changed, true);
  assert.equal(receipt.version, 8);
  assert.deepEqual(requests, [{
    body: JSON.stringify(body),
    method: "POST",
    url: "/api/feedback/feedback%201/follow-ups",
  }]);
});

test("issue discussion is a pure comment composer without embedded follow-up controls and preserves drafts safely", () => {
  const discussionSource = readFileSync(new URL("../modules/feedback/src/web/IssueDiscussion.tsx", import.meta.url), "utf8");
  const draftStorageSource = readFileSync(new URL("../modules/feedback/src/web/model/commentDraftStorage.ts", import.meta.url), "utf8");

  assert.doesNotMatch(discussionSource, /FeedbackFollowUpControls/);
  assert.doesNotMatch(discussionSource, /feedbackFollowUpDraftHasCommand/);
  assert.doesNotMatch(discussionSource, /data-follow-up-command-active/);
  assert.match(discussionSource, /readIssueCommentDraft/);
  assert.match(discussionSource, /writeIssueCommentDraft/);
  assert.match(discussionSource, /completeIssueCommentRequest/);
  assert.match(draftStorageSource, /clearIssueCommentDraftIfMatches/);
  assert.match(draftStorageSource, /\bsessionStorage\b/);
});

test("Linear-native capabilities grant any active team member direct triage, assignment, and lifecycle access", () => {
  const member = feedbackActorFixture({ id: "member-1", role: "member" });
  const otherTeamMember = feedbackActorFixture({ id: "member-2", teamId: "team-2", role: "member" });

  const triageIssue = feedbackEntityFixture({ stage: "triage", teamAdopted: false, assigneeUserId: null });
  const triageCaps = deriveFeedbackCapabilities({ feedback: triageIssue, actor: member });
  assert.equal(triageCaps.canView, true);
  assert.equal(triageCaps.canAcceptTriage, true);
  assert.equal(triageCaps.canRejectTriage, true);
  assert.equal(triageCaps.canChangeAssignee, true);
  assert.equal(triageCaps.canEditReport, true);
  assert.equal(triageCaps.canSetPriority, true);

  const pendingIssue = feedbackEntityFixture({
    stage: "pending_verification",
    resolution: "resolved",
    assigneeUserId: "assignee-1",
    selfCloseEligible: false,
  });
  const pendingCaps = deriveFeedbackCapabilities({ feedback: pendingIssue, actor: member });
  assert.equal(pendingCaps.canAcceptVerification, true);
  assert.equal(pendingCaps.canRejectVerification, true);
  assert.equal(pendingCaps.canChangeAssignee, true);

  const reassigned = applyFeedbackAssignment(pendingIssue, member, "member-1");
  assert.equal(reassigned.ok, true);
  if (reassigned.ok) assert.equal(reassigned.value.assigneeUserId, "member-1");

  const openIssue = feedbackEntityFixture({ stage: "open", selfCloseEligible: false, assigneeUserId: "assignee-1" });
  assert.equal(deriveFeedbackCapabilities({ feedback: openIssue, actor: member }).canCompleteSelf, true);

  const crossTeamCaps = deriveFeedbackCapabilities({ feedback: triageIssue, actor: otherTeamMember });
  assert.equal(crossTeamCaps.canView, false);
  assert.equal(crossTeamCaps.canAcceptTriage, false);
  assert.equal(crossTeamCaps.canChangeAssignee, false);

  assert.equal(initialIssueState(member, undefined, null).stage, "open");
  assert.equal(initialIssueState(member, undefined, null, "triage").stage, "triage");
  assert.equal(initialIssueState(member, undefined, "member-1", "in_progress").assigneeUserId, "member-1");
});

test("createComposedIssue supports title-only creation and forwards stage and milestoneId cleanly", async (t) => {
  const originalFetch = globalThis.fetch;
  const requests: FormData[] = [];
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (url, init) => {
    assert.equal(url, "/api/feedback");
    assert.ok(init?.body instanceof FormData);
    requests.push(init.body);
    return Response.json({ feedbackId: "fb-99", issueKey: "ORF-99" });
  };

  const signal = new AbortController().signal;
  await createComposedIssue({ title: "一句话新建" }, signal);
  assert.equal(requests[0].get("title"), "一句话新建");
  assert.equal(requests[0].get("description"), "");
  assert.equal(requests[0].get("causeCategories"), "[]");
  assert.equal(requests[0].has("stage"), false);
  assert.equal(requests[0].has("createIntent"), false);
  assert.equal(requests[0].has("milestoneId"), false);

  await createComposedIssue({
    title: "指定阶段和里程碑",
    stage: "in_progress",
    projectId: "proj-1",
    milestoneId: "ms-1",
    assigneeUserId: "user-1",
  }, signal);
  assert.equal(requests[1].get("stage"), "in_progress");
  assert.equal(requests[1].get("projectId"), "proj-1");
  assert.equal(requests[1].get("milestoneId"), "ms-1");
  assert.equal(requests[1].get("assigneeUserId"), "user-1");
  assert.equal(requests[1].get("description"), "");
  assert.equal(requests[1].get("causeCategories"), "[]");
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

test("issueWriteQueue serializes rapid writes, chains versions, isolates rollbacks, and clears changed:false immediately", async (t) => {
  const userId = "user-queue-test";
  t.after(() => clearIssueWriteQueue(userId));

  const baseIssue = {
    ...feedbackEntityFixture({ id: "issue-q-1", version: 7, priority: "p2", assigneeUserId: null }),
    issueKey: "ORF-77",
    issueNumber: 77,
    title: "测试连续修改",
    description: "",
    causeCategories: [] as string[],
    startDate: null, dueDate: null,
    milestoneId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    lastActivitySequence: 1,
    lastSeenSequence: 1,
    unread: false,
    requiresAction: false,
    attachments: [],
    relations: [],
    externalLinks: [],
    capabilities: deriveFeedbackCapabilities({
      feedback: feedbackEntityFixture({ id: "issue-q-1", version: 7 }),
      actor: feedbackActorFixture({ id: userId }),
    }),
  };

  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const seenVersions: number[] = [];

  const op1 = enqueueIssueWrite({
    userId,
    issue: baseIssue,
    patch: (item) => ({ ...item, priority: "p0" }),
    execute: async (expectedVersion) => {
      seenVersions.push(expectedVersion);
      await firstGate;
      return { changed: true, stage: "open" as const, version: expectedVersion + 1 };
    },
  });

  const op2 = enqueueIssueWrite({
    userId,
    issue: baseIssue,
    patch: (item) => ({ ...item, assigneeUserId: "peer-1" }),
    execute: async (expectedVersion) => {
      seenVersions.push(expectedVersion);
      throw new Error("模拟第二次修改失败");
    },
  });

  const op3 = enqueueIssueWrite({
    userId,
    issue: baseIssue,
    patch: (item) => ({ ...item, dueDate: "2026-12-31" }),
    execute: async (expectedVersion) => {
      seenVersions.push(expectedVersion);
      return { changed: false, stage: "open" as const, version: expectedVersion };
    },
  });

  // All 3 optimistic patches are immediately layered while in flight.
  const mid = applyIssueOptimisticWrites(userId, baseIssue);
  assert.equal(mid.priority, "p0");
  assert.equal(mid.assigneeUserId, "peer-1");
  assert.equal(mid.dueDate, "2026-12-31");

  releaseFirst();
  const r1 = await op1;
  assert.equal(r1.version, 8);
  await assert.rejects(op2, /模拟第二次修改失败/);
  const r3 = await op3;
  assert.equal(r3.changed, false);
  assert.equal(r3.version, 8);

  // Op2 chained off Op1's confirmed version 8, and Op3 also received 8 (Op2 failed without bumping).
  assert.deepEqual(seenVersions, [7, 8, 8]);

  // On stale v7 base: Op1 stays active (untilVersion=8), Op2 rolled back cleanly, Op3 (changed:false) dropped immediately.
  const afterStale = applyIssueOptimisticWrites(userId, baseIssue);
  assert.equal(afterStale.priority, "p0");
  assert.equal(afterStale.assigneeUserId, null);
  assert.equal(afterStale.dueDate, null);

  // Once server v8 arrives, Op1 is skipped cleanly so fresh server fields are never shadowed.
  const serverV8 = { ...baseIssue, version: 8, priority: "p0" as const, unread: true };
  assert.equal(applyIssueOptimisticWrites(userId, serverV8), serverV8);
});

test("clearIssueCommentDraftIfMatches clears identical drafts and preserves newer in-flight typing", () => {
  const scope = { teamId: "team-1", userId: "user-draft-1", feedbackId: "fb-1", channel: "internal" as const };
  writeIssueCommentDraft(scope, "第一条评论");
  assert.equal(readIssueCommentDraft(scope), "第一条评论");

  // User starts typing a second comment while first submit is in flight.
  writeIssueCommentDraft(scope, "第二条正在输入的评论");
  assert.equal(clearIssueCommentDraftIfMatches(scope, "第一条评论"), false);
  assert.equal(readIssueCommentDraft(scope), "第二条正在输入的评论");

  // Submitting the matching body clears it cleanly.
  assert.equal(clearIssueCommentDraftIfMatches(scope, "  第二条正在输入的评论  "), true);
  assert.equal(readIssueCommentDraft(scope), "");

  writeIssueCommentDraft(scope, "上传后的评论");
  const failed = beginIssueCommentRequest(scope, "上传后的评论")!;
  finishIssueCommentRequest(scope, failed);
  assert.equal(readIssueCommentDraft(scope), "上传后的评论");
  const retry = beginIssueCommentRequest(scope, "上传后的评论")!;
  assert.equal(completeIssueCommentRequest(scope, retry, "上传后的评论"), true);
  assert.equal(readIssueCommentDraft(scope), "");

  // GitLab comment clientRequestId persists across component unmounts for identical text and rotates on edit.
  const glScope = { teamId: "team-1", userId: "user-draft-1", feedbackId: "fb-1", channel: "gitlab" as const };
  writeIssueCommentDraft(glScope, "发送给 GitLab 的回复");
  const reqId1 = getOrCreateIssueCommentRequestId(glScope, "发送给 GitLab 的回复");
  assert.equal(getOrCreateIssueCommentRequestId(glScope, "  发送给 GitLab 的回复  "), reqId1);
  writeIssueCommentDraft(glScope, "修改后的回复");
  const reqId2 = getOrCreateIssueCommentRequestId(glScope, "修改后的回复");
  assert.notEqual(reqId2, reqId1);
  clearIssueCommentRequestId(glScope, reqId1); // wrong id must not clear reqId2
  assert.equal(getOrCreateIssueCommentRequestId(glScope, "修改后的回复"), reqId2);
  clearIssueCommentRequestId(glScope, reqId2);
  assert.notEqual(getOrCreateIssueCommentRequestId(glScope, "修改后的回复"), reqId2);
  clearIssueCommentRequestId(glScope);

  // Subscribable lifecycle: unmount/remount sees inFlight & receives clear notification on completion.
  const liveScope = { teamId: "team-1", userId: "user-draft-2", feedbackId: "fb-2", channel: "gitlab" as const };
  let notified = 0;
  const unsub = subscribeIssueCommentDraft(liveScope, () => { notified += 1; });
  writeIssueCommentDraft(liveScope, "评论A");
  const inFlightId = beginIssueCommentRequest(liveScope, "评论A");
  assert.ok(inFlightId);
  assert.equal(isIssueCommentRequestInFlight(liveScope), true);
  assert.equal(beginIssueCommentRequest(liveScope, "评论A"), null); // blocks duplicate send while in flight
  assert.equal(completeIssueCommentRequest(liveScope, inFlightId, "评论A"), true);
  assert.equal(isIssueCommentRequestInFlight(liveScope), false);
  assert.equal(readIssueCommentDraft(liveScope), "");
  assert.ok(notified >= 2);

  // A -> B -> A while req1 is in flight: old req1 completion must NOT clear new draft A or req2.
  writeIssueCommentDraft(liveScope, "评论A");
  const req1 = beginIssueCommentRequest(liveScope, "评论A")!;
  writeIssueCommentDraft(liveScope, "评论B");
  writeIssueCommentDraft(liveScope, "评论A");
  assert.equal(completeIssueCommentRequest(liveScope, req1, "评论A"), false);
  assert.equal(readIssueCommentDraft(liveScope), "评论A");
  finishIssueCommentRequest(liveScope, req1);
  unsub();
  clearIssueCommentDraftIfMatches(liveScope, "评论A");
});

test("a receipt releases claimed uploads from a newer session draft even after leaving the issue", () => {
  const scope = { teamId: "team", userId: "user", feedbackId: "file-race", channel: "internal" as const };
  const file = "![甲](orf-attachment:submitted)";
  const newer = "下一条 ![乙](orf-attachment:new) 和示例 `" + file + "`";
  writeIssueCommentDraft(scope, file);
  const id = beginIssueCommentRequest(scope, file)!;
  writeIssueCommentDraft(scope, file + newer);
  assert.equal(completeIssueCommentRequest(scope, id, file), false);
  assert.equal(readIssueCommentDraft(scope), newer);
  assert.equal(isIssueCommentRequestInFlight(scope), false);
  clearIssueCommentDraftIfMatches(scope, newer);
});

test("patchCachedIssueAtVersion patches exact versions, invalidates stale caches, and skips newer caches", (t) => {
  const userId = "user-cache-ver-test";
  t.after(() => invalidateCachedIssue(userId));
  const makeDetail = (version: number, description: string, priority: "p0" | "p2" = "p2") => ({
    comments: [],
    projects: [],
    users: [],
    feedback: [{
      ...feedbackEntityFixture({ id: "issue-c-1", version, priority }),
      issueKey: "ORF-88",
      issueNumber: 88,
      title: "缓存版本校验",
      description,
      causeCategories: [],
      startDate: null, dueDate: null,
      milestoneId: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      lastActivitySequence: 1,
      lastSeenSequence: 1,
      unread: false,
      requiresAction: false,
      attachments: [],
      relations: [],
      externalLinks: [],
      capabilities: deriveFeedbackCapabilities({
        feedback: feedbackEntityFixture({ id: "issue-c-1", version }),
        actor: feedbackActorFixture({ id: userId }),
      }),
    }],
  });

  // 1. Stale v5 cache receiving v6->v7 receipt MUST invalidate rather than stamp v5 body as v7.
  setCachedIssueDetail(userId, "ORF-88", makeDetail(5, "旧正文v5"));
  patchCachedIssueAtVersion(userId, "issue-c-1", 6, 7, (item) => ({ ...item, priority: "p0" }));
  assert.equal(getCachedIssueDetail(userId, "ORF-88"), undefined);

  // 2. Exact v6 cache receiving v6->v7 receipt patches cleanly to v7.
  setCachedIssueDetail(userId, "ORF-88", makeDetail(6, "正文v6"));
  patchCachedIssueAtVersion(userId, "issue-c-1", 6, 7, (item) => ({ ...item, priority: "p0" }));
  const updated = getCachedIssueDetail(userId, "ORF-88");
  assert.equal(updated?.feedback[0]?.version, 7);
  assert.equal(updated?.feedback[0]?.priority, "p0");
  assert.equal(updated?.feedback[0]?.description, "正文v6");

  // 3. Newer v8 cache receiving late v6->v7 receipt is untouched.
  setCachedIssueDetail(userId, "ORF-88", makeDetail(8, "最新正文v8", "p2"));
  patchCachedIssueAtVersion(userId, "issue-c-1", 6, 7, (item) => ({ ...item, priority: "p0" }));
  const newer = getCachedIssueDetail(userId, "ORF-88");
  assert.equal(newer?.feedback[0]?.version, 8);
  assert.equal(newer?.feedback[0]?.priority, "p2");
});

test("shared write queue serializes title, property, and bulk edits while preserving external conflict protection", async (t) => {
  const userId = "user-shared-queue-test";
  t.after(() => clearIssueWriteQueue(userId));
  const issue = {
    ...feedbackEntityFixture({ id: "issue-s-1", version: 7, priority: "p2" }),
    issueKey: "ORF-99",
    issueNumber: 99,
    title: "标题",
    description: "",
    causeCategories: [] as string[],
    startDate: null, dueDate: null,
    milestoneId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    lastActivitySequence: 1,
    lastSeenSequence: 1,
    unread: false,
    requiresAction: false,
    attachments: [],
    relations: [],
    externalLinks: [],
    capabilities: deriveFeedbackCapabilities({
      feedback: feedbackEntityFixture({ id: "issue-s-1", version: 7 }),
      actor: feedbackActorFixture({ id: userId }),
    }),
  };

  let releaseProp!: () => void;
  const propGate = new Promise<void>((resolve) => { releaseProp = resolve; });
  const order: string[] = [];

  // Own non-content property write (7 -> 8) followed by title save started at v7 (chains 8 -> 9) followed by bulk edit (chains 9 -> 10).
  const p1 = enqueueIssueWrite({
    userId,
    issue,
    patch: (item) => ({ ...item, priority: "p1" }),
    execute: async (v) => {
      order.push(`prop:${v}`);
      await propGate;
      return { changed: true, stage: "open" as const, version: v + 1 };
    },
  });
  const p2 = runSerializedIssueWrite({
    userId,
    issueId: issue.id,
    issueKey: issue.issueKey,
    baseVersion: 7,
    kind: "content",
    execute: async (v) => {
      order.push(`title:${v}`);
      return { changed: true, stage: "open" as const, version: v + 1 };
    },
  });
  const p3 = runSerializedBulkWrite({
    userId,
    items: [{ id: issue.id, version: 7 }],
    execute: async (items) => {
      order.push(`bulk:${items[0].expectedVersion}`);
      const next = items[0].expectedVersion + 1;
      return { succeeded: [{ id: issue.id, changed: true, version: next }] };
    },
  });

  releaseProp();
  await Promise.all([p1, p2, p3]);
  assert.deepEqual(order, ["prop:7", "title:8", "bulk:9"]);

  // Stale v7 title draft (from before v8->v9 title write) stays protected at v7.
  assert.equal(isIssueContentDraftCompatible(userId, issue.id, 7, 10), false);
  let staleDraftVersion = -1;
  await runSerializedIssueWrite({
    userId,
    issueId: issue.id,
    baseVersion: 7,
    kind: "content",
    execute: async (v) => {
      staleDraftVersion = v;
      return { changed: false, stage: "open" as const, version: v };
    },
  });
  assert.equal(staleDraftVersion, 7);

  // New draft started at v9 (after title v8->v9) CAN advance across subsequent local bulk property edit (v9->v10).
  assert.equal(isIssueContentDraftCompatible(userId, issue.id, 9, 10), true);
  let freshDraftVersion = -1;
  await runSerializedIssueWrite({
    userId,
    issueId: issue.id,
    baseVersion: 9,
    kind: "content",
    execute: async (v) => {
      freshDraftVersion = v;
      return { changed: true, stage: "open" as const, version: v + 1 };
    },
  });
  assert.equal(freshDraftVersion, 10);

  // External version jump beyond local span (e.g. v12) is NOT compatible.
  assert.equal(isIssueContentDraftCompatible(userId, issue.id, 11, 12), false);

  // Lagging detail view (currentVersion=10 < locally confirmed draftVersion=11) MUST stay compatible,
  // whereas an unconfirmed future draftVersion=12 stays incompatible.
  assert.equal(isIssueContentDraftCompatible(userId, issue.id, 11, 10), true);
  assert.equal(isIssueContentDraftCompatible(userId, issue.id, 12, 10), false);
});

test("enqueueIssueWrite exposes true confirmedBefore for undo after a failed earlier edit and keeps active versions beyond 250 bulk items", async (t) => {
  const userId = "user-undo-bulk-test";
  t.after(() => clearIssueWriteQueue(userId));
  const makeIssue = (id: string, version: number, priority: "p0" | "p1" | "p2" = "p2") => ({
    ...feedbackEntityFixture({ id, version, priority }),
    issueKey: `ORF-${id}`,
    issueNumber: 1,
    title: "测试",
    description: "",
    causeCategories: [] as string[],
    startDate: null, dueDate: null,
    milestoneId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    lastActivitySequence: 1,
    lastSeenSequence: 1,
    unread: false,
    requiresAction: false,
    attachments: [],
    relations: [],
    externalLinks: [],
    capabilities: deriveFeedbackCapabilities({
      feedback: feedbackEntityFixture({ id, version }),
      actor: feedbackActorFixture({ id: userId }),
    }),
  });

  // 1. Original p2; Op1 (->p0) fails; Op2 (->p1) receives optimistic p0 view but confirmedBefore MUST be p2.
  const raw = makeIssue("undo-1", 3, "p2");
  let releaseOp1!: () => void;
  const gate1 = new Promise<void>((resolve) => { releaseOp1 = resolve; });
  const op1 = enqueueIssueWrite({
    userId,
    issue: raw,
    patch: (item) => ({ ...item, priority: "p0" }),
    execute: async () => {
      await gate1;
      throw new Error("p0 failed");
    },
  });
  const optimisticAfterOp1 = applyIssueOptimisticWrites(userId, raw);
  assert.equal(optimisticAfterOp1.priority, "p0");
  let confirmedBeforePriority: string | null = null;
  const op2 = enqueueIssueWrite({
    userId,
    issue: optimisticAfterOp1,
    patch: (item) => ({ ...item, priority: "p1" }),
    execute: async (v, confirmedBefore) => {
      confirmedBeforePriority = confirmedBefore?.priority ?? null;
      return { changed: true, stage: "open" as const, version: v + 1 };
    },
  });
  releaseOp1();
  await assert.rejects(op1, /p0 failed/);
  await op2;
  assert.equal(confirmedBeforePriority, "p2");

  // 1b. Original P2 -> bulk P0 (v1->v2) -> single P1 before list refresh -> confirmedBefore MUST be P0.
  const bulkRaw = makeIssue("undo-bulk", 1, "p2");
  await runSerializedBulkWrite({
    userId,
    items: [{ id: bulkRaw.id, version: 1 }],
    patch: bulkActionPatch({ type: "setPriority", priority: "p0" }),
    execute: async (resolved) => ({
      succeeded: resolved.map((item) => ({ id: item.id, changed: true, version: item.expectedVersion + 1 })),
    }),
  });
  let afterBulkBefore: string | null = null;
  await enqueueIssueWrite({
    userId,
    issue: bulkRaw,
    patch: (item) => ({ ...item, priority: "p1" }),
    execute: async (v, confirmedBefore) => {
      afterBulkBefore = confirmedBefore?.priority ?? null;
      return { changed: true, stage: "open" as const, version: v + 1 };
    },
  });
  assert.equal(afterBulkBefore, "p0");

  // 1c. Original P2 -> single P1 (v1->v2) -> exact undoMetadata back to P2 (v2->v3) -> single P3 -> confirmedBefore MUST be P2.
  const undoChainRaw = makeIssue("undo-chain", 1, "p2");
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = (async () => Response.json({ ok: true, changed: true, stage: "open", version: 3 })) as typeof fetch;
  await enqueueIssueWrite({
    userId,
    issue: undoChainRaw,
    patch: (item) => ({ ...item, priority: "p1" }),
    execute: async (v) => ({ changed: true, stage: "open" as const, version: v + 1 }),
  });
  assert.equal(await undoMetadata(undoChainRaw.id, { expectedVersion: 2, priority: "p2" }, userId), "已撤销");
  let afterUndoBefore: string | null = null;
  await enqueueIssueWrite({
    userId,
    issue: undoChainRaw,
    patch: (item) => ({ ...item, priority: "p3" }),
    execute: async (v, confirmedBefore) => {
      afterUndoBefore = confirmedBefore?.priority ?? null;
      return { changed: true, stage: "open" as const, version: v + 1 };
    },
  });
  assert.equal(afterUndoBefore, "p2");

  // 1d. Unmodeled intermediate write without patch MUST return confirmedBefore=null so stale Undo is never offered.
  const unmodeledRaw = makeIssue("undo-gap", 1, "p2");
  await runSerializedIssueWrite({
    userId,
    issueId: unmodeledRaw.id,
    baseVersion: 1,
    kind: "content",
    execute: async (v) => ({ changed: true, stage: "open" as const, version: v + 1 }),
  });
  let afterGapBefore: unknown = "unset";
  await enqueueIssueWrite({
    userId,
    issue: unmodeledRaw,
    patch: (item) => ({ ...item, priority: "p0" }),
    execute: async (v, confirmedBefore) => {
      afterGapBefore = confirmedBefore;
      return { changed: true, stage: "open" as const, version: v + 1 };
    },
  });
  assert.equal(afterGapBefore, null);

  // 2. Bulk 251 items (v1->v2) with queued follow-up on first item must NOT evict item 0's v2.
  const bulkItems = Array.from({ length: 251 }, (_, i) => ({ id: `b-${String(i).padStart(3, "0")}`, version: 1 }));
  let releaseBulk!: () => void;
  const bulkGate = new Promise<void>((resolve) => { releaseBulk = resolve; });
  const bulkPromise = runSerializedBulkWrite({
    userId,
    items: bulkItems,
    execute: async (resolved) => {
      await bulkGate;
      return { succeeded: resolved.map((item) => ({ id: item.id, changed: true, version: item.expectedVersion + 1 })) };
    },
  });
  let followUpVersion = -1;
  const followUp = enqueueIssueWrite({
    userId,
    issue: makeIssue(bulkItems[0].id, 1),
    patch: (item) => ({ ...item, priority: "p0" }),
    execute: async (v) => {
      followUpVersion = v;
      return { changed: true, stage: "open" as const, version: v + 1 };
    },
  });
  releaseBulk();
  await Promise.all([bulkPromise, followUp]);
  assert.equal(followUpVersion, 2);
});

test("undoLabelChange uses incremental bulk labelChange with exact expectedVersion", async (t) => {
  const originalFetch = globalThis.fetch;
  const payloads: unknown[] = [];
  t.after(() => {
    globalThis.fetch = originalFetch;
    clearIssueWriteQueue("user-undo-label");
  });
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    payloads.push(JSON.parse(String(init?.body ?? "{}")));
    return Response.json({
      results: [{ id: "fb-lbl", ok: true, changed: true, stage: "open", version: 9 }],
      succeeded: [{ id: "fb-lbl", ok: true, changed: true, stage: "open", version: 9 }],
      failed: [],
    });
  }) as typeof fetch;

  const message = await undoLabelChange("fb-lbl", { type: "addLabel", label: "性能" }, 8, "user-undo-label");
  assert.equal(message, "已撤销");
  assert.deepEqual(payloads, [{
    items: [{ id: "fb-lbl", expectedVersion: 8 }],
    action: { type: "removeLabel", label: "性能" },
  }]);
});
