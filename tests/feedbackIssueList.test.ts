import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { drizzle } from "drizzle-orm/node-postgres";
import Fastify from "fastify";
import pg from "pg";
import { matchRoutes } from "react-router-dom";
import {
  buildFeedbackIssueCurrentViewCsv,
  createFeedbackWebContribution, createFeedbackMultipartFieldsSchema,
  assignRanks, insertionIndex, rangeSelection, manualOrderInput, milestonesToClear, metadataPatch,
  inboxSelection, issueViewSummary,
  issueViewUrl, issueShortcut, activeFilters, changeFilter, clearFilters, workbenchLocation, withChanges, undoInput, undoMetadata,
  deriveFeedbackCapabilities,
  feedbackActorFixture,
  feedbackEntityFixture,
  feedbackIssueCsvExportFileName,
  feedbackIssueListFilterParamsFromPreferenceRecord,
  feedbackIssueListFilterPreferenceRecordFromSearchParams,
  feedbackIssueListFilterQueryFromSearchParams,
  feedbackIssueListPageQuery,
  feedbackIssueRelationSummaries,
  feedbackIssueTimelineEntries,
  feedbackTimelineRows,
  mergeFeedbackIssueListReadModelPages,
  parseStoredFeedbackIssueListFilterParams,
  registerFeedbackServerModule,
} from "@orf/feedback-module/testing";
import {
  buildFeedbackDashboardSummary,
  buildFeedbackIssueListProjection,
  buildFeedbackIssueListItems,
  createFeedbackBodySchema, feedbackBulkInputSchema, feedbackIssueListCursorFromText, feedbackIssueListCursorForFeedback,
  feedbackCreatePath,
  feedbackIssueIdsFromText,
  feedbackIssueListCountsForFilters,
  feedbackIssueListDefaultPageLimit,
  feedbackIssueListPaginationFromInput,
  feedbackIssueListFiltersFromInput,
  gitLabIssueSearch, resolveIssueTerms, parseFeedbackIssueListQuery, updateFeedbackMetadataBodySchema,
  feedbackIssueKey,
  issueLocalDate,
  issueDueWindow,
  requiresExtendedIssueView, createIssueViewSchema,
  updateIssueViewSchema,
  issueFiltersFromView,
  filterFeedbackIssueListItems,
  formatPastedFeedbackLinks,
  isFeedbackPath,
  parseFeedbackIssueLink,
  type FeedbackIssueReadModelData,
  type FeedbackIssueListFilters,
  type FeedbackWebActivityItem,
  type FeedbackWebIssue,
} from "@orf/feedback-module/contracts";
import type { OrfProject, OrfUser } from "../src/types/orf";

const users: OrfUser[] = [
  { authLinked: true, email: "creator@example.com", id: "user-creator", name: "创建者", role: "member", status: "active" },
  { authLinked: true, email: "owner@example.com", id: "user-owner", name: "处理人", role: "member", status: "active" },
];

const projects: OrfProject[] = [
  { createdAt: "2026-07-07", id: "project-client", name: "客户端项目", updatedAt: "2026-07-07" },
  { createdAt: "2026-07-07", id: "project-backend", name: "后端项目", updatedAt: "2026-07-07" },
];

test("原反馈与 issues 深链共用页面，保留评论、项目和查询参数", () => {
  const web = createFeedbackWebContribution({} as Parameters<typeof createFeedbackWebContribution>[0]);
  const routes = web.routes.map(({ id, routePath }) => ({ id, path: routePath }));
  const match = (href: string) => matchRoutes(routes, href)?.[0];
  assert.equal(web.navigation.path, "/feedback");
  assert.equal(match("/issues")?.route.id, "issues.inbox");
  assert.equal(match("/issues/ORF-123?comment=c1")?.params.idOrKey, "ORF-123");
  assert.equal(match("/issues/fb-1")?.params.idOrKey, "fb-1");
  assert.equal(match("/feedback/fb-1?comment=c1")?.params.feedbackId, "fb-1");
  assert.equal(web.breadcrumb("/issues/ORF-123"), web.breadcrumb("/feedback/fb-1"));
  assert.equal(isFeedbackPath("/issues/ORF-123"), true);
  assert.equal(isFeedbackPath("/issues-extra"), false);

  const create = feedbackCreatePath({ projectId: "项目 1" });
  assert.equal(match(create)?.route.id, "feedback.create");
  assert.equal(match("/issues/new?project=abc")?.route.id, "issues.create");
  assert.equal(new URL(create, "https://orf.invalid").searchParams.get("project"), "项目 1");
  const href = "/issues/ORF-123?comment=a%2Bb#detail";
  assert.deepEqual(parseFeedbackIssueLink(`https://orf.invalid${href}`), { id: "ORF-123", href });
  assert.deepEqual(feedbackIssueIdsFromText(`${create} /issues/labels ${href}`), ["ORF-123"]);
  assert.equal(formatPastedFeedbackLinks(`${href} ${create}`, []), `[反馈链接](${href}) ${create}`);
  assert.equal(formatPastedFeedbackLinks("/feedback/fb-1?comment=c1", [{ id: "fb-1", title: "标题" }]),
    "[反馈：标题](/feedback/fb-1?comment=c1)");
});

function insertedIssueFields(insert: { text: string; params: unknown[] }) {
  const match = insert.text.match(/"feedback" \((.*?)\) values \((.*?)\)/);
  assert.ok(match);
  return (name: string) => {
    const index = match[1].split(", ").indexOf('"' + name + '"');
    const placeholder = match[2].split(", ")[index];
    return insert.params[Number(placeholder.slice(1)) - 1];
  };
}

