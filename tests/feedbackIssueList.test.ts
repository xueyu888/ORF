import assert from "node:assert/strict";
import test from "node:test";
import { drizzle } from "drizzle-orm/node-postgres";
import Fastify from "fastify";
import pg from "pg";
import { matchRoutes } from "react-router-dom";
import {
  buildFeedbackIssueCurrentViewCsv,
  createFeedbackWebContribution,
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
  mergeFeedbackIssueListReadModelPages,
  parseStoredFeedbackIssueListFilterParams,
  registerFeedbackServerModule,
} from "@orf/feedback-module/testing";
import {
  buildFeedbackDashboardSummary,
  buildFeedbackIssueListProjection,
  buildFeedbackIssueListItems,
  feedbackCreatePath,
  feedbackIssueIdsFromText,
  feedbackIssueListCountsForFilters,
  feedbackIssueListDefaultPageLimit,
  feedbackIssueListPaginationFromInput,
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

test("issues 查询沿用反馈鉴权和团队范围，按短编号命中后通过原始主键读取评论", async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const queries: Array<{ text: string; params: unknown[] }> = [];
  const client = new pg.Client();
  t.mock.method(client, "query", async ({ text }: { text: string }, params: unknown[]) => {
    if (!text.includes('from "feedback" where') || !(params.includes("ORF-123") || params.includes("fb-1"))) {
      return { rows: [] };
    }
    queries.push({ text, params });
    return { rows: [["fb-1", "team-1", null, "标题", "正文", "open", null, "high", null, null, "user-creator", null, 0, "2026-07-07", "2026-07-07", null, null]] };
  });
  type Ports = Parameters<typeof registerFeedbackServerModule>[0]["ports"];
  const ports: { [K in keyof Ports]?: Partial<Ports[K]> } = {
    database: drizzle(client),
    backgroundJobs: { enabled: false },
    actor: { requireUserScopeContext: async () => ({ scope: { storageScopeId: "team-1" }, user: { ...users[0], authLinked: true } }) },
    projectDirectory: { list: async () => [] },
    userDirectory: { listScopedUsers: async () => [...users, { ...users[0], id: "bot", authLinked: false }] },
    discussion: {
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
  assert.deepEqual(await get("/api/issues?project=p1"), await get("/api/feedback?project=p1"));
  const candidates = await get("/api/issues/assignees");
  assert.deepEqual(candidates, await get("/api/feedback/assignees"));
  assert.deepEqual(candidates.users.map(({ id }: { id: string }) => id).sort(), ["user-creator", "user-owner"]);
  assert.deepEqual(await get("/api/issues/ORF-123"), await get("/api/feedback/fb-1"));
  assert.deepEqual(queries[0].params.slice(0, 3), ["team-1", "ORF-123", "123"]);
  assert.match(queries[0].text, /to_jsonb\("feedback"\) ->> 'issue_number'/);
  assert.doesNotMatch(queries[1].text, /issue_number/);
  const { reference } = await get("/api/issues/ORF-123/reference?comment=c1");
  assert.equal(reference.thread.targetId, "fb-1");
  assert.equal(reference.comment.id, "c1");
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
    triage: 1,
    unread: 0,
    verification: 0,
  });
  assert.deepEqual(feedbackIssueListCountsForFilters(items, { ...projectOpenFilters, query: "is:open" }), {
    all: 1,
    assigned: 0,
    closed: 0,
    open: 1,
    triage: 1,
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
      feedback({ id: "fb-triage", title: "待分诊", priority: null }),
    ],
    projects,
    users,
  });

  assert.deepEqual(feedbackIssueListCountsForFilters(items, filters({ listState: "all" })), {
    all: 4,
    assigned: 1,
    closed: 0,
    open: 4,
    triage: 3,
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
    ["fb-assigned", "fb-triage", "fb-verification"],
  );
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
      sort: "updated-desc",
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
      sort: "updated-desc",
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
