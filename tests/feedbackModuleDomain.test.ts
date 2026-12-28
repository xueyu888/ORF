import { decodeOrfMarkdownToDocument, encodeOrfDocumentToMarkdown } from "@orf/rich-text/document";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fastify from "fastify";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { gitLabIssueEvents, parseGitLabWebhookEvent } from "../server/integrations/gitlab-orf-chat/model";

import {
  feedbackIssueIdsFromText, feedbackIssueIdsFromBranch, feedbackTemplateInputSchema,
  feedbackBulkInputSchema, feedbackStageValues, issueLocalDate,
  feedbackParentInputSchema,
  canPreviewFeedbackReportAttachment,
  feedbackNotificationCardReferenceFromPayload,
  feedbackNotificationEventKindFromPayload,
  feedbackReferenceCardDataFromReadModel,
  feedbackReportAttachmentDto,
  feedbackReportAttachmentPreviewKind,
  feedbackNotificationEventPlanSchema,
  feedbackTransitionInputSchema,
  feedbackLifecycleLabel,
  feedbackEntitySnapshotSchema,
  planFeedbackAssigneeChangedNotification,
  planFeedbackCommentCreatedNotification,
  planFeedbackCreatedNotification,
  planFeedbackFollowUpNotification,
  planFeedbackLifecycleChangedNotification,
  type FeedbackEntitySnapshot,
  type FeedbackTransitionInput,
  type FeedbackIssueReadModelData,
} from "@orf/feedback-module/contracts";
import {
  createDescriptionDraft, descriptionDraftKey, loadExternalLinks,
  invalidIssueParent,
  updateIssueParent,
  applyFeedbackTransition,
  applyFeedbackAssignment,
  initialIssueState,
  getFeedbackOrdinaryNotificationDispatchRecipients,
  getFeedbackTriageRecipients,
  canonicalizeFeedbackRelation,
  commitFeedbackFollowUp,
  deriveFeedbackCapabilities,
  LINEAR_STATUS_OPTIONS,
  isLinearStatusActive,
  linearStatusLabel,
  linearStatusOptionsForIssue,
  feedbackActorFixture,
  feedbackEntityFixture,
  feedbackNotificationPublisher,
  feedbackVerificationRecipients,
  mapFeedbackIssueListRows,
  registerFeedbackServerModule,
  validateFeedbackLifecycle,
} from "@orf/feedback-module/testing";

const occurredAt = "2026-08-07T09:00:00.000Z";
const reporter = feedbackActorFixture({ id: "reporter-1" });
const owner = feedbackActorFixture({ id: "assignee-1" });
const admin = feedbackActorFixture({ id: "admin-1", role: "admin" });
const submit = { type: "submit_verification", expectedVersion: 0, resolution: "resolved", note: "修复完成" } as const;
const pending = feedbackEntityFixture({ stage: "pending_verification", resolution: "resolved" });

type FeedbackFollowUpRow = {
  readonly selfCloseEligible: boolean;
  readonly verificationSubmittedBy: string | null;
  readonly teamAdopted: boolean;
  readonly issueNumber: number;
  readonly milestoneId: string | null;
  readonly sortOrder: bigint | null;
  readonly parentId: string | null;
  readonly startDate: string | null;
  readonly dueDate: string | null;
  readonly sourceRef: null;
  readonly assigneeUserId: string | null;
  readonly closedAt: string | null;
  readonly closedByUserId: string | null;
  readonly createdAt: string;
  readonly createdBy: string;
  readonly description: string;
  readonly id: string;
  readonly impact: FeedbackEntitySnapshot["impact"];
  readonly priority: FeedbackEntitySnapshot["priority"];
  readonly projectId: string | null;
  readonly resolution: FeedbackEntitySnapshot["resolution"];
  readonly stage: FeedbackEntitySnapshot["stage"];
  readonly teamId: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly updatedBy: string | null;
  readonly version: number;
};

function feedbackFollowUpRowFixture(overrides: Partial<FeedbackEntitySnapshot> = {}): FeedbackFollowUpRow {
  const entity = feedbackEntityFixture(overrides);
  return {
    assigneeUserId: entity.assigneeUserId ?? null,
    selfCloseEligible: entity.selfCloseEligible,
    verificationSubmittedBy: entity.verificationSubmittedBy,
    teamAdopted: entity.teamAdopted,
    issueNumber: 1,
    milestoneId: null,
    sortOrder: null,
    parentId: null,
    startDate: null,
    dueDate: null,
    sourceRef: null,
    closedAt: entity.closedAt ?? null,
    closedByUserId: entity.closedByUserId ?? null,
    createdAt: occurredAt,
    createdBy: entity.createdByUserId,
    description: "原始报告正文",
    id: entity.id,
    impact: entity.impact,
    priority: entity.priority ?? null,
    projectId: entity.projectId ?? null,
    resolution: entity.resolution,
    stage: entity.stage,
    teamId: entity.teamId,
    title: "页面滚动位置异常",
    updatedAt: occurredAt,
    updatedBy: entity.createdByUserId,
    version: entity.version,
  };
}

function fakeFeedbackFollowUpDatabase(
  target: FeedbackFollowUpRow,
  options: {
    readonly lockedRows?: readonly FeedbackFollowUpRow[];
    readonly relationInsertSucceeds?: boolean;
  } = {},
) {
  const updates: Array<Record<string, unknown>> = [];
  const inserts: Array<Record<string, unknown>> = [];

  return {
    database: {
      select(selection?: Record<string, unknown>) {
        if (selection && "total" in selection) {
          return { from: () => ({ where: async () => [{ total: 0, resolved: 0, open: 0 }] }) };
        }

        return {
          from: () => ({
            where: () => ({
              limit: () => ({
                for: async () => [target],
              }),
              orderBy: () => ({
                for: async () => [...(options.lockedRows ?? [target])],
              }),
            }),
          }),
        };
      },
      update() {
        return {
          set(value: Record<string, unknown>) {
            updates.push(value);
            return {
              where: async () => undefined,
            };
          },
        };
      },
      insert() {
        return {
          values(value: Record<string, unknown>) {
            const isRelationInsert = "sourceFeedbackId" in value && "targetFeedbackId" in value;
            if (!isRelationInsert || options.relationInsertSucceeds !== false) {
              inserts.push(value);
            }
            return {
              onConflictDoNothing: () => Object.assign(Promise.resolve(undefined), {
                returning: async () => (
                  isRelationInsert && options.relationInsertSucceeds === false
                    ? []
                    : [{ id: String(value.id ?? "inserted-id") }]
                ),
              }),
              onConflictDoUpdate: async () => undefined,
            };
          },
        };
      },
    } as never,
    inserts,
    updates,
  };
}

