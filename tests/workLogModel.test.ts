import assert from "node:assert/strict";
import test from "node:test";
import { normalizeWorkLogEntryInput, workLogIssueSnapshot } from "../server/workLogs/workLogEntryInput";
import {
  canSaveUnscopedWorkLog,
  canUseWorkLogCategories,
  canUseWorkLogCategoryInput,
  doesWorkLogClassificationSuggestionMatch,
  listBuiltInWorkLogCategoryOptions,
  workLogEntryClassification,
} from "../src/domain/orfWorkLogs";
import {
  parseStoredWorkLogEditorDraft,
  workLogEditorDraftStorageKey,
} from "../src/features/work-logs/workLogDraftStorage";
import {
  applyWorkLogEditorDraftPatch,
  applyWorkLogEditorSessionDraftPatch,
  blankWorkLogEditorDraft,
  buildWorkLogStatusUpdateMarkdown,
  buildWorkLogClassificationChoices,
  canonicalWorkLogEditorDraft,
  canonicalWorkLogEntryForEdit,
  classificationSelectValueFromDraft,
  createWorkLogEditorSession,
  formatWorkLogProgressEstimate,
  moveWorkLogEditorSession,
  parseWorkLogStatusUpdateMarkdown,
  validateWorkLogEditorDraft,
  workLogBodyMarkdownHasUserContent,
  workLogBodyMarkdownUserContent,
  workLogDraftPatchFromClassificationSelect,
  workLogEditorDraftEditingWorkDate,
  workLogEditorDraftFromEntry,
  workLogEditorDraftPreservesExistingClassification,
  workLogEditorSessionShouldFollowViewDate,
  workLogStatusUpdateTemplateMarkdown,
} from "../src/features/work-logs/workLogEditorModel";
import {
  buildWorkLogTeamReportMatrixModel,
  orderWorkLogReportDays,
  resolveWorkLogActiveDayNeighbors,
  selectDefaultWorkLogActiveCell,
} from "../src/features/work-logs/workLogReportModel";
import type { WorkLogEntry, WorkLogReport, WorkLogReportDayCell } from "../src/types/orf";

test("work log members can save uncategorized logs without gaining managed category permissions", () => {
  const member = { email: "member@sdr.com", name: "普通成员", role: "member", status: "active" };
  const zhuRuixuan = { email: "zrx@sdr.com", name: "朱锐轩", role: "member", status: "active" };
  const faeMember = { email: "fae@sdr.com", name: "邓滨虎", role: "member", status: "active" };
  const admin = { email: "admin@sdr.com", name: "指挥官", role: "admin", status: "active" };

  assert.deepEqual(listBuiltInWorkLogCategoryOptions(member).map((category) => category.name), ["请假"]);
  assert.equal(canUseWorkLogCategoryInput(member, { categoryId: "builtin:leave" }), true);
  assert.equal(canUseWorkLogCategoryInput(member, { categoryName: "请假" }), true);
  assert.equal(canUseWorkLogCategoryInput(member, { categoryName: "管理事务" }), false);
  assert.equal(canUseWorkLogCategoryInput(zhuRuixuan, { categoryName: "管理事务" }), false);
  assert.equal(canUseWorkLogCategories(zhuRuixuan), false);

  assert.equal(canUseWorkLogCategories(admin), true);
  assert.equal(canUseWorkLogCategoryInput(admin, { categoryName: "管理事务" }), true);
  assert.equal(canSaveUnscopedWorkLog(faeMember), true);
  assert.equal(canSaveUnscopedWorkLog(member), true);
  assert.equal(canSaveUnscopedWorkLog(admin), true);
  assert.equal(canSaveUnscopedWorkLog({ ...member, status: "disabled" }), false);
  assert.equal(canSaveUnscopedWorkLog({ ...admin, status: "pending" }), false);
  assert.equal(canSaveUnscopedWorkLog(null), false);

  const permissions = {
    allowCategories: true,
    allowNewCategory: canUseWorkLogCategories(member),
    allowUncategorized: canSaveUnscopedWorkLog(member),
  };
  const draft = { ...blankWorkLogEditorDraft(), bodyMarkdown: "今天完成了日常问题排查。" };
  const choices = buildWorkLogClassificationChoices(draft, permissions, listBuiltInWorkLogCategoryOptions(member));
  assert.equal(choices.find((choice) => choice.value === "uncategorized")?.disabled, undefined);
  assert.equal(choices.some((choice) => choice.value === "category:new"), false);
  assert.equal(validateWorkLogEditorDraft(draft, permissions), "");
  assert.equal("objectiveId" in canonicalWorkLogEditorDraft(draft), false);
  assert.equal("remainingEstimatePercent" in canonicalWorkLogEditorDraft(draft), false);
  assert.equal(validateWorkLogEditorDraft(blankWorkLogEditorDraft(), permissions), "工作日志内容不能为空");
});