function issueQueryApp(t: TestContext) {
  const app = Fastify();
  t.after(() => app.close());
  const queries: Array<{ text: string; params: unknown[] }> = [];
  const statements: Array<{ text: string; params: unknown[] }> = [];
  const postBacks: string[] = [];
  const wakes: string[] = [];
  let duplicateLinked = false;
  const source = { kind: "chat_message", channelId: "private-room", messageId: "msg-1" };
  const viewer = { canReadSource: false, user: { ...users[0], authLinked: true } };
  const reminder: { at: string | null; until: string | null } = { at: null, until: null };
  const marked: string[][] = [];
  const now = Date.now();
  const hoursAgo = (hours: number) => now - hours * 3_600_000;
  let customReceipts: Array<{
    eventId: string;
    actorUserId: string | null;
    targetId: string;
    kind: string;
    activityId: string | null;
    commentId: string | null;
    deliveryClass: string;
    attentionLevel: string;
    deliveredAt: Date;
    readAt: string | null;
    reasons: string[];
  }> | null = null;
  const client = new pg.Client();
  t.mock.method(client, "query", async ({ text }: { text: string }, params: unknown[]) => {
    statements.push({ text, params });
    if (text.includes('from "feedback_gitlab_issues"') && text.endsWith("for update")) {
      return { rows: [[params[0], 0, [], {}, {}, null]] };
    }
    if (text.includes('as "grouped_events"') || text.includes(') "grouped_events"')) {
      return { rows: [["primary", "fb-1", "c1", 12], ["old", "fb-1", "c0", 7]] };
    }
    if (text.includes('left join "feedback_subscriptions"') && text.includes('= any(')) {
      return { rows: [["fb-1", "project-1", "标题", "open", null, 123, 8, "muted", reminder.at, reminder.until]] };
    }
    if (text.startsWith('insert into "feedback_relations"')) {
      if (duplicateLinked) return { rows: [] };
      duplicateLinked = true;
      return { rows: [["relation-1"]] };
    }
    if (text.startsWith('insert into "feedback" ')) return { rows: [[124]] };
    if (text.includes('"feedback_saved_views"') || text.includes('"feedback_extended_views"')) {
      if (params.includes("team-view")) {
        const includesTeam = params.slice(-2)[0] === "team";
        if (!includesTeam) return { rows: [] };
        if (text.startsWith("delete")) return { rows: [["team-view"]] };
        return { rows: [["team-view", "team-1", "user-creator", "team", "近期", "due:soon", {}, "priority", "2026-07-01", "2026-07-02"]] };
      }
      if (params.includes("user-owner") && !text.startsWith("insert")) return { rows: [] };
      if (text.startsWith("delete")) return { rows: [["view-1"]] };
      return { rows: [[
        "view-1", "team-1", "user-creator", "personal", "测试", "assignee:me kind:task", { stage: "open", kind: "task" }, "priority", "2026-07-01", "2026-07-02",
      ]] };
    }
    if (text.includes('left join "feedback_activity_events"')) {
      return { rows: [
        ["triage", null, hoursAgo(50), hoursAgo(4), new Date(hoursAgo(50)).toISOString(), now, null],
        ["triage", null, hoursAgo(8), null, new Date(hoursAgo(8)).toISOString(), now, null],
        ["pending_verification", "user-owner", hoursAgo(80), hoursAgo(20), new Date(hoursAgo(80)).toISOString(), now, null],
        ["pending_verification", "user-owner", null, null, new Date(hoursAgo(80)).toISOString(), now, null],
        ["in_progress", "user-owner", hoursAgo(200), hoursAgo(190), new Date(hoursAgo(200)).toISOString(), hoursAgo(180), null],
        ["open", "user-owner", now, now, new Date(now).toISOString(), now, [
          { at: new Date(now).toISOString(), kind: "created" },
          { at: new Date(now).toISOString(), kind: "resolved" },
          { at: new Date(now).toISOString(), kind: "reopened" },
        ]],
      ] };
    }
    if (text.includes("over ()") && text.includes('"parent_id" =')) {
      return { rows: [
        ["sub-1", 124, "子项", "closed", "resolved", 2, 1, 1],
        ["sub-2", 125, "待验", "pending_verification", "unspecified", 3, 1, 1],
      ] };
    }
    if (text.startsWith('select "stage", case when') && text.includes('from "feedback" where')) {
      return { rows: [["open", null, null, "user-creator", null, "team-1", "标题"]] };
    }
    if (text.includes('from "feedback" where') && params.includes("closed")) return { rows: [issueRow("closed", 0)] };
    if (text.includes('from "feedback" where') && text.includes("for update")) {
      if (params.includes("dup") && text.includes("collate")) return { rows: [issueRow("fb-1", 0), issueRow("dup", 0)] };
      if (params.includes("stale")) return { rows: [issueRow("stale", 2)] };
      if (params.includes("unchanged")) return { rows: [issueRow("unchanged", 4, "p0")] };
      if (params.includes("other-team")) return { rows: [issueRow("other-team", 0, null, "team-2")] };
    }
    if (text.includes('from "feedback_cause_categories"') && params.includes("fb-1")) {
      return { rows: [["体验", 0]] };
    }
    if (!text.includes('from "feedback" where') || !(params.includes("ORF-123") || params.includes("fb-1"))) {
      return { rows: [] };
    }
    queries.push({ text, params });
    return { rows: [issueRow("fb-1", 0)] };
  });
  function issueRow(id: string, version: number, priority: string | null = null, team = "team-1") {
    const closed = id === "closed";
    return [id, team, null, null, null, null, "标题", "正文", closed ? "closed" : "open", closed ? "resolved" : null,
      123, closed ? "2026-07-01" : null, "2026-07-09", false, true, source,
      null, priority, null, "user-creator", null, version, "2026-07-07", "2026-07-07",
      closed ? "2026-07-08 08:00:00.000+08" : null, closed ? "user-creator" : null, null];
  }
  type Ports = Parameters<typeof registerFeedbackServerModule>[0]["ports"];
  const ports: { [K in keyof Ports]?: Partial<Ports[K]> } = {
    database: drizzle(client),
    backgroundJobs: { enabled: false },
    onGitLabOutboundQueued(teamId: string) {
      assert.equal(statements.at(-1)?.text, "commit");
      wakes.push(teamId);
    },
    log: { warn(error) { assert.fail(JSON.stringify(error)); } },
    receipts: {
      async list(teamId, userId, issueId) {
        assert.equal(teamId, "team-1");
        assert.equal(userId, "user-creator");
        if (issueId) assert.equal(issueId, "fb-1");
        if (customReceipts) return customReceipts;
        const base = {
          actorUserId: "user-owner", targetId: "fb-1", kind: "comment.mention.created", activityId: null, commentId: "c1",
          deliveryClass: "direct", attentionLevel: "normal", deliveredAt: new Date(now), readAt: null,
        } as const;
        return [
          { ...base, eventId: "self", actorUserId: userId, reasons: ["creator"] },
          { ...base, eventId: "ordinary", kind: "feedback.comment.created", deliveryClass: "ordinary", reasons: ["participant"] },
          { ...base, eventId: "mention", reasons: ["mention"] },
          { ...base, eventId: "assign", kind: "feedback.assignee.changed", activityId: "primary", reasons: ["assignee"] },
          { ...base, eventId: "seen", commentId: "c0", reasons: ["mention"] },
        ];
      },
      async markRead(input, advance) {
        marked.push(input.eventIds);
        await advance({} as Parameters<typeof advance>[0]);
        return input.eventIds.length;
      },
    },
    unitOfWork: { use: async (_token, operation) => operation(drizzle(client)) },
    actor: { requireUserScopeContext: async () => ({ scope: { storageScopeId: "team-1" }, user: viewer.user }) },
    projectDirectory: { list: async () => projects },
    limits: { readReportAttachmentMaxBytes: async () => 1024 },
    realtime: { publishFeedbackChanged() {} },
    reportAttachments: {
      async prepareReport({ description }) {
        return { status: "ok", report: { attachments: [], description } };
      },
      async deletePrepared() {},
    },
    chat: {
      async postBack(_scope, _userId, _source, issueKey) {
        postBacks.push(issueKey);
        throw new Error("private-room no longer accessible");
      },
      async readSource(scope, userId, actualSource) {
        assert.equal(scope.storageScopeId, "team-1");
        assert.equal(userId, "user-creator");
        assert.deepEqual(actualSource, source);
        return viewer.canReadSource;
      },
    },
    userDirectory: {
      listScopedUsers: async () => [...users, { ...users[0], id: "bot", authLinked: false }],
      getActiveMemberUserIdsByIds: async (_scope, ids) => ids,
      getActiveAdminUserIds: async () => [],
      listActiveMembers: async () => [{ ...viewer.user, status: "active", teamId: "team-1" }],
    },
    discussion: {
      async syncTargetTitle() {},
      getCommentSummaries: async () => [],
      getThreads: async (_scope, [id]) => [{
        id: "thread-1", targetType: "feedback", targetId: id, targetTitle: "标题", status: "open",
        createdAt: "2026-07-07", updatedAt: "2026-07-07",
        messages: [{ id: "c1", body: "回复", author: "创建者", createdAt: "2026-07-07" }],
      }],
    },
  };
  const providers = { registerProvider() {} };
  const handle = registerFeedbackServerModule({
    protocolVersion: 1,
    http: { registerRoutes: ({ register }) => register(app) },
    references: providers,
    notificationKinds: providers,
    driveContexts: providers,
    commentTargets: { registerTarget() {} },
    lifecycle: { registerTask() { throw new Error("离线查询不应启动后台任务"); } },
    ports: ports as Ports,
  });
  t.after(() => handle.stop());
  const get = async (url: string) => {
    const response = await app.inject({ method: "GET", url });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  return {
    reminder, get, app, queries, statements, source, viewer, now, postBacks, marked, wakes,
    setReceipts(next: typeof customReceipts) { customReceipts = next; },
  };
}

test("批量接口只挂在 issues，先整批校验，再逐项提交并隔离不可见项", async (t) => {
  const { app, statements, viewer } = issueQueryApp(t);
  const url = "/api/issues/bulk";
  const items = ["fb-1", "stale", "invisible", "other-team", "unchanged"]
    .map((id) => ({ id, expectedVersion: id === "unchanged" ? 4 : 0 }));
  const action = { type: "setPriority", priority: "p0" };
  const payload = { items, action };
  assert.equal((await app.inject({ method: "POST", url: "/api/feedback/bulk", payload })).statusCode, 404);
  const invalid = await app.inject({ method: "POST", url, payload: { items: [...items, items[0]], action } });
  assert.equal(invalid.statusCode, 400);
  assert.equal(statements.length, 0);
  const response = await app.inject({ method: "POST", url, payload });
  assert.equal(response.statusCode, 200, response.body);
  const { results, succeeded, failed } = response.json();
  assert.deepEqual(results, [succeeded[0], ...failed, succeeded[1]]);
  assert.deepEqual(succeeded, [
    { id: "fb-1", ok: true, changed: true, stage: "open", version: 1, startDate: null, closedAt: null },
    { id: "unchanged", ok: true, changed: false, stage: "open", version: 4, startDate: null, closedAt: null },
  ]);
  assert.deepEqual(failed.map(({ code }: { code: string }) => code), ["conflict", "notFound", "notFound"]);
  assert.deepEqual(Object.keys(failed[1]).sort(), ["code", "id", "message", "ok"]);
  assert.doesNotMatch(response.body, /标题|ORF-123/);
  assert.equal(statements.filter(({ text }) => text === "commit").length, items.length);
  assert.equal(statements.filter(({ text }) => text.startsWith('insert into "feedback_activity_events"')).length, 1);
  viewer.user.authLinked = false;
  const denied = await app.inject({ method: "POST", url, payload });
  assert.deepEqual(denied.json().failed.map(({ code }: { code: string }) => code), items.map(() => "forbidden"));
});

test("批量标签从获锁后的当前集合计算，重复添加不升版，允许移除最后一个", async (t) => {
  const { app, statements } = issueQueryApp(t);
  const edit = async (type: string, label: string) => {
    const response = await app.inject({
      method: "POST", url: "/api/issues/bulk",
      payload: { items: [{ id: "fb-1", expectedVersion: 0 }], action: { type, label } },
    });
    return response.json().results[0];
  };
  assert.equal((await edit("addLabel", "体验")).changed, false);
  assert.equal((await edit("removeLabel", "体验")).version, 1);
  assert.equal((await edit("addLabel", "技术")).version, 1);
  const inserts = statements.filter(({ text }) => text.startsWith('insert into "feedback_cause_categories"'));
  assert.equal(inserts.length, 1);
  assert.ok(inserts[0].params.includes("体验") && inserts[0].params.includes("技术"));
  const lock = statements.findIndex(({ text }) => text.includes("for update"));
  assert.ok(lock >= 0 && lock < statements.findIndex(({ text }) => text.includes('from "feedback_cause_categories"')));
});

test("收件箱按问题合并直接通知，过滤本人和静音动态，已读推进到组合跟进末尾", async (t) => {
  const { get, app, marked, statements } = issueQueryApp(t);
  const unread = await get("/api/inbox");
  assert.equal(unread.unreadCount, 1);
  assert.equal(unread.items.length, 1);
  assert.equal(unread.items[0].unreadCount, 2);
  assert.equal(unread.items[0].actor.name, "处理人");
  assert.equal(unread.items[0].resolution, null);
  assert.equal(unread.items[0].projectId, "project-1");
  assert.equal(unread.items[0].focusCommentId, "c1");
  assert.deepEqual(unread.items[0].reasons, ["mention", "assignee"]);
  assert.equal((await get("/api/inbox?filter=all")).items[0].count, 3);
  assert.equal((await get("/api/inbox?filter=all")).items[0].focusCommentId, "c1");
  for (const url of ["/api/inbox/ORF-123/read", "/api/inbox/read-all"]) {
    const response = await app.inject({ method: "POST", url });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(marked.at(-1), ["mention", "assign", "seen"]);
    assert.ok(statements.at(-1)?.text.includes('insert into "feedback_user_views"'));
    assert.ok(statements.at(-1)?.params.includes(12));
  }
});

test("收件箱 focusCommentId 优先最新未读评论，其次回退最新已读评论或活动关联评论", async (t) => {
  const { get, now, setReceipts } = issueQueryApp(t);
  const base = {
    actorUserId: "user-owner", targetId: "fb-1", kind: "comment.mention.created",
    activityId: null, commentId: null as string | null,
    deliveryClass: "direct", attentionLevel: "normal", deliveredAt: new Date(now), readAt: null as string | null,
    reasons: ["mention"],
  };

  // Newer read comment + older unread comment -> unread wins
  setReceipts([
    { ...base, eventId: "r-new-read", commentId: "c-read", readAt: new Date(now).toISOString() },
    { ...base, eventId: "r-unread", commentId: "c1", readAt: null },
  ]);
  assert.equal((await get("/api/inbox?filter=all")).items[0].focusCommentId, "c1");

  // All read -> latest read comment wins
  setReceipts([
    { ...base, eventId: "r-read-latest", commentId: "c-latest", readAt: new Date(now).toISOString() },
    { ...base, eventId: "r-read-old", commentId: "c0", readAt: new Date(now).toISOString() },
  ]);
  assert.equal((await get("/api/inbox?filter=all")).items[0].focusCommentId, "c-latest");

  // Receipt without commentId falls back to grouped event commentId
  setReceipts([
    { ...base, eventId: "r-activity", kind: "feedback.follow_up.created", activityId: "primary", commentId: null, readAt: null },
  ]);
  assert.equal((await get("/api/inbox?filter=all")).items[0].focusCommentId, "c1");

  // Non-comment receipts -> null
  setReceipts([
    { ...base, eventId: "r-assign-only", kind: "feedback.assignee.changed", activityId: null, commentId: null, readAt: null },
  ]);
  assert.equal((await get("/api/inbox?filter=all")).items[0].focusCommentId, null);
});

test("只填标题即可新建，空标签不会污染其他元数据补丁，允许清空正文", async t => {
  const { app, statements } = issueQueryApp(t);
  assert.deepEqual(updateFeedbackMetadataBodySchema.parse({ expectedVersion: 0 }), { expectedVersion: 0 });
  assert.deepEqual(updateFeedbackMetadataBodySchema.parse({ expectedVersion: 0, causeCategories: [] }),
    { expectedVersion: 0, causeCategories: [] });
  assert.deepEqual(createFeedbackMultipartFieldsSchema.parse({ title: "问题" }),
    { title: "问题", description: "", causeCategories: [], priority: null });
  assert.equal(createFeedbackMultipartFieldsSchema.parse({ title: "问题", startDate: "" }).startDate, null);
  assert.equal(createFeedbackMultipartFieldsSchema.parse({ title: "问题" }).startDate, undefined);
  assert.equal(createFeedbackMultipartFieldsSchema.safeParse({ title: "问题", startDate: "2026-02-30" }).success, false);
  for (const [extra, stage] of [
    [{}, "open"], [{ createIntent: "team" }, "triage"], [{ createIntent: "triage_direct" }, "open"],
    [{ createIntent: "team", stage: "in_progress" }, "in_progress"], [{ stage: "closed" }, "closed"],
    [{ stage: "pending_verification" }, "pending_verification"],
    [{ stage: "in_progress", startDate: "2026-07-03" }, "in_progress"],
    [{ stage: "in_progress", startDate: null }, "in_progress"],
  ] as const) {
    const response = await app.inject({ method: "POST", url: "/api/issues", payload: { title: "问题", ...extra } });
    assert.equal(response.statusCode, 200, response.body);
    const insert = statements.filter(s => s.text.startsWith('insert into "feedback" ')).at(-1);
    assert.ok(insert);
    assert.ok(insert.params.includes(stage));
    assert.ok(insert.params.includes(""));
    const field = insertedIssueFields(insert);
    assert.equal(field("project_id"), null);
    assert.equal(field("start_date"), "startDate" in extra ? extra.startDate
      : stage === "in_progress" ? issueLocalDate(new Date(String(field("created_at")))) : null);
    assert.equal(field("resolution"), stage === "closed" ? "resolved" : stage === "pending_verification" ? "unspecified" : null);
    assert.equal(field("closed_at"), stage === "closed" ? field("created_at") : null);
    assert.equal(field("closed_by_user_id"), stage === "closed" ? users[0].id : null);
  }
  assert.ok(!statements.some(s => s.text.startsWith('insert into "feedback_cause_categories"')));
  const result = await app.inject({ method: "PATCH", url: "/api/issues/fb-1/report", payload: { expectedVersion: 0, description: "" } });
  assert.equal(result.statusCode, 200, result.body);
  assert.ok(statements.some(s => s.text.startsWith('update "feedback" set "description"') && s.params.includes("")));
});

test("单条状态接口可直接带负责人，生命周期和指派事件共用一次版本写入", async t => {
  const { app, statements, wakes } = issueQueryApp(t);
  const result = await app.inject({ method: "POST", url: "/api/issues/fb-1/transitions",
    payload: { type: "set_status", stage: "in_progress", expectedVersion: 0, assigneeUserId: "user-creator" } });
  assert.equal(result.statusCode, 200, result.body);
  const updates = statements.filter(s => s.text.startsWith('update "feedback"'));
  assert.equal(updates.length, 1);
  assert.match(updates[0].text, /"assignee_user_id" =/);
  assert.ok(updates[0].params.includes("in_progress"));
  assert.match(updates[0].text, /"start_date" =/);
  assert.ok(updates[0].params.includes(result.json().startDate));
  assert.equal(result.json().closedAt, null);
  assert.deepEqual(wakes, ["team-1"]);
  assert.ok(statements.some(s => s.params.includes("feedback.assignee.changed")));
  assert.ok(statements.some(s => s.params.includes("feedback.lifecycle.changed")));
});

test("批量状态走单条事务，保留版本冲突和生命周期事件", async t => {
  const { app, statements, wakes } = issueQueryApp(t);
  const items = ["fb-1", "stale"].map(id => ({ id, expectedVersion: 0 }));
  const response = await app.inject({ method: "POST", url: "/api/issues/bulk",
    payload: { items, action: { type: "setStatus", stage: "in_progress" } } });
  assert.equal(response.statusCode, 200, response.body);
  const { succeeded, failed } = response.json();
  assert.deepEqual(wakes, []); // open -> in_progress leaves GitLab state unchanged
  const writtenAt = statements.find(s => s.params.includes("feedback.lifecycle.changed"))!.params.at(-1);
  assert.deepEqual(succeeded, [{ id: "fb-1", ok: true, changed: true, stage: "in_progress", version: 1,
    startDate: issueLocalDate(new Date(String(writtenAt))), closedAt: null }]);
  assert.ok(statements.some(s => s.text.startsWith('update "feedback"') && s.text.includes('"start_date" =')));
  assert.equal(failed[0].code, "conflict");
  assert.equal(statements.filter(s => s.params.includes("feedback.lifecycle.changed")).length, 1);
  assert.equal(statements.filter(s => s.text === "commit").length, 2);

  statements.length = 0;
  const noopResponse = await app.inject({ method: "POST", url: "/api/issues/bulk",
    payload: { items: [{ id: "fb-1", expectedVersion: 0 }], action: { type: "setStatus", stage: "open" } } });
  assert.equal(noopResponse.statusCode, 200, noopResponse.body);
  assert.deepEqual(noopResponse.json().succeeded, [{ id: "fb-1", ok: true, changed: false, stage: "open", version: 0, startDate: null, closedAt: null }]);
  assert.equal(statements.filter(s => s.text.startsWith('update "feedback"')).length, 0);
  assert.equal(statements.filter(s => s.params.includes("feedback.lifecycle.changed")).length, 0);
});

test("重复目标同事务加锁，新增关系和活动只消耗一次版本，拒绝自身和不可见目标", async t => {
  const { app, statements, wakes } = issueQueryApp(t);
  const close = (duplicateTargetFeedbackId: string) => app.inject({ method: "POST", url: "/api/issues/fb-1/transitions",
    payload: { type: "set_status", stage: "closed", expectedVersion: 0, resolution: "duplicate", duplicateTargetFeedbackId } });
  assert.equal((await close("fb-1")).statusCode, 400);
  assert.equal((await close("missing")).statusCode, 404);
  assert.ok(!statements.some(s => /^(insert|update)/.test(s.text)));
  statements.length = 0;
  const result = await close("dup");
  assert.equal(result.statusCode, 200, result.body);
  const closedAt = result.json().closedAt;
  assert.equal(new Date(closedAt).toISOString(), closedAt);
  assert.ok(statements.some(s => s.text.startsWith('update "feedback"') && s.params.includes(closedAt)));
  assert.deepEqual(wakes, ["team-1"]);
  const writes = statements.map(s => s.text);
  const lock = writes.findIndex(text => text.includes('collate "C"') && text.includes("for update"));
  assert.ok(writes.indexOf("begin") < lock && lock < writes.findIndex(text => text.startsWith('insert into "feedback_relations"')));
  assert.equal(writes.filter(text => text.startsWith('update "feedback"')).length, 1);
  assert.equal(writes.filter(text => text === "commit").length, 1);
  for (const type of ["feedback.relation.added", "feedback.lifecycle.changed"]) {
    assert.equal(statements.filter(s => s.text.startsWith("insert") && s.params.includes(type)).length, 1);
  }
  statements.length = 0;
  assert.equal((await close("dup")).statusCode, 200);
  assert.ok(!statements.some(s => s.params.includes("feedback.relation.added")));
  assert.ok(statements.some(s => s.params.includes("feedback.lifecycle.changed")));
});

test("新旧创建入口均校验来源，回发失败只返回告警且不重复建单", async (t) => {
  const { app, statements, source, viewer, postBacks } = issueQueryApp(t);
  const payload = { title: "排查连接", description: "用户确认的内容", causeCategories: ["技术"] };
  for (const url of ["/api/issues", "/api/feedback"]) {
    const denied = await app.inject({ method: "POST", url, payload: { ...payload, sourceRef: source } });
    assert.equal(denied.statusCode, 403);
  }
  assert.equal(statements.length, 0);
  viewer.canReadSource = true;
  const result = await app.inject({
    method: "POST", url: "/api/issues",
    payload: { ...payload, sourceRef: source, postBackToChannel: true, dueDate: "2027-01-02" },
  });
  assert.equal(result.statusCode, 200, result.body);
  assert.equal(result.json().issueKey, "ORF-124");
  assert.match(result.json().postBackWarning, /问题已创建/);
  assert.doesNotMatch(result.body, /private-room/);
  assert.deepEqual(postBacks, ["ORF-124"]);
  const writes = statements.filter(({ text }) => text.startsWith('insert into "feedback" '));
  assert.equal(writes.length, 1);
  assert.ok(writes[0].params.includes("open"));
  assert.equal(insertedIssueFields(writes[0])("project_id"), null);
  assert.ok(writes[0].params.includes("2027-01-02"));
  assert.ok(writes[0].params.includes(JSON.stringify(source)));
  assert.equal(statements.filter(({ text }) => text === "commit").length, 1);
  assert.ok(!statements.some(({ text }) => text.includes("rollback")));
});

test("issues 查询沿用反馈鉴权和团队范围，按短编号定位评论并实时复核来源访问权", async (t) => {
  const { queries, get, source, viewer, app } = issueQueryApp(t);
  assert.deepEqual(await get("/api/issues?view=open&project=p1"), await get("/api/feedback?project=p1"));
  const candidates = await get("/api/issues/assignees");
  assert.deepEqual(candidates, await get("/api/feedback/assignees"));
  assert.deepEqual(candidates.users.map(({ id }: { id: string }) => id).sort(), ["user-creator", "user-owner"]);
  const byKey = await get("/api/issues/ORF-123");
  assert.deepEqual(byKey, await get("/api/feedback/fb-1"));
  assert.deepEqual(queries[0].params.slice(0, 3), ["team-1", "ORF-123", 123]);
  assert.match(queries[0].text, /"feedback"\."issue_number" =/);
  assert.doesNotMatch(queries[1].text, /"feedback"\."issue_number" =/);
  assert.equal(byKey.feedback[0].issueKey, "ORF-123");
  assert.equal(byKey.feedback[0].startDate, null);
  assert.deepEqual(byKey.feedback[0].subIssueStats, { total: 2, open: 1, resolved: 1 });
  assert.equal(byKey.feedback[0].subIssues[1].issueKey, "ORF-125");
  assert.equal(byKey.feedback[0].subIssues[1].version, 3);
  assert.equal(byKey.feedback[0].subIssues[1].resolution, null);
  assert.equal(byKey.feedback[0].subIssues[0].resolution, "resolved");
  assert.equal(byKey.feedback[0].impact, null);
  assert.equal(byKey.feedback[0].dueDate, "2026-07-09");
  assert.deepEqual(byKey.feedback[0].sourceRef, { accessible: false });
  assert.doesNotMatch(JSON.stringify(byKey), /private-room|msg-1/);
  viewer.canReadSource = true;
  assert.deepEqual((await get("/api/issues/ORF-123")).feedback[0].sourceRef, { ...source, accessible: true });
  viewer.canReadSource = false;
  const { reference } = await get("/api/issues/ORF-123/reference?comment=c1");
  assert.equal(reference.thread.targetId, "fb-1");
  assert.equal(reference.comment.id, "c1");
  assert.deepEqual(reference.feedback.sourceRef, { accessible: false });
  for (const url of ["/api/issues/ORF-123", "/api/feedback/fb-1", "/api/issues/ORF-123/reference", "/api/feedback/fb-1/reference"]) {
    const response = await app.inject({ method: "GET", url });
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["cache-control"], "private, no-store");
  }
});

