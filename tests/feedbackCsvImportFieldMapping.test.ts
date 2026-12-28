import assert from "node:assert/strict";
import test from "node:test";

import { commitFeedbackImportBatch, preflightFeedbackImport } from "@orf/feedback-module/testing";

test("feedback CSV import preflight maps Chinese field headers", async () => {
  const { database, inserted } = fakeImportDatabase();
  const csv = [
    "导出版本,反馈 ID,标题,正文,影响,分类,优先级,处理人 ID,项目 ID",
    "orf.feedback.current_view.v1,legacy-1,标题一,正文一,high,技术问题 | 体验问题,p1,user-1,project-1",
  ].join("\n");

  const preflight = await preflightFeedbackImport(database, {
    actor: importActor(),
    body: Buffer.from(csv, "utf8"),
    fileName: "feedback.csv",
    knownAssigneeUserIds: new Set(["user-1"]),
    knownProjectIds: new Set(["project-1"]),
    mimeType: "text/csv",
  });

  assert.equal(preflight.sourceKind, "csv");
  assert.equal(preflight.commitAvailable, true);
  assert.equal(preflight.summary.newRecords, 1);
  assert.equal(preflight.fieldMappings?.find((item) => item.field === "feedback_id")?.sourceColumn, "反馈 ID");
  assert.equal(preflight.fieldMappings?.find((item) => item.field === "cause_categories")?.sourceColumn, "分类");
  assert.equal(inserted[0]?.status, "validated");
  assert.deepEqual((inserted[0]?.summary as { records: Array<{ causeCategories: string[] }> }).records[0]?.causeCategories, ["技术问题", "体验问题"]);
});

test("feedback CSV accepts the new priority-only format and rejects invalid historical impact", async () => {
  for (const impact of ["", "unknown"]) {
    const { database, inserted } = fakeImportDatabase();
    const csv = [
      "export_version,feedback_id,title,description,cause_categories,priority" + (impact ? ",impact" : ""),
      "orf.feedback.current_view.v1,ext-1,标题,正文,技术问题,p0" + (impact ? "," + impact : ""),
    ].join("\n");
    const result = await preflightFeedbackImport(database, {
      actor: importActor(), body: Buffer.from(csv), fileName: "issues.csv",
      knownAssigneeUserIds: new Set(), knownProjectIds: new Set(),
    });
    assert.equal(result.commitAvailable, !impact);
    if (impact) assert.equal(result.errors[0]?.field, "impact");
    else assert.equal((inserted[0].summary as { records: { impact: string | null }[] }).records[0].impact, null);
  }
});

test("feedback CSV import preflight reports missing required mapped fields", async () => {
  const { database, inserted } = fakeImportDatabase();
  const preflight = await preflightFeedbackImport(database, {
    actor: importActor(),
    body: Buffer.from("标题,正文\n缺字段,正文", "utf8"),
    fileName: "feedback.csv",
    knownAssigneeUserIds: new Set(),
    knownProjectIds: new Set(),
    mimeType: "text/csv",
  });

  assert.equal(preflight.sourceKind, "csv");
  assert.equal(preflight.commitAvailable, false);
  assert.ok(preflight.errors.some((item) => item.field === "feedback_id"));
  assert.ok(preflight.fieldMappings?.some((item) => item.required && !item.sourceColumn));
  assert.equal(inserted[0]?.status, "failed");
});

test("feedback CSV import preflight previews update diffs without enabling overwrite", async () => {
  const { database } = fakeImportDatabase({
    categoryRows: [{ category: "旧分类", feedbackId: "fb-existing", sortOrder: 0 }],
    feedbackRows: [
      {
        assigneeUserId: null,
        description: "旧正文",
        id: "fb-existing",
        impact: "medium",
        priority: null,
        projectId: null,
        title: "旧标题",
      },
    ],
  });
  const csv = [
    "export_version,feedback_id,title,description,impact,cause_categories",
    "orf.feedback.current_view.v1,fb-existing,新标题,旧正文,medium,旧分类 | 新分类",
  ].join("\n");

  const preflight = await preflightFeedbackImport(database, {
    actor: importActor(),
    body: Buffer.from(csv, "utf8"),
    fileName: "feedback.csv",
    knownAssigneeUserIds: new Set(),
    knownProjectIds: new Set(),
    mimeType: "text/csv",
  });

  assert.equal(preflight.commitAvailable, false);
  assert.equal(preflight.summary.newRecords, 0);
  assert.equal(preflight.summary.skippedRecords, 1);
  assert.equal(preflight.summary.updateRecords, 1);
  assert.match(preflight.commitBlockedReason ?? "", /默认不会覆盖/);
  assert.deepEqual(preflight.updateDiffs?.[0]?.fields.map((item) => item.field), ["title", "cause_categories"]);
});