test("work log local draft storage parses only the editor draft contract", () => {
  assert.equal(
    workLogEditorDraftStorageKey({ userId: "user-1", workDate: "2026-07-09" }),
    "orf.workLogs.editorDraft.v1.user-1.2026-07-09",
  );

  const stored = parseStoredWorkLogEditorDraft(JSON.stringify({
    version: 1,
    savedAt: "2026-07-09T10:00:00.000Z",
    draft: {
      bodyMarkdown: "今天完成了工作日志草稿恢复。",
      classificationKind: "objective",
      editingEntryId: null,
      objectiveId: "obj-1",
      progressEstimatePercent: 88.7,
    },
    selectedObjective: {
      finalDueAt: "2026-07-31",
      flowStatus: "frozen",
      id: "obj-1",
      isUserChallenger: true,
      latestRemainingEstimatePercent: 12,
      title: "工作日志体验",
    },
  }));

  assert.equal(stored?.draft.bodyMarkdown, "今天完成了工作日志草稿恢复。");
  assert.equal(stored?.draft.classificationKind, "uncategorized");
  assert.equal("durationMinutes" in (stored?.draft ?? {}), false);
  assert.ok(stored);
  assert.equal("selectedObjective" in stored, false);
  assert.equal("progressEstimatePercent" in stored.draft, false);
  assert.equal("objectiveId" in stored.draft, false);
  assert.equal(parseStoredWorkLogEditorDraft("{bad json"), null);
});

test("work log status update template owns bold markdown labels and user body", () => {
  assert.deepEqual(parseWorkLogStatusUpdateMarkdown(""), {
    next: "",
    risk: "",
    status: "",
    target: "",
  });
  assert.equal(workLogStatusUpdateTemplateMarkdown.endsWith("\n"), true);
  assert.equal(blankWorkLogEditorDraft().bodyMarkdown, workLogStatusUpdateTemplateMarkdown);
  assert.equal(workLogBodyMarkdownHasUserContent(workLogStatusUpdateTemplateMarkdown), false);
  assert.equal(buildWorkLogStatusUpdateMarkdown({
    next: "",
    risk: "",
    status: "",
    target: "",
  }), workLogStatusUpdateTemplateMarkdown);

  const markdown = buildWorkLogStatusUpdateMarkdown({
    next: "明天先验证演示路径的数据初始化。",
    risk: "无",
    status: "核心流程已完成第一轮验证。",
    target: "完成竞标演示版本的测试闭环。",
  });

  assert.equal(markdown, [
    "**当前目标**",
    "完成竞标演示版本的测试闭环。",
    "**状态说明**",
    "核心流程已完成第一轮验证。",
    "**偏差 / 风险 / 阻塞**",
    "无",
    "**下一步**",
    "明天先验证演示路径的数据初始化。",
  ].join("\n"));
  assert.deepEqual(parseWorkLogStatusUpdateMarkdown(markdown), {
    next: "明天先验证演示路径的数据初始化。",
    risk: "无",
    status: "核心流程已完成第一轮验证。",
    target: "完成竞标演示版本的测试闭环。",
  });
  assert.equal(workLogBodyMarkdownHasUserContent(markdown), true);
  assert.equal(
    workLogBodyMarkdownUserContent(markdown),
    "完成竞标演示版本的测试闭环。\n\n核心流程已完成第一轮验证。\n\n无\n\n明天先验证演示路径的数据初始化。",
  );
  assert.equal(
    workLogBodyMarkdownHasUserContent([
      "**当前目标**",
      "",
      "**状态说明**",
      "",
      "**偏差 / 风险 / 阻塞**",
      "",
      "**下一步**",
    ].join("\n")),
    false,
  );
  assert.equal(parseWorkLogStatusUpdateMarkdown("历史自由正文"), null);
});