test("列表、导出与趋势按同一组稳定 ID 过滤，趋势保留重开前的解决活动", async (t) => {
  const { get, app, statements, now } = issueQueryApp(t);
  const search = new URLSearchParams({
    view: "my_subscribed",
    q: "ORF-123 assignee:处理人 author:me project:客户端项目 stage:open priority:p0 label:技术",
    limit: "1",
  });
  const list = await get(`/api/issues?${search}`);
  assert.equal(list.list.filters.sort, "priority");
  const listSql = statements.find(({ text }) => text.includes('from "feedback" where') && text.includes("order by case"));
  assert.ok(listSql);
  assert.deepEqual(listSql.params, ["team-1", 123, "user-owner", "user-creator", "project-client", "%技术%", "p0", "open", "user-creator", 2]);
  assert.match(listSql.text, /"feedback_subscriptions"\."mode" = 'subscribed'/);
  assert.doesNotMatch(listSql.text, /"assignee_user_id" ilike/i);
  const csv = await app.inject({ method: "GET", url: `/api/issues/export.csv?${search}` });
  assert.equal(csv.statusCode, 200);
  assert.match(csv.headers["content-type"] ?? "", /^text\/csv/);
  assert.match(csv.body, /"display_id","start_date","due_date","closed_at"/);
  const fullQuery = statements.filter(({ text }) => text.includes("order by case")).at(-1);
  assert.ok(fullQuery);
  assert.deepEqual(fullQuery.params, listSql.params.slice(0, -1));
  assert.match(listSql.text, / limit \$\d+$/i);
  assert.equal(fullQuery.text, listSql.text.replace(/ limit \$\d+$/i, ""));

  const insights = await get(`/api/issues/insights?days=30&${search}`);
  const metrics = statements.at(-1)!;
  assert.deepEqual(metrics.params.slice(1), fullQuery.params);
  assert.match(metrics.text, /'nextResolution' = 'resolved'/);
  assert.doesNotMatch(metrics.text, /closed_at/);
  assert.equal(insights.trend.length, 30);
  assert.deepEqual(insights.trend.at(-1), { date: issueLocalDate(new Date(now)), created: 1, resolved: 1, reopened: 1 });
  assert.equal(insights.matchedCount, 6);
  assert.equal(insights.triage.count, 2);
  assert.ok(Math.abs(insights.triage.averageHours - 6) < 0.01);
  assert.ok(Math.abs(insights.triage.medianHours - 6) < 0.01);
  assert.equal(insights.pendingVerification.count, 2);
  assert.equal(insights.pendingVerification.measuredCount, 1);
  assert.ok(Math.abs(insights.pendingVerification.averageHours - 20) < 0.01);
  assert.deepEqual(insights.inProgress, { count: 1, stalledOver7Days: 1 });
  assert.deepEqual(insights.workload, [{ userId: "user-owner", todo: 1, inProgress: 1, pendingVerification: 2 }]);
});

test("个人视图只有同团队的创建者可以读写", async (t) => {
  const { get, app, viewer, statements } = issueQueryApp(t);
  const url = "/api/issues/views";
  const id = "view-1";
  const result = await app.inject({
    method: "POST", url, payload: { name: "测试", queryText: "assignee:me", filtersJson: { stage: "open" } },
  });
  assert.equal(result.statusCode, 200);
  assert.equal(result.json().view.id, id);
  assert.deepEqual(statements.at(-1)?.params.slice(1, 8), [
    "team-1", "user-creator", "personal", "测试", "assignee:me", '{"stage":"open"}', "priority",
  ]);
  const [saved] = (await get(url)).views;
  assert.equal(saved.id, id);
  assert.deepEqual(saved.filtersJson, { stage: "open" });
  assert.equal(parseFeedbackIssueListQuery(saved.queryText).text, "kind:task");
  assert.deepEqual((await get(url + "/" + id)).view, saved);
  assert.deepEqual(statements.at(-1)?.params, ["team-1", "personal", "user-creator", "team", id]);
  assert.match(statements.at(-1)!.text, /"team_id" = .* and .*"scope" = .* and .*"owner_user_id" = .* or .*"scope" = .* and .*"id" = /);

  const modify = () => app.inject({ method: "PATCH", url: `${url}/${id}`, payload: { name: "编辑" } });
  const remove = () => app.inject({ method: "DELETE", url: `${url}/${id}` });
  viewer.user.id = "user-owner";
  assert.deepEqual((await get(url)).views, []);
  assert.equal((await modify()).statusCode, 404);
  assert.deepEqual(statements.filter(statement => statement.text.includes('"feedback_saved_views"')).at(-1)?.params.slice(-4), ["team-1", "personal", "user-owner", id]);
  assert.equal((await remove()).statusCode, 404);
  assert.deepEqual(statements.filter(statement => statement.text.includes('"feedback_saved_views"')).at(-1)?.params, ["team-1", "personal", "user-owner", id]);

  viewer.user.id = "user-creator";
  assert.equal((await modify()).statusCode, 200);
  assert.equal((await remove()).statusCode, 200);
  viewer.user.authLinked = false;
  assert.equal((await modify()).statusCode, 403);
  assert.equal((await remove()).statusCode, 403);
});

test("feedback list filters by explicit project id and unassigned project bucket", () => {
  const items = buildFeedbackIssueListItems({
    comments: [],
    feedback: [
      feedback({ id: "fb-client", projectId: "project-client", title: "客户端崩溃" }),
      feedback({ id: "fb-unassigned", projectId: null, title: "无项目反馈" }),
    ],
    projects,
    users,
  });

  assert.deepEqual(
    filterFeedbackIssueListItems(items, filters({ projectId: "project-client" })).map((item) => item.feedback.id),
    ["fb-client"],
  );
  assert.deepEqual(
    filterFeedbackIssueListItems(items, filters({ projectId: "unassigned" })).map((item) => item.feedback.id),
    ["fb-unassigned"],
  );
});

test("项目页范围与搜索中的项目候选取交集，列表计数和 SQL 保持一致", async t => {
  const items = buildFeedbackIssueListItems({ users, projects, feedback: [
    feedback({ id: "A", title: "甲", projectId: "project-client" }),
    feedback({ id: "B", title: "乙", projectId: "project-backend" }),
    feedback({ id: "C", title: "丙", projectId: null }),
  ] });
  const project = "project-client";
  const both = "project:客户端项目 project:后端项目";
  const cases: [string | undefined, string, string[]][] = [
    [project, "project:后端项目", []],
    [project, both, ["A"]],
    [undefined, both, ["A", "B"]],
    [project, "-project:后端项目", ["A"]],
    [project, "-project:客户端项目", []],
    [project, "project:none", []],
    ["unassigned", "project:none", ["C"]],
  ];
  for (const [scope, q, expected] of cases) {
    const parsed = feedbackIssueListFiltersFromInput({ project: scope, q, view: "all" });
    const actual = filterFeedbackIssueListItems(items, parsed, undefined, { users, projects });
    assert.deepEqual(actual.map(item => item.feedback.id).sort(), expected, q);
    assert.equal(feedbackIssueListCountsForFilters(items, parsed, undefined, { users, projects }).all, expected.length);
  }
  const { get, statements } = issueQueryApp(t);
  await get("/api/issues?" + new URLSearchParams({ project, q: "project:后端项目" }));
  const query = statements.find(s => s.text.includes("order by case") && s.params.includes(project));
  assert.match(query!.text, /"project_id" in \(\$\d+\) and "feedback"\."project_id" in \(\$\d+\)/);
  assert.ok(query!.params.includes("project-backend"));
});