describe("feedback module domain", () => {
  it("shows the same Linear status options and active state for authorized actors across views", () => {
    function optionsFor(actor: typeof owner, data: Partial<FeedbackEntitySnapshot>) {
      const feedback = feedbackEntityFixture(data);
      return linearStatusOptionsForIssue({ capabilities: deriveFeedbackCapabilities({ feedback, actor }) });
    }
    const triage = { stage: "triage", teamAdopted: false } as const;
    const closed = {
      stage: "closed", teamAdopted: true, closedAt: occurredAt, closedByUserId: reporter.id, resolution: "not_needed",
    } as const;
    for (const actor of [admin, owner, reporter]) {
      for (const data of [triage, {}, { stage: "in_progress" as const }, pending, closed]) {
        assert.deepEqual(optionsFor(actor, data), LINEAR_STATUS_OPTIONS);
      }
    }
    assert.deepEqual(optionsFor({ ...admin, authLinked: false }, triage), []);
    assert.deepEqual(optionsFor({ ...owner, status: "inactive" }, {}), []);
    assert.deepEqual(
      LINEAR_STATUS_OPTIONS.filter((option) => isLinearStatusActive({ stage: "pending_verification", resolution: "resolved" }, option)).map((option) => option.value),
      ["pending_verification"],
    );
    assert.deepEqual(
      LINEAR_STATUS_OPTIONS.filter((option) => isLinearStatusActive({ stage: "closed", resolution: "not_needed" }, option)).map((option) => option.value),
      ["closed:not_needed"],
    );
    assert.deepEqual(
      LINEAR_STATUS_OPTIONS.filter((option) => isLinearStatusActive({ stage: "closed", resolution: null }, option)).map((option) => option.value),
      ["closed:resolved"],
    );
    assert.equal(linearStatusLabel({ stage: "pending_verification", resolution: null }), "待验证");
    assert.equal(linearStatusLabel({ stage: "closed", resolution: "resolved" }), "已完成");
    assert.equal(linearStatusLabel({ stage: "closed", resolution: "cannot_resolve" }), "无法解决");
    assert.equal(linearStatusLabel({ stage: "closed", resolution: "unspecified" }), "已关闭");
  });

  it("enforces lifecycle invariants as the single stage/resolution source", () => {
    assert.deepEqual(
      validateFeedbackLifecycle({
        feedback: feedbackEntityFixture({ stage: "open", resolution: null }),
      }),
      [],
    );

    assert.equal(
      validateFeedbackLifecycle({
        feedback: feedbackEntityFixture({ stage: "open", resolution: "resolved" }),
      })[0]?.code,
      "lifecycle_invariant_violation",
    );

    assert.equal(
      validateFeedbackLifecycle({
        feedback: feedbackEntityFixture({ stage: "closed", resolution: "resolved" }),
      })[0]?.code,
      "lifecycle_invariant_violation",
    );

    assert.deepEqual(
      validateFeedbackLifecycle({
        feedback: feedbackEntityFixture({
          stage: "closed",
          resolution: "resolved",
          closedAt: occurredAt,
          closedByUserId: "reporter-1",
        }),
      }),
      [],
    );
  });

  it("rejects unspecified resolution in new transition commands", () => {
    const parsed = feedbackTransitionInputSchema.safeParse({
      type: "submit_verification",
      expectedVersion: 0,
      resolution: "unspecified",
      note: "done",
    });

    assert.equal(parsed.success, false);
  });

  it("lets the assignee start work and submit reporter verification", () => {
    const feedback = feedbackEntityFixture();
    const actor = feedbackActorFixture({ id: "assignee-1" });

    const started = applyFeedbackTransition({
      feedback,
      actor,
      occurredAt,
      command: { type: "start", expectedVersion: 0 },
    });

    assert.equal(started.ok, true);
    assert.equal(started.value.feedback.stage, "in_progress");
    assert.equal(started.value.feedback.version, 1);
    assert.equal(started.value.activityType, "feedback.lifecycle.changed");

    const submitted = applyFeedbackTransition({
      feedback: started.value.feedback,
      actor,
      occurredAt,
      verificationMembers: [reporter],
      command: {
        type: "submit_verification",
        expectedVersion: 1,
        resolution: "resolved",
        note: "fixed",
      },
    });

    assert.equal(submitted.ok, true);
    assert.equal(submitted.value.feedback.stage, "pending_verification");
    assert.equal(submitted.value.feedback.resolution, "resolved");
    assert.equal(submitted.value.feedback.closedAt, null);
    assert.equal(submitted.value.feedback.version, 2);
  });

  it("lets the assignee close a historical verification", () => {
    const feedback = feedbackEntityFixture({
      stage: "pending_verification",
      resolution: "resolved",
      version: 2,
    });

    const accepted = applyFeedbackTransition({
      feedback,
      actor: feedbackActorFixture({ id: "assignee-1" }),
      occurredAt,
      command: { type: "accept_verification", expectedVersion: 2 },
    });

    assert.equal(accepted.ok, true);
    assert.equal(accepted.value.feedback.closedByUserId, owner.id);
  });

  it("lets the reporter close verified feedback and records close facts", () => {
    const feedback = feedbackEntityFixture({
      stage: "pending_verification",
      resolution: "resolved",
      version: 2,
    });

    const accepted = applyFeedbackTransition({
      feedback,
      actor: feedbackActorFixture({ id: "reporter-1" }),
      occurredAt,
      command: { type: "accept_verification", expectedVersion: 2 },
    });

    assert.equal(accepted.ok, true);
    assert.equal(accepted.value.feedback.stage, "closed");
    assert.equal(accepted.value.feedback.resolution, "resolved");
    assert.equal(accepted.value.feedback.closedAt, occurredAt);
    assert.equal(accepted.value.feedback.closedByUserId, "reporter-1");
  });

  it("直接切换全部阶段并清理旧结论、关闭事实和提验人，改派不改变阶段", () => {
    const actor = feedbackActorFixture();
    for (const from of feedbackStageValues) {
      const feedback = feedbackEntityFixture({
        stage: from, teamAdopted: from !== "triage", selfCloseEligible: false,
        ...(from === "closed" && { resolution: "duplicate", closedAt: occurredAt, closedByUserId: owner.id }),
        ...(from === "pending_verification" && { verificationSubmittedBy: owner.id }),
      });
      for (const stage of feedbackStageValues) {
        const command = feedbackTransitionInputSchema.parse({
          type: "set_status", expectedVersion: 0, stage, resolution: stage === "closed" ? null : "duplicate",
        });
        const result = applyFeedbackTransition({ actor, feedback, command, occurredAt });
        assert.equal(result.ok, true, from + " -> " + stage);
        const sameState = from === stage && stage !== "closed";
        assert.equal(result.value.changed, sameState ? false : undefined);
        const next = result.value.feedback;
        assert.equal(next.stage, stage);
        assert.equal(next.teamAdopted, stage !== "triage");
        assert.equal(next.resolution, stage === "closed" ? "resolved" : null);
        assert.equal(next.closedAt, stage === "closed" ? occurredAt : null);
        assert.equal(next.closedByUserId, stage === "closed" ? feedback.closedByUserId ?? actor.id : null);
        assert.equal(next.verificationSubmittedBy, stage === "pending_verification" ? (sameState ? owner.id : actor.id) : null);
        assert.equal(next.version, sameState ? 0 : 1);
        assert.equal(next.selfCloseEligible, false);
      }
      for (const assignee of [null, admin.id]) {
        const result = applyFeedbackAssignment(feedback, actor, assignee);
        assert.equal(result.ok, true);
        assert.equal(result.value.stage, from);
        assert.equal(result.value.assigneeUserId, assignee);
      }
    }
  });

  it("set_status 同状态短路不升版、不覆盖提验人/历史结论/关闭事实，组合改派仅写入指派事件", async () => {
    const actor = feedbackActorFixture();
    const pendingLegacy = feedbackEntityFixture({
      stage: "pending_verification",
      resolution: "resolved",
      verificationSubmittedBy: owner.id,
      version: 3,
    });
    const samePending = applyFeedbackTransition({
      actor,
      feedback: pendingLegacy,
      occurredAt,
      command: { type: "set_status", stage: "pending_verification", expectedVersion: 3 },
    });
    assert.equal(samePending.ok, true);
    assert.equal(samePending.value.changed, false);
    assert.equal(samePending.value.feedback, pendingLegacy);
    assert.equal(samePending.value.feedback.version, 3);
    assert.equal(samePending.value.feedback.verificationSubmittedBy, owner.id);
    assert.equal(samePending.value.feedback.resolution, "resolved");

    const closedResolved = feedbackEntityFixture({
      stage: "closed",
      resolution: "resolved",
      closedAt: "2026-08-01T00:00:00.000Z",
      closedByUserId: reporter.id,
      version: 4,
    });
    const sameClosed = applyFeedbackTransition({
      actor,
      feedback: closedResolved,
      occurredAt,
      command: { type: "set_status", stage: "closed", resolution: "resolved", expectedVersion: 4 },
    });
    assert.equal(sameClosed.ok, true);
    assert.equal(sameClosed.value.changed, false);
    assert.equal(sameClosed.value.feedback, closedResolved);
    assert.equal(sameClosed.value.feedback.version, 4);
    assert.equal(sameClosed.value.feedback.closedAt, "2026-08-01T00:00:00.000Z");
    assert.equal(sameClosed.value.feedback.closedByUserId, reporter.id);

    const noopRow = feedbackFollowUpRowFixture(pendingLegacy);
    const noopDb = fakeFeedbackFollowUpDatabase(noopRow);
    let noopDispatched = false;
    const noopResult = await commitFeedbackFollowUp(noopDb.database, {
      feedbackId: noopRow.id,
      expectedVersion: 3,
      transition: { type: "set_status", stage: "pending_verification", expectedVersion: 3 },
      notificationDispatch() {
        noopDispatched = true;
        return null;
      },
    }, actor, async () => [actor, owner, admin, reporter]);
    assert.deepEqual(noopResult, { status: "ok", changed: false, stage: "pending_verification", version: 3, startDate: null, closedAt: null });
    assert.equal(noopDb.updates.length, 0);
    assert.equal(noopDb.inserts.length, 0);
    assert.equal(noopDispatched, false);

    const compoundDb = fakeFeedbackFollowUpDatabase(noopRow);
    let dispatchedLifecycleChanged: boolean | undefined;
    const compoundResult = await commitFeedbackFollowUp(compoundDb.database, {
      feedbackId: noopRow.id,
      expectedVersion: 3,
      assigneeUserId: admin.id,
      transition: { type: "set_status", stage: "pending_verification", expectedVersion: 3 },
      notificationDispatch(context) {
        dispatchedLifecycleChanged = context.lifecycleChanged;
        return null;
      },
    }, actor, async () => [actor, owner, admin, reporter]);
    assert.deepEqual(compoundResult, { status: "ok", changed: true, stage: "pending_verification", version: 4, startDate: null, closedAt: null });
    assert.equal(compoundDb.updates.length, 1);
    assert.equal(compoundDb.updates[0]?.assigneeUserId, admin.id);
    assert.equal(compoundDb.updates[0]?.resolution, "resolved");
    assert.equal(compoundDb.updates[0]?.version, 4);
    assert.deepEqual(
      compoundDb.inserts.map((row) => row.activityType).filter(Boolean),
      ["feedback.assignee.changed"],
    );
    assert.equal(dispatchedLifecycleChanged, false);
  });

  it("已关闭重复问题再次标记重复目标时按关系是否新增决定是否升版，且不伪造生命周期变更事件", async () => {
    const actor = feedbackActorFixture();
    const closedDuplicate = feedbackEntityFixture({
      stage: "closed",
      resolution: "duplicate",
      closedAt: "2026-08-01T00:00:00.000Z",
      closedByUserId: reporter.id,
      version: 4,
    });
    const sourceRow = feedbackFollowUpRowFixture(closedDuplicate);
    const duplicateTargetRow = feedbackFollowUpRowFixture({ id: "feedback-target-2" });

    const domainOutcome = applyFeedbackTransition({
      actor,
      feedback: closedDuplicate,
      occurredAt,
      command: {
        type: "set_status",
        stage: "closed",
        resolution: "duplicate",
        duplicateTargetFeedbackId: duplicateTargetRow.id,
        expectedVersion: 4,
      },
    });
    assert.equal(domainOutcome.ok, true);
    assert.equal(domainOutcome.value.changed, false);
    assert.equal(domainOutcome.value.feedback, closedDuplicate);

    const sameTargetDb = fakeFeedbackFollowUpDatabase(sourceRow, {
      lockedRows: [sourceRow, duplicateTargetRow],
      relationInsertSucceeds: false,
    });
    let sameTargetDispatched = false;
    const sameTargetResult = await commitFeedbackFollowUp(sameTargetDb.database, {
      feedbackId: sourceRow.id,
      expectedVersion: 4,
      transition: {
        type: "set_status",
        stage: "closed",
        resolution: "duplicate",
        duplicateTargetFeedbackId: duplicateTargetRow.id,
        expectedVersion: 4,
      },
      notificationDispatch() {
        sameTargetDispatched = true;
        return null;
      },
    }, actor, async () => [actor, owner, admin, reporter]);
    assert.deepEqual(sameTargetResult, { status: "ok", changed: false, stage: "closed", version: 4, startDate: null, closedAt: closedDuplicate.closedAt });
    assert.equal(sameTargetDb.updates.length, 0);
    assert.deepEqual(sameTargetDb.inserts.map((row) => row.activityType).filter(Boolean), []);
    assert.equal(sameTargetDispatched, false);

    const newTargetDb = fakeFeedbackFollowUpDatabase(sourceRow, {
      lockedRows: [sourceRow, duplicateTargetRow],
      relationInsertSucceeds: true,
    });
    let newTargetDispatched = false;
    const newTargetResult = await commitFeedbackFollowUp(newTargetDb.database, {
      feedbackId: sourceRow.id,
      expectedVersion: 4,
      transition: {
        type: "set_status",
        stage: "closed",
        resolution: "duplicate",
        duplicateTargetFeedbackId: duplicateTargetRow.id,
        expectedVersion: 4,
      },
      notificationDispatch() {
        newTargetDispatched = true;
        return null;
      },
    }, actor, async () => [actor, owner, admin, reporter]);
    assert.deepEqual(newTargetResult, { status: "ok", changed: true, stage: "closed", version: 5, startDate: null, closedAt: closedDuplicate.closedAt });
    assert.equal(newTargetDb.updates.length, 1);
    assert.equal(newTargetDb.updates[0]?.version, 5);
    assert.deepEqual(
      newTargetDb.inserts.map((row) => row.activityType).filter(Boolean),
      ["feedback.relation.added"],
    );
    assert.equal(newTargetDispatched, false);
  });

  it("跟进提交评论附加同阶段 set_status 不会将负责人升级为 action_required，实际变更阶段时才升级", async (t) => {
    type Ports = Parameters<typeof registerFeedbackServerModule>[0]["ports"];
    type InsertedRecipientRow = {
      readonly attentionLevel: string;
      readonly deliveryClass: string;
      readonly muted: boolean;
      readonly reasons: string[];
      readonly recipientUserId: string;
    };

    async function runFollowUpScenario(initialStage: "in_progress" | "open") {
      const targetRow = feedbackFollowUpRowFixture({
        id: "feedback-1",
        assigneeUserId: owner.id,
        createdByUserId: reporter.id,
        stage: initialStage,
        version: 2,
      });
      const insertedRecipientBatches: InsertedRecipientRow[][] = [];
      const fakeDb = {
        select(selection?: Record<string, unknown>) {
          if (selection && ("mode" in selection || ("userId" in selection && !("stage" in selection)))) {
            return { from: () => ({ where: async () => [] }) };
          }
          const limitResult = Object.assign(Promise.resolve([targetRow]), {
            for: async () => [targetRow],
          });
          return {
            from: () => ({
              unionAll: () => ({ as: () => ({}) }),
              where: () => ({
                limit: () => limitResult,
                orderBy: () => ({ limit: () => limitResult }),
              }),
            }),
          };
        },
        update() {
          return {
            set() {
              return { where: async () => undefined };
            },
          };
        },
        insert() {
          return {
            values(value: Record<string, unknown> | InsertedRecipientRow[]) {
              if (Array.isArray(value) && value.length > 0 && "recipientUserId" in value[0]) {
                insertedRecipientBatches.push(value);
              }
              return Object.assign(Promise.resolve(undefined), {
                onConflictDoNothing: () => Object.assign(Promise.resolve(undefined), {
                  returning: async () => [{ id: "dispatch-1" }],
                }),
                onConflictDoUpdate: async () => undefined,
              });
            },
          };
        },
      };

      const app = fastify();
      const providers = { registerProvider() {} };
      const ports: { [K in keyof Ports]?: Partial<Ports[K]> } = {
        database: fakeDb as never,
        backgroundJobs: { enabled: false },
        log: { warn(error) { assert.fail(JSON.stringify(error)); } },
        actor: {
          requireUserScopeContext: async () => ({
            scope: { storageScopeId: targetRow.teamId },
            user: { ...reporter, name: "报告人" },
          }),
        },
        projectDirectory: { getById: async () => null },
        limits: { readReportAttachmentMaxBytes: async () => 1024, uploadMaxBytes: 1024 },
        realtime: { publishFeedbackChanged() {} },
        userDirectory: {
          getActiveAdminUserIds: async () => [],
          getActiveMemberById: async (_scope, userId) => (
            userId === owner.id
              ? { ...owner, name: "处理人" }
              : userId === reporter.id
                ? { ...reporter, name: "报告人" }
                : null
          ),
          getActiveMemberUserIdsByIds: async (_scope, ids) => ids,
          listActiveMembers: async () => [reporter, owner, admin],
        },
        notificationContent: {
          buildCommentContent: ({ summary, commentBody }) => ({
            body: `${summary}${commentBody}`,
            metadata: {},
          }),
        },
        unitOfWork: {
          use: async (_token, operation) => operation(fakeDb as never),
        },
        discussion: {
          commitFollowUp: async (input, finish) => finish({
            comment: {
              attachments: [],
              body: input.body ?? "",
              commentMessageId: "comment-1",
              commentThreadId: "thread-1",
              mentionedUserIds: [],
              replyRecipientUserId: null,
            },
            unitOfWork: {} as never,
          }),
        },
      };

      const handle = registerFeedbackServerModule({
        protocolVersion: 1,
        http: { registerRoutes: ({ register }) => register(app) },
        references: providers,
        notificationKinds: providers,
        driveContexts: providers,
        commentTargets: { registerTarget() {} },
        lifecycle: { registerTask() { throw new Error("unexpected background task"); } },
        ports: ports as Ports,
      });
      t.after(() => handle.stop());

      const response = await app.inject({
        method: "POST",
        url: "/api/issues/feedback-1/follow-ups",
        payload: {
          expectedVersion: 2,
          comment: { body: "补充一条进展说明" },
          transition: { type: "set_status", stage: "in_progress" },
        },
      });
      assert.equal(response.statusCode, 200, response.body);
      return {
        body: response.json(),
        recipients: insertedRecipientBatches.flat(),
      };
    }

    const noopStage = await runFollowUpScenario("in_progress");
    assert.equal(noopStage.body.changed, true);
    assert.equal(noopStage.body.version, 2);
    const noopOwnerRecipient = noopStage.recipients.find((row) => row.recipientUserId === owner.id);
    assert.ok(noopOwnerRecipient);
    assert.equal(noopOwnerRecipient.attentionLevel, "normal");
    assert.equal(noopOwnerRecipient.deliveryClass, "ordinary");
    assert.deepEqual(noopOwnerRecipient.reasons, ["assignee"]);

    const realStageChange = await runFollowUpScenario("open");
    assert.equal(realStageChange.body.changed, true);
    assert.equal(realStageChange.body.version, 3);
    const changedOwnerRecipient = realStageChange.recipients.find((row) => row.recipientUserId === owner.id);
    assert.ok(changedOwnerRecipient);
    assert.equal(changedOwnerRecipient.attentionLevel, "action_required");
    assert.equal(changedOwnerRecipient.deliveryClass, "direct");
    assert.deepEqual(changedOwnerRecipient.reasons, ["action_required", "assignee"]);
  });

  it("兼容命令不要求接管理由或处理说明，重复目标可省略", () => {
    for (const [feedback, action] of [
      [pending, { type: "accept_verification" }], [pending, { type: "reject_verification" }],
      [feedbackEntityFixture(), { type: "withdraw" }],
      [feedbackEntityFixture(), { type: "submit_verification", resolution: "duplicate" }],
      [feedbackEntityFixture({ stage: "triage" }), { type: "reject_triage", resolution: "duplicate" }],
      [feedbackEntityFixture(), { type: "set_status", stage: "closed", resolution: "duplicate" }],
    ] as const) {
      const command = feedbackTransitionInputSchema.parse({ ...action, expectedVersion: 0 });
      assert.ok(applyFeedbackTransition({ feedback, actor: admin, command, occurredAt }).ok);
    }
  });

  it("withdraws and reopens feedback through explicit lifecycle transitions", () => {
    const openFeedback = feedbackEntityFixture({ version: 3 });
    const reporter = feedbackActorFixture({ id: "reporter-1" });

    const withdrawn = applyFeedbackTransition({
      feedback: openFeedback,
      actor: reporter,
      occurredAt,
      command: { type: "withdraw", expectedVersion: 3, note: "no longer needed" },
    });

    assert.equal(withdrawn.ok, true);
    assert.equal(withdrawn.value.feedback.stage, "closed");
    assert.equal(withdrawn.value.feedback.resolution, "not_needed");

    const reopened = applyFeedbackTransition({
      feedback: withdrawn.value.feedback,
      actor: reporter,
      occurredAt: "2026-08-07T10:00:00.000Z",
      command: { type: "reopen", expectedVersion: 4, note: "issue returned" },
    });

    assert.equal(reopened.ok, true);
    assert.equal(reopened.value.feedback.stage, "open");
    assert.equal(reopened.value.feedback.resolution, null);
    assert.equal(reopened.value.feedback.closedAt, null);
    assert.equal(reopened.value.feedback.closedByUserId, null);
  });

  it("待验证的占位结论只在数据库中使用，通知与后续改派保留领域语义", async () => {
    for (const resolution of [null, "unspecified", "resolved"] as const) {
      const row = feedbackFollowUpRowFixture(resolution ? { ...pending, resolution } : {});
      const { database, updates } = fakeFeedbackFollowUpDatabase(row);
      let dispatched: unknown;
      const result = await commitFeedbackFollowUp(database, {
        feedbackId: row.id, expectedVersion: row.version,
        ...(resolution ? { assigneeUserId: admin.id } : {
          transition: { type: "set_status" as const, stage: "pending_verification" as const, expectedVersion: row.version },
        }),
        notificationDispatch(context) { dispatched = context.resolution; return null; },
      }, owner, async () => [owner, admin, reporter]);
      assert.equal(result.status, "ok");
      assert.equal(updates[0]?.resolution, resolution ?? "unspecified");
      assert.equal(dispatched, resolution === "resolved" ? "resolved" : null);
    }
  });

  it("进入进行中按上海日历补开始日期，已有排期保持不变", async () => {
    for (const startDate of [null, "2026-01-01"]) {
      const row = { ...feedbackFollowUpRowFixture(), startDate };
      const { database, updates } = fakeFeedbackFollowUpDatabase(row);
      const result = await commitFeedbackFollowUp(database, {
        feedbackId: row.id, expectedVersion: row.version,
        transition: { type: "start", expectedVersion: row.version },
      }, owner, async () => [owner, reporter]);
      assert.equal(result.status, "ok");
      const today = issueLocalDate(new Date(String(updates[0].updatedAt)));
      assert.equal(updates[0].startDate, startDate ? undefined : today);
      assert.equal(result.startDate, startDate ?? today);
      assert.equal(result.closedAt, null);
    }
  });

  it("persists follow-up lifecycle snapshots without restoring superseded nullable facts", async () => {
    const { database, updates } = fakeFeedbackFollowUpDatabase(feedbackFollowUpRowFixture({
      stage: "pending_verification",
      resolution: "resolved",
      version: 2,
    }));

    const result = await commitFeedbackFollowUp(database, {
      comment: { messageId: "comment-1", threadId: "thread-1" },
      expectedVersion: 2,
      feedbackId: "feedback-1",
      transition: {
        type: "reject_verification",
        expectedVersion: 2,
        note: "验证不通过，退回处理。",
      },
    }, reporter, async () => [reporter]);

    assert.deepEqual(result, {
      status: "ok", changed: true, version: 3, stage: "in_progress",
      startDate: issueLocalDate(new Date(String(updates[0].updatedAt))), closedAt: null,
    });
    assert.equal(updates.length, 1);
    assert.equal(updates[0]?.stage, "in_progress");
    assert.equal(updates[0]?.resolution, null);
    assert.equal(updates[0]?.closedAt, null);
    assert.equal(updates[0]?.closedByUserId, null);
    assert.equal(updates[0]?.version, 3);
  });

  it("未绑定、停用、不可见和跨团队成员不能流转或改派", () => {
    const feedback = { ...pending, visibleUserIds: [] };
    for (const actor of [
      { ...owner, authLinked: false }, { ...reporter, status: "inactive" as const },
      { ...admin, teamId: "other" }, { ...reporter, id: "invisible" },
    ]) {
      assert.equal(deriveFeedbackCapabilities({ actor, feedback }).canView, false);
      assert.equal(applyFeedbackAssignment(feedback, actor, reporter.id).ok, false);
      for (const type of ["accept_verification", "reject_verification", "set_status"] as const) {
        const command = { type, stage: "closed" as const, expectedVersion: 0 };
        assert.equal(applyFeedbackTransition({ feedback, actor, command, occurredAt }).ok, false);
      }
    }
  });

  it("derives the queue, takeover hint, actions and delivery from independent verification, even after read", () => {
    for (const available of [true, false]) {
      const members = [owner, admin, { ...reporter, authLinked: available }, { ...admin, id: "bot", authLinked: false }];
      const expectedId = available ? reporter.id : admin.id;
      const result = applyFeedbackTransition({
        feedback: feedbackEntityFixture(), actor: owner, command: submit, occurredAt, verificationMembers: members,
      });
      assert.equal(result.ok, true);
      assert.deepEqual(result.value.verificationUserIds, [expectedId]);
      for (const viewer of members) {
        const [issue] = mapFeedbackIssueListRows({
          activityRows: [], causeRows: [], relationRows: [], feedbackRows: [feedbackFollowUpRowFixture(pending)],
          userViewRows: [{ feedbackId: pending.id, lastSeenSequence: 8 }], viewer: { ...viewer, members },
        });
        assert.equal(issue.unread, false);
        assert.equal(issue.requiresAction, viewer.id === expectedId);
        assert.equal(issue.capabilities.canChangeAssignee, issue.capabilities.canView);
        assert.deepEqual(linearStatusOptionsForIssue(issue), issue.capabilities.canView ? LINEAR_STATUS_OPTIONS : []);
        if (issue.requiresAction) {
          assert.equal(issue.capabilities.verificationRole, available ? "reporter" : "admin_takeover");
          assert.equal(
            LINEAR_STATUS_OPTIONS.find((option) => isLinearStatusActive(issue, option))?.value,
            "pending_verification",
          );
        }
      }
    }
  });

  it("excludes the actual historical submitter even if an administrator or reporter was reassigned away", () => {
    const otherAdmin = { ...admin, id: "second-admin" };
    const reassigned = { ...pending, assigneeUserId: reporter.id, verificationSubmittedBy: admin.id };
    assert.deepEqual(feedbackVerificationRecipients(reassigned, [reporter, owner, admin, otherAdmin]), [otherAdmin.id]);
    for (const actor of [admin, reporter]) {
      const capabilities = deriveFeedbackCapabilities({ feedback: reassigned, actor });
      assert.equal(capabilities.canAcceptVerification, true);
      assert.equal(capabilities.canRejectVerification, true);
      assert.equal(applyFeedbackTransition({
        feedback: reassigned, actor, occurredAt,
        command: { type: "accept_verification", expectedVersion: 0, administrativeTakeover: { reason: "接管" } },
      }).ok, true);
    }
    const reporterSubmitted = { ...pending, verificationSubmittedBy: reporter.id };
    assert.deepEqual(feedbackVerificationRecipients(reporterSubmitted, [reporter, owner, admin]), [admin.id]);
    const missing = { ...pending, verificationSubmittedBy: null };
    assert.equal(deriveFeedbackCapabilities({ feedback: missing, actor: reporter }).canAcceptVerification, true);
    assert.equal(applyFeedbackTransition({
      feedback: missing, actor: reporter, occurredAt, command: { type: "accept_verification", expectedVersion: 0 },
    }).ok, true);
    assert.equal(applyFeedbackTransition({
      feedback: missing, actor: reporter, occurredAt, command: { type: "reject_verification", expectedVersion: 0, note: "请重新提验" },
    }).ok, true);
  });

  it("rechecks the independent recipient before delivering a queued verification and skips closed issues", async () => {
    let issue = feedbackFollowUpRowFixture(pending);
    const members = [admin, owner, { ...reporter, authLinked: false }];
    const sent: string[][] = [];
    const publish = feedbackNotificationPublisher({
      database: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [issue] }) }) }) } as never,
      userDirectory: { listScopedUsers: async () => members } as never,
    }, async (plan, context) => {
      assert.deepEqual(context.recipients.map((recipient) => recipient.userId), plan.recipientUserIds);
      sent.push([...plan.recipientUserIds]);
      return {};
    });
    const facts = {
      actorName: "处理人", actorUserId: owner.id, feedbackId: pending.id, project: null,
      recipientUserIds: [reporter.id], teamId: pending.teamId, title: "登录失败",
    };
    const lifecycle = { stage: "pending_verification", resolution: "resolved" } as const;
    const plans = [
      planFeedbackLifecycleChangedNotification({ ...facts, ...lifecycle }),
      planFeedbackFollowUpNotification({ ...facts, body: "已修复", lifecycle }),
    ];
    const context = { activityEventId: "activity", dispatchId: "dispatch", idempotencyKey: "test", recipients: [] };
    for (const plan of plans) await publish(plan, context);
    assert.deepEqual(sent, [[admin.id], [admin.id]]);
    issue = { ...issue, stage: "closed" };
    for (const plan of plans) await publish(plan, context);
    assert.equal(sent.length, 2);
  });

  it("keeps current MR followers separate from reviewers and drops unsubscribed or newly added followers on retry", async t => {
    const client = new pg.Client();
    const follower = feedbackActorFixture({ id: "existing" });
    const later = feedbackActorFixture({ id: "new" });
    let subscribed = true;
    t.mock.method(client, "query", async ({ text }: { text: string }) => {
      if (text.includes('from "feedback_subscriptions"')) {
        return { rows: [["subscribed", later.id], [subscribed ? "subscribed" : "muted", follower.id]] };
      }
      assert.match(text, /from "feedback" where/);
      return { rows: [["pending_verification", null, owner.id, reporter.id, null, pending.teamId, "标题"]] };
    });
    const sent: string[][] = [];
    const publish = feedbackNotificationPublisher({
      database: drizzle(client),
      userDirectory: { listScopedUsers: async () => [reporter, owner, follower, later] } as never,
    }, async (plan, context) => {
      assert.deepEqual(plan.recipientUserIds, context.recipients.map(r => r.userId));
      sent.push(context.recipients.map(r => r.userId + "/" + r.attentionLevel).sort());
      return {};
    });
    const plan = planFeedbackLifecycleChangedNotification({
      teamId: pending.teamId, feedbackId: pending.id, title: "标题", project: null,
      stage: "pending_verification", actorName: "GitLab", actorUserId: "bot", recipientUserIds: [reporter.id, follower.id],
    });
    const context = {
      activityEventId: "a", dispatchId: "d", idempotencyKey: "k",
      recipients: [{ userId: follower.id, attentionLevel: "normal", deliveryClass: "ordinary", reasons: ["follower"] }],
    } as const;
    await publish(plan, context);
    subscribed = false;
    await publish(plan, context);
    assert.deepEqual(sent, [["existing/normal", "reporter-1/action_required"], ["reporter-1/action_required"]]);
  });

  it("allows combined transitions and assignments but rejects bots", async () => {
    const commands: FeedbackTransitionInput[] = [
      submit, { type: "withdraw", note: "撤回", expectedVersion: 0 },
      { type: "accept_verification", expectedVersion: 0 }, { type: "reject_verification", expectedVersion: 0, note: "重做" },
    ];
    for (const transition of commands) {
      const inReview = transition.type === "accept_verification" || transition.type === "reject_verification";
      const { database, updates } = fakeFeedbackFollowUpDatabase(feedbackFollowUpRowFixture(inReview ? pending : {}));
      const result = await commitFeedbackFollowUp(database, {
        feedbackId: pending.id, expectedVersion: 0, transition, assigneeUserId: admin.id,
      }, transition === submit ? owner : reporter, async () => [reporter, owner, admin]);
      assert.equal(result.status, "ok");
      assert.equal(updates.length, 1);
      assert.equal(updates[0].assigneeUserId, admin.id);
    }
    for (const assigneeUserId of [admin.id, null, "bot"]) {
      const { database, updates } = fakeFeedbackFollowUpDatabase(feedbackFollowUpRowFixture(assigneeUserId === "bot" ? {} : pending));
      const result = await commitFeedbackFollowUp(database, {
        feedbackId: pending.id, expectedVersion: 0, assigneeUserId, comment: { messageId: "m", threadId: "t" },
      }, admin, async () => [admin, { ...owner, id: "bot", authLinked: false }]);
      assert.equal(result.status, assigneeUserId === "bot" ? "invalidAssignee" : "ok");
      assert.equal(updates.length, assigneeUserId === "bot" ? 0 : 1);
    }
  });

  it("allows verification with no independent reviewer and uses only transaction-verified recipients", async () => {
    const { database, updates } = fakeFeedbackFollowUpDatabase(feedbackFollowUpRowFixture());
    const input = { feedbackId: pending.id, expectedVersion: 0, transition: submit };
    const members = [owner, { ...admin, id: owner.id }, { ...admin, id: "bot", authLinked: false }, { ...reporter, teamId: "other" }];
    const noReviewer = await commitFeedbackFollowUp(database, input, owner, async () => members);
    assert.equal(noReviewer.status, "ok");
    assert.equal(updates.length, 1);
    let notified: readonly string[] = [];
    const accepted = await commitFeedbackFollowUp(database, {
      ...input, notificationDispatch: (context) => { notified = context.verificationUserIds ?? []; return null; },
    }, owner, async (_scope, tx) => {
      assert.equal(tx, database);
      return [...members, admin];
    });
    assert.equal(accepted.status, "ok");
    assert.deepEqual(notified, [admin.id]);
    assert.equal(updates[0]?.stage, "pending_verification");
    assert.equal("assigneeUserId" in updates[0], false);
  });

  it("allows discussion, metadata and assignment in triage without implicit adoption", async () => {
    const feedback = feedbackEntitySnapshotSchema.parse(feedbackEntityFixture({ stage: "triage", impact: null }));
    assert.equal(feedbackLifecycleLabel(feedback), "待分诊");
    const capabilities = deriveFeedbackCapabilities({ feedback, actor: admin });
    assert.equal(capabilities.canView, true);
    assert.equal(capabilities.canEditReport, true);
    assert.equal(capabilities.canAcceptTriage, true);
    assert.equal(capabilities.canRejectTriage, true);
    assert.equal(capabilities.canChangeAssignee, true);
    assert.equal(capabilities.canSetPriority, true);
    assert.equal(capabilities.canSubmitVerification, false);
    assert.equal(applyFeedbackTransition({ feedback, actor: admin, occurredAt, command: submit }).ok, false);
    const { database, updates } = fakeFeedbackFollowUpDatabase(feedbackFollowUpRowFixture(feedback));
    const result = await commitFeedbackFollowUp(database, {
      feedbackId: feedback.id, expectedVersion: 0, comment: { messageId: "m", threadId: "t" },
    }, admin, async () => [admin]);
    assert.equal(result.status, "ok");
    assert.deepEqual(updates, []);
  });

  it("rechecks the proposed owner during adoption, including an implicit carry-over", async () => {
    for (const changes of [{}, { assigneeUserId: null }, { startImmediately: true }]) {
      const row = feedbackFollowUpRowFixture({ stage: "triage", teamAdopted: false, assigneeUserId: owner.id });
      const { database, updates } = fakeFeedbackFollowUpDatabase(row);
      const result = await commitFeedbackFollowUp(database, {
        feedbackId: row.id, expectedVersion: 0,
        transition: { type: "accept_triage", expectedVersion: 0, ...changes },
      }, admin, async () => [admin, { ...owner, authLinked: false }]);
      if ("assigneeUserId" in changes || "startImmediately" in changes) {
        assert.equal(result.status, "ok");
        assert.equal(updates[0]?.assigneeUserId, changes.startImmediately ? admin.id : null);
      } else {
        assert.equal(result.status, "invalidAssignee");
        assert.deepEqual(updates, []);
      }
    }
  });

  it("只在显式 team 且未指定阶段时默认待分诊，普通成员可以直排", () => {
    assert.equal(initialIssueState(reporter, undefined, null).stage, "open");
    assert.equal(initialIssueState(reporter, "personal", null).assigneeUserId, reporter.id);
    assert.equal(initialIssueState(reporter, "team", owner.id).stage, "triage");
    assert.equal(initialIssueState(reporter, "triage_direct", null).teamAdopted, true);
    for (const stage of feedbackStageValues) {
      const state = initialIssueState(reporter, "team", owner.id, stage);
      assert.equal(state.stage, stage);
      assert.equal(state.teamAdopted, stage !== "triage");
      assert.equal(state.selfCloseEligible, false);
    }
  });

  it("改派旧个人问题不回分诊，可与采纳或直接流转共用一个版本", async () => {
    const actor = feedbackActorFixture();
    for (const transition of [undefined, { type: "accept_triage", expectedVersion: 0 },
      { type: "set_status", stage: "in_progress", expectedVersion: 0 }] as const) {
      const stage = transition ? "triage" : "open";
      const row = feedbackFollowUpRowFixture({ stage, assigneeUserId: null, teamAdopted: false, selfCloseEligible: true });
      const { database, updates } = fakeFeedbackFollowUpDatabase(row);
      const result = await commitFeedbackFollowUp(database, {
        feedbackId: row.id, expectedVersion: 0, assigneeUserId: owner.id, transition,
      }, actor, async () => [actor, owner]);
      assert.equal(result.status, "ok");
      assert.equal(updates.length, 1);
      assert.equal(updates[0].assigneeUserId, owner.id);
      assert.equal(updates[0].version, 1);
      assert.equal(updates[0].teamAdopted, true);
      assert.equal(updates[0].selfCloseEligible, false);
      assert.equal(updates[0].stage, transition?.type === "set_status" ? "in_progress" : "open");
    }
  });

  it("never restores eligibility after verification rejection or administrator pause", () => {
    const feedback = feedbackEntityFixture({ assigneeUserId: reporter.id, selfCloseEligible: true });
    const submitted = applyFeedbackTransition({ feedback, actor: reporter, command: submit, occurredAt, verificationMembers: [admin] });
    assert.equal(submitted.ok, true);
    assert.equal(submitted.value.feedback.selfCloseEligible, false);
    const rejected = applyFeedbackTransition({
      feedback: submitted.value.feedback, actor: admin, occurredAt,
      command: { type: "reject_verification", note: "退回", administrativeTakeover: { reason: "独立验收" }, expectedVersion: 1 },
    });
    assert.equal(rejected.ok, true);
    assert.equal(applyFeedbackTransition({
      feedback: rejected.value.feedback, actor: reporter, occurredAt,
      command: { type: "complete_self", resolution: "resolved", expectedVersion: 2 },
    }).ok, true);
    const started = { ...feedback, stage: "in_progress" as const };
    const pause = { type: "pause", expectedVersion: 0 } as const;
    assert.equal(applyFeedbackTransition({ feedback: started, actor: owner, command: pause, occurredAt }).ok, true);
    for (const actor of [reporter, admin]) {
      const paused = applyFeedbackTransition({ feedback: started, actor, command: pause, occurredAt });
      assert.equal(paused.ok, true);
      assert.equal(paused.value.feedback.stage, "open");
      assert.equal(paused.value.feedback.selfCloseEligible, actor.id === reporter.id);
    }
  });

  it("limits mandatory admin delivery to triage and personally relevant roles", async () => {
    const database = { select: () => ({ from: () => ({ where: async () => [] }) }) } as never;
    const directory = { getActiveAdminUserIds: async () => [admin.id], getActiveMemberUserIdsByIds: async (_team: string, ids: string[]) => ids };
    const target = { feedbackId: "feedback-1", teamId: reporter.teamId, includeCommentParticipants: true, createdBy: reporter.id };
    const ordinary = await getFeedbackOrdinaryNotificationDispatchRecipients(database, directory, target);
    assert.deepEqual(ordinary.map(({ userId }) => userId), [reporter.id]);
    const assigned = await getFeedbackOrdinaryNotificationDispatchRecipients(database, directory, { ...target, assigneeUserId: admin.id });
    assert.equal(assigned.find(({ userId }) => userId === admin.id)?.deliveryClass, "mandatory");
    const triage = await getFeedbackTriageRecipients(database, reporter.teamId, async () => [
      reporter, admin, { ...admin, id: "bot", authLinked: false }, { ...admin, id: "other-admin", teamId: "other" },
    ]);
    assert.deepEqual(triage.map(({ userId }) => userId), [admin.id]);
    assert.equal(triage[0].attentionLevel, "action_required");
  });

  it("derives command and metadata capabilities from actor scope", () => {
    const feedback = feedbackEntityFixture();
    const memberCapabilities = deriveFeedbackCapabilities({
      feedback,
      actor: feedbackActorFixture({ id: "member-1" }),
    });

    assert.equal(memberCapabilities.canView, true);
    assert.equal(memberCapabilities.canSetPriority, true);
    assert.equal(memberCapabilities.canEditReport, true);
    assert.equal(memberCapabilities.canChangeAssignee, true);
    assert.equal(memberCapabilities.canImportExport, true);
    assert.equal(memberCapabilities.canStart, true);

    const assigneeCapabilities = deriveFeedbackCapabilities({
      feedback,
      actor: feedbackActorFixture({ id: "assignee-1" }),
    });
    assert.equal(assigneeCapabilities.canStart, true);

    const inactiveCapabilities = deriveFeedbackCapabilities({
      feedback,
      actor: feedbackActorFixture({ id: "assignee-1", status: "inactive" }),
    });
    assert.equal(inactiveCapabilities.canView, false);
    assert.equal(inactiveCapabilities.canSetPriority, false);
  });

  it("canonicalizes symmetric feedback relations and rejects self relations", () => {
    const related = canonicalizeFeedbackRelation({
      sourceFeedbackId: "feedback-b",
      targetFeedbackId: "feedback-a",
      type: "related",
    });

    assert.equal(related.ok, true);
    assert.deepEqual(related.value, {
      sourceFeedbackId: "feedback-a",
      targetFeedbackId: "feedback-b",
      type: "related",
    });

    const blocks = canonicalizeFeedbackRelation({
      sourceFeedbackId: "feedback-b",
      targetFeedbackId: "feedback-a",
      type: "blocks",
    });

    assert.equal(blocks.ok, true);
    assert.deepEqual(blocks.value, {
      sourceFeedbackId: "feedback-b",
      targetFeedbackId: "feedback-a",
      type: "blocks",
    });

    const self = canonicalizeFeedbackRelation({
      sourceFeedbackId: "feedback-a",
      targetFeedbackId: "feedback-a",
      type: "related",
    });

    assert.equal(self.ok, false);
    assert.equal(self.error.code, "invalid_relation");
  });

  it("rejects stale lifecycle commands by expected version", () => {
    const result = applyFeedbackTransition({
      feedback: feedbackEntityFixture({ version: 5 }),
      actor: feedbackActorFixture({ id: "assignee-1" }),
      occurredAt,
      command: { type: "start", expectedVersion: 4 },
    });

    assert.equal(result.ok, false);
    assert.equal(result.error.code, "expected_version_mismatch");
  });

  it("reports invalid transition sources through the lifecycle state machine", () => {
    const result = applyFeedbackTransition({
      feedback: feedbackEntityFixture({
        stage: "closed",
        resolution: "resolved",
        closedAt: occurredAt,
        closedByUserId: "reporter-1",
      }),
      actor: feedbackActorFixture({ id: "assignee-1" }),
      occurredAt,
      command: { type: "start", expectedVersion: 0 },
    });

    assert.equal(result.ok, false);
    assert.equal(result.error.code, "invalid_transition_source");
  });

  it("plans feedback notifications as personal-only events without project channel destinations", () => {
    const project = { id: "project-1", name: "客户端" };
    const recipients = ["admin-1", "assignee-1"];
    const plans = [
      planFeedbackCreatedNotification({
        actorName: "薛雨",
        actorUserId: "actor-1",
        assigneeName: "处理人",
        feedbackId: "feedback-1",
        project,
        recipientUserIds: recipients,
        teamId: "team-1",
        title: "页面滚动位置异常",
      }),
      planFeedbackLifecycleChangedNotification({
        actorName: "薛雨",
        actorUserId: "actor-1",
        feedbackId: "feedback-1",
        project,
        recipientUserIds: recipients,
        resolution: "resolved",
        stage: "pending_verification",
        teamId: "team-1",
        title: "页面滚动位置异常",
      }),
      planFeedbackAssigneeChangedNotification({
        actorName: "薛雨",
        actorUserId: "actor-1",
        feedbackId: "feedback-1",
        nextAssigneeName: "新处理人",
        previousAssigneeName: "旧处理人",
        recipientUserIds: recipients,
        teamId: "team-1",
        title: "页面滚动位置异常",
      }),
      planFeedbackCommentCreatedNotification({
        actorName: "薛雨",
        actorUserId: "actor-1",
        body: "薛雨 回复了反馈「页面滚动位置异常」：",
        commentMessageId: "comment-1",
        commentMetadata: { commentImageAttachmentIds: "att-1" },
        commentThreadId: "thread-1",
        feedbackId: "feedback-1",
        project,
        recipientUserIds: recipients,
        targetTitle: "页面滚动位置异常",
        teamId: "team-1",
      }),
    ];

    assert.deepEqual(plans.map((plan) => feedbackNotificationEventKindFromPayload(plan.payload)), [
      "feedback.created",
      "feedback.lifecycle.changed",
      "feedback.assignee.changed",
      "feedback.comment.created",
    ]);
    assert.deepEqual(plans.map((plan) => plan.payload.type), [
      "created",
      "lifecycle_changed",
      "assignee_changed",
      "comment_created",
    ]);
    for (const plan of plans) {
      assert.deepEqual(plan.recipientUserIds, recipients);
      assert.equal(plan.payload.version, 1);
    }
    assert.deepEqual(plans[0]?.payload, {
      version: 1,
      type: "created",
      actor: { id: "actor-1", name: "薛雨" },
      assignee: { id: null, name: "处理人" },
      feedback: {
        id: "feedback-1",
        project,
        title: "页面滚动位置异常",
      },
    });
    assert.deepEqual(plans[3]?.payload, {
      version: 1,
      type: "comment_created",
      actor: { id: "actor-1", name: "薛雨" },
      attachmentCount: 1,
      commentExcerpt: "薛雨 回复了反馈「页面滚动位置异常」：",
      commentMessageId: "comment-1",
      commentThreadId: "thread-1",
      feedback: {
        id: "feedback-1",
        project,
        title: "页面滚动位置异常",
      },
    });
    assert.deepEqual(feedbackNotificationCardReferenceFromPayload(plans[0].payload, "activity-1"), {
      version: 1,
      kind: "feedback",
      activityId: "activity-1",
      feedbackId: "feedback-1",
      payloadType: "created",
    });
    assert.deepEqual(feedbackNotificationCardReferenceFromPayload(plans[3].payload, "activity-4"), {
      version: 1,
      kind: "comment",
      activityId: "activity-4",
      commentMessageId: "comment-1",
      feedbackId: "feedback-1",
      payloadType: "comment_created",
    });
    assert.equal(feedbackNotificationEventPlanSchema.safeParse(plans[0]).success, true);
    assert.equal(feedbackNotificationEventPlanSchema.safeParse({
      ...plans[0],
      payload: undefined,
    }).success, false);
    assert.equal(feedbackNotificationEventPlanSchema.safeParse({
      ...plans[0],
      title: "旧的展示字段不再属于通知事实",
    }).success, false);

    const followUp = planFeedbackFollowUpNotification({
      actorName: "薛雨",
      actorUserId: "actor-1",
      assignee: { nextName: "新处理人", previousName: "旧处理人" },
      body: "薛雨 跟进了反馈并更新了生命周期和处理人。",
      comment: { messageId: "comment-2", metadata: {}, threadId: "thread-1" },
      feedbackId: "feedback-1",
      lifecycle: { resolution: "resolved", stage: "pending_verification" },
      project,
      recipientUserIds: recipients,
      teamId: "team-1",
      title: "页面滚动位置异常",
    });
    assert.equal(feedbackNotificationEventKindFromPayload(followUp.payload), "feedback.follow_up.created");
    assert.deepEqual(feedbackNotificationCardReferenceFromPayload(followUp.payload, "activity-5"), {
      version: 1,
      kind: "comment",
      activityId: "activity-5",
      commentMessageId: "comment-2",
      feedbackId: "feedback-1",
      payloadType: "follow_up",
    });
  });

  it("does not create card references for feedback digest payloads", () => {
    assert.equal(feedbackNotificationCardReferenceFromPayload({
      version: 1,
      type: "assignee_digest",
      assigneeUserId: "assignee-1",
      items: [],
      localDate: "2026-08-08",
      pendingCount: 0,
    }, "activity-digest"), null);
  });

  it("projects feedback reference cards from the authorized detail read model", () => {
    const readModel: FeedbackIssueReadModelData = {
      comments: [{
        createdAt: occurredAt,
        createdBy: "reporter-1",
        id: "thread-1",
        messages: [{
          attachments: [{
            contentUrl: "/api/comment-attachments/comment-att-1/content",
            downloadUrl: "/api/comment-attachments/comment-att-1/content?disposition=attachment",
            fileName: "reply.png",
            fileSize: 2048,
            id: "comment-att-1",
            mimeType: "image/png",
            previewKind: "image",
            previewUrl: "/api/comment-attachments/comment-att-1/content?disposition=inline",
          }],
          author: "评论人",
          authorUserId: "commenter-1",
          body: "评论正文",
          createdAt: "2026-08-07T09:05:00.000Z",
          id: "comment-1",
        }],
        status: "open",
        targetId: "feedback-1",
        targetTitle: "页面滚动位置异常",
        targetType: "feedback",
        updatedAt: "2026-08-07T09:05:00.000Z",
      }],
      feedback: [{
        activity: [{
          actorUserId: "reporter-1",
          activityType: "feedback.created",
          at: occurredAt,
          id: "activity-1",
          payload: {},
          sequence: 1,
        }, {
          actorUserId: "actor-1",
          activityType: "feedback.comment.created",
          at: "2026-08-07T09:05:00.000Z",
          id: "activity-2",
          payload: { commentMessageId: "comment-1" },
          sequence: 2,
        }],
        assigneeUserId: "assignee-1",
        issueNumber: 1, issueKey: "ORF-1", selfCloseEligible: false, teamAdopted: true, startDate: null, dueDate: null,
        capabilities: {
          canAcceptTriage: false, canRejectTriage: false, canCompleteSelf: false, canPause: false,
          verificationRole: null,
          canAcceptVerification: true,
          canChangeAssignee: true,
          canEditReport: true,
          canImportExport: true,
          canRejectVerification: true,
          canReopen: true,
          canSetPriority: true,
          canStart: true,
          canSubmitVerification: true,
          canView: true,
          canWithdraw: true,
        },
        causeCategories: ["技术问题"],
        closedAt: null,
        closedByUserId: null,
        createdAt: occurredAt,
        createdBy: "reporter-1",
        description: "原始报告正文",
        id: "feedback-1",
        impact: "high",
        lastActivityByUserId: "actor-1",
        lastActivitySequence: 2,
        lastSeenSequence: 1,
        priority: "p1",
        projectId: "project-1",
        relations: [],
        reportAttachments: [{
          contentUrl: "/api/feedback/report-attachments/report-att-1/content",
          downloadUrl: "/api/feedback/report-attachments/report-att-1/content?disposition=attachment",
          fileName: "capture.png",
          fileSize: 1024,
          id: "report-att-1",
          mimeType: "image/png",
          previewKind: "image",
          previewUrl: "/api/feedback/report-attachments/report-att-1/content?disposition=inline",
        }],
        requiresAction: true,
        resolution: null,
        stage: "in_progress",
        title: "页面滚动位置异常",
        unread: true,
        updatedAt: "2026-08-07T09:05:00.000Z",
        updatedBy: "actor-1",
        version: 2,
      }],
      projects: [{
        createdAt: occurredAt,
        id: "project-1",
        name: "客户端",
        updatedAt: occurredAt,
      }],
      users: [
        { id: "reporter-1", name: "报告人", role: "member", status: "active" },
        { id: "actor-1", name: "处理人", role: "member", status: "active" },
        { id: "assignee-1", name: "当前处理人", role: "member", status: "active" },
        { id: "commenter-1", name: "评论人", role: "member", status: "active" },
        { id: "other-1", name: "无关成员", role: "member", status: "active" },
      ],
    };

    const commentReference = feedbackReferenceCardDataFromReadModel(readModel, {
      activityId: "activity-2",
      commentMessageId: "comment-1",
      feedbackId: "feedback-1",
    });
    assert.equal(commentReference?.feedback.id, "feedback-1");
    assert.equal(commentReference?.activity?.id, "activity-2");
    assert.equal(commentReference?.comment?.id, "comment-1");
    assert.equal(commentReference?.project?.name, "客户端");
    assert.deepEqual(commentReference?.users.map((user) => user.id).sort(), [
      "actor-1",
      "assignee-1",
      "commenter-1",
      "reporter-1",
    ]);

    const feedbackReference = feedbackReferenceCardDataFromReadModel(readModel, {
      activityId: "activity-1",
      feedbackId: "feedback-1",
    });
    assert.equal(feedbackReference?.activity?.id, "activity-1");
    assert.equal(feedbackReference?.comment, null);
    assert.equal(feedbackReference?.thread, null);
    assert.equal(feedbackReference?.feedback.reportAttachments.length, 1);

    assert.equal(feedbackReferenceCardDataFromReadModel(readModel, {
      commentMessageId: "missing-comment",
      feedbackId: "feedback-1",
    }), null);
    assert.equal(feedbackReferenceCardDataFromReadModel(readModel, {
      activityId: "activity-1",
      commentMessageId: "comment-1",
      feedbackId: "feedback-1",
    }), null);
    assert.equal(feedbackReferenceCardDataFromReadModel(readModel, {
      activityId: "missing-activity",
      feedbackId: "feedback-1",
    }), null);
  });

  it("maps feedback report attachments through the module-owned attachment contract", () => {
    assert.equal(feedbackReportAttachmentPreviewKind({ fileName: "report.md", mimeType: "text/plain" }), "markdown");
    assert.equal(feedbackReportAttachmentPreviewKind({ fileName: "screen.mp4", mimeType: "video/mp4" }), "video");
    assert.equal(feedbackReportAttachmentPreviewKind({ fileName: "legacy.mp4", mimeType: "application/octet-stream" }), "video");
    assert.equal(feedbackReportAttachmentPreviewKind({ fileName: "spoof.mp4", mimeType: "text/html" }), "download");
    assert.equal(feedbackReportAttachmentPreviewKind({ fileName: "raw.svg", mimeType: "text/plain" }), "download");
    assert.equal(canPreviewFeedbackReportAttachment({ fileName: "capture.png", mimeType: "image/png" }), true);

    assert.deepEqual(feedbackReportAttachmentDto({
      fileName: "capture.png",
      fileSize: 1234,
      height: 720,
      id: "ratt-1",
      mimeType: "image/png",
      width: 1280,
    }), {
      contentUrl: "/api/feedback/report-attachments/ratt-1/content",
      downloadUrl: "/api/feedback/report-attachments/ratt-1/content?disposition=attachment",
      fileName: "capture.png",
      fileSize: 1234,
      height: 720,
      id: "ratt-1",
      mimeType: "image/png",
      previewKind: "image",
      previewUrl: "/api/feedback/report-attachments/ratt-1/content?disposition=inline",
      width: 1280,
    });
  });
});