test("work log progress estimate label is shared by page and chat card", () => {
  assert.equal(formatWorkLogProgressEstimate(null), "");
  assert.equal(formatWorkLogProgressEstimate(72), "进 28%");
  assert.equal(formatWorkLogProgressEstimate(72, { compact: true }), "进28%");
});

test("work log editor session follows the active date while preserving draft ownership", () => {
  const initial = createWorkLogEditorSession({
    userId: "user-1",
    workDate: "2026-07-14",
  });
  const editing = applyWorkLogEditorSessionDraftPatch(initial, {
    bodyMarkdown: "第一条日志",
  });

  assert.equal(editing.revision, initial.revision);
  assert.equal(
    workLogEditorSessionShouldFollowViewDate(
      editing,
      "user-1",
      "2026-07-14",
    ),
    false,
  );
  assert.equal(
    workLogEditorSessionShouldFollowViewDate(
      editing,
      "user-1",
      "2026-07-13",
    ),
    true,
  );

  const moved = moveWorkLogEditorSession(editing, "2026-07-13");
  assert.equal(moved.revision, editing.revision);
  assert.equal(moved.draft.bodyMarkdown, "第一条日志");

  const nextEntry = createWorkLogEditorSession({
    draft: blankWorkLogEditorDraft(),
    previousRevision: moved.revision,
    userId: moved.userId,
    workDate: moved.workDate,
  });
  assert.equal(nextEntry.revision, moved.revision + 1);
  assert.equal(nextEntry.draft.bodyMarkdown, workLogStatusUpdateTemplateMarkdown);
  assert.equal(nextEntry.draft.editingEntryId, null);
  assert.equal(
    workLogEditorSessionShouldFollowViewDate(
      nextEntry,
      "user-1",
      "2026-07-14",
    ),
    true,
  );

  const historicalEdit = createWorkLogEditorSession({
    draft: {
      ...blankWorkLogEditorDraft(),
      bodyMarkdown: "历史日志",
      editingEntryId: "entry-1",
    },
    previousRevision: nextEntry.revision,
    userId: "user-1",
    workDate: "2026-07-14",
  });
  const movedHistoricalEdit = moveWorkLogEditorSession(historicalEdit, "2026-07-13");
  assert.equal(movedHistoricalEdit.draft.editingEntryId, "entry-1");
  assert.equal(movedHistoricalEdit.workDate, "2026-07-13");
  assert.equal(movedHistoricalEdit.revision, historicalEdit.revision);

  const cancelledEdit = createWorkLogEditorSession({
    previousRevision: historicalEdit.revision,
    userId: historicalEdit.userId,
    workDate: historicalEdit.workDate,
  });
  assert.equal(cancelledEdit.draft.editingEntryId, null);
  assert.equal(cancelledEdit.draft.bodyMarkdown, workLogStatusUpdateTemplateMarkdown);
  assert.equal(cancelledEdit.revision, historicalEdit.revision + 1);
});