test("view 优先于旧参数 state，单独传 state 不被 issues 的默认值覆盖", async t => {
  const { get } = issueQueryApp(t);
  for (const [query, expected] of [
    ["state=closed&view=open", "open"], ["view=closed&state=open", "closed"], ["state=closed", "closed"],
  ]) {
    const params = new URLSearchParams(query);
    assert.equal(feedbackIssueListFiltersFromInput(Object.fromEntries(params)).listState, expected);
    assert.equal((await get("/api/issues?" + params)).list.filters.listState, expected);
  }
});

test("feedback query supports project qualifier by stable project id and unassigned alias", () => {
  const items = buildFeedbackIssueListItems({
    comments: [],
    feedback: [
      feedback({ id: "fb-client", projectId: "project-client", title: "客户端崩溃" }),
      feedback({ id: "fb-backend", projectId: "project-backend", title: "接口超时" }),
      feedback({ id: "fb-unassigned", projectId: null, title: "无项目反馈" }),
    ],
    projects,
    users,
  });

  assert.deepEqual(
    filterFeedbackIssueListItems(items, filters({ query: "project:project-client" })).map((item) => item.feedback.id),
    ["fb-client"],
  );
  assert.deepEqual(
    filterFeedbackIssueListItems(items, filters({ query: "project:unassigned" })).map((item) => item.feedback.id),
    ["fb-unassigned"],
  );
  assert.deepEqual(
    filterFeedbackIssueListItems(items, filters({ query: "客户端" })).map((item) => item.feedback.id),
    ["fb-client"],
  );
  assert.deepEqual(
    filterFeedbackIssueListItems(items, filters({ query: "后端" })).map((item) => item.feedback.id),
    [],
  );
});

test("feedback issue state counts follow active filters without swallowing other state tabs", () => {
  const items = buildFeedbackIssueListItems({
    comments: [],
    feedback: [
      feedback({ id: "fb-client-open", projectId: "project-client", title: "客户端崩溃", stage: "open" }),
      feedback({ id: "fb-client-closed", projectId: "project-client", title: "客户端已修复", stage: "closed", resolution: "resolved", closedAt: "2026-07-08", closedByUserId: "user-creator" }),
      feedback({ id: "fb-backend-open", projectId: "project-backend", title: "接口超时", stage: "open" }),
    ],
    projects,
    users,
  });

  const projectOpenFilters = filters({ listState: "open", projectId: "project-client" });

  assert.deepEqual(
    filterFeedbackIssueListItems(items, projectOpenFilters).map((item) => item.feedback.id),
    ["fb-client-open"],
  );
  assert.deepEqual(feedbackIssueListCountsForFilters(items, projectOpenFilters), {
    all: 2,
    assigned: 0,
    closed: 1,
    open: 1,
    triage: 0,
    my_created: 0,
    my_subscribed: 0,
    legacy_review: 0,
    unread: 0,
    verification: 0,
  });
  assert.deepEqual(feedbackIssueListCountsForFilters(items, { ...projectOpenFilters, query: "is:open" }), {
    all: 1,
    assigned: 0,
    closed: 0,
    open: 1,
    triage: 0,
    my_created: 0,
    my_subscribed: 0,
    legacy_review: 0,
    unread: 0,
    verification: 0,
  });
});

test("feedback list exposes user work queues from viewer projections", () => {
  const items = buildFeedbackIssueListItems({
    comments: [],
    feedback: [
      feedback({ id: "fb-assigned", title: "待我处理", requiresAction: true, stage: "in_progress" }),
      feedback({ id: "fb-verification", title: "待我验证", requiresAction: true, stage: "pending_verification" }),
      feedback({ id: "fb-unread", title: "有新动态", priority: "p1", unread: true }),
      feedback({ id: "fb-triage", title: "待分诊", stage: "triage", priority: "p1" }),
    ],
    projects,
    users,
  });

  assert.deepEqual(feedbackIssueListCountsForFilters(items, filters({ listState: "all" })), {
    all: 4,
    assigned: 1,
    closed: 0,
    open: 3,
    triage: 1,
    my_created: 0,
    my_subscribed: 0,
    legacy_review: 0,
    unread: 1,
    verification: 1,
  });
  assert.deepEqual(
    filterFeedbackIssueListItems(items, filters({ listState: "assigned" })).map((item) => item.feedback.id),
    ["fb-assigned"],
  );
  assert.deepEqual(
    filterFeedbackIssueListItems(items, filters({ listState: "verification" })).map((item) => item.feedback.id),
    ["fb-verification"],
  );
  assert.deepEqual(
    filterFeedbackIssueListItems(items, filters({ query: "is:unread" })).map((item) => item.feedback.id),
    ["fb-unread"],
  );
  assert.deepEqual(
    filterFeedbackIssueListItems(items, filters({ listState: "triage" })).map((item) => item.feedback.id).sort(),
    ["fb-triage"],
  );
});

test("分诊、存量复核、个人切片与精确编号互不借用优先级或未读状态", () => {
  const items = buildFeedbackIssueListItems({
    feedback: [
      feedback({ id: "f1", issueNumber: 1, title: "历史待办", projectId: "project-client", dueDate: "2001-02-03" }),
      feedback({ id: "f2", issueNumber: 2, title: "历史已定优先级", priority: "p1" }),
      feedback({ id: "f3", issueNumber: 3, title: "历史已解决", stage: "closed", dueDate: "2001-02-03" }),
      feedback({ id: "f4", issueNumber: 4, title: "新问题", stage: "triage", priority: "p0", assigneeUserId: null }),
      feedback({ id: "f5", issueNumber: 5, title: "新待办", requiresAction: true, createdBy: "user-owner" }),
      feedback({ id: "f6", issueNumber: 6, title: "待验", requiresAction: true, stage: "pending_verification" }),
      feedback({ id: "f10", issueNumber: 10, title: "提及 ORF-1" }),
    ],
    projects,
    users,
  });
  const viewer = { userId: "user-owner", subscribedIssueIds: new Set(["f4"]), legacyMaxNumber: 3 };
  const ids = (view: string, q = "") => filterFeedbackIssueListItems(
    items, feedbackIssueListFiltersFromInput({ view, q }), viewer,
  ).map((item) => item.feedback.id);
  assert.deepEqual(ids("my_assigned"), ["f5"]);
  assert.deepEqual(ids("my_verification"), ["f6"]);
  assert.deepEqual(ids("my_created"), ["f5"]);
  assert.deepEqual(ids("my_subscribed"), ["f4"]);
  assert.deepEqual(ids("legacy_review"), ["f1"]);
  assert.deepEqual(ids("triage"), ["f4"]);
  assert.deepEqual(ids("open").sort(), ["f1", "f10", "f2", "f5", "f6"]);
  assert.equal(ids("all").length, 7);
  assert.deepEqual(ids("all", "is:unassigned stage:triage priority:p0"), ["f4"]);
  assert.deepEqual(ids("all", "ORF-1 assignee:me project:客户端项目 label:技术"), ["f1"]);
  assert.deepEqual(ids("all", "ORF-1 assignee:处理人 project:project-client"), ["f1"]);
  assert.deepEqual(ids("all", "#1"), []);
  assert.deepEqual(ids("all", "ORF-1 assignee:处理"), []);
  assert.deepEqual(ids("all", "ORF-3 stage:closed"), ["f3"]);
  assert.deepEqual(ids("all", "due:overdue"), ["f1"]);
  assert.deepEqual(ids("triage", "due:none"), ["f4"]);
});

test("截止日期按上海日历跨越月末与年末", () => {
  assert.deepEqual(issueDueWindow(new Date("2026-12-30T16:00:00Z"), 3), {
    today: "2026-12-31", through: "2027-01-03",
  });
});

test("已保存视图复用列表输入，禁止覆盖所属用户和团队", () => {
  const input = createIssueViewSchema.parse({
    name: "  我的技术问题  ", queryText: "label:技术", filtersJson: { view: "my_created", priority: "none" },
  });
  assert.deepEqual(createIssueViewSchema.parse({ name: "旧视图", filtersJson: { kind: "task", start: "none" } }).filtersJson,
    { start: "none" });
  assert.deepEqual(updateIssueViewSchema.parse({ filtersJson: { kind: "feedback" } }), { filtersJson: {} });
  assert.equal(updateIssueViewSchema.safeParse({ filtersJson: { unexpected: true } }).success, false);
  assert.equal(input.name, "我的技术问题");
  assert.equal(input.scope, "personal");
  assert.equal(input.sortKey, "priority");
  assert.deepEqual(feedbackIssueListFiltersFromInput(issueFiltersFromView(input)), filters({
    listState: "my_created", priority: "untriaged", query: "label:技术", sort: "priority",
  }));
  assert.equal(createIssueViewSchema.safeParse({ ...input, teamId: "other" }).success, false);
  assert.equal(updateIssueViewSchema.safeParse({ ownerUserId: "other" }).success, false);
  assert.equal(updateIssueViewSchema.safeParse({ filtersJson: { priority: "p8" } }).success, false);
  assert.equal(updateIssueViewSchema.safeParse({ filtersJson: { view: "my_created", state: "assigned" } }).success, false);
  assert.deepEqual(updateIssueViewSchema.parse({ name: "新名称" }), { name: "新名称" });
});

test("feedback list filters support explicit stage resolution and priority contracts", () => {
  const feedbackItems = [
    feedback({ id: "fb-open-priority", title: "打开高优", priority: "p1", stage: "open" }),
    feedback({ id: "fb-pending-untriaged", title: "待验证未分诊", priority: null, resolution: "resolved", stage: "pending_verification" }),
    feedback({ id: "fb-closed-priority", title: "已关闭 P1", closedAt: "2026-07-09", closedByUserId: "user-creator", priority: "p1", resolution: "resolved", stage: "closed" }),
  ];

  assert.deepEqual(
    buildFeedbackIssueListProjection({
      comments: [],
      feedback: feedbackItems,
      filters: filters({ listState: "all", priority: "p1", resolution: "resolved", stage: "closed" }),
      projects,
      users,
    }).items.map((item) => item.feedback.id),
    ["fb-closed-priority"],
  );
  assert.deepEqual(
    buildFeedbackIssueListProjection({
      comments: [],
      feedback: feedbackItems,
      filters: filters({ listState: "all", query: "stage:待验证 priority:未分诊 resolution:已解决" }),
      projects,
      users,
    }).items.map((item) => item.feedback.id),
    ["fb-pending-untriaged"],
  );
});

test("feedback list projection uses cursor pagination after filtering and sorting", () => {
  const feedbackItems = [
    feedback({ id: "fb-first", title: "第一条", updatedAt: "2026-07-09" }),
    feedback({ id: "fb-second", title: "第二条", updatedAt: "2026-07-08" }),
    feedback({ id: "fb-third", title: "第三条", updatedAt: "2026-07-07" }),
  ];

  const firstPage = buildFeedbackIssueListProjection({
    comments: [],
    feedback: feedbackItems,
    filters: filters({ listState: "all", sort: "updated-desc" }),
    pagination: feedbackIssueListPaginationFromInput({ limit: "2" }),
    projects,
    users,
  });

  assert.deepEqual(firstPage.items.map((item) => item.feedback.id), ["fb-first", "fb-second"]);
  assert.equal(firstPage.matchedCount, 3);
  assert.equal(firstPage.pageInfo.hasMore, true);
  assert.equal(firstPage.pageInfo.limit, 2);
  assert.ok(firstPage.pageInfo.nextCursor);

  const secondPage = buildFeedbackIssueListProjection({
    comments: [],
    feedback: feedbackItems,
    filters: filters({ listState: "all", sort: "updated-desc" }),
    pagination: feedbackIssueListPaginationFromInput({ cursor: firstPage.pageInfo.nextCursor, limit: "2" }),
    projects,
    users,
  });

  assert.deepEqual(secondPage.items.map((item) => item.feedback.id), ["fb-third"]);
  assert.equal(secondPage.pageInfo.hasMore, false);
  assert.equal(secondPage.pageInfo.nextCursor, null);
});

test("feedback list projection supports priority sort without comment-derived ordering", () => {
  const list = buildFeedbackIssueListProjection({
    comments: [],
    feedback: [
      feedback({ id: "fb-untriaged", title: "未分诊", priority: null, updatedAt: "2026-07-10" }),
      feedback({ id: "fb-p1", title: "P1", priority: "p1", updatedAt: "2026-07-08" }),
      feedback({ id: "fb-p0", title: "P0", priority: "p0", updatedAt: "2026-07-07" }),
      feedback({ id: "fb-p3", title: "P3", priority: "p3", updatedAt: "2026-07-09" }),
    ],
    filters: filters({ listState: "all", sort: "priority" }),
    projects,
    users,
  });

  assert.deepEqual(list.items.map((item) => item.feedback.id), ["fb-p0", "fb-p1", "fb-p3", "fb-untriaged"]);
});