test("feedback CSV import preflight requires explicit project mapping before commit", async () => {
  const first = fakeImportDatabase();
  const csv = [
    "export_version,feedback_id,title,description,impact,cause_categories,project_id",
    "orf.feedback.current_view.v1,legacy-project-1,标题一,正文一,high,技术问题,legacy-project",
  ].join("\n");

  const unresolved = await preflightFeedbackImport(first.database, {
    actor: importActor(),
    body: Buffer.from(csv, "utf8"),
    fileName: "feedback.csv",
    knownAssigneeUserIds: new Set(),
    knownProjectIds: new Set(["project-1"]),
    mimeType: "text/csv",
  });

  assert.equal(unresolved.commitAvailable, false);
  assert.equal(unresolved.errors.length, 0);
  assert.equal(unresolved.referenceIssues?.[0]?.kind, "project");
  assert.equal(unresolved.referenceIssues?.[0]?.sourceValue, "legacy-project");
  assert.equal(first.inserted[0]?.status, "uploaded");

  const second = fakeImportDatabase();
  const mapped = await preflightFeedbackImport(second.database, {
    actor: importActor(),
    body: Buffer.from(csv, "utf8"),
    fileName: "feedback.csv",
    knownAssigneeUserIds: new Set(),
    knownProjectIds: new Set(["project-1"]),
    mimeType: "text/csv",
    referenceMappings: { projectIds: { "legacy-project": null } },
  });

  assert.equal(mapped.commitAvailable, true);
  assert.equal(mapped.referenceIssues?.length ?? 0, 0);
  assert.equal(second.inserted[0]?.status, "validated");
  assert.equal((second.inserted[0]?.summary as { records: Array<{ projectId: string | null }> }).records[0]?.projectId, null);
});

test("feedback CSV rejects an unmapped bot ID and explicit mappings to a bot", async () => {
  const csv = [
    "export_version,feedback_id,title,description,impact,cause_categories,assignee_user_id",
    "orf.feedback.current_view.v1,legacy-bot,标题,正文,high,技术问题,bot",
  ].join("\n");
  const input = {
    actor: importActor(),
    body: Buffer.from(csv),
    fileName: "feedback.csv",
    knownAssigneeUserIds: new Set(["user-1"]),
    knownProjectIds: new Set<string>(),
  };
  const direct = await preflightFeedbackImport(fakeImportDatabase().database, input);
  assert.equal(direct.commitAvailable, false);
  assert.equal(direct.referenceIssues?.[0]?.sourceValue, "bot");
  const mapped = await preflightFeedbackImport(fakeImportDatabase().database, {
    ...input,
    referenceMappings: { assigneeUserIds: { bot: "bot-2" } },
  });
  assert.equal(mapped.commitAvailable, false);
  assert.equal(mapped.errors[0]?.field, "assignee_user_id");
});

test("feedback CSV commit rechecks expired preflight membership before creating any records", async () => {
  const { database, inserted, updated } = fakeImportCommitDatabase("now-unlinked");
  const result = await commitFeedbackImportBatch(database, { actor: importActor(), batchId: "batch-1" }, async (scope, tx, ids) => {
    assert.equal(tx, database);
    assert.equal(scope.storageScopeId, "team-1");
    assert.deepEqual(new Set(ids), new Set(["user-1", "now-unlinked"]));
    return [importActor(), { ...importActor(), id: "now-unlinked", authLinked: false }];
  });
  assert.equal(result.status, "invalidAssignee");
  assert.deepEqual(inserted, []);
  assert.deepEqual(updated, []);
});

test("feedback CSV import commit uses import write path without participant side effects", async () => {
  const { database, inserted, updated } = fakeImportCommitDatabase();
  const result = await commitFeedbackImportBatch(database, { actor: importActor(), batchId: "batch-1" }, async () => [importActor()]);

  assert.equal(result.status, "ok");
  assert.equal(result.createdFeedbackIds.length, 1);
  assert.match(result.report.content, /反馈导入结果报告/);
  const insertedRows = inserted.flatMap((value) => Array.isArray(value) ? value : [value]);
  assert.ok(insertedRows.some((row) => row.title === "导入标题" && row.stage === "triage" &&
    row.teamAdopted === false && row.selfCloseEligible === false));
  assert.ok(insertedRows.some((row) => row.category === "技术问题"));
  assert.ok(insertedRows.some((row) => row.externalId === "external-1" && row.importBatchId === "batch-1"));
  const activity = insertedRows.find((row) => row.activityType === "feedback.created");
  assert.ok(activity?.payload && typeof activity.payload === "object" && "imported" in activity.payload);
  assert.equal(activity.payload.imported, true);
  assert.equal(insertedRows.some((row) => Object.prototype.hasOwnProperty.call(row, "participatedAt")), false);
  assert.equal(updated[0]?.status, "committed");
});