test("work log editor preserves id-less historical classification while editing", () => {
  const historicalObjectiveEntry: WorkLogEntry = {
    id: "entry-legacy-objective",
    authorUserId: "user-1",
    authorNameSnapshot: "成员",
    workDate: "2026-07-15",
    objectiveId: null,
    objectiveIdSnapshot: null,
    objectiveTitleSnapshot: "Jira 历史目标",
    categoryId: null,
    categoryIdSnapshot: null,
    categoryNameSnapshot: null,
    bodyMarkdown: "历史目标日志",
    remainingEstimatePercent: 40,
    durationMinutes: null,
    sortOrder: 0,
    createdAt: "2026-07-15T08:00:00.000Z",
    updatedAt: "2026-07-15T08:00:00.000Z",
  };
  const draft = workLogEditorDraftFromEntry(historicalObjectiveEntry);

  assert.equal(workLogEditorDraftPreservesExistingClassification(draft), true);
  assert.equal(classificationSelectValueFromDraft(draft), "historical:objective");
  assert.equal(validateWorkLogEditorDraft(draft, {
    allowCategories: false,
    allowUncategorized: false,
  }), "");
  assert.deepEqual(canonicalWorkLogEditorDraft(draft), {
    bodyMarkdown: "历史目标日志",
    categoryId: null,
    categoryName: null,
    preserveExistingClassification: true,
  });
  assert.equal(draft.remainingEstimatePercentSnapshot, 40);
  assert.ok(buildWorkLogClassificationChoices(draft, {
    allowCategories: false,
    allowUncategorized: false,
  }, []).some((choice) => choice.value === "historical:objective"));

  const changedBody = applyWorkLogEditorDraftPatch(draft, {
    bodyMarkdown: "第二次修改历史目标日志",
  });
  assert.equal(workLogEditorDraftPreservesExistingClassification(changedBody), true);

  const changedClassification = applyWorkLogEditorDraftPatch(
    draft,
    workLogDraftPatchFromClassificationSelect("uncategorized"),
  );
  assert.equal(workLogEditorDraftPreservesExistingClassification(changedClassification), false);
  assert.equal(classificationSelectValueFromDraft(changedClassification), "uncategorized");
  assert.equal(changedClassification.objectiveTitleSnapshot, "Jira 历史目标");
  assert.equal(changedClassification.remainingEstimatePercentSnapshot, 40);
  assert.equal("remainingEstimatePercent" in canonicalWorkLogEditorDraft(changedClassification), false);

  const historicalCategoryEntry: WorkLogEntry = {
    ...historicalObjectiveEntry,
    id: "entry-legacy-category",
    objectiveTitleSnapshot: null,
    categoryNameSnapshot: "Tempo 历史分类",
    remainingEstimatePercent: null,
  };
  const categoryDraft = workLogEditorDraftFromEntry(historicalCategoryEntry);
  assert.equal(workLogEditorDraftPreservesExistingClassification(categoryDraft), true);
  assert.equal(classificationSelectValueFromDraft(categoryDraft), "historical:category");
  assert.equal(validateWorkLogEditorDraft(categoryDraft, {
    allowCategories: false,
    allowUncategorized: false,
  }), "");
  assert.ok(buildWorkLogClassificationChoices(categoryDraft, {
    allowCategories: false,
    allowUncategorized: false,
  }, []).some((choice) => choice.value === "historical:category"));
});

test("work log edit save returns to the same entry baseline for continued editing", () => {
  const entry: WorkLogEntry = {
    id: "entry-1",
    authorUserId: "user-1",
    authorNameSnapshot: "成员",
    workDate: "2026-07-16",
    objectiveId: "obj-1",
    objectiveIdSnapshot: "obj-1",
    objectiveTitleSnapshot: "目标一",
    categoryId: null,
    categoryIdSnapshot: null,
    categoryNameSnapshot: null,
    bodyMarkdown: "第一次内容",
    remainingEstimatePercent: 50,
    durationMinutes: null,
    sortOrder: 0,
    createdAt: "2026-07-16T08:00:00.000Z",
    updatedAt: "2026-07-16T08:00:00.000Z",
  };
  const editingSession = createWorkLogEditorSession({
    draft: workLogEditorDraftFromEntry(entry),
    userId: "user-1",
    workDate: entry.workDate,
  });
  assert.equal(workLogEditorDraftEditingWorkDate(editingSession.draft, editingSession.workDate), entry.workDate);
  const movedEditingSession = moveWorkLogEditorSession(editingSession, "2026-07-15");
  assert.equal(movedEditingSession.workDate, "2026-07-15");
  assert.equal(workLogEditorDraftEditingWorkDate(movedEditingSession.draft, movedEditingSession.workDate), entry.workDate);

  const savedEntry: WorkLogEntry = {
    ...entry,
    bodyMarkdown: "第一次内容，已更新",
    remainingEstimatePercent: 35,
    updatedAt: "2026-07-15T09:00:00.000Z",
    workDate: "2026-07-15",
  };
  const afterSave = createWorkLogEditorSession({
    draft: workLogEditorDraftFromEntry(savedEntry),
    previousRevision: editingSession.revision,
    userId: editingSession.userId,
    workDate: savedEntry.workDate,
  });

  assert.equal(afterSave.draft.editingEntryId, entry.id);
  assert.equal(workLogEditorDraftEditingWorkDate(afterSave.draft, afterSave.workDate), savedEntry.workDate);
  assert.equal(afterSave.revision, editingSession.revision + 1);
  assert.equal(afterSave.workDate, savedEntry.workDate);
  assert.deepEqual(
    canonicalWorkLogEditorDraft(afterSave.draft),
    canonicalWorkLogEntryForEdit(savedEntry),
  );
});