test("feedback list projection can use comment summaries without comment bodies", () => {
  const [item] = buildFeedbackIssueListProjection({
    commentSummaries: [
      {
        commentCount: 3,
        feedbackId: "fb-summary",
        updatedAt: "2026-07-10",
      },
    ],
    feedback: [
      feedback({ id: "fb-summary", title: "摘要反馈", updatedAt: "2026-07-07" }),
    ],
    filters: filters({ listState: "all" }),
    projects,
    users,
  }).items;

  assert.equal(item?.commentCount, 3);
  assert.equal(item?.lastActivityAt, "2026-07-10");
});

test("feedback list projection accepts module query facts for counts pagination and options", () => {
  const list = buildFeedbackIssueListProjection({
    comments: [],
    feedback: [
      feedback({ id: "fb-page", title: "当前页", updatedAt: "2026-07-10" }),
    ],
    filters: filters({ listState: "open" }),
    projectionFacts: {
      assigneeOptions: [{ label: "处理人", value: "user-owner" }],
      authorOptions: [{ label: "创建者", value: "user-creator" }],
      counts: {
        all: 10,
        assigned: 2,
        closed: 3,
        open: 7,
        triage: 1,
        my_created: 4,
        my_subscribed: 2,
        legacy_review: 1,
        unread: 4,
        verification: 1,
      },
      labelOptions: [{ label: "技术问题", value: "技术问题" }],
      matchedCount: 7,
      pageInfo: {
        cursor: null,
        hasMore: true,
        limit: 1,
        nextCursor: "next",
      },
      totalCount: 13,
    },
    projects,
    users,
  });

  assert.deepEqual(list.items.map((item) => item.feedback.id), ["fb-page"]);
  assert.equal(list.matchedCount, 7);
  assert.equal(list.totalCount, 13);
  assert.equal(list.pageInfo.nextCursor, "next");
  assert.deepEqual(list.counts, {
    all: 10,
    assigned: 2,
    closed: 3,
    open: 7,
    triage: 1,
    my_created: 4,
    my_subscribed: 2,
    legacy_review: 1,
    unread: 4,
    verification: 1,
  });
  assert.deepEqual(list.labelOptions, [{ label: "技术问题", value: "技术问题" }]);
});

test("feedback list label options contain only cause categories", () => {
  const list = buildFeedbackIssueListProjection({
    comments: [],
    feedback: [
      feedback({ causeCategories: ["技术问题"], id: "fb-label", impact: "critical", title: "标签" }),
    ],
    filters: filters({ listState: "all" }),
    projects,
    users,
  });

  assert.deepEqual(list.labelOptions, [{ label: "技术问题", value: "技术问题" }]);
  assert.deepEqual(list.items[0]?.labels, [{ key: "cause:技术问题", name: "技术问题", tone: "accent" }]);
});

test("feedback dashboard summary owns lightweight pending aggregates", () => {
  const summary = buildFeedbackDashboardSummary({
    feedback: [
      feedback({
        causeCategories: ["Prompt 问题", "流程问题"],
        description: "**关键** [链接](https://example.com)",
        id: "fb-critical",
        impact: "critical",
        title: "关键反馈",
        updatedAt: "2026-07-10",
      }),
      feedback({
        causeCategories: ["技术问题"],
        id: "fb-medium",
        impact: "medium",
        title: "普通反馈",
        updatedAt: "2026-07-09",
      }),
      feedback({
        id: "fb-closed",
        resolution: "resolved",
        stage: "closed",
        title: "已关闭反馈",
      }),
    ],
    itemLimit: 1,
  });

  assert.equal(summary.pendingCount, 2);
  assert.equal(summary.highImpactCount, 1);
  assert.deepEqual(summary.causeChart, [
    { cause: "技术问题", count: 2 },
    { cause: "流程问题", count: 1 },
  ]);
  assert.deepEqual(summary.pendingItems.map((item) => item.id), ["fb-critical"]);
  assert.equal(summary.pendingItems[0]?.descriptionPreview, "关键 链接");
  assert.equal("description" in (summary.pendingItems[0] ?? {}), false);
});

test("feedback list page query keeps filters while owning cursor and limit params", () => {
  const nextPageParams = new URLSearchParams(feedbackIssueListPageQuery("?state=open&q=crash&cursor=old", {
    cursor: " next-cursor ",
    limit: 20,
  }));

  assert.equal(nextPageParams.get("state"), "open");
  assert.equal(nextPageParams.get("q"), "crash");
  assert.equal(nextPageParams.get("cursor"), "next-cursor");
  assert.equal(nextPageParams.get("limit"), "20");

  const firstPageParams = new URLSearchParams(feedbackIssueListPageQuery("state=open&cursor=old"));
  assert.equal(firstPageParams.get("state"), "open");
  assert.equal(firstPageParams.get("cursor"), null);
  assert.equal(firstPageParams.get("limit"), String(feedbackIssueListDefaultPageLimit));
});

test("feedback list read model page merge appends cursor pages without duplicating issues", () => {
  const feedbackItems = [
    feedback({ id: "fb-first", title: "第一条", updatedAt: "2026-07-09" }),
    feedback({ id: "fb-second", title: "第二条", updatedAt: "2026-07-08" }),
    feedback({ id: "fb-third", title: "第三条", updatedAt: "2026-07-07" }),
  ];
  const firstPage = buildFeedbackIssueListProjection({
    comments: [],
    feedback: feedbackItems,
    filters: filters({ listState: "all", sort: "updated-desc" }),
    pagination: feedbackIssueListPaginationFromInput({ limit: "2" }),
    projects,
    users,
  });
  const secondPage = buildFeedbackIssueListProjection({
    comments: [],
    feedback: feedbackItems,
    filters: filters({ listState: "all", sort: "updated-desc" }),
    pagination: feedbackIssueListPaginationFromInput({ cursor: firstPage.pageInfo.nextCursor, limit: "2" }),
    projects,
    users,
  });

  const merged = mergeFeedbackIssueListReadModelPages(readModelForList(firstPage), readModelForList(secondPage));

  assert.deepEqual(merged.list?.items.map((item) => item.feedback.id), ["fb-first", "fb-second", "fb-third"]);
  assert.deepEqual(merged.feedback.map((item) => item.id), ["fb-first", "fb-second", "fb-third"]);
  assert.equal(merged.list?.matchedCount, 3);
  assert.equal(merged.list?.pageInfo.hasMore, false);
  assert.equal(merged.list?.pageInfo.nextCursor, null);
});

test("feedback relation summaries come from relation facts instead of report or comment text", () => {
  const source = feedback({
    id: "fb-source",
    title: "源反馈",
    description: "正文提到了 #fb-text-only，但没有关系事实。",
    relations: [
      {
        id: "rel-1",
        type: "duplicates",
        sourceFeedbackId: "fb-source",
        targetFeedbackId: "fb-target",
        createdBy: "user-creator",
        createdAt: "2026-07-07",
      },
    ],
  });
  const target = feedback({ id: "fb-target", title: "目标反馈" });
  const textOnly = feedback({ id: "fb-text-only", title: "只出现在正文里的反馈" });

  assert.deepEqual(feedbackIssueRelationSummaries({ feedback: source, feedbackReferences: [target, textOnly] }), [
    {
      direction: "outgoing",
      id: "fb-target",
      issueKey: target.issueKey,
      relationId: "rel-1",
      title: "目标反馈",
      type: "duplicates",
    },
  ]);
});

test("feedback list filter preference stores project first and skips default filters", () => {
  assert.equal(feedbackIssueListFilterQueryFromSearchParams(new URLSearchParams("view=verification")), "state=verification");
  const query = feedbackIssueListFilterQueryFromSearchParams(
    new URLSearchParams({
      impact: "high",
      project: "project-client",
      q: "  crash  ",
      sort: "priority",
      state: "open",
    }),
  );

  assert.equal(query, "project=project-client&q=crash&impact=high");
});

test("feedback list filter preference restores sanitized query params", () => {
  const restored = parseStoredFeedbackIssueListFilterParams(JSON.stringify({
    query: "project=project-client&state=closed&impact=Broken&sort=created-desc&unknown=1",
    version: 1,
  }));

  assert.equal(restored?.toString(), "project=project-client&state=closed&sort=created-desc");
});

test("feedback list user preference stores active filter slots without default values", () => {
  const record = feedbackIssueListFilterPreferenceRecordFromSearchParams(
    new URLSearchParams({
      impact: "high",
      project: "project-client",
      q: "  crash  ",
      sort: "priority",
      state: "open",
    }),
  );

  assert.deepEqual(record, {
    values: {
      impact: "high",
      project: "project-client",
      q: "crash",
    },
    version: 1,
  });
});

test("feedback list user preference restores through canonical URL params", () => {
  const restored = feedbackIssueListFilterParamsFromPreferenceRecord({
    values: {
      impact: "Broken",
      project: "project-client",
      sort: "created-desc",
      state: "closed",
      unknown: "ignored",
    },
    version: 1,
  });

  assert.equal(restored?.toString(), "project=project-client&state=closed&sort=created-desc");
});

test("feedback list user preference keeps lifecycle and priority filters", () => {
  const record = feedbackIssueListFilterPreferenceRecordFromSearchParams(
    new URLSearchParams({
      priority: "none",
      resolution: "resolved",
      stage: "pending_verification",
    }),
  );

  assert.deepEqual(record, {
    values: {
      priority: "untriaged",
      resolution: "resolved",
      stage: "pending_verification",
    },
    version: 1,
  });

  const restored = feedbackIssueListFilterParamsFromPreferenceRecord(record);
  assert.equal(restored?.toString(), "stage=pending_verification&resolution=resolved&priority=untriaged");
});

test("feedback current-view CSV export uses stable contract columns and escapes user text", () => {
  const [item] = buildFeedbackIssueListItems({
    comments: [],
    feedback: [
      feedback({
        id: "fb-export",
        startDate: "2026-07-07", dueDate: "2026-08-09",
        stage: "closed", resolution: "resolved", closedAt: "2026-08-08T09:00:00Z",
        title: '导出 "CSV"',
        description: "第一行\n第二行",
        priority: "p1",
        projectId: "project-client",
        relations: [
          {
            id: "rel-export",
            createdAt: "2026-07-07",
            sourceFeedbackId: "fb-export",
            targetFeedbackId: "fb-target",
            type: "related",
          },
        ],
      }),
    ],
    projects,
    users,
  });

  const csv = buildFeedbackIssueCurrentViewCsv({
    exportedAt: "2026-08-08T10:11:12.000Z",
    filters: filters({ listState: "open", projectId: "project-client", query: "CSV" }),
    items: item ? [item] : [],
  });

  assert.match(csv, /^\uFEFF"export_version","exported_at","feedback_id"/);
  assert.match(csv, /"orf\.feedback\.current_view\.v1","2026-08-08T10:11:12\.000Z","fb-export"/);
  assert.match(csv, /"2026-07-07","2026-08-09","2026-08-08T09:00:00Z"/);
  assert.match(csv, /"导出 ""CSV"""/);
  assert.match(csv, /"第一行\n第二行"/);
  assert.match(csv, /"related:fb-export->fb-target"/);
  assert.match(csv, /"open","project-client","CSV"/);
  assert.equal(feedbackIssueCsvExportFileName("2026-08-08T10:11:12.000Z"), "orf-feedback-current-view-20260808-101112.csv");
});

test("feedback timeline groups one follow-up instead of repeating comment lifecycle and assignee rows", () => {
  const activities: FeedbackWebActivityItem[] = [
    activity("metadata", "feedback.metadata.changed", "2026-08-08T10:00:00.000Z"),
    activity("comment", "feedback.comment.created", "2026-08-08T11:00:00.000Z", { commentMessageId: "message-1", followUpId: "message-1" }),
    activity("assignee", "feedback.assignee.changed", "2026-08-08T11:00:00.000Z", { followUpId: "message-1" }),
    activity("lifecycle", "feedback.lifecycle.changed", "2026-08-08T11:00:00.000Z", { followUpId: "message-1" }),
    activity("assignee-only", "feedback.assignee.changed", "2026-08-08T12:00:00.000Z", { followUpId: "follow-up-2" }),
    activity("lifecycle-only", "feedback.lifecycle.changed", "2026-08-08T12:00:00.000Z", { followUpId: "follow-up-2" }),
  ];
  const comment = {
    message: {
      author: "成员",
      body: "已完成处理",
      createdAt: "2026-08-08T11:00:00.000Z",
      id: "message-1",
    },
    thread: {
      createdAt: "2026-08-08T11:00:00.000Z",
      id: "thread-1",
      messages: [],
      status: "open",
      targetId: "feedback-1",
      targetTitle: "反馈",
      targetType: "feedback",
      updatedAt: "2026-08-08T11:00:00.000Z",
    },
  };

  const timeline = feedbackIssueTimelineEntries(activities, [comment]);

  assert.equal(timeline.length, 3);
  assert.deepEqual(timeline.map((entry) => entry.kind), ["activity", "comment", "activity"]);
  assert.deepEqual(timeline[1]?.activities.map((entry) => entry.id), ["assignee", "lifecycle"]);
  assert.deepEqual(timeline[2]?.activities.map((entry) => entry.id), ["assignee-only", "lifecycle-only"]);
  assert.deepEqual(feedbackTimelineRows(timeline), timeline);

  const withComment = feedbackIssueTimelineEntries([
    activity("before", "feedback.report.changed", "2026-08-08T10:59:00.000Z"),
    activity("after", "feedback.report.changed", "2026-08-08T11:01:00.000Z"),
  ], [comment]);
  assert.deepEqual(feedbackTimelineRows(withComment).map(row => row.kind), ["activity", "comment", "activity"]);
});