function fakeImportDatabase(input: {
  categoryRows?: Array<{ category: string; feedbackId: string; sortOrder: number }>;
  feedbackRows?: Array<Record<string, unknown>>;
  originRows?: Array<{ externalId: string; feedbackId: string }>;
} = {}) {
  const inserted: Array<Record<string, unknown>> = [];
  return {
    database: {
      insert: () => ({
        values: async (value: Record<string, unknown>) => {
          inserted.push(value);
        },
      }),
      select: (selection: Record<string, unknown>) => ({
        from: () => ({
          where: async () => {
            const keys = Object.keys(selection);
            if (keys.includes("externalId") && keys.includes("feedbackId")) return input.originRows ?? [];
            if (keys.includes("category")) return input.categoryRows ?? [];
            if (keys.includes("title")) return input.feedbackRows ?? [];
            return [];
          },
        }),
      }),
    } as never,
    inserted,
  };
}

function fakeImportCommitDatabase(assigneeUserId: string | null = null) {
  const inserted: Array<Record<string, unknown> | Array<Record<string, unknown>>> = [];
  const updated: Array<Record<string, unknown>> = [];
  const batch = {
    fileName: "feedback.csv",
    sourceKind: "csv",
    status: "validated",
    summary: {
      attachmentBytes: 0,
      errors: 0,
      newRecords: 1,
      records: [
        {
          assigneeUserId,
          causeCategories: ["技术问题"],
          description: "导入正文",
          externalId: "external-1",
          impact: "high",
          priority: null,
          projectId: null,
          sourceSystem: "orf.feedback.current_view.v1",
          title: "导入标题",
        },
      ],
      skippedRecords: 0,
      totalRecords: 1,
      updateRecords: 0,
    },
  };
  const database = {
    insert: () => ({
      values: async (value: Record<string, unknown> | Array<Record<string, unknown>>) => {
        inserted.push(value);
      },
    }),
    select: (selection?: Record<string, unknown>) => ({
      from: () => ({
        where: () => ({
          limit: async () => {
            if (!selection) return [batch];
            return [];
          },
        }),
      }),
    }),
    transaction: (fn: (tx: unknown) => Promise<unknown>) => fn(database),
    update: () => ({
      set: (value: Record<string, unknown>) => ({
        where: async () => {
          updated.push(value);
        },
      }),
    }),
  } as never;

  return { database, inserted, updated };
}

function importActor() {
  return {
    authLinked: true,
    id: "user-1",
    role: "admin",
    status: "active",
    teamId: "team-1",
  } as const;
}

test("导入忽略旧版类型列，保留待分诊约束并校验排期日期", async () => {
  for (const valid of [true, false]) {
    const { database, inserted } = fakeImportDatabase();
    const csv = [
      "export_version,feedback_id,title,description,cause_categories,item_kind,start_date,due_date,closed_at",
      "orf.feedback.current_view.v1,t1,问题,正文,技术," + (valid ? "task,2026-02-28,2026-03-01,2026-03-01" : "unknown,2026-02-29,2026-13-01,"),
    ].join("\n");
    const result = await preflightFeedbackImport(database, {
      actor: importActor(), body: Buffer.from(csv), fileName: "items.csv",
      knownAssigneeUserIds: new Set(), knownProjectIds: new Set(),
    });
    assert.equal(result.commitAvailable, valid);
    if (!valid) {
      assert.deepEqual(result.errors.map(error => error.field), ["start_date", "due_date"]);
      continue;
    }
    const [record] = (inserted[0].summary as { records: Record<string, unknown>[] }).records;
    assert.deepEqual([record.startDate, record.dueDate], ["2026-02-28", "2026-03-01"]);
    assert.ok(!result.fieldMappings?.some(mapping => mapping.sourceColumn === "item_kind"));
    assert.equal(result.warnings[0].field, "closed_at");
    assert.equal("closedAt" in record, false);
  }
});