test("work log sessions discard unpublished goal selections but preserve historical goal snapshots", () => {
  const restored = parseStoredWorkLogEditorDraft(JSON.stringify({
    version: 1,
    draft: {
      bodyMarkdown: "升级前尚未提交的正文",
      classificationKind: "objective",
      objectiveId: "old-goal",
      objectiveTitleSnapshot: "旧目标",
      progressEstimatePercent: 30,
    },
  }));
  assert.ok(restored);
  assert.equal(restored.draft.bodyMarkdown, "升级前尚未提交的正文");
  assert.equal(restored.draft.classificationKind, "uncategorized");
  assert.equal("objectiveId" in canonicalWorkLogEditorDraft(restored.draft), false);
  assert.equal("remainingEstimatePercent" in canonicalWorkLogEditorDraft(restored.draft), false);
  const legacy = createWorkLogEditorSession({
    userId: "user-1", workDate: "2026-10-21",
    draft: workLogEditorDraftFromEntry({
      id: "saved-log", workDate: "2026-10-21", bodyMarkdown: "已保存的正文",
      objectiveIdSnapshot: "old-goal", objectiveTitleSnapshot: "旧目标", remainingEstimatePercent: 70,
    } as WorkLogEntry),
  });
  const edited = applyWorkLogEditorSessionDraftPatch(legacy, { bodyMarkdown: "只更新日志正文" });
  assert.equal(workLogEditorDraftPreservesExistingClassification(edited.draft), true);
  assert.equal(edited.draft.objectiveTitleSnapshot, "旧目标");
  assert.equal(edited.draft.remainingEstimatePercentSnapshot, 70);
  assert.deepEqual(canonicalWorkLogEditorDraft(edited.draft), {
    bodyMarkdown: "只更新日志正文", categoryId: null, categoryName: null, preserveExistingClassification: true,
  });
  assert.equal(buildWorkLogClassificationChoices(restored.draft, { allowCategories: true, allowUncategorized: true }, []).some(choice => choice.value.startsWith("objective:")), false);
});

test("work log edits leave omitted history out of the write set, even when the category changes", () => {
  const member = { name: "普通成员", role: "member", status: "active" } as const;
  const historical = {
    bodyMarkdown: "旧正文",
    objectiveId: "obj-1",
    objectiveIdSnapshot: "obj-1",
    objectiveTitleSnapshot: "历史目标",
    remainingEstimatePercent: 40,
    durationMinutes: 60,
  };
  for (const input of [
    {},
    { preserveExistingClassification: true },
    { preserveExistingClassification: true, objectiveId: null, remainingEstimatePercent: null },
    { objectiveId: "obj-1" },
    { objectiveId: "obj-1", issueId: "fb-1", remainingEstimatePercent: null },
    { categoryId: "builtin:leave" },
    { categoryId: "builtin:leave", objectiveId: null, remainingEstimatePercent: null },
  ]) {
    const result = normalizeWorkLogEntryInput(member, { bodyMarkdown: "新正文", ...input }, historical);
    assert.equal(result.status, "ok");
    assert.deepEqual(result.patch, { bodyMarkdown: "新正文" });
    assert.equal("newObjectiveId" in result, false);
    if ("categoryId" in input) assert.equal(result.categoryInput?.categoryId, input.categoryId);
  }
  for (const remainingEstimatePercent of [0, null]) {
    const existing = { ...historical, remainingEstimatePercent };
    const result = normalizeWorkLogEntryInput(member, { bodyMarkdown: "编辑", objectiveId: historical.objectiveId }, existing);
    assert.equal(result.status, "ok");
    assert.deepEqual({ ...existing, ...result.patch }, { ...existing, bodyMarkdown: "编辑" });
  }

  const reclassified = { ...historical, categoryIdSnapshot: "builtin:leave", categoryNameSnapshot: "请假" };
  assert.equal(workLogEntryClassification(reclassified).title, "请假");
  assert.equal(workLogEntryClassification(historical).title, "历史目标");
});

