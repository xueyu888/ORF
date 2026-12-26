import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { createFeedbackReferenceProvider } from "@orf/feedback-module/testing";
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

test("项目与里程碑按同一采纳集合计算解决率，未采纳的已解决记录不能使进度超过 100%", async t => {
  const client = new pg.Client();
  t.mock.method(client, "query", async () => ({ rows: [
    ["m", "closed", "resolved", true, false],
    ["m", "closed", "resolved", false, false],
    ["m", "closed", "duplicate", true, false],
    ["m", "closed", "not_needed", true, false],
    ["m", "triage", null, true, false],
    ["other", "closed", "resolved", false, false],
  ] }));
  const provider = createFeedbackReferenceProvider(drizzle(client));
  const scope = { storageScopeId: "team" };
  const ids = ["m", "other", "empty"];
  const stats = await provider.getMilestoneStats(scope, ids);
  assert.deepEqual(stats, await provider.getProjectStats(scope, ids));
  assert.deepEqual([stats.m.resolved, stats.m.adoptedTotal, stats.m.resolutionRate], [2, 1, 1]);
  assert.equal(stats.other.resolutionRate, null);
  assert.equal(stats.empty.resolutionRate, null);
});