test("报告修改只折叠同人、同来源的相邻独立活动，保留每次修改的顺序", () => {
  const report = (id: string, actorUserId: string, source?: string, followUpId?: string) => ({
    ...activity(id, "feedback.report.changed", "2026-08-08T11:00:00.000Z", { source, followUpId }),
    actorUserId,
  });
  const activities = [
    report("1", "a"), report("2", "a"), report("3", "a"),
    report("4", "b"), report("5", "b", "gitlab"), report("6", "b", "gitlab"),
    report("7", "b", "gitlab_conflict_resolved"), report("8", "b"),
    report("9", "b", undefined, "follow-up"), report("10", "b"),
    activity("11", "feedback.lifecycle.changed", "2026-08-08T11:00:00.000Z"),
    report("12", "b"),
  ];
  const timeline = feedbackIssueTimelineEntries(activities, []);
  const rows = feedbackTimelineRows(timeline);
  assert.deepEqual(rows.map(row => row.activities.map(item => item.id)), [
    ["1", "2", "3"], ["4"], ["5", "6"], ["7"], ["8"], ["9"], ["10"], ["11"], ["12"],
  ]);
  assert.deepEqual(rows.filter(row => row.kind === "reportChanges").map(row => row.activities.length), [3, 2]);
  assert.deepEqual(timeline.map(row => row.activities), activities.map(item => [item]));
});

function activity(
  id: string,
  activityType: FeedbackWebActivityItem["activityType"],
  at: string,
  payload: Record<string, unknown> = {},
): FeedbackWebActivityItem {
  return { activityType, at, id, payload, sequence: Number.parseInt(id.replace(/\D/g, ""), 10) || 1 };
}

function filters(input: Partial<FeedbackIssueListFilters>): FeedbackIssueListFilters {
  return {
    start: "All", completed: "All", due: "All",
    assigneeUserId: "All",
    authorUserId: "All",
    cause: "All",
    impact: "All",
    listState: "all",
    priority: "All",
    projectId: "All",
    query: "",
    resolution: "All",
    sort: "updated-desc",
    stage: "All",
    ...input,
  };
}

function feedback(input: Partial<FeedbackWebIssue> & Pick<FeedbackWebIssue, "id" | "title">): FeedbackWebIssue {
  return {
    activity: [],
    issueNumber: 1,
    issueKey: feedbackIssueKey(input.issueNumber ?? 1),
    teamAdopted: true,
    selfCloseEligible: false,
    startDate: null,
    dueDate: null,
    capabilities: deriveFeedbackCapabilities({ actor: feedbackActorFixture(), feedback: feedbackEntityFixture() }),
    causeCategories: ["技术问题"],
    createdAt: "2026-07-07",
    createdBy: "user-creator",
    impact: "high",
    lastActivityByUserId: "user-creator",
    lastActivitySequence: 0,
    lastSeenSequence: 0,
    priority: null,
    reportAttachments: [],
    relations: [],
    requiresAction: false,
    assigneeUserId: "user-owner",
    description: "正文",
    projectId: input.projectId ?? null,
    stage: "open",
    resolution: null,
    updatedAt: "2026-07-07",
    updatedBy: "user-creator",
    unread: false,
    version: 0,
    closedAt: null,
    closedByUserId: null,
    ...input,
  };
}

function readModelForList(list: ReturnType<typeof buildFeedbackIssueListProjection>): FeedbackIssueReadModelData {
  return {
    comments: [],
    feedback: list.items.map((item) => item.feedback),
    list,
    projects,
    users,
  };
}

test("团队视图全员可读，成员不能新建、改写、降为私有、提升个人视图或删除", async (t) => {
  const { get, app, viewer, statements } = issueQueryApp(t);
  const base = "/api/issues/views";
  const url = base + "/team-view";
  const create = () => app.inject({ method: "POST", url: base, payload: { scope: "team", name: "近期" } });
  const edit = () => app.inject({ method: "PATCH", url, payload: { name: "本周" } });
  const remove = () => app.inject({ method: "DELETE", url });
  viewer.user.id = "user-owner";
  assert.equal((await get(url)).view.scope, "team");
  assert.deepEqual(statements.at(-1)?.params, ["team-1", "personal", "user-owner", "team", "team-view"]);
  assert.equal((await create()).statusCode, 403);
  assert.equal((await edit()).statusCode, 404);
  assert.equal((await remove()).statusCode, 404);
  assert.deepEqual(statements.filter(statement => statement.text.includes('"feedback_saved_views"')).at(-1)?.params, ["team-1", "personal", "user-owner", "team-view"]);
  assert.equal((await app.inject({ method: "PATCH", url, payload: { scope: "personal" } })).statusCode, 404);
  assert.equal((await app.inject({ method: "PATCH", url: base + "/view-1", payload: { scope: "team" } })).statusCode, 404);
  viewer.user.role = "admin";
  assert.equal((await app.inject({ method: "GET", url: base + "/view-1" })).statusCode, 404);
  assert.equal((await app.inject({ method: "DELETE", url: base + "/view-1" })).statusCode, 404);
  assert.equal((await create()).statusCode, 200);
  assert.deepEqual(statements.at(-1)?.params.slice(1, 5), ["team-1", "user-owner", "team", "近期"]);
  assert.equal((await edit()).statusCode, 200);
  assert.deepEqual(statements.filter(statement => statement.text.includes('"feedback_saved_views"')).at(-1)?.params.slice(-5), ["team-1", "personal", "user-owner", "team", "team-view"]);
  assert.equal((await remove()).statusCode, 200);
  assert.equal(createIssueViewSchema.safeParse({ name: "公开", scope: "public" }).success, false);
});

test("due:soon 按北京日历从今天到第七天，排除逾期、未设日期和已关闭", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-30T16:00:00Z") });
  const items = buildFeedbackIssueListItems({
    users, projects, feedback: [
      feedback({ id: "yesterday", title: "yesterday", dueDate: "2026-12-30" }),
      feedback({ id: "today", title: "today", dueDate: "2026-12-31" }),
      feedback({ id: "last", title: "last", stage: "pending_verification", dueDate: "2027-01-07" }),
      feedback({ id: "later", title: "later", dueDate: "2027-01-08" }),
      feedback({ id: "none", title: "none", dueDate: null }),
      feedback({ id: "resolved", title: "resolved", stage: "closed", dueDate: "2027-01-02" }),
    ],
  });
  assert.deepEqual(filterFeedbackIssueListItems(items, filters({ query: "due:soon", listState: "all" }))
    .map(({ feedback }) => feedback.id).sort(), ["last", "today"]);
  const { app, statements } = issueQueryApp(t);
  for (const route of ["", "/export.csv", "/insights"]) {
    statements.length = 0;
    assert.equal((await app.inject({ method: "GET", url: "/api/issues" + route + "?q=due:soon" })).statusCode, 200);
    const query = statements.find(({ text }) => text.includes('"due_date" between'));
    assert.ok(query, route);
    assert.match(query.text, /"stage" <> 'closed' and .*"due_date" between/);
    assert.deepEqual(query.params.slice(-2), ["2026-12-31", "2027-01-07"]);
  }
});

test("全局快捷键避开输入、富文本、弹层和输入法组合态，并区分切换与连续按键", () => {
  const shortcut = (key: string, overrides = {}, tag = "", modal = false) => issueShortcut({
    key, target: {
      closest: (selector: string) => tag && selector.includes(tag) ? {} : null,
      ownerDocument: { querySelector: () => modal ? {} : null },
    }, ...overrides,
  } as unknown as KeyboardEvent);
  for (const key of ["c", "j", "k", "a", "s", "p", "l", "f", "e", "Enter", "Escape"]) {
    assert.equal(shortcut(key), key.toLowerCase());
    for (const tag of ["input", "textarea", "select", "contenteditable", "textbox", "combobox", "dialog", "listbox"]) {
      assert.equal(shortcut(key, {}, tag), null);
    }
    for (const state of [{ defaultPrevented: true }, { isComposing: true }, { keyCode: 229 }, { altKey: true }]) {
      assert.equal(shortcut(key, state), null);
    }
    assert.equal(shortcut(key, {}, "", true), null);
  }
  assert.equal(shortcut("?", { shiftKey: true }), "?");
  assert.equal(shortcut("?", { shiftKey: true }, "input"), null);
  assert.equal(shortcut("?", { shiftKey: true }, "", true), null);
  assert.equal(shortcut("p", { shiftKey: true }), null);
  assert.equal(shortcut("k", { metaKey: true }), "mod+k");
  assert.equal(shortcut("k", { ctrlKey: true }), "mod+k");
  assert.equal(shortcut("k", { ctrlKey: true }, "input"), null);
  assert.equal(shortcut("c", { ctrlKey: true }), null);
  assert.equal(shortcut("c", { repeat: true }), null);
  assert.equal(shortcut("j", { repeat: true }), "j");
  for (const key of ["ArrowUp", "ArrowDown", "J", "K"]) {
    assert.equal(shortcut(key, { shiftKey: true, repeat: true }), key.toLowerCase());
  }
  for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
    assert.equal(shortcut("a", modifier), "mod+a");
    assert.equal(shortcut("a", modifier, "textarea"), null);
  }
  for (const key of [" ", "x", "1", "2", "3", "/"]) {
    assert.equal(shortcut(key), key);
    assert.equal(shortcut(key, { repeat: true }), null);
    assert.equal(shortcut(key, { isComposing: true }), null);
  }
  assert.equal(shortcut(" ", {}, "button"), null);
});

test("普通子问题表单不要求聊天来源，传入时仍校验来源字段", () => {
  const fields = { parentId: "parent", title: "子项", description: "描述", priority: "", causeCategories: '["体验"]' };
  const input = createFeedbackMultipartFieldsSchema.parse(fields);
  assert.equal(input.parentId, "parent");
  assert.equal(input.projectId, undefined);
  assert.equal(input.sourceRef, undefined);
  assert.equal(createFeedbackMultipartFieldsSchema.safeParse({ ...fields, sourceRef: "{}" }).success, false);
});

test("筛选胶囊替换同维度查询语句，保留限定项目、其他条件和排序", () => {
  const state = workbenchLocation("/issues", new URLSearchParams({
    q: 'assignee:me due:soon label:"Mobile UI" 体验 sort:updated-desc', priority: "p1",
  }), "project-a");
  assert.deepEqual(activeFilters(state).map(c => c.key), ["priority", "assignee", "label", "due", "q"]);
  const replace = (changes: Record<string, string | null>) =>
    workbenchLocation("/issues", withChanges(state.params, changes), state.projectId);
  const next = replace(changeFilter(state, "assignee", "user-b"));
  assert.equal(next.save.filtersJson.assignee, "user-b");
  assert.equal(next.save.queryText, 'due:soon label:"Mobile UI" 体验 sort:updated-desc');
  assert.equal(changeFilter(next, "q", "owner:me").assignee, undefined);
  const searched = replace(changeFilter(state, "q", "aio#476"));
  assert.equal(searched.filters.query, 'assignee:me due:soon label:"Mobile UI" sort:updated-desc aio#476');
  assert.equal(searched.filters.priority, "p1");
  assert.equal(changeFilter(searched, "q", null).q, 'assignee:me due:soon label:"Mobile UI" sort:updated-desc');
  assert.equal(replace(changeFilter(state, "due", null)).query.includes("due"), false);
  const cleared = replace(clearFilters(state));
  assert.deepEqual(activeFilters(cleared), []);
  assert.equal(cleared.filters.projectId, "project-a");
  assert.equal(cleared.filters.query, "sort:updated-desc");
});

test("只允许回执版本撤销，冲突后不再发起写入", async t => {
  const issue = feedback({ id: "a", title: "撤销", version: 12, priority: "p2" });
  const receipt = { version: 13, changed: true, stage: issue.stage, startDate: issue.startDate, closedAt: issue.closedAt ?? null };
  const edit = { type: "setPriority", priority: "p0" } as const;
  const reverse = undoInput(issue, edit, receipt);
  assert.deepEqual(reverse, { expectedVersion: 13, priority: "p2" });
  assert.equal(undoInput(issue, edit, { ...receipt, changed: false }), undefined);
  assert.equal(undoInput(issue, { type: "setProject", projectId: null }, receipt), undefined);
  assert.deepEqual(undoInput(issue, { type: "addLabel", label: "体验" }, receipt),
    { expectedVersion: 13, causeCategories: issue.causeCategories });
  assert.deepEqual(undoInput(issue, { type: "setDueDate", dueDate: "2026-12-01" }, receipt),
    { expectedVersion: 13, dueDate: null });
  const request = t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 409 }));
  assert.equal(await undoMetadata(issue.id, reverse!), "问题已被更新，无法撤销，已刷新最新内容");
  assert.equal(request.mock.callCount(), 1);
  const body = request.mock.calls[0].arguments[1]?.body;
  assert.ok(typeof body === "string");
  assert.deepEqual(JSON.parse(body), reverse);
});