test("日志问题关联独立于分类和旧目标，正文编辑保留快照，显式解除只清问题字段", () => {
  const member = { name: "普通成员", role: "member", status: "active" } as const;
  const linked = workLogIssueSnapshot({ id: "fb-1", issueNumber: 3, issueKey: "ORF-3", title: "原始标题" });
  assert.deepEqual(linked, { issueId: "fb-1", issueKeySnapshot: "ORF-3", issueTitleSnapshot: "原始标题" });
  const historical = {
    ...linked, bodyMarkdown: "旧正文", objectiveTitleSnapshot: "旧目标", remainingEstimatePercent: 45,
    categoryIdSnapshot: "builtin:leave", categoryNameSnapshot: "请假",
  };
  for (const issueId of [undefined, "fb-1", "fb-2", null]) {
    const result = normalizeWorkLogEntryInput(member, { bodyMarkdown: "补充", issueId }, historical);
    assert.equal(result.status, "ok");
    assert.equal(result.newIssueId, issueId === "fb-2" ? "fb-2" : null);
    assert.equal(result.categoryInput, null);
    assert.equal("newObjectiveId" in result, false);
    assert.deepEqual(result.patch, issueId === null
      ? { bodyMarkdown: "补充", issueId: null, issueKeySnapshot: null, issueTitleSnapshot: null }
      : { bodyMarkdown: "补充" });
  }
  const created = normalizeWorkLogEntryInput(member, { bodyMarkdown: "新建", issueId: "fb-1", categoryId: "builtin:leave" });
  assert.equal(created.status, "ok");
  assert.equal(created.newIssueId, "fb-1");
  assert.equal(created.categoryInput?.categoryId, "builtin:leave");
});

test("旧客户端不能新绑定目标，也不能改写历史进度", () => {
  const member = { name: "普通成员", role: "member", status: "active" } as const;
  const original = { bodyMarkdown: "旧正文", objectiveId: "obj-1", remainingEstimatePercent: 40 };
  for (const input of [{ objectiveId: "obj-2" }, { objectiveId: "obj-2", remainingEstimatePercent: 0 }, { remainingEstimatePercent: 0 }]) {
    for (const existing of [undefined, original]) {
      assert.deepEqual(normalizeWorkLogEntryInput(member, { bodyMarkdown: "编辑", ...input }, existing),
        { status: "invalid", reason: "archivedClassification" });
    }
  }
});

test("work log AI classification correctness compares canonical user selection", () => {
  assert.equal(
    doesWorkLogClassificationSuggestionMatch(
      { kind: "category", categoryId: "category-1", confidence: 0.9 },
      { kind: "category", targetId: "category-1", targetName: "事项" },
    ),
    true,
  );
  assert.equal(
    doesWorkLogClassificationSuggestionMatch(
      { kind: "category", categoryId: "category-1", confidence: 0.8 },
      { kind: "category", targetId: "category-2", targetName: "管理事务" },
    ),
    false,
  );
  assert.equal(
    doesWorkLogClassificationSuggestionMatch(
      { kind: "newCategory", categoryName: " 客户   沟通 ", confidence: 0.7 },
      { kind: "category", targetId: "category-3", targetName: "客户 沟通" },
    ),
    true,
  );
  assert.equal(
    doesWorkLogClassificationSuggestionMatch(
      { kind: "uncategorized", confidence: 0.5 },
      { kind: "uncategorized", targetId: null, targetName: "未归类" },
    ),
    true,
  );
});

