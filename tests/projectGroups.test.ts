import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { createFeedbackReferenceProvider, createGitLabSyncCommands } from "@orf/feedback-module/testing";
import { canPatchProject, projectActorForTeam } from "../server/modules/projects/policy";

test("项目写入按所在团队复验角色，外队管理员、未绑定或停用成员不能取得管理权", () => {
  const member = { id: "lead", teamId: "alpha", role: "member", status: "active", authLinked: true } as const;
  const admin = { ...member, teamId: "beta", role: "admin" };
  assert.equal(projectActorForTeam("alpha", admin), null);
  assert.equal(projectActorForTeam("alpha"), null);
  assert.equal(projectActorForTeam("beta", { ...admin, status: "disabled" }), null);
  assert.equal(projectActorForTeam("beta", { ...admin, authLinked: false }), null);
  const local = projectActorForTeam("alpha", member);
  const other = projectActorForTeam("beta", admin);
  assert.ok(local && other);
  const project = { leadUserId: member.id };
  assert.equal(canPatchProject(project, local, { archived: true }), false);
  assert.equal(canPatchProject(project, local, { summary: "首版" }), true);
  assert.equal(canPatchProject(project, other, { archived: true }), true);
});

test("项目负责人只能维护交付说明、状态和目标日期，混入管理员字段整次拒绝", () => {
  const project = { leadUserId: "lead" };
  const lead = { id: "lead", role: "member" } as const;
  const member = { id: "other", role: "member" } as const;
  const admin = { id: "manager", role: "admin" } as const;
  const patch = { summary: "上线", status: "paused", targetDate: null } as const;
  assert.equal(canPatchProject(project, lead, patch), true);
  assert.equal(canPatchProject(project, member, patch), false);
  assert.equal(canPatchProject({ leadUserId: null }, lead, patch), false);
  for (const field of [{ archived: false }, { leadUserId: null }, { name: "改名" }]) {
    assert.equal(canPatchProject(project, lead, { ...patch, ...field }), false);
    assert.equal(canPatchProject(project, admin, { ...patch, ...field }), true);
  }
});

test("项目被历史归档引用时在事务内拒绝删除，不能清空原归属", async (t) => {
  const { pool } = await import("../server/db/client");
  const { deleteProject } = await import("../server/modules/projects");
  const statements: string[] = [];
  t.mock.method(pool, "connect", async () => ({
    release() {},
    async query({ text }: { text: string }, params: unknown[]) {
      statements.push(text);
      if (text.includes('from "team_members"')) return { rows: [["admin-id", "admin", "studio", "active", true]] };
      if (text.includes('from "projects"')) return { rows: [["p1", "历史项目", "", "active", null, null, null, "2026-01-01", "2026-01-02"]] };
      if (text.includes('from "objectives"')) {
        assert.match(text, /"project_id" = \$1/);
        assert.equal(params[0], "p1");
        return { rows: [["old-goal"]] };
      }
      return { rows: [] };
    },
  }));
  const outcome = await deleteProject("p1", { scope: { id: "studio" }, user: { id: "admin-id" } }, []);
  assert.equal(outcome.status, "archiveRequired");
  assert.ok(statements.some((sql) => sql.includes('from "projects"') && sql.endsWith("for update")));
  assert.ok(statements.every((sql) => !/^(?:delete|update|insert)/i.test(sql)));
});

test("项目与里程碑统计全部关联问题，解决率只计算已采纳问题", async t => {
  const client = new pg.Client();
  t.mock.method(client, "query", async ({ text }: { text: string }, params: unknown[]) => {
    assert.match(text, /"feedback"\."(project_id|milestone_id)" in /);
    assert.doesNotMatch(text, /"item_kind"/);
    assert.deepEqual(params.slice(-5), ["team", "m", "other", "empty", "active"]);
    return { rows: [
      ["m", "closed", "resolved", true, false],
      ["m", "closed", "resolved", false, false],
      ["m", "closed", "duplicate", true, false],
      ["m", "closed", "not_needed", true, false],
      ["m", "triage", null, true, false],
      ["other", "closed", "resolved", false, false],
      ["active", "open", null, true, false],
      ["active", "in_progress", null, true, true],
      ["active", "pending_verification", null, true, false],
      ["active", "closed", "resolved", true, false],
    ] };
  });
  const provider = createFeedbackReferenceProvider(drizzle(client));
  const scope = { storageScopeId: "team" };
  const ids = ["m", "other", "empty", "active"];
  const stats = await provider.getMilestoneStats(scope, ids);
  assert.deepEqual(stats, await provider.getProjectStats(scope, ids));
  assert.deepEqual([stats.m.resolved, stats.m.adoptedTotal, stats.m.resolutionRate], [2, 1, 1]);
  assert.equal(stats.m.triage, 1);
  assert.deepEqual(stats.active, { resolved: 1, todo: 1, inProgress: 1, pendingVerification: 1, blocked: 1,
    triage: 0, cannotResolve: 0, unspecified: 0, adoptedTotal: 4, resolutionRate: 0.25 });
  assert.equal(stats.other.resolutionRate, null);
  assert.equal(stats.empty.resolutionRate, null);
});

