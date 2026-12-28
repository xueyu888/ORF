import { createFeedbackBodySchema, type FeedbackImpact, type FeedbackPriority } from "../../contracts";
import { mappedCell } from "./csvParser";
import type {
  CsvImportFieldMap,
  ExistingFeedbackImportRecord,
  FeedbackImportFieldDiff,
  FeedbackImportMessage,
  FeedbackImportRecord,
  FeedbackImportReferenceIssue,
  FeedbackImportReferenceKind,
  FeedbackImportReferenceMappings,
  FeedbackImportResultReport,
  FeedbackImportSummary,
  ParsedCsvRow,
  StoredFeedbackImportSummary,
} from "./types";

export const feedbackCurrentViewCsvVersion = "orf.feedback.current_view.v1";
const impactValues = new Set<FeedbackImpact>(["low", "medium", "high", "critical"]);
const priorityValues = new Set<FeedbackPriority>(["p0", "p1", "p2", "p3"]);

export function feedbackCsvImportCommitBlockedReason(
  errors: readonly FeedbackImportMessage[],
  newRecords: number,
  updateRecords: number,
  unresolvedReferences: number,
) {
  if (errors.length > 0) return "CSV 预检存在错误";
  if (unresolvedReferences > 0) return "需要先完成用户和项目映射并重新预检";
  if (newRecords === 0 && updateRecords > 0) return "存在可更新记录，默认不会覆盖；需要确认更新差异后才可提交覆盖";
  if (newRecords === 0) return "没有可新增的反馈";
  return undefined;
}

export function validateImportRecord(
  record: FeedbackImportRecord,
  row: number,
  input: {
    knownAssigneeUserIds: ReadonlySet<string>;
    knownProjectIds: ReadonlySet<string>;
  },
) {
  const errors: FeedbackImportMessage[] = [];
  if (!record.externalId) errors.push({ field: "feedback_id", message: "反馈来源 ID 不能为空", row });
  if (record.sourceSystem !== feedbackCurrentViewCsvVersion) {
    errors.push({ field: "export_version", message: "CSV 导出版本不受支持", row });
  }
  if (!record.title) errors.push({ field: "title", message: "标题不能为空", row });
  if (!record.description) errors.push({ field: "description", message: "正文不能为空", row });
  if (record.causeCategories.length === 0) errors.push({ field: "cause_categories", message: "分类不能为空", row });
  const { itemKind, startDate, dueDate } = createFeedbackBodySchema.shape;
  if (!itemKind.safeParse(record.itemKind).success) errors.push({ field: "item_kind", message: "问题类型不合法", row });
  if (!startDate.safeParse(record.startDate).success) errors.push({ field: "start_date", message: "开始日期不合法", row });
  if (!dueDate.safeParse(record.dueDate).success) errors.push({ field: "due_date", message: "预期日期不合法", row });
  if (record.impact && !impactValues.has(record.impact)) errors.push({ field: "impact", message: "影响等级不合法", row });
  if (record.priority && !priorityValues.has(record.priority)) errors.push({ field: "priority", message: "优先级不合法", row });
  if (record.assigneeUserId && !input.knownAssigneeUserIds.has(record.assigneeUserId)) {
    errors.push({ field: "assignee_user_id", message: "负责人必须是本团队已启用且绑定登录身份的成员", row });
  }
  if (record.projectId && !input.knownProjectIds.has(record.projectId)) {
    errors.push({ field: "project_id", message: "项目不存在", row });
  }
  return errors;
}

export function importRecordFromCsvRow(row: ParsedCsvRow, fieldMap: CsvImportFieldMap): FeedbackImportRecord {
  return {
    assigneeUserId: mappedCell(row, fieldMap, "assignee_user_id") || null,
    causeCategories: mappedCell(row, fieldMap, "cause_categories").split("|").map((value) => value.trim()).filter(Boolean),
    description: mappedCell(row, fieldMap, "description"),
    externalId: mappedCell(row, fieldMap, "feedback_id"),
    itemKind: (mappedCell(row, fieldMap, "item_kind") || undefined) as FeedbackImportRecord["itemKind"],
    startDate: fieldMap.start_date ? mappedCell(row, fieldMap, "start_date") || null : undefined,
    dueDate: fieldMap.due_date ? mappedCell(row, fieldMap, "due_date") || null : undefined,
    impact: (mappedCell(row, fieldMap, "impact") || null) as FeedbackImpact | null,
    priority: (mappedCell(row, fieldMap, "priority") || null) as FeedbackPriority | null,
    projectId: mappedCell(row, fieldMap, "project_id") || null,
    sourceSystem: mappedCell(row, fieldMap, "export_version"),
    title: mappedCell(row, fieldMap, "title"),
  };
}

export function resolveImportRecordReferences(
  record: FeedbackImportRecord,
  row: number,
  input: {
    knownAssigneeUserIds: ReadonlySet<string>;
    knownProjectIds: ReadonlySet<string>;
    referenceMappings?: FeedbackImportReferenceMappings;
  },
  issues: Map<string, FeedbackImportReferenceIssue>,
): FeedbackImportRecord {
  return {
    ...record,
    assigneeUserId: resolveOptionalImportReference({
      field: "assignee_user_id",
      kind: "assignee",
      knownIds: input.knownAssigneeUserIds,
      mappings: input.referenceMappings?.assigneeUserIds,
      row,
      sourceValue: record.assigneeUserId,
      issues,
    }),
    projectId: resolveOptionalImportReference({
      field: "project_id",
      kind: "project",
      knownIds: input.knownProjectIds,
      mappings: input.referenceMappings?.projectIds,
      row,
      sourceValue: record.projectId,
      issues,
    }),
  };
}