test("work log team report orders current month recent-first with future days on the right and reverses historical months", () => {
  assert.deepEqual(
    orderWorkLogReportDays("2026-12-01", "2026-12-06", "2026-12-04"),
    [
      "2026-12-04",
      "2026-12-03",
      "2026-12-02",
      "2026-12-01",
      "2026-12-05",
      "2026-12-06",
    ],
  );
  assert.deepEqual(
    orderWorkLogReportDays("2026-12-01", "2026-12-04", "2026-12-01"),
    ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"],
  );
  assert.deepEqual(
    orderWorkLogReportDays("2026-12-01", "2026-12-04", "2026-12-04"),
    ["2026-12-04", "2026-12-03", "2026-12-02", "2026-12-01"],
  );
  assert.deepEqual(
    orderWorkLogReportDays("2026-11-01", "2026-11-04", "2026-12-26"),
    ["2026-11-04", "2026-11-03", "2026-11-02", "2026-11-01"],
  );
  assert.deepEqual(
    orderWorkLogReportDays("2027-01-01", "2027-01-04", "2026-12-26"),
    ["2027-01-01", "2027-01-02", "2027-01-03", "2027-01-04"],
  );
});

test("work log team report model aligns totals and preserves chronological mobile prev/next day stepping", () => {
  const makeCell = (userId: string, date: string, entryCount: number): WorkLogReportDayCell => ({
    classificationCount: 1,
    classifications: [],
    date,
    entries: [],
    entryCount,
    latestRemainingEstimatePercent: null,
    totalDurationMinutes: 0,
    userId,
  });

  const cells: WorkLogReportDayCell[] = [
    makeCell("u1", "2026-12-01", 1),
    makeCell("u1", "2026-12-03", 2),
    makeCell("u1", "2026-12-04", 3),
    makeCell("u1", "2026-12-05", 1),
    makeCell("u2", "2026-12-03", 4),
  ];
  const report: WorkLogReport = {
    cells,
    from: "2026-12-01",
    scope: "team",
    to: "2026-12-06",
    totals: {
      activeDays: 4,
      averageRemainingEstimatePercent: null,
      coveredClassificationCount: 1,
      totalDurationMinutes: 0,
      totalEntries: 11,
      usersWithEntries: 2,
    },
    users: [
      {
        activeDays: 4,
        averageRemainingEstimatePercent: null,
        avatarUrl: null,
        coveredClassificationCount: 1,
        id: "u1",
        name: "成员甲",
        role: "member",
        totalDurationMinutes: 0,
        totalEntries: 7,
      },
      {
        activeDays: 1,
        averageRemainingEstimatePercent: null,
        avatarUrl: null,
        coveredClassificationCount: 1,
        id: "u2",
        name: "成员乙",
        role: "member",
        totalDurationMinutes: 0,
        totalEntries: 4,
      },
    ],
  };
  const cellsByKey = new Map(cells.map((cell) => [`${cell.userId}:${cell.date}`, cell]));

  const model = buildWorkLogTeamReportMatrixModel(report, cellsByKey, "2026-12-04");
  assert.deepEqual(model.days, [
    "2026-12-04",
    "2026-12-03",
    "2026-12-02",
    "2026-12-01",
    "2026-12-05",
    "2026-12-06",
  ]);
  assert.deepEqual(model.dayTotals, [3, 6, 0, 1, 1, 0]);
  assert.deepEqual(
    model.rows[0]?.activeCells.map((cell) => cell.date),
    ["2026-12-04", "2026-12-03", "2026-12-01", "2026-12-05"],
  );
  assert.equal(
    selectDefaultWorkLogActiveCell(model.rows[0]?.activeCells ?? [])?.date,
    "2026-12-05",
  );
  assert.equal(
    selectDefaultWorkLogActiveCell(
      (model.rows[0]?.activeCells ?? []).filter((cell) => cell.date <= "2026-12-04"),
    )?.date,
    "2026-12-04",
  );
  assert.equal(selectDefaultWorkLogActiveCell([]), null);

  // Future month displays ascending, but default mobile detail still opens the latest recorded date.
  const futureCells: WorkLogReportDayCell[] = [
    makeCell("u1", "2027-01-02", 1),
    makeCell("u1", "2027-01-20", 2),
  ];
  const futureModel = buildWorkLogTeamReportMatrixModel(
    {
      ...report,
      cells: futureCells,
      from: "2027-01-01",
      to: "2027-01-31",
      users: [report.users[0]!],
    },
    new Map(futureCells.map((cell) => [`${cell.userId}:${cell.date}`, cell])),
    "2026-12-26",
  );
  assert.deepEqual(
    futureModel.rows[0]?.activeCells.map((cell) => cell.date),
    ["2027-01-02", "2027-01-20"],
  );
  assert.equal(
    selectDefaultWorkLogActiveCell(futureModel.rows[0]?.activeCells ?? [])?.date,
    "2027-01-20",
  );

  // "上一天" steps chronologically earlier and "下一天" steps chronologically later,
  // even when activeCells are displayed recent-first with future entries at the end.
  const u1Active = model.rows[0]!.activeCells;
  const atToday = resolveWorkLogActiveDayNeighbors(u1Active, "2026-12-04");
  assert.equal(atToday.previousCell?.date, "2026-12-03");
  assert.equal(atToday.nextCell?.date, "2026-12-05");

  const atEarliest = resolveWorkLogActiveDayNeighbors(u1Active, "2026-12-01");
  assert.equal(atEarliest.previousCell, null);
  assert.equal(atEarliest.nextCell?.date, "2026-12-03");

  const atFuture = resolveWorkLogActiveDayNeighbors(u1Active, "2026-12-05");
  assert.equal(atFuture.previousCell?.date, "2026-12-04");
  assert.equal(atFuture.nextCell, null);
});