describe("一级子问题", () => {
  it("允许待分诊父项，拒绝自指、两种二级嵌套和关闭父项", () => {
    const parent = { id: "p", parentId: null, stage: "triage" } as const;
    assert.equal(invalidIssueParent("c", parent, false), null);
    assert.ok(invalidIssueParent("p", parent, false));
    assert.ok(invalidIssueParent("c", { ...parent, parentId: "grand" }, false));
    assert.ok(invalidIssueParent("c", parent, true));
    assert.ok(invalidIssueParent("c", { ...parent, stage: "closed" }, false));
    assert.equal(feedbackParentInputSchema.safeParse({ parentId: null }).success, false);
    assert.equal(feedbackParentInputSchema.safeParse({ expectedVersion: 0 }).success, false);
  });

  it("获锁后归属漂移或版本变化即冲突，重新检查新父的阶段和深度", async () => {
    const original = { ...feedbackFollowUpRowFixture(), parentId: "old" };
    const oldParent = feedbackFollowUpRowFixture({ id: "old" });
    const parent = feedbackFollowUpRowFixture({ id: "new" });
    async function attempt(child: FeedbackFollowUpRow, target: FeedbackFollowUpRow, descendants: string[] = []) {
      const tx = {
        select: (fields?: { parentId?: unknown }) => ({ from: () => ({
          where: () => fields?.parentId ? [original] : {
            orderBy: () => ({ for: async () => [child, oldParent, target] }),
            limit: async () => descendants.map((id) => ({ id })),
          },
        }) }),
      };
      const database = { transaction: (run: (client: unknown) => unknown) => run(tx) } as never;
      return updateIssueParent(database, original.id, { expectedVersion: 0, parentId: parent.id }, reporter);
    }
    assert.equal((await attempt({ ...original, parentId: null }, parent)).status, "conflict");
    assert.equal((await attempt({ ...original, version: 1 }, parent)).status, "conflict");
    assert.equal((await attempt(original, { ...parent, stage: "closed" })).status, "invalid");
    assert.equal((await attempt(original, { ...parent, parentId: "grand" })).status, "invalid");
    assert.equal((await attempt(original, parent, ["new-child"])).status, "invalid");
  });
});

