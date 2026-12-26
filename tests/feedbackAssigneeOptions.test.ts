import assert from "node:assert/strict";
import test from "node:test";
import {
  createFeedbackIssue,
  ensureFeedbackAssigneeOption,
  feedbackActorFixture,
  feedbackAssigneeOptionsFromUsers,
  feedbackEntityFixture,
  mergeFeedbackAssigneeOptions,
  updateFeedbackIssueAssignee,
} from "@orf/feedback-module/testing";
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

test("even an active administrator cannot reassign or clear a pending or triage issue", async () => {
  const actor = feedbackActorFixture({ id: "admin-1", role: "admin" });
  for (const stage of ["pending_verification", "triage"] as const) {
    const { database } = assignmentDatabase(stage);
    for (const assigneeUserId of [actor.id, null]) {
      const result = await updateFeedbackIssueAssignee(database, {
        assigneeUserId, expectedVersion: 0, feedbackId: "feedback-1",
      }, actor, async () => [actor]);
      assert.equal(result.status, "forbidden");
    }
  }
});

function assignmentDatabase(stage: "open" | "pending_verification" | "triage" = "open") {
  const issue = feedbackEntityFixture({ stage, resolution: stage === "pending_verification" ? "resolved" : null });
  const transaction = {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => ({
            for: async () => [{ ...issue, createdBy: issue.createdByUserId }],
          }),
        }),
      }),
    }),
  };
  const database = { transaction: (run: (tx: unknown) => Promise<unknown>) => run(transaction) } as never;
  return { database, transaction };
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