function resolveOptionalImportReference(input: {
  field: FeedbackImportReferenceIssue["field"];
  issues: Map<string, FeedbackImportReferenceIssue>;
  kind: FeedbackImportReferenceKind;
  knownIds: ReadonlySet<string>;
  mappings?: Record<string, string | null>;
  row: number;
  sourceValue: string | null;
}) {
  if (!input.sourceValue || input.knownIds.has(input.sourceValue)) {
    return input.sourceValue;
  }

  if (input.mappings && Object.prototype.hasOwnProperty.call(input.mappings, input.sourceValue)) {
    return input.mappings[input.sourceValue] || null;
  }

  const key = `${input.kind}:${input.sourceValue}`;
  const existing = input.issues.get(key);
  if (existing) {
    if (!existing.rows.includes(input.row)) existing.rows.push(input.row);
  } else {
    input.issues.set(key, {
      canClear: true,
      field: input.field,
      kind: input.kind,
      rows: [input.row],
      sourceValue: input.sourceValue,
    });
  }
  return null;
}

export function feedbackImportUpdateFields(record: FeedbackImportRecord, existing: ExistingFeedbackImportRecord) {
  const fields: FeedbackImportFieldDiff[] = [];
  pushImportFieldDiff(fields, "title", "标题", existing.title, record.title);
  pushImportFieldDiff(fields, "description", "正文", existing.description, record.description);
  if (record.itemKind !== undefined) pushImportFieldDiff(fields, "item_kind", "类型", existing.itemKind, record.itemKind);
  if (record.startDate !== undefined) pushImportFieldDiff(fields, "start_date", "开始日期", existing.startDate, record.startDate);
  if (record.dueDate !== undefined) pushImportFieldDiff(fields, "due_date", "预期日期", existing.dueDate, record.dueDate);
  pushImportFieldDiff(fields, "impact", "影响", existing.impact, record.impact);
  pushImportFieldDiff(fields, "priority", "优先级", existing.priority, record.priority);
  pushImportFieldDiff(fields, "assignee_user_id", "处理人", existing.assigneeUserId, record.assigneeUserId);
  pushImportFieldDiff(fields, "project_id", "项目", existing.projectId, record.projectId);
  pushImportFieldDiff(fields, "cause_categories", "分类", existing.causeCategories, record.causeCategories);
  return fields;
}

function pushImportFieldDiff(
  fields: FeedbackImportFieldDiff[],
  field: string,
  label: string,
  currentValue: string | string[] | null,
  incomingValue: string | string[] | null,
) {
  const current = importDiffValue(currentValue);
  const incoming = importDiffValue(incomingValue);
  if (current === incoming) return;
  fields.push({ currentValue: current, field, incomingValue: incoming, label });
}

function importDiffValue(value: string | string[] | null) {
  if (Array.isArray(value)) return value.join(" | ");
  return value ?? "";
}

export function readStoredImportSummary(value: unknown): StoredFeedbackImportSummary | null {
  if (!value || typeof value !== "object") return null;
  const summary = value as Partial<StoredFeedbackImportSummary>;
  if (!Array.isArray(summary.records)) return null;
  return {
    attachmentBytes: Number(summary.attachmentBytes ?? 0),
    errors: Number(summary.errors ?? 0),
    newRecords: Number(summary.newRecords ?? 0),
    records: summary.records,
    skippedRecords: Number(summary.skippedRecords ?? 0),
    totalRecords: Number(summary.totalRecords ?? 0),
    updateRecords: Number(summary.updateRecords ?? 0),
  };
}

export function publicImportSummary(summary: StoredFeedbackImportSummary): FeedbackImportSummary {
  return {
    attachmentBytes: summary.attachmentBytes,
    errors: summary.errors,
    newRecords: summary.newRecords,
    skippedRecords: summary.skippedRecords,
    totalRecords: summary.totalRecords,
    updateRecords: summary.updateRecords,
  };
}

export function buildFeedbackImportResultReport(input: {
  batchId: string;
  createdFeedbackIds: readonly string[];
  fileName: string | null;
  skippedRecords: number;
  totalRecords: number;
}): FeedbackImportResultReport {
  return {
    content: [
      "反馈导入结果报告",
      `批次: ${input.batchId}`,
      `文件: ${input.fileName ?? "未命名文件"}`,
      "",
      "摘要",
      `总记录: ${input.totalRecords}`,
      `新增反馈: ${input.createdFeedbackIds.length}`,
      `跳过记录: ${input.skippedRecords}`,
      "",
      "新增反馈 ID",
      ...input.createdFeedbackIds,
      ...(input.createdFeedbackIds.length === 0 ? ["无"] : []),
      "",
    ].join("\n"),
    fileName: `orf-feedback-import-result-${input.batchId}.txt`,
    mimeType: "text/plain;charset=utf-8",
  };
}