test("GitLab 解绑核对代际，提交后才锁未编辑镜像，重绑或存在人工引用时不清理", async t => {
  const { pool } = await import("../server/db/client");
  const { unbindGitLabRepository, previewGitLabRepositoryCleanup } = await import("../server/integrations/gitlab/repositories");
  const statements: string[] = [];
  const generation = "2026-12-27 10:01:02.123456+08";
  let rebound = false;
  let failCleanup = false;
  async function query({ text }: { text: string }, params: unknown[]) {
    statements.push(text);
    if (text.startsWith("select") && text.includes('from "project_gitlab_repositories"')) {
      if (text.includes('join "projects"')) return { rows: [] };
      if (text.endsWith("for share")) return { rows: rebound ? [["project", "2026-12-28"]] : [] };
      return { rows: [["project", generation]] };
    }
    if (text.includes('from "feedback_gitlab_issues"') && text.includes("count(*)")) return { rows: [[4]] };
    if (text.includes('join "feedback_gitlab_issues"')) {
      const revision = text.match(/"local_revision" = \$(\d+)/);
      assert.ok(revision, text);
      assert.doesNotMatch(text, /"item_kind"/);
      assert.equal(params[Number(revision[1]) - 1], 0);
      assert.deepEqual(params.slice(0, 4), ["team", "instance", "repo", "team"]);
      if (text.endsWith("for update")) assert.match(text, /"feedback_gitlab_issues"\."created_at" <= /);
      for (const column of ["start_date", "due_date"]) assert.ok(text.includes('"' + column + '" is null'));
      assert.match(text, /"child"\."parent_id" = "feedback"\."id"/);
      assert.match(text, /not exists .*from "feedback_relations".*"source_feedback_id" = "feedback"\."id" or .*"target_feedback_id" = "feedback"\."id"/);
      assert.match(text, /not exists .*from "feedback_external_links".*"dismissed_at" is not null/);
      assert.match(text, /"payload"->>'source' is null/);
      assert.ok(params.includes("feedback.metadata.changed"));
      assert.doesNotMatch(text, /changedFields/);
      return { rows: [["clean"], ["point"], ["comment"]] };
    }
    if (text.includes('from "point_records"')) {
      assert.ok(text.includes('join "comment_messages"') && params.includes("feedback"));
      assert.ok(text.includes('from "work_log_entries"'));
      return { rows: [["point"], ["comment"]] };
    }
    if (text.startsWith('delete from "feedback" ')) {
      assert.deepEqual(params, ["team", ["clean"]]);
      if (failCleanup) throw new Error("cleanup failed");
      return { rows: [["clean"]] };
    }
    return { rows: [] };
  }
  t.mock.method(pool, "query", query);
  t.mock.method(pool, "connect", async () => ({ release() {}, query }));
  const repo = ["team", "instance", "project", "repo"] as const;
  assert.deepEqual(await previewGitLabRepositoryCleanup(...repo), {
    bindingCreatedAt: generation, cleanableIssueCount: 1, skippedIssueCount: 3,
  });
  assert.ok(!statements.some(text => text.endsWith("for update")));
  const args = [...repo, "instance"] as const;
  const skipped = { repositories: [], cleanedIssueCount: 0, skippedIssueCount: 0 };
  statements.length = 0;
  assert.deepEqual(await unbindGitLabRepository(...args), skipped);
  assert.ok(statements.every(text => !text.includes('"feedback"')));
  assert.equal(statements.filter(text => text === "begin").length, 1);
  statements.length = 0;
  await assert.rejects(unbindGitLabRepository(...args, true, "2026-12-27 10:01:02.123455+08"),
    { statusCode: 409, message: "该仓库绑定已变更，请刷新后重试" });
  assert.ok(!statements.some(text => text.startsWith("delete")));
  assert.equal(statements.at(-1), "rollback");
  statements.length = 0;
  rebound = true;
  assert.deepEqual(await unbindGitLabRepository(...args, true, generation), skipped);
  assert.ok(!statements.some(text => text.includes("feedback_gitlab_issues")));
  rebound = false;
  statements.length = 0;
  assert.deepEqual(await unbindGitLabRepository(...args, true, generation), {
    repositories: [], cleanedIssueCount: 1, skippedIssueCount: 3,
  });
  const unbind = statements.findIndex(text => text.startsWith('delete from "project_gitlab_repositories"'));
  const committed = statements.indexOf("commit");
  const recheck = statements.findIndex(text => text.endsWith("for share"));
  const lock = statements.findIndex(text => text.includes('join "feedback_gitlab_issues"') && text.endsWith("for update"));
  const protect = statements.findIndex(text => text.includes('from "point_records"'));
  const remove = statements.findIndex(text => text.startsWith('delete from "feedback" '));
  assert.ok(unbind > 0 && unbind < committed && committed < recheck && recheck < lock && lock < protect && protect < remove);
  assert.ok(statements.slice(committed, recheck).some(text => text.includes("pg_advisory_xact_lock")));
  assert.equal(statements.filter(text => text === "commit").length, 2);
  failCleanup = true;
  statements.length = 0;
  await assert.rejects(unbindGitLabRepository(...args, true));
  assert.equal(statements.filter(text => text === "commit").length, 1);
  assert.equal(statements.at(-1), "rollback");
});

