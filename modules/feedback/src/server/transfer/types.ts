import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { FeedbackCreateInput, FeedbackImpact, FeedbackPriority } from "../../contracts";

export type FeedbackTransferDatabase = NodePgDatabase<any> & Pick<NodePgDatabase<any>, "transaction">;

export type FeedbackImportMessage = {
  field?: string;
  message: string;
  row?: number;
};

type FeedbackImportSourceKind = "csv";

export type FeedbackImportFieldMapping = {
  field: string;
  label: string;
  required: boolean;
  sourceColumn: string | null;
};

export type FeedbackImportFieldDiff = {
  currentValue: string;
  field: string;
  incomingValue: string;
  label: string;
};

export type FeedbackImportReferenceKind = "assignee" | "project";

export type FeedbackImportReferenceIssue = {
  canClear: boolean;
  field: "assignee_user_id" | "project_id";
  kind: FeedbackImportReferenceKind;
  rows: number[];
  sourceValue: string;
};

export type FeedbackImportReferenceMappings = {
  assigneeUserIds?: Record<string, string | null>;
  projectIds?: Record<string, string | null>;
};

export type FeedbackImportUpdateDiff = {
  externalId: string;
  feedbackId: string;
  fields: FeedbackImportFieldDiff[];
  row?: number;
};

export type FeedbackImportSummary = {
  attachmentBytes: number;
  errors: number;
  newRecords: number;
  skippedRecords: number;
  totalRecords: number;
  updateRecords: number;
};

export type FeedbackImportPreflight = {
  batchId: string;
  commitAvailable: boolean;
  commitBlockedReason?: string;
  errors: FeedbackImportMessage[];
  fieldMappings?: FeedbackImportFieldMapping[];
  fileName: string;
  referenceIssues?: FeedbackImportReferenceIssue[];
  sourceKind: FeedbackImportSourceKind;
  summary: FeedbackImportSummary;
  updateDiffs?: FeedbackImportUpdateDiff[];
  warnings: FeedbackImportMessage[];
};

export type FeedbackImportResultReport = {
  content: string;
  fileName: string;
  mimeType: "text/plain;charset=utf-8";
};

export type FeedbackImportCommitResult =
  | { status: "ok"; batchId: string; createdFeedbackIds: string[]; report: FeedbackImportResultReport; skippedRecords: number }
  | { status: "invalidAssignee" }
  | { status: "forbidden" }
  | { status: "notFound" }
  | { status: "invalid" };

type ImportSchedule = Pick<FeedbackCreateInput, "itemKind" | "startDate" | "dueDate">;

export type FeedbackImportRecord = ImportSchedule & {
  assigneeUserId: string | null;
  causeCategories: string[];
  description: string;
  externalId: string;
  impact: FeedbackImpact | null;
  priority: FeedbackPriority | null;
  projectId: string | null;
  sourceSystem: string;
  title: string;
};

export type StoredFeedbackImportSummary = FeedbackImportSummary & {
  records: FeedbackImportRecord[];
  updateDiffs?: FeedbackImportUpdateDiff[];
};

export type ExistingFeedbackImportRecord = Required<ImportSchedule> & {
  assigneeUserId: string | null;
  causeCategories: string[];
  description: string;
  id: string;
  impact: FeedbackImpact | null;
  priority: FeedbackPriority | null;
  projectId: string | null;
  title: string;
};

export type CsvImportFieldKey =
  | "assignee_user_id"
  | "cause_categories"
  | "description"
  | "export_version"
  | "feedback_id"
  | "item_kind"
  | "start_date"
  | "due_date"
  | "closed_at"
  | "impact"
  | "priority"
  | "project_id"
  | "title";

export type CsvImportFieldSpec = {
  aliases: readonly string[];
  key: CsvImportFieldKey;
  label: string;
  required: boolean;
};

export type CsvImportFieldMap = Record<CsvImportFieldKey, string | null>;

export type ParsedCsvRow = {
  index: number;
  values: Map<string, string>;
};