test("日志草稿关联问题和取消关联独立于历史目标、历史进度与分类", () => {
  const existing = {
    id: "log", workDate: "2026-12-26", bodyMarkdown: "旧正文",
    issueId: "fb-original", issueKeySnapshot: "ORF-3", issueTitleSnapshot: "历史问题",
    objectiveIdSnapshot: "old", objectiveTitleSnapshot: "历史目标", remainingEstimatePercent: 60,
  } as WorkLogEntry;
  const editing = createWorkLogEditorSession({
    userId: "author", workDate: existing.workDate, draft: workLogEditorDraftFromEntry(existing),
  });
  const changed = applyWorkLogEditorSessionDraftPatch(editing, { bodyMarkdown: "补充说明", issueId: "fb-current" });
  assert.equal(canonicalWorkLogEditorDraft(changed.draft).issueId, "fb-current");
  assert.equal(changed.draft.objectiveTitleSnapshot, "历史目标");
  assert.equal(changed.draft.preserveExistingClassification, true);
  assert.equal(changed.draft.remainingEstimatePercentSnapshot, 60);
  assert.equal("remainingEstimatePercent" in canonicalWorkLogEditorDraft(changed.draft), false);
  const unlinked = applyWorkLogEditorSessionDraftPatch(changed, { issueId: null });
  assert.equal(unlinked.draft.issueId, null);
  assert.equal(unlinked.draft.preserveExistingClassification, true);
  assert.equal(unlinked.draft.remainingEstimatePercentSnapshot, 60);
  assert.equal("remainingEstimatePercent" in canonicalWorkLogEditorDraft(unlinked.draft), false);
  const fresh = applyWorkLogEditorDraftPatch(blankWorkLogEditorDraft(), { issueId: "fb-current" });
  const restored = parseStoredWorkLogEditorDraft(JSON.stringify({ version: 1, draft: fresh }));
  assert.equal(restored?.draft.issueId, "fb-current");
  assert.ok(restored);
  assert.equal("objectiveId" in restored.draft, false);
  assert.equal("progressEstimatePercent" in restored.draft, false);
});
