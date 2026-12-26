import assert from "node:assert/strict";
import test from "node:test";
import {
  canEnableUserAccount,
  userAccountLifecycleActions,
} from "../src/domain/userAccountLifecycle";

test("user account lifecycle exposes registration review actions only for pending users", () => {
  assert.deepEqual(userAccountLifecycleActions("pending"), ["approve", "reject"]);
});

test("user account lifecycle exposes enable only for disabled users", () => {
  assert.deepEqual(userAccountLifecycleActions("disabled"), ["enable"]);
  assert.equal(canEnableUserAccount("disabled"), true);
});

test("user account lifecycle does not treat rejected users as enableable", () => {
  assert.deepEqual(userAccountLifecycleActions("rejected"), ["disable"]);
  assert.equal(canEnableUserAccount("rejected"), false);
});

test("user account lifecycle keeps active users on the disable path", () => {
  assert.deepEqual(userAccountLifecycleActions("active"), ["disable"]);
  assert.equal(canEnableUserAccount("active"), false);
});

test("保存权限只替换全局成员权限中的六个现役键", async (t) => {
  const { pool } = await import("../server/db/client");
  const { permissionKeys, replaceRolePermissionRules } = await import("../server/repositories/permissionRepository");
  const active = ["comment.manage", "chat.read", "chat.write", "chat.channel.create", "chat.channel.manage", "chat.member.manage"];
  assert.deepEqual(permissionKeys, active);
  const queries: { text: string; params: unknown[] }[] = [];
  t.mock.method(pool, "query", async ({ text }: { text: string }, params: unknown[]) => {
    queries.push({ text, params });
    return { rows: [] };
  });
  const saved = await replaceRolePermissionRules({ id: "studio" }, "member", [
    { role: "member", permissions: ["chat.read", "chat.read"] },
  ]);
  assert.deepEqual(saved, [{ role: "member", permissions: ["chat.read"] }]);
  assert.equal(queries.length, 1);
  assert.match(queries[0].text, /on conflict .*do update set "actions" = \("role_permissions"\."actions" - ARRAY\[.*\]::text\[\]\) \|\| excluded.actions/i);
  assert.deepEqual(queries[0].params, ["studio", "member", "global", "permissionKeys", '["chat.read"]', ...active]);
});

test("积分查询按所选团队角色限权，普通成员只读本人，离队后拒绝，管理员只汇总本团队", async (t) => {
  const { pool } = await import("../server/db/client");
  const { readLegacyLedger } = await import("../server/archive/legacyLedger");
  const entry = { id: "pl1", memberName: "成员", points: 1.25, createdAt: "2026-09-30T00:00:00Z" };
  let role = "";
  const queries: string[] = [];
  t.mock.method(pool, "connect", async () => ({
    release() {},
    async query({ text }: { text: string }, params: unknown[]) {
      queries.push(text);
      if (text.startsWith("begin")) assert.match(text, /read only/i);
      if (!text.startsWith("select")) return { rows: [] };
      assert.doesNotMatch(text.replaceAll("count(*)", ""), /"reason"|reviews|loot|challenger|\*/i);
      if (text.includes('from "team_members"')) {
        assert.deepEqual(params, ["studio", "member"]);
        return { rows: role ? [[role]] : [] };
      }
      assert.match(text, /"team_id" = \$1/);
      if (text.includes('from "point_ledger"')) {
        assert.deepEqual(params, role === "admin" ? ["studio"] : ["studio", "member"]);
        if (role !== "admin") assert.match(text, /"user_id" = \$2/);
        return { rows: [[...Object.values(entry), "1.25"]] };
      }
      assert.equal(role, "admin");
      assert.deepEqual(params, ["studio"]);
      return { rows: text.includes('from "settlement_period_corrections"') ? [[2]] : [[1, "3.5"]] };
    },
  }));
  const read = () => readLegacyLedger({ id: "studio" }, "member");
  assert.equal(await read(), null);
  assert.equal(queries.filter((q) => q.startsWith("select")).length, 1);
  role = "member";
  assert.deepEqual(await read(), { scope: "self", entries: [entry], totalPoints: 1.25 });
  role = "admin";
  assert.deepEqual(await read(), { scope: "team", entries: [entry], totalPoints: 1.25,
    settlement: { count: 1, totalPoints: 3.5, correctionCount: 2 } });
});