test("GitLab 导入从事务内的绑定代际生成问题 ID，同代重试一致，旧代请求不能写入新代", async t => {
  const client = new pg.Client();
  let locks = 0;
  t.mock.method(client, "query", async ({ text }: { text: string }, params: unknown[]) => {
    if (text.includes("pg_advisory_xact_lock")) locks++;
    if (text.startsWith('insert into "feedback" ')) return { rows: [[params[0], 1]] };
    return { rows: [] };
  });
  let generation = "2026-12-27 10:01:02.123456+08";
  type Ports = Parameters<typeof createGitLabSyncCommands>[0];
  const { upsertInboundGitLabIssue } = createGitLabSyncCommands({
    database: drizzle(client),
    getGitLabRepoBinding: async (_team, _instance, _repo, tx) => {
      assert.ok(tx);
      return { projectId: "project", createdAt: generation };
    },
    realtime: { publishFeedbackChanged() {} },
  } as Ports);
  const input = {
    teamId: "team", projectId: "project", instanceKey: "instance", gitlabProjectId: "repo",
    gitlabProjectPath: "group/repo", issueIid: 1, gitlabIssueId: 2, webUrl: "", title: "问题", description: "",
    state: "opened" as const, externalAuthorId: null, externalAuthorName: "", externalAuthorKnown: false,
    authorUserId: null, actorUserId: null, closedByUserId: null, closedAt: null, botUserId: "bot",
    externalAssigneeIds: [], primaryGitlabAssigneeId: null, primaryAssigneeUserId: null, labels: [],
    milestoneTitle: "", milestoneTitleProvided: false, externalUpdatedAt: "2026-12-26T00:00:00Z", suppressNotifications: true,
  };
  const first = await upsertInboundGitLabIssue(input);
  const retry = await upsertInboundGitLabIssue({ ...input, authoritative: true, expectedBindingCreatedAt: "2026-12-27T02:01:02.123456Z" });
  assert.equal(first.action, "created");
  assert.equal(retry.feedbackId, first.feedbackId);
  const expectedBindingCreatedAt = generation;
  generation = "2026-12-27 10:01:02.123457+08";
  assert.equal((await upsertInboundGitLabIssue({ ...input, expectedBindingCreatedAt })).action, "abortedUnbound");
  const recreated = await upsertInboundGitLabIssue(input);
  assert.equal(recreated.action, "created");
  assert.notEqual(recreated.feedbackId, first.feedbackId);
  assert.equal(locks, 3);
});