test("G 导航只消费窗口内的已定义目标，命令面板保留服务端正文命中", async t => {
  // The shell imports the version constant supplied by Vite in production.
  const version = "__ORF_CLIENT_VERSION__";
  Object.assign(globalThis, { [version]: "test" });
  t.after(() => { Reflect.deleteProperty(globalThis, version); });
  const { navigationChord } = await import("../src/config/navigation");
  for (const [key, path] of Object.entries({ p: "/projects", a: "/issues", c: "/chat", m: "/my-issues", t: "/triage", i: "/inbox", w: "/work-logs" })) {
    assert.equal(navigationChord(key, 100, 900)?.path, path);
    assert.equal(navigationChord(key, 100, 901), undefined);
    assert.equal(navigationChord(key, null, 200), undefined);
  }
  const { buildCommandPaletteSections } = await import("../src/components/commandMenuModel");
  const { emptyWorkbenchNavigationStack } = await import("../src/features/workbench-navigation/workbenchNavigationModel");
  const stack = emptyWorkbenchNavigationStack();
  const result = buildCommandPaletteSections({
    query: "正文特有词", currentUser: null, currentHref: null, lastLocation: null, attentionCount: 0,
    appearanceMode: "light", workbenchStack: stack, storedStack: stack,
    webModuleCommandItems: [
      { type: "问题", path: "/issues/ORF-1", label: "欢迎", searchText: "ORF-1 欢迎", serverMatch: true },
      { type: "项目", path: "/projects/a", label: "导航", searchText: "导航" },
    ],
  });
  assert.deepEqual(result.flatItems.map(item => item.label), ["欢迎"]);
});

test("负向条件用同一组成员和标签生成 SQL 与内存过滤，保留空值", async t => {
  const { get, statements } = issueQueryApp(t);
  const items = buildFeedbackIssueListItems({ users, projects, feedback: [
    feedback({ id: "1", title: "空", assigneeUserId: null, priority: null, causeCategories: ["甲"] }),
    feedback({ id: "2", title: "甲乙", assigneeUserId: "user-creator", causeCategories: ["甲", "乙"], priority: "p1" }),
    feedback({ id: "3", title: "丙", causeCategories: ["丙"], projectId: "project-client", priority: "p2" }),
  ] });
  const viewer = { userId: "user-creator", subscribedIssueIds: new Set<string>(), legacyMaxNumber: 0 };
  const cases: [string, string[], RegExp][] = [
    ["-priority:p1 -assignee:me", ["1", "3"], /"priority".*is not true/i],
    ["-assignee:none", ["2", "3"], /"assignee_user_id" is null\) is not true/i],
    ["-project:none", ["3"], /"project_id" is null\) is not true/i],
    ["label:甲 -label:乙", ["1"], /not exists/i],
    ["-label:乙 -label:丙", ["1"], /not \(exists[\s\S]*or exists/i],
    ["-milestone:none", [], /"milestone_id" is null\) is not true/i],
    ["-project:不存在", [], /false/],
    ["stage:open -stage:open", [], /"stage".*is not true/i],
  ];
  for (const [query, expected, pattern] of cases) {
    const actual = filterFeedbackIssueListItems(items, filters({ query }), viewer, { users, projects });
    assert.deepEqual(actual.map(x => x.feedback.id).sort(), expected, query);
    statements.length = 0;
    await get("/api/issues?" + new URLSearchParams({ view: "all", q: query }));
    const statement = statements.find(s => s.text.includes('from "feedback" where') && s.text.includes("order by case"));
    assert.match(statement!.text, pattern, query);
  }
});

test("resolution SQL 过滤按待验证占位值归一化，与领域语义保持一致", async t => {
  const { get, statements } = issueQueryApp(t);
  const items = buildFeedbackIssueListItems({ users, projects, feedback: [
    feedback({ id: "open-none", title: "待办无结论", stage: "open", resolution: null }),
    feedback({ id: "pending-placeholder", title: "待验占位", stage: "pending_verification", resolution: null }),
    feedback({ id: "pending-resolved", title: "待验已解决", stage: "pending_verification", resolution: "resolved" }),
    feedback({ id: "closed-unspecified", title: "关闭未指定", stage: "closed", resolution: "unspecified" }),
    feedback({ id: "closed-resolved", title: "关闭已解决", stage: "closed", resolution: "resolved" }),
  ] });
  const normalizedCase = /\(case when "feedback"\."stage" = 'pending_verification' and "feedback"\."resolution" = 'unspecified' then null else "feedback"\."resolution" end\)/;
  const cases: [string, string[], RegExp, unknown[]][] = [
    ["resolution:none", ["open-none", "pending-placeholder"], new RegExp(normalizedCase.source + " is null"), []],
    ["-resolution:none", ["closed-resolved", "closed-unspecified", "pending-resolved"], new RegExp("\\(" + normalizedCase.source + " is null\\) is not true"), []],
    ["resolution:unspecified", ["closed-unspecified"], new RegExp(normalizedCase.source + " in \\(\\$\\d+\\)"), ["unspecified"]],
    ["-resolution:resolved", ["closed-unspecified", "open-none", "pending-placeholder"], new RegExp("\\(" + normalizedCase.source + " in \\(\\$\\d+\\)\\) is not true"), ["resolved"]],
    ["-resolution:unspecified", ["closed-resolved", "open-none", "pending-placeholder", "pending-resolved"], new RegExp("\\(" + normalizedCase.source + " in \\(\\$\\d+\\)\\) is not true"), ["unspecified"]],
  ];
  for (const [query, expected, pattern, expectedParams] of cases) {
    const actual = filterFeedbackIssueListItems(items, filters({ query }), undefined, { users, projects });
    assert.deepEqual(actual.map(item => item.feedback.id).sort(), expected, query);
    statements.length = 0;
    await get("/api/issues?" + new URLSearchParams({ view: "all", q: query }));
    const statement = statements.find(s => s.text.includes('from "feedback" where') && s.text.includes("order by case"));
    assert.ok(statement, query);
    assert.match(statement.text, pattern, query);
    for (const param of expectedParams) {
      assert.ok(statement.params.includes(param), `${query} params should include ${String(param)}`);
    }
  }
});

test("扩展视图依据完整查询解析分流，手动排序在查询串和字段中均受保护", async t => {
  const { app, statements } = issueQueryApp(t);
  for (const queryText of ["-stage:closed", "milestone:none", "-label:甲", "sort:manual", "sort:manual sort:priority", ""]) {
    const view = createIssueViewSchema.parse({ name: "视图", queryText, sortKey: queryText ? "priority" : "manual" });
    assert.equal(requiresExtendedIssueView(view), true);
    const response = await app.inject({ method: "POST", url: "/api/issues/views", payload: view });
    assert.equal(response.statusCode, 200);
    assert.match(statements.at(-1)!.text, /^insert into "feedback_extended_views"/);
  }
  assert.equal(requiresExtendedIssueView(createIssueViewSchema.parse({ name: "旧版", queryText: "stage:open" })), false);
});

test("手动排序保留 bigint 精度，校验同间隙和筛选锚点，重排保留原顺序", () => {
  const left = 9007199254740993n;
  const rows = [{ id: "a", sortOrder: left }, { id: "b", sortOrder: left + 6n }];
  assert.equal(assignRanks([...rows], 1, "c")[0].sortOrder, left + 3n);
  assert.deepEqual(assignRanks([rows[0], { id: "tail", sortOrder: null }], 1, "c"),
    [{ id: "c", sortOrder: left + 1024n }]);
  const gap = { beforeIssueId: "a", afterIssueId: "b", expectedVersion: 2 };
  assert.equal(insertionIndex(rows, gap), 1);
  const hidden = [rows[0], { id: "c", sortOrder: left + 1n }, rows[1]];
  assert.equal(insertionIndex(hidden, gap), null);
  const filtered = { ...gap, filtered: true, anchorMode: "after_before" as const, expectedAnchorSortOrder: left.toString() };
  assert.equal(insertionIndex(hidden, filtered), 1);
  assert.equal(insertionIndex(hidden, { ...filtered, expectedAnchorSortOrder: null }), null);
  const ranks = assignRanks([...hidden], 1, "x");
  assert.deepEqual(ranks.map(r => r.id), ["a", "x", "c"]);
  assert.ok(ranks.at(-1)!.sortOrder < rows[1].sortOrder);
  assert.ok(ranks.every((r, i) => !i || r.sortOrder === ranks[i - 1].sortOrder + 1024n));
});

test("Shift 闭区间可跨批次选择或缩减范围，筛选拖排使用可见锚点", () => {
  const rows = buildFeedbackIssueListItems({ users, feedback: Array.from({ length: 72 }, (_, n) =>
    feedback({ id: String(n), title: String(n), sortOrder: String(n) })) });
  const selected = new Set(["0"]);
  assert.equal(rangeSelection(rows, selected, "71", "0").size, 72);
  assert.deepEqual([...rangeSelection(rows, selected, "0", "2", true)], ["0", "1", "2"]);
  assert.deepEqual([...rangeSelection(rows, selected, "1", "2", true)], ["0", "1", "2"]);
  assert.deepEqual([...selected], ["0"]);
  const fifty = rangeSelection(rows, selected, "49", "0")!;
  assert.equal(fifty.size, 50);
  assert.equal(rangeSelection(rows, fifty, "0", "49")!.size, 0);
  assert.deepEqual(manualOrderInput(rows, 0, 2, true), {
    beforeIssueId: "2", afterIssueId: "3", expectedVersion: 0, filtered: true,
    anchorMode: "after_before", expectedAnchorSortOrder: "2",
  });
});

test("稍后提醒独立于回执，强提醒只唤醒较早设置的提醒，读取不修改游标", async t => {
  const { reminder, get, now, statements } = issueQueryApp(t);
  reminder.at = new Date(now + 1).toISOString();
  reminder.until = new Date(now + 60_000).toISOString();
  const counts = await get("/api/inbox/counts");
  assert.deepEqual(counts, { unreadCount: 0, activeCount: 0, snoozeDueCount: 0, snoozedCount: 1, nextWakeAt: reminder.until });
  assert.equal((await get("/api/inbox?filter=snoozed")).items[0].snoozeDue, false);
  reminder.at = new Date(now - 1).toISOString();
  assert.equal((await get("/api/inbox")).activeCount, 1);
  reminder.at = new Date(now).toISOString();
  reminder.until = new Date(now).toISOString();
  const due = await get("/api/inbox");
  assert.deepEqual([due.unreadCount, due.snoozeDueCount, due.activeCount], [1, 1, 1]);
  assert.ok(statements.every(s => !/^(update|insert|delete)/i.test(s.text)));
});

test("混合项目批量移动只提示跨项目且挂有里程碑的问题，不向同项目写入空里程碑", () => {
  const issues = ["a", "b", "c"].map((id, i) => feedback({
    id, title: id, projectId: i === 0 ? "target" : "previous", milestoneId: i === 2 ? null : "m-" + id,
  }));
  assert.equal(milestonesToClear(issues, "target"), 1);
  assert.equal(milestonesToClear(issues, null), 2);
  for (const issue of issues) {
    assert.deepEqual(metadataPatch(issue, { type: "setProject", projectId: "target", clearMismatchedMilestone: true }),
      { projectId: "target", clearMilestoneOnProjectChange: true });
  }
});

test("收件箱首条按 ID 选中，置顶与重排不打断编辑，离开列表后才选相邻项", () => {
  const [a, b, c, due] = ["a", "b", "c", "due"].map(id => ({ id }));
  const previous = [a, b, c];
  const selected = inboxSelection(undefined, [], previous);
  assert.equal(selected, a.id);
  assert.equal(inboxSelection(selected, previous, [due, c, a, b]), a.id);
  assert.equal(inboxSelection(b.id, previous, [due, a, c]), c.id);
  assert.equal(inboxSelection(c.id, previous, [due, a, b]), b.id);
  assert.equal(inboxSelection(a.id, previous, []), undefined);
  assert.equal(inboxSelection(null, previous, [due, ...previous]), null);
  const queue = Array.from({ length: 72 }, (_, i) => ({ id: String(i + 1) }));
  assert.equal(inboxSelection("30", queue, [due, ...queue.filter(row => row.id !== "30")]), "31");
  assert.equal(inboxSelection("72", queue, queue.slice(0, -1)), "71");
});

test("保存视图摘要复用查询解析，保留原查询、里程碑 ID 与手动排序存储方式", () => {
  const project = projects[0];
  const milestone = { id: "milestone-234", name: "发布候选版", projectId: project.id, archivedAt: null };
  const directory = [{ ...project, milestones: [milestone] }];
  const view = createIssueViewSchema.parse({ name: "版本跟进", queryText: "milestone:" + milestone.id });
  const original = structuredClone(view);
  assert.equal(issueViewSummary(view, directory), "全部 · 里程碑为发布候选版");
  assert.equal(issueViewSummary(view, []), "全部 · 里程碑为未知里程碑");
  assert.equal(issueViewSummary({ ...view, queryText: "-stage:closed" }), "全部 · 阶段不是已关闭");
  for (const queryText of ["", "sort:manual"]) {
    assert.equal(issueViewSummary({ ...view, queryText, sortKey: "manual" }), "全部 · 手动排序");
  }
  assert.equal(issueViewSummary({ ...view, queryText: "sort:manual" }), "全部 · 手动排序");
  const mixed = { ...view, filtersJson: { project: project.id }, queryText: "-milestone:none -label:体验" };
  assert.equal(issueViewSummary(mixed, directory), "全部 · 项目为客户端项目 · 有里程碑 · 不含标签体验");
  assert.deepEqual(view, original);
});

