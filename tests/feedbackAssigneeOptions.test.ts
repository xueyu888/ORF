import assert from "node:assert/strict";
import test from "node:test";
import {
  commitFeedbackFollowUp,
  createFeedbackIssue,
  ensureFeedbackAssigneeOption,
  feedbackActorFixture,
  feedbackAssigneeOptionsFromUsers,
  feedbackEntityFixture,
  mergeFeedbackAssigneeOptions,
  updateFeedbackIssueAssignee,
} from "@orf/feedback-module/testing";
import type { FeedbackStage } from "@orf/feedback-module/contracts";
import type { OrfUser } from "../src/types/orf";

test("feedback assignee options are active scoped members, not the visible users collection", () => {
  const visibleUsers = feedbackAssigneeOptionsFromUsers([
    user({ id: "current", name: "当前用户", status: "active" }),
  ]);
  const scopedAssignees = [
    { avatarUrl: null, id: "alice", name: "阿丽" },
    { avatarUrl: null, id: "bob", name: "博文" },
  ];

  const options = mergeFeedbackAssigneeOptions(scopedAssignees, visibleUsers);

  assert.deepEqual(new Set(options.map((option) => option.id)), new Set(["alice", "bob", "current"]));
});

test("feedback assignee options exclude inactive, unlinked and unknown identities from the server and local fallback", () => {
  const options = feedbackAssigneeOptionsFromUsers([
    user({ id: "active", name: "激活成员", status: "active" }),
    user({ id: "disabled", name: "停用成员", status: "disabled" }),
    ...Array.from({ length: 5 }, (_, index) => ({
      ...user({ id: `bot-${index}`, name: "集成账号", status: "active" }),
      authLinked: false,
    })),
    { ...user({ id: "missing", name: "缺少登录信息", status: "active" }), authLinked: undefined },
  ]);

  assert.deepEqual(options.map((option) => option.id), ["active"]);
});

test("creation and reassignment recheck direct assignee IDs on the writing transaction", async () => {
  const actor = feedbackActorFixture({ id: "admin-1", role: "admin" });
  const { database, transaction } = assignmentDatabase();
  for (const assignee of [
    feedbackActorFixture({ authLinked: false }),
    feedbackActorFixture({ status: "inactive" }),
    feedbackActorFixture({ teamId: "other" }),
  ]) {
    const listMembers: Parameters<typeof createFeedbackIssue>[3] = async (scope, tx, ids) => {
      assert.equal(scope.storageScopeId, actor.teamId);
      assert.equal(tx, transaction);
      assert.deepEqual(new Set(ids), new Set([actor.id, assignee.id]));
      return [actor, assignee];
    };
    const created = await createFeedbackIssue(database, {
      assigneeUserId: assignee.id,
      causeCategories: ["体验"],
      description: "测试",
      draft: { createdAt: "2026-12-26T00:00:00Z", id: "feedback-2" },
      impact: "medium",
      title: "测试",
    }, actor, listMembers);
    assert.equal(created.status, "invalidAssignee");
    const reassigned = await updateFeedbackIssueAssignee(database, {
      assigneeUserId: assignee.id, expectedVersion: 0, feedbackId: "feedback-1",
    }, actor, listMembers);
    assert.equal(reassigned.status, "invalidAssignee");
  }
});

test("普通成员可在所有阶段改派和取消指派，GitLab 只标脏负责人", async () => {
  const actor = feedbackActorFixture();
  for (const stage of ["open", "in_progress", "pending_verification", "triage", "closed"] as const) {
    for (const assigneeUserId of [actor.id, null]) {
      const { database, updates } = assignmentDatabase(stage);
      const result = await updateFeedbackIssueAssignee(database, {
        assigneeUserId, expectedVersion: 0, feedbackId: "feedback-1",
      }, actor, async () => [actor]);
      assert.equal(result.status, "ok");
      assert.equal(updates[0].stage, stage);
      assert.equal(updates[0].assigneeUserId, assigneeUserId);
      assert.deepEqual(updates[1].dirtyFields, ["assignee"]);
      assert.equal(updates[1].localRevision, 2);
    }
  }
});

test("直接流转只在跨关闭边界时标脏 GitLab 状态，复合改派合并为一次标脏", async () => {
  const actor = feedbackActorFixture();
  for (const [from, stage, dirty] of [
    ["open", "closed", ["assignee", "state"]],
    ["closed", "in_progress", ["assignee", "state"]],
    ["triage", "open", ["assignee"]],
    ["pending_verification", "triage", ["assignee"]],
  ] as const) {
    const { transaction, updates } = assignmentDatabase(from);
    const result = await commitFeedbackFollowUp(transaction as never, {
      feedbackId: "feedback-1", expectedVersion: 0, assigneeUserId: actor.id,
      transition: { type: "set_status", stage, expectedVersion: 0 },
    }, actor, async () => [actor]);
    assert.equal(result.status, "ok");
    assert.equal(updates.length, 2);
    assert.deepEqual(updates[1].dirtyFields, dirty);
  }
});

function assignmentDatabase(stage: FeedbackStage = "open") {
  const issue = feedbackEntityFixture({
    stage, resolution: stage === "pending_verification" || stage === "closed" ? "resolved" : null,
    ...(stage === "closed" && { closedAt: "2026-12-25", closedByUserId: "member-1" }),
  });
  const updates: Record<string, unknown>[] = [];
  const transaction = {
    update: () => ({ set: (value: Record<string, unknown>) => ({ where: async () => { updates.push(value); } }) }),
    insert: () => ({ values: async () => undefined }),
    select: (fields: Record<string, unknown>) => "total" in fields
      ? { from: () => ({ where: async () => [{ total: 0, open: 0, resolved: 0 }] }) }
      : ({
      from: () => ({
        where: () => ({
          limit: () => ({
            for: async () => "dirtyFields" in fields ?
              [{ feedbackId: issue.id, dirtyFields: [], localRevision: 1 }] : [{ ...issue, createdBy: issue.createdByUserId }],
          }),
        }),
      }),
    }),
  };
  const database = { transaction: (run: (tx: unknown) => Promise<unknown>) => run(transaction) } as never;
  return { database, transaction, updates };
}

test("feedback assignee options preserve the selected owner for an existing issue", () => {
  const options = ensureFeedbackAssigneeOption(
    [{ avatarUrl: null, id: "active", name: "激活成员" }],
    { avatarUrl: null, id: "legacy", name: "历史处理人" },
  );

  assert.deepEqual(new Set(options.map((option) => option.id)), new Set(["active", "legacy"]));
});

function user(input: Pick<OrfUser, "id" | "name" | "status">): OrfUser {
  return {
    authLinked: true,
    email: `${input.id}@example.com`,
    id: input.id,
    name: input.name,
    role: "member",
    status: input.status,
  };
}