describe("批量问题编辑", () => {
  const action = { type: "setPriority", priority: "p0" } as const;
  const item = { id: "a", expectedVersion: 0 };
  it("写入前拒绝缺失版本、重复 ID、超限和格式错误的动作", () => {
    const items = Array.from({ length: 50 }, (_, i) => ({ ...item, id: String(i) }));
    assert.ok(feedbackBulkInputSchema.safeParse({ items, action }).success);
    for (const invalid of [[], [...items, item], [item, { ...item, id: " a " }], [{ id: "a" }], [{ ...item, expectedVersion: -1 }]]) {
      assert.equal(feedbackBulkInputSchema.safeParse({ items: invalid, action }).success, false);
    }
    for (const invalid of [{ ...action, label: "多余" }, { type: "removeLabel", label: " " }, { type: "setDueDate", dueDate: "2026-02-30" }]) {
      assert.equal(feedbackBulkInputSchema.safeParse({ items, action: invalid }).success, false);
    }
  });
});

it("描述草稿按团队、用户、问题隔离，套用模板不能提交创建意图", () => {
  const key = descriptionDraftKey("team", "user", "issue");
  assert.equal(new Set([key, descriptionDraftKey("other", "user", "issue"),
    descriptionDraftKey("team", "other", "issue"), descriptionDraftKey("team", "user", "other")]).size, 4);
  const template = { name: "功能需求", descriptionTemplate: "", defaultTitlePrefix: "", defaultPriority: null,
    defaultLabels: [], defaultProjectId: null, sortOrder: 0 };
  assert.ok(feedbackTemplateInputSchema.safeParse(template).success);
  assert.equal(feedbackTemplateInputSchema.safeParse({ ...template, createIntent: "team" }).success, false);
});

