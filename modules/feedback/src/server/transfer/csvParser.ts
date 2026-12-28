import type {
  CsvImportFieldKey,
  CsvImportFieldMap,
  CsvImportFieldSpec,
  FeedbackImportFieldMapping,
  FeedbackImportMessage,
  ParsedCsvRow,
} from "./types";

const feedbackCsvImportFields = [
  { key: "export_version", label: "导出版本", required: true, aliases: ["export_version", "导出版本", "版本"] },
  { key: "feedback_id", label: "反馈 ID", required: true, aliases: ["feedback_id", "反馈ID", "反馈 ID", "id", "issue_id"] },
  { key: "title", label: "标题", required: true, aliases: ["title", "标题", "问题标题"] },
  { key: "description", label: "正文", required: true, aliases: ["description", "正文", "描述", "内容"] },
  { key: "item_kind", label: "类型", required: false, aliases: ["item_kind", "类型"] },
  { key: "start_date", label: "开始日期", required: false, aliases: ["start_date", "开始日期"] },
  { key: "due_date", label: "预期日期", required: false, aliases: ["due_date", "预期日期", "截止日期"] },
  { key: "closed_at", label: "完成时间", required: false, aliases: ["closed_at", "完成时间"] },
  { key: "impact", label: "影响", required: false, aliases: ["impact", "影响", "影响等级"] },
  { key: "cause_categories", label: "分类", required: true, aliases: ["cause_categories", "分类", "原因分类", "标签"] },
  { key: "priority", label: "优先级", required: false, aliases: ["priority", "优先级"] },
  { key: "assignee_user_id", label: "处理人", required: false, aliases: ["assignee_user_id", "处理人ID", "处理人 ID"] },
  { key: "project_id", label: "项目", required: false, aliases: ["project_id", "项目ID", "项目 ID"] },
] as const satisfies readonly CsvImportFieldSpec[];

export function resolveCsvImportFieldMapping(headers: readonly string[]) {
  const errors: FeedbackImportMessage[] = [];
  const warnings: FeedbackImportMessage[] = [];
  const headerByKey = new Map<string, string>();
  for (const header of headers) {
    const normalized = normalizeCsvImportHeader(header);
    if (!normalized) continue;
    if (headerByKey.has(normalized)) {
      warnings.push({ field: header, message: "CSV 存在重复含义的列名，预检只使用第一列" });
      continue;
    }
    headerByKey.set(normalized, header);
  }

  const fieldMap = Object.fromEntries(
    feedbackCsvImportFields.map((field) => [field.key, null]),
  ) as CsvImportFieldMap;
  const publicMappings: FeedbackImportFieldMapping[] = [];

  for (const field of feedbackCsvImportFields) {
    const sourceColumn = field.aliases.map(normalizeCsvImportHeader).map((alias) => headerByKey.get(alias)).find(Boolean) ?? null;
    fieldMap[field.key] = sourceColumn;
    publicMappings.push({
      field: field.key,
      label: field.label,
      required: field.required,
      sourceColumn,
    });
    if (field.required && !sourceColumn) {
      errors.push({ field: field.key, message: `CSV 缺少必需字段：${field.label}` });
    }
  }

  return { errors, fieldMap, publicMappings, warnings };
}

function normalizeCsvImportHeader(value: string) {
  return value.trim().toLowerCase().replace(/[\s_\-]+/g, "");
}

export function mappedCell(row: ParsedCsvRow, fieldMap: CsvImportFieldMap, key: CsvImportFieldKey) {
  const column = fieldMap[key];
  return column ? row.values.get(column)?.trim() ?? "" : "";
}

export function rowIndexForRecord(rows: readonly ParsedCsvRow[], fieldMap: CsvImportFieldMap, externalId: string) {
  return rows.find((row) => mappedCell(row, fieldMap, "feedback_id") === externalId)?.index;
}

export function parseCsv(text: string) {
  const rows = parseCsvRows(text.replace(/^\uFEFF/, ""));
  const [headerCells = [], ...bodyRows] = rows;
  const headers = headerCells.map((cellValue) => cellValue.trim());
  return {
    headers,
    rows: bodyRows
      .filter((row) => row.some((value) => value.trim()))
      .map((row, index): ParsedCsvRow => ({
        index: index + 2,
        values: new Map(headers.map((header, cellIndex) => [header, row[cellIndex] ?? ""])),
      })),
  };
}

function parseCsvRows(text: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  let value = "";
  let quoted = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? "";
    const next = text[index + 1] ?? "";
    if (quoted) {
      if (char === "\"" && next === "\"") {
        value += "\"";
        index += 1;
      } else if (char === "\"") {
        quoted = false;
      } else {
        value += char;
      }
      continue;
    }

    if (char === "\"") {
      quoted = true;
      continue;
    }
    if (char === ",") {
      row.push(value);
      value = "";
      continue;
    }
    if (char === "\n") {
      row.push(value);
      rows.push(row);
      row = [];
      value = "";
      continue;
    }
    if (char === "\r") {
      continue;
    }
    value += char;
  }

  if (value || row.length > 0) {
    row.push(value);
    rows.push(row);
  }

  return rows;
}