test("同字段取并集，跨字段取交集，只警告明确冲突且保留未排除的候选项", async t => {
  const { get, statements } = issueQueryApp(t);
  const items = buildFeedbackIssueListItems({ users, projects, feedback: [
    feedback({ id: "0", title: "零", priority: "p0", causeCategories: ["甲"] }),
    feedback({ id: "1", title: "一", priority: "p1", causeCategories: ["乙"] }),
    feedback({ id: "2", title: "二", priority: "p2", causeCategories: ["乙"] }),
  ] });
  const query = "priority:p0 priority:p1";
  const ids = (q: string) => filterFeedbackIssueListItems(items, filters({ query: q })).map(i => i.feedback.id).sort();
  const warning = (q: string) => resolveIssueTerms(filters({}), parseFeedbackIssueListQuery(q), { users, projects }).warning;
  assert.deepEqual(ids(query), ["0", "1"]);
  assert.deepEqual(ids(query + " label:甲 label:乙"), ["0", "1"]);
  assert.deepEqual(ids(query + " label:乙"), ["1"]);
  assert.equal(warning(query), null);
  assert.equal(warning(query + " -priority:p0"), "筛选条件冲突");
  assert.deepEqual(ids(query + " -priority:p0"), ["1"]);
  await get("/api/issues?" + new URLSearchParams({ view: "open", q: query }));
  const select = statements.find(s => s.text.includes("order by case") && s.params.includes("p0"));
  assert.match(select!.text, /"priority" in \(\$\d+, \$\d+\)/);
  assert.ok(["p0", "p1", "open", "in_progress", "pending_verification"].every(v => select!.params.includes(v)));
});

test("GitLab 编号支持路径片段且列表与引用均按本团队匹配", async t => {
  const { get, statements } = issueQueryApp(t);
  for (const path of ["", "aio", "develop/aio"]) {
    const q = path + "#476";
    assert.deepEqual(gitLabIssueSearch(q), { path, iid: 476 });
    for (const base of ["/api/issues", "/api/issues/references"]) {
      statements.length = 0;
      await get(base + "?" + new URLSearchParams({ q }));
      const match = statements.find(s => s.text.includes('from "feedback_gitlab_issues"') && s.params.includes(476));
      assert.ok(match?.params.includes("%" + path + "%"), base + " " + q);
      assert.match(match!.text, /"feedback_gitlab_issues"."team_id" = "feedback"."team_id"/);
    }
  }
  for (const invalid of ["#0", "#2147483648", "ORF-476", "aio#476x"]) assert.equal(gitLabIssueSearch(invalid), null);
});

test("保存视图还原入口与展示偏好，展示参数不进入列表查询", () => {
  for (const project of [undefined, "project-client"]) {
    assert.equal(workbenchLocation("/issues", new URLSearchParams(), project).view, "open");
  }
  for (const [route, params] of [
    ["/triage", "group=assignee&hiddenColumns=key,time"],
    ["/triage", "split=0&group=none&hiddenColumns=none"],
    ["/issues", "view=all&layout=board&group=priority&triageColumn=hide"],
    ["/issues", "layout=board&split=1&group=project"],
    ["/my-issues", "view=my_created&group=project"],
  ]) {
    const state = workbenchLocation(route, new URLSearchParams(params));
    const saved = createIssueViewSchema.parse({ ...state.save, name: "我的视图" });
    const url = new URL(issueViewUrl({ ...saved, id: "view", teamId: "t", ownerUserId: "u", createdAt: "", updatedAt: "" }), "https://orf.local");
    assert.equal(url.pathname, route);
    const restored = workbenchLocation(url.pathname, url.searchParams);
    assert.deepEqual(restored.save, state.save);
    assert.equal(restored.query, state.query);
    assert.doesNotMatch(restored.query, /split|group|layout|triageColumn|hiddenColumns|display/);
    if (route === "/triage") assert.equal(restored.split, !params.includes("split=0"));
    if (params.includes("split=1")) assert.equal(restored.split, true);
  }
});

test("排期在元数据与批量写入共用校验，完成时间只允许已关闭问题校准", async t => {
  const { app, statements, wakes, get } = issueQueryApp(t);
  const { feedback: [closedIssue] } = await get("/api/issues/closed");
  assert.equal(closedIssue.closedAt, "2026-07-08T00:00:00.000Z");
  const items = [{ id: "fb-1", expectedVersion: 0 }];
  const patch = (id: string, fields: object) => app.inject({
    method: "PATCH", url: `/api/issues/${id}/metadata`, payload: { expectedVersion: 0, ...fields },
  });
  for (const startDate of ["2026-02-29", "2026-1-05", "12/30/2026"]) {
    assert.equal(createFeedbackBodySchema.safeParse({ title: "排期", startDate }).success, false);
    assert.equal(updateFeedbackMetadataBodySchema.safeParse({ expectedVersion: 0, startDate }).success, false);
  }
  for (const closedAt of [null, "", "2026-02-30", "2026-01-01T25:00:00Z"]) {
    assert.equal(updateFeedbackMetadataBodySchema.safeParse({ expectedVersion: 0, closedAt }).success, false);
    assert.equal(feedbackBulkInputSchema.safeParse({ items, action: { type: "setClosedAt", closedAt } }).success, false);
  }
  assert.equal((await patch("fb-1", { closedAt: "2026-12-18" })).statusCode, 400);
  const invalid = await app.inject({ method: "POST", url: "/api/issues/bulk",
    payload: { items, action: { type: "setClosedAt", closedAt: "2026-12-18" } } });
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.json().failed[0].code, "invalid");
  assert.ok(!statements.some(s => s.text.startsWith('update "feedback"')));
  const changed = await patch("closed", { startDate: null, closedAt: "2026-12-18" });
  assert.equal(changed.statusCode, 200, changed.body);
  assert.deepEqual(changed.json(), { ok: true, changed: true, version: 1, stage: "closed",
    startDate: null, closedAt: "2026-12-17T16:00:00.000Z" });
  for (const closedAt of ["2026-07-08 08:00:00.000+08", closedIssue.closedAt]) {
    const undo = await patch("closed", { closedAt });
    assert.deepEqual(undo.json(), { ok: true, changed: false, version: 0, stage: "closed",
      startDate: "2026-07-01", closedAt: "2026-07-08T00:00:00.000Z" });
  }
  const activity = statements.find(s => s.params.includes("feedback.metadata.changed"));
  const payload = JSON.parse(String(activity?.params.find(p => typeof p === "string" && p.includes("changedFields"))));
  assert.deepEqual(payload.changedFields.sort(), ["closedAt", "startDate"]);
  assert.deepEqual([payload.previousStartDate, payload.nextStartDate], ["2026-07-01", null]);
  assert.equal(payload.nextClosedAt, "2026-12-17T16:00:00.000Z");
  for (const action of [
    { type: "setStartDate", startDate: "2026-12-19" },
    { type: "setClosedAt", closedAt: "2026-12-20T19:00:00+08:00" },
  ]) {
    const result = await app.inject({ method: "POST", url: "/api/issues/bulk",
      payload: { items: [{ id: "closed", expectedVersion: 0 }], action } });
    assert.equal(result.json().succeeded[0]?.changed, true, result.body);
  }
  assert.ok(statements.some(s => s.text.startsWith('update "feedback"') && s.params.includes("2026-12-20T11:00:00.000Z")));
  assert.equal(statements.filter(s => s.params.includes("feedback.metadata.changed")).length, 3);
  assert.deepEqual(wakes, []);
  assert.equal((await patch("fb-1", { title: "标题", startDate: "2026-12-19" })).statusCode, 200);
  assert.deepEqual(wakes, []);
  assert.equal((await patch("fb-1", { title: "新标题" })).statusCode, 200);
  assert.deepEqual(wakes, ["team-1"]);
  const report = await app.inject({ method: "PATCH", url: "/api/issues/closed/report",
    payload: { expectedVersion: 0, description: "修改正文" } });
  assert.deepEqual(report.json(), { ok: true, changed: true, version: 1, stage: "closed",
    startDate: "2026-07-01", closedAt: "2026-07-08T00:00:00.000Z" });
  assert.deepEqual(wakes, ["team-1", "team-1"]);
});

test("按开始、完成和预期日期筛选，日期排序以另一日期与问题编号打破并列", async t => {
  const day = "2026-08-01";
  const items = buildFeedbackIssueListItems({ users, feedback: [
    feedback({ id: "c", title: "C", issueNumber: 3, startDate: day, dueDate: day }),
    feedback({ id: "b", title: "B", issueNumber: 2, startDate: day, dueDate: day }),
    feedback({ id: "a", title: "A", issueNumber: 1, startDate: "2026-07-01" }),
    feedback({ id: "d", title: "D", issueNumber: 4, stage: "closed", closedAt: "2026-07-01T00:00:00Z", dueDate: day }),
    feedback({ id: "e", title: "E", issueNumber: 5 }),
  ] });
  const ids = (q: string) => filterFeedbackIssueListItems(items, filters({ query: q })).map(row => row.feedback.id);
  assert.deepEqual(ids("sort:start-asc"), ["a", "b", "c", "d", "e"]);
  assert.deepEqual(ids("sort:due-asc"), ["b", "c", "d", "a", "e"]);
  assert.deepEqual(ids("-start:none completed:none due:set sort:start-asc"), ["b", "c"]);
  assert.deepEqual(ids("completed:set start:none due:set"), ["d"]);
  assert.deepEqual(ids("-completed:none"), ["d"]);
  assert.deepEqual(ids("start:set start:none completed:set completed:none due:set due:none sort:start-asc"), ["a", "b", "c", "d", "e"]);
  assert.deepEqual(ids("start:set due:none"), ["a"]);
  const teamView = createIssueViewSchema.parse({ scope: "team", name: "日期列",
    filtersJson: { display: { hiddenColumns: ["start", "dueDate", "completed"] } } });
  assert.deepEqual(teamView.filtersJson.display?.hiddenColumns, ["startDate", "dueDate", "closedAt"]);
  assert.deepEqual(createIssueViewSchema.parse(teamView), teamView);
  const view = createIssueViewSchema.parse({ name: "排期", sortKey: "due-asc",
    filtersJson: { start: "set", completed: "none", due: "set" } });
  assert.equal(requiresExtendedIssueView(view), true);
  const saved = feedbackIssueListFiltersFromInput(issueFiltersFromView(view));
  assert.deepEqual(filterFeedbackIssueListItems(items, saved).map(row => row.feedback.id), ["b", "c"]);
  const { app, statements, get } = issueQueryApp(t);
  for (const sort of ["start-asc", "due-asc"] as const) {
    const cursor = feedbackIssueListCursorForFeedback(items[1].feedback, sort);
    assert.deepEqual(feedbackIssueListCursorFromText(cursor), { feedbackId: "b", sort,
      position: { startDate: day, dueDate: day, issueNumber: 2 } });
    const remaining = items.map(item => item.feedback).filter(issue => issue.id !== "b");
    const moved = { ...items[1].feedback, startDate: null, dueDate: null };
    for (const feedback of [remaining, [...remaining, moved]]) {
      const page = buildFeedbackIssueListProjection({ feedback, users, filters: filters({ sort }), pagination: { cursor, limit: 10 } });
      assert.deepEqual(page.items.map(i => i.feedback.id), sort === "start-asc" ? ["c", "d", "e"] : ["c", "d", "a", "e"]);
    }
    for (const anchor of [items[1].feedback, items[3].feedback, items[4].feedback]) {
      statements.length = 0;
      const value = feedbackIssueListCursorForFeedback(anchor, sort);
      await get("/api/issues?sort=" + sort + "&cursor=" + encodeURIComponent(value) + "&limit=2");
      const queries = statements.filter(s => s.params.includes(anchor.id));
      assert.equal(queries.length, 1);
      const main = queries[0];
      assert.match(main.text, /"feedback"\."id" <> /);
      assert.match(main.text, /"feedback"\."issue_number" > /);
      assert.ok(main.params.includes(anchor.issueNumber));
      assert.equal(main.params.filter(p => p === day).length, [anchor.startDate, anchor.dueDate].filter(Boolean).length * 2);
    }
  }
  assert.equal(feedbackIssueListCursorFromText("v2|due-asc|b|2026-02-30||2"), null);
  assert.equal(feedbackIssueListCursorFromText("v2|start-asc|b|||NaN"), null);
  assert.deepEqual(feedbackIssueListCursorFromText("v1|start-asc|b"), { sort: "start-asc", feedbackId: "b" });
  for (const route of ["", "/export.csv", "/insights"]) {
    statements.length = 0;
    const result = await app.inject({ method: "GET",
      url: "/api/issues" + route + "?kind=task&start=set&completed=none&due=set&sort=due-asc" });
    assert.equal(result.statusCode, 200, result.body);
    const main = statements.find(s => s.text.includes(route === "/insights" ? "group by" : 'order by "feedback"."due_date"'));
    assert.ok(main, route);
    assert.doesNotMatch(main.text, /"item_kind"/i);
    assert.ok(!main.params.includes("task"));
    assert.match(main.text, /"start_date" is not null/i);
    assert.match(main.text, /"due_date" is not null/i);
    assert.match(main.text, /"closed_at" is null/i);
    if (route !== "/insights") assert.match(main.text, /"due_date" asc nulls last, "feedback"."start_date" asc nulls last, "feedback"."issue_number" asc/);
  }
});