it("GitLab 正文严格匹配问题编号，分支允许分隔符，截断推送只处理可见提交", () => {
  assert.deepEqual(feedbackIssueIdsFromText("AORF-2 ORF-2x ORF-2.3 ORF-0 #2 feature/ORF-2-fix ORF-3，orf-3"), ["ORF-3"]);
  assert.deepEqual(feedbackIssueIdsFromBranch("feature/ORF-123-fix_ORF-56.foo"), ["ORF-123", "ORF-56"]);
  const event = parseGitLabWebhookEvent({ payload: {
    project: { id: 1, path_with_namespace: "group/app" }, object_kind: "push", ref: "refs/heads/feat/ORF-1-fix",
    total_commits_count: 30, commits: [{ id: "a".repeat(40), message: "调整 ORF-7" }],
  } });
  assert.ok(event);
  const events = gitLabIssueEvents(event, "https://git.example");
  assert.equal(events.length, 1);
  assert.deepEqual(new Set(events[0].issueKeys), new Set(["ORF-1", "ORF-7"]));
});

it("GitLab 代码关联读取不再依赖旧脱敏规则或 authorized_rule_ids 列，直接返回完整关联摘要", async t => {
  const client = new pg.Client();
  const executedSql: string[] = [];
  t.mock.method(client, "query", async (queryConfig: { text?: string } | string) => {
    executedSql.push(typeof queryConfig === "string" ? queryConfig : queryConfig.text ?? "");
    return {
      rows: [[
        "id", "f", "merge_request", "!42", "opened", false, "",
        "修复登录", "feat/login", "张三", "group/app", "https://git.example/group/app/-/merge_requests/42",
        "main", "success", 1, 2, "mergeable", true,
      ]],
    };
  });
  const database = drizzle(client);
  const loaded = await loadExternalLinks(database, "t", ["f"]);
  await loadExternalLinks(database, "t", ["f"], { onlyMergeRequests: true });
  assert.equal(executedSql.length, 2);
  for (const query of executedSql) assert.match(query, /"dismissed_at" is null/i);
  assert.equal(executedSql.some((sqlText) => sqlText.includes("authorized_rule_ids")), false);
  const link = loaded.byFeedbackId.get("f")![0];
  assert.equal(link.pipelineStatus, "success");
  for (const key of ["feedbackId", "dismissedAt", "pipelineUpdatedAt"]) assert.equal(key in link, false);
  assert.deepEqual(
    [link.title, link.branchName, link.authorName, link.repoPath, link.url],
    ["修复登录", "feat/login", "张三", "group/app", "https://git.example/group/app/-/merge_requests/42"],
  );
});

it("首次编辑和冲突后继续编辑使用相同的正文归一化，更新基线时保留本地输入", () => {
  const canonical = (body: string) => encodeOrfDocumentToMarkdown(decodeOrfMarkdownToDocument(body));
  const original = createDescriptionDraft(canonical("\n首版\n"), 1);
  const rebased = createDescriptionDraft(canonical("\n新版\n"), 2, original.body);
  assert.deepEqual(original, { initial: "首版", version: 1, body: "首版" });
  assert.deepEqual(rebased, { initial: "新版", version: 2, body: "首版" });
  assert.equal(createDescriptionDraft(canonical("\n新版\n"), 2, "").body, "");
});
