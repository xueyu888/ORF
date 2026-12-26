import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { QueryResult, QueryResultRow } from "pg";
import type { ModuleSchemaGuard } from "@orf/module-protocol";

type NullableFlag = "YES" | "NO";

export type RuntimeSchemaColumn = {
  columnName: string;
  dataType?: string;
  isNullable: NullableFlag | string;
};

export type RuntimeTableColumn = RuntimeSchemaColumn & {
  tableName: string;
};

export type RuntimeSchemaConstraint = {
  constraintName: string;
  definition: string;
};

type RuntimeTableConstraint = RuntimeSchemaConstraint & {
  constraintType: string;
  tableName: string;
};

export type RuntimeSchemaSnapshot = {
  columns: RuntimeSchemaColumn[];
  constraints: RuntimeSchemaConstraint[];
};

export type RuntimeEnumSnapshot = {
  labels: string[];
};

type RuntimeEnumRow = {
  enumName: string;
  label: string;
};

export type RuntimeSchemaGuardDatabase = Pick<NodePgDatabase<any>, "select">;

type TableColumnManifest = {
  readonly table: string;
  readonly notNull?: readonly string[];
  readonly nullable?: readonly string[];
  readonly present?: readonly string[];
  readonly forbidden?: readonly { readonly column: string; readonly message: string }[];
};

type EnumLabelManifest = {
  readonly enumName: string;
  readonly mode: "exact" | "includes";
  readonly labels: readonly string[];
  readonly missingMessage?: (label: string) => string;
};

export class DatabaseSchemaMismatchError extends Error {
  statusCode = 503;
  details: string[];

  constructor(details: string[]) {
    super(`Database schema is not migrated for current ORF schema. ${details.join(" ")}`);
    this.name = "DatabaseSchemaMismatchError";
    this.details = details;
  }
}

export function isDatabaseSchemaMismatchError(error: unknown): error is DatabaseSchemaMismatchError {
  return error instanceof DatabaseSchemaMismatchError;
}

export function databaseSchemaMismatchPayload(error: DatabaseSchemaMismatchError) {
  return {
    error: "数据库结构未完成迁移，请先对当前运行时 DATABASE_URL 执行 npm run db:migrate。",
    details: error.details,
  };
}

const registeredModuleSchemaGuards = new Map<string, ModuleSchemaGuard<RuntimeSchemaGuardDatabase>>();

export function registerModuleSchemaGuard(guard: ModuleSchemaGuard<RuntimeSchemaGuardDatabase>) {
  if (guard.protocolVersion !== 1) {
    throw new Error(`Unsupported module schema guard protocol version for ${guard.moduleId}.`);
  }
  registeredModuleSchemaGuards.set(guard.moduleId, guard);
}

export function getRegisteredModuleSchemaGuards(): readonly ModuleSchemaGuard<RuntimeSchemaGuardDatabase>[] {
  return [...registeredModuleSchemaGuards.values()];
}

const taskManifest: TableColumnManifest = {
  table: "tasks",
  notNull: ["linked_objective_id", "definition_contributor_user_ids"],
  forbidden: [
    { column: "linked_result_id", message: "tasks.linked_result_id must be dropped; tasks are owned by objectives only." },
    { column: "feedback_origin_id", message: "tasks.feedback_origin_id must be dropped; feedback no longer creates task origins." },
  ],
};

const objectiveManifest: TableColumnManifest = {
  table: "objectives",
  nullable: ["project_id"],
  forbidden: [
    { column: "project_name", message: "objectives.project_name must be dropped; project names belong to projects." },
  ],
};

const projectManifest: TableColumnManifest = {
  table: "projects",
  notNull: ["id", "team_id", "name", "created_at", "updated_at", "summary", "status"],
  nullable: ["lead_user_id", "target_date", "archived_at"],
};

const projectUpdateAndLogManifests: readonly TableColumnManifest[] = [
  {
    table: "project_updates",
    notNull: ["id", "team_id", "project_id", "health", "body_markdown", "created_at", "updated_at"],
    nullable: ["author_user_id"],
  },
  { table: "work_log_entries", nullable: ["issue_id", "issue_key_snapshot", "issue_title_snapshot"] },
];

const evidenceManifest: TableColumnManifest = {
  table: "evidence",
  forbidden: [
    { column: "linked_feedback_id", message: "evidence.linked_feedback_id must be dropped; evidence belongs to results only." },
  ],
};

const notificationConversationManifests: readonly TableColumnManifest[] = [
  {
    table: "notification_events",
    present: ["id", "team_id", "stream", "kind", "title", "body", "target_type", "target_id", "target_href", "source_event_key", "created_at", "metadata"],
  },
  {
    table: "notification_receipts",
    present: ["event_id", "recipient_user_id", "delivered_at", "read_at", "recipient_reasons", "delivery_class", "attention_level"],
  },
  {
    table: "notification_deliveries",
    present: ["id", "event_id", "recipient_user_id", "channel", "status", "destination_id", "message_id", "attempts", "last_error", "next_attempt_at", "delivered_at", "created_at", "updated_at"],
  },
];

const systemChatNotificationManifests: readonly TableColumnManifest[] = [
  { table: "chat_channels", present: ["integration_provider", "system_kind", "system_recipient_user_id"] },
  { table: "chat_messages", present: ["source", "system_metadata"] },
];

const driveManagementManifests: readonly TableColumnManifest[] = [
  {
    table: "drive_nodes",
    notNull: ["id", "team_id", "node_type", "name", "created_at", "updated_at"],
    present: ["parent_id", "audience_id", "created_by", "updated_by", "deleted_by", "deleted_at"],
  },
  {
    table: "drive_files",
    notNull: ["id", "node_id", "team_id", "object_key", "file_name", "mime_type", "file_size", "preview_kind", "created_at"],
    present: ["preview_object_key", "preview_mime_type", "preview_file_size", "preview_generated_at", "preview_error", "width", "height", "created_by"],
  },
  {
    table: "chat_channel_drive_links",
    notNull: ["id", "team_id", "channel_id", "node_id", "is_default_upload_target", "created_at", "updated_at"],
    present: ["label", "created_by"],
  },
  {
    table: "drive_file_versions",
    notNull: ["id", "team_id", "file_id", "node_id", "version_number", "object_key", "file_name", "mime_type", "file_size", "preview_kind", "created_at"],
    present: ["preview_object_key", "preview_mime_type", "preview_file_size", "preview_generated_at", "preview_error", "width", "height", "created_by"],
  },
  {
    table: "drive_node_events",
    notNull: ["id", "team_id", "node_id", "action", "metadata", "created_at"],
    present: ["actor_user_id"],
  },
  {
    table: "drive_node_context_links",
    notNull: ["id", "team_id", "node_id", "context_type", "context_id", "created_at"],
    present: ["label", "created_by"],
  },
];

const gitLabOrfChatManifests: readonly TableColumnManifest[] = [
  {
    table: "gitlab_orf_channel_subscriptions",
    present: ["id", "team_id", "chat_channel_id", "gitlab_group_path", "gitlab_project_id", "gitlab_project_path", "gitlab_project_url", "event_types", "enabled", "created_by_user_id", "created_at", "updated_at"],
  },
  {
    table: "gitlab_orf_event_deliveries",
    present: ["team_id", "external_event_key", "subscription_id", "gitlab_project_id", "gitlab_project_path", "gitlab_project_url", "event_type", "chat_channel_id", "chat_message_id", "status", "error", "received_at", "delivered_at", "updated_at"],
  },
];

const gitHubOrfChatManifest: TableColumnManifest = {
  table: "github_orf_chat_deliveries",
  present: ["delivery_key", "repository", "event_type", "subject", "external_id", "channel_id", "source", "status", "chat_message_id", "error", "created_at", "updated_at"],
};

const workLogReminderStateManifest: TableColumnManifest = {
  table: "work_log_reminder_states",
  notNull: ["team_id", "user_id", "status", "window_start_date", "window_end_date", "required_dates", "missing_dates", "snooze_count", "created_at", "updated_at"],
  present: ["last_reminded_at", "next_remind_at", "notification_event_id", "resolved_at"],
};

const workLogClassificationDecisionManifest: TableColumnManifest = {
  table: "work_log_classification_decisions",
  notNull: ["id", "team_id", "entry_id", "operation", "suggested_kind", "suggested_target_name", "suggested_confidence", "body_markdown_snapshot", "selected_kind", "selected_target_name", "is_match", "created_at"],
  present: ["suggested_target_id", "suggested_reason", "selected_target_id"],
};

const chatPushDeliveryManifest: TableColumnManifest = {
  table: "chat_push_deliveries",
  notNull: ["id", "message_id", "team_id", "channel_id", "recipient_user_id", "status", "attempts", "target_count", "success_count", "failure_count", "created_at", "updated_at"],
  present: ["outcome", "last_error", "next_attempt_at", "lease_expires_at", "completed_at"],
  forbidden: [{ column: "transport", message: "chat_push_deliveries.transport must not exist; this queue is push-only." }],
};

const clientUpdateReceiptManifest: TableColumnManifest = {
  table: "client_update_receipts",
  notNull: ["team_id", "user_id", "release_version", "platform", "current_version", "checked_at", "created_at", "updated_at"],
  present: ["prompted_at", "install_started_at", "activated_at"],
};

const chatSyncEventManifest: TableColumnManifest = {
  table: "chat_sync_events",
  notNull: ["seq", "team_id", "protocol_version", "event_type", "object_type", "object_id", "channel_id", "occurred_at", "metadata_json"],
  present: ["actor_user_id"],
};

const chatPollManifests: readonly TableColumnManifest[] = [
  { table: "chat_polls", notNull: ["message_id", "selection_mode", "visibility", "created_at", "updated_at"], present: ["closed_at", "closed_by_user_id"] },
  { table: "chat_poll_options", notNull: ["id", "poll_message_id", "label", "position"] },
  { table: "chat_poll_votes", notNull: ["poll_message_id", "option_id", "voter_user_id", "created_at", "updated_at"] },
];

const enumManifests = {
  commentTargetType: {
    enumName: "comment_target_type",
    mode: "includes",
    labels: ["feedback", "workLog"],
    missingMessage: (label: string) => `comment_target_type enum must include ${label}.`,
  },
  notificationStream: {
    enumName: "notification_stream",
    mode: "exact",
    labels: ["personalNotification", "teamAnnouncement"],
  },
  driveContextType: {
    enumName: "drive_context_type",
    mode: "includes",
    labels: ["project", "objective", "result", "task", "feedback", "workLog", "chatChannel", "chatMessage", "chatThread"],
    missingMessage: (label: string) => `drive_context_type enum value ${label} is missing.`,
  },
  drivePreviewKind: {
    enumName: "drive_file_preview_kind",
    mode: "includes",
    labels: ["download", "docx", "image", "markdown", "pdf", "text"],
    missingMessage: (label: string) => `drive_file_preview_kind enum value ${label} is missing.`,
  },
} satisfies Record<string, EnumLabelManifest>;

const hostValidatedTableNames = Array.from(new Set([
  taskManifest,
  objectiveManifest,
  projectManifest,
  ...projectUpdateAndLogManifests,
  evidenceManifest,
  ...notificationConversationManifests,
  ...systemChatNotificationManifests,
  ...driveManagementManifests,
  ...gitLabOrfChatManifests,
  gitHubOrfChatManifest,
  workLogReminderStateManifest,
  workLogClassificationDecisionManifest,
  chatPushDeliveryManifest,
  clientUpdateReceiptManifest,
  chatSyncEventManifest,
  ...chatPollManifests,
].map((manifest) => manifest.table)));

const hostConstraintTableNames = [
  "tasks",
  "chat_push_deliveries",
  "chat_sync_events",
  "chat_polls",
  "chat_poll_options",
  "chat_poll_votes",
] as const;

const hostValidatedEnumNames = Object.values(enumManifests).map((manifest) => manifest.enumName);

function indexColumns(columns: readonly RuntimeSchemaColumn[]) {
  return new Map(columns.map((column) => [column.columnName, column]));
}

function groupColumnsByTable(columns: readonly RuntimeTableColumn[]) {
  const byTable = new Map<string, Map<string, RuntimeTableColumn>>();
  for (const column of columns) {
    let tableColumns = byTable.get(column.tableName);
    if (!tableColumns) {
      tableColumns = new Map<string, RuntimeTableColumn>();
      byTable.set(column.tableName, tableColumns);
    }
    tableColumns.set(column.columnName, column);
  }
  return byTable;
}

function groupRuntimeEnumRows(rows: readonly RuntimeEnumRow[]) {
  return rows.reduce<Record<string, RuntimeEnumSnapshot>>((map, row) => {
    const current = map[row.enumName] ?? { labels: [] };
    current.labels.push(row.label);
    map[row.enumName] = current;
    return map;
  }, {});
}

function validateTableManifest(columnsByName: ReadonlyMap<string, RuntimeSchemaColumn>, manifest: TableColumnManifest): string[] {
  const errors: string[] = [];
  for (const columnName of manifest.notNull ?? []) {
    const column = columnsByName.get(columnName);
    if (!column) errors.push(`${manifest.table}.${columnName} is missing.`);
    else if (column.isNullable !== "NO") errors.push(`${manifest.table}.${columnName} must be NOT NULL.`);
  }
  for (const columnName of manifest.nullable ?? []) {
    const column = columnsByName.get(columnName);
    if (!column) errors.push(`${manifest.table}.${columnName} is missing.`);
    else if (column.isNullable !== "YES") errors.push(`${manifest.table}.${columnName} must be nullable.`);
  }
  for (const columnName of manifest.present ?? []) {
    if (!columnsByName.has(columnName)) errors.push(`${manifest.table}.${columnName} is missing.`);
  }
  for (const rule of manifest.forbidden ?? []) {
    if (columnsByName.has(rule.column)) errors.push(rule.message);
  }
  return errors;
}

function validateTableManifestGroup(columns: readonly RuntimeTableColumn[], manifests: readonly TableColumnManifest[]): string[] {
  const columnsByTable = groupColumnsByTable(columns);
  return manifests.flatMap((manifest) => validateTableManifest(columnsByTable.get(manifest.table) ?? new Map(), manifest));
}

function validateEnumManifest(snapshot: RuntimeEnumSnapshot, manifest: EnumLabelManifest): string[] {
  if (manifest.mode === "exact") {
    const actual = snapshot.labels.join(",");
    const wanted = manifest.labels.join(",");
    return actual === wanted ? [] : [`${manifest.enumName} enum must be exactly ${wanted}; got ${actual}.`];
  }
  const labelSet = new Set(snapshot.labels);
  return manifest.labels
    .filter((label) => !labelSet.has(label))
    .map((label) => (manifest.missingMessage ? manifest.missingMessage(label) : `${manifest.enumName} enum value ${label} is missing.`));
}

export function validateObjectiveOwnedTaskSchema(snapshot: RuntimeSchemaSnapshot) {
  const errors = validateTableManifest(indexColumns(snapshot.columns), taskManifest);
  const linkedResultForeignKey = snapshot.constraints.find((constraint) =>
    /FOREIGN KEY \(linked_result_id\) REFERENCES results\(id\)/i.test(constraint.definition),
  );
  if (linkedResultForeignKey) errors.push("tasks.linked_result_id foreign key must be dropped.");
  return errors;
}

export function validateObjectiveProjectDisplaySchema(snapshot: RuntimeSchemaSnapshot & { projectTableColumns?: RuntimeSchemaColumn[] }) {
  return [
    ...validateTableManifest(indexColumns(snapshot.columns), objectiveManifest),
    ...validateTableManifest(indexColumns(snapshot.projectTableColumns ?? []), projectManifest),
  ];
}

export function validateTeamFeedbackEvidenceSchema(snapshot: RuntimeSchemaSnapshot) {
  return validateTableManifest(indexColumns(snapshot.columns), evidenceManifest);
}

export function validateCommentTargetSchema(snapshot: RuntimeEnumSnapshot) {
  return validateEnumManifest(snapshot, enumManifests.commentTargetType);
}

export function validateNotificationStreamEnum(snapshot: RuntimeEnumSnapshot) {
  return validateEnumManifest(snapshot, enumManifests.notificationStream);
}

export function validateDriveContextTypeEnum(snapshot: RuntimeEnumSnapshot) {
  return validateEnumManifest(snapshot, enumManifests.driveContextType);
}

export function validateDrivePreviewKindEnum(snapshot: RuntimeEnumSnapshot) {
  return validateEnumManifest(snapshot, enumManifests.drivePreviewKind);
}

export function validateNotificationConversationSchema(snapshot: { columns: RuntimeTableColumn[] }) {
  return validateTableManifestGroup(snapshot.columns, notificationConversationManifests);
}

export function validateSystemChatNotificationSchema(snapshot: { columns: RuntimeTableColumn[] }) {
  return validateTableManifestGroup(snapshot.columns, systemChatNotificationManifests);
}

export function validateDriveManagementSchema(snapshot: { columns: RuntimeTableColumn[] }) {
  return validateTableManifestGroup(snapshot.columns, driveManagementManifests);
}

export function validateGitLabOrfChatIntegrationSchema(snapshot: { columns: RuntimeTableColumn[] }) {
  return validateTableManifestGroup(snapshot.columns, gitLabOrfChatManifests);
}

export function validateGitHubOrfChatIntegrationSchema(snapshot: { columns: RuntimeTableColumn[] }) {
  return validateTableManifestGroup(snapshot.columns, [gitHubOrfChatManifest]);
}

export function validateWorkLogReminderStateSchema(snapshot: { columns: RuntimeTableColumn[] }) {
  return validateTableManifest(indexColumns(snapshot.columns), workLogReminderStateManifest);
}

export function validateWorkLogClassificationDecisionSchema(snapshot: { columns: RuntimeTableColumn[] }) {
  return validateTableManifest(indexColumns(snapshot.columns), workLogClassificationDecisionManifest);
}

export function validateChatPushDeliverySchema(snapshot: {
  columns: RuntimeTableColumn[];
  constraints: RuntimeSchemaConstraint[];
}) {
  const errors = validateTableManifest(indexColumns(snapshot.columns), chatPushDeliveryManifest);
  const constraintByName = new Map(snapshot.constraints.map((constraint) => [constraint.constraintName, constraint]));
  const statusDefinition = constraintByName.get("chat_push_deliveries_status_check")?.definition.toLowerCase() ?? "";
  for (const status of ["pending", "processing", "retry_scheduled", "completed", "dead_letter"]) {
    if (!statusDefinition.includes(`'${status}'`)) {
      errors.push(`chat_push_deliveries status ${status} is missing from the status guard.`);
    }
  }
  if (statusDefinition.includes("'delivered'") || statusDefinition.includes("'failed'")) {
    errors.push("chat_push_deliveries legacy delivered/failed statuses must be removed.");
  }

  const outcomeDefinition = constraintByName.get("chat_push_deliveries_outcome_check")?.definition.toLowerCase() ?? "";
  for (const outcome of [
    "legacy_processed", "push_accepted", "push_partially_accepted", "push_rejected",
    "no_push_device", "push_disabled", "not_applicable", "failed",
  ]) {
    if (!outcomeDefinition.includes(`'${outcome}'`)) {
      errors.push(`chat_push_deliveries outcome ${outcome} is missing from the outcome guard.`);
    }
  }
  for (const retiredOutcome of ["sent_to_connection", "no_online_subscriber"]) {
    if (outcomeDefinition.includes(`'${retiredOutcome}'`)) {
      errors.push(`chat_push_deliveries must not retain realtime outcome ${retiredOutcome}.`);
    }
  }
  for (const constraintName of ["chat_push_deliveries_counts_check", "chat_push_deliveries_state_shape_check"]) {
    if (!constraintByName.has(constraintName)) errors.push(`${constraintName} is missing.`);
  }
  return errors;
}

export function validateClientUpdateReceiptSchema(snapshot: { columns: RuntimeTableColumn[] }) {
  return validateTableManifest(indexColumns(snapshot.columns), clientUpdateReceiptManifest);
}

export function validateChatSyncEventSchema(snapshot: {
  columns: RuntimeTableColumn[];
  constraints: RuntimeSchemaConstraint[];
}) {
  const errors = validateTableManifest(indexColumns(snapshot.columns), chatSyncEventManifest);
  if (!snapshot.constraints.some((constraint) => constraint.constraintName === "chat_sync_events_metadata_keys_check")) {
    errors.push("chat_sync_events metadata key guard is missing.");
  }
  return errors;
}

export function validateChatPollSchema(snapshot: {
  columns: RuntimeTableColumn[];
  constraints: RuntimeSchemaConstraint[];
}) {
  const errors = validateTableManifestGroup(snapshot.columns, chatPollManifests);
  for (const constraintName of ["chat_polls_selection_mode_check", "chat_polls_visibility_check", "chat_poll_votes_poll_option_fk"]) {
    if (!snapshot.constraints.some((constraint) => constraint.constraintName === constraintName)) {
      errors.push(`${constraintName} is missing.`);
    }
  }
  return errors;
}

function sqlStringList(values: readonly string[]) {
  return values.map((value) => `'${value}'`).join(", ");
}

function moduleGuardErrorDetails(error: unknown): string[] {
  if (error && typeof error === "object" && "details" in error && Array.isArray((error as { details?: unknown }).details)) {
    return (error as { details: unknown[] }).details.map((item) => String(item));
  }
  return [error instanceof Error ? error.message : String(error)];
}

export type RuntimeSchemaGuardClient = {
  query<T extends QueryResultRow = QueryResultRow>(queryText: string): Promise<QueryResult<T>>;
  release(): void;
};

export type RuntimeSchemaGuardPool = {
  connect(): Promise<RuntimeSchemaGuardClient>;
};

export type AssertRuntimeDatabaseSchemaOptions = {
  readonly db?: RuntimeSchemaGuardDatabase;
  readonly guards?: readonly ModuleSchemaGuard<RuntimeSchemaGuardDatabase>[];
  readonly pool?: RuntimeSchemaGuardPool;
};

export async function assertRuntimeDatabaseSchema(options?: AssertRuntimeDatabaseSchemaOptions) {
  if (!options?.guards && !registeredModuleSchemaGuards.has("feedback")) {
    await import("../feedback/feedbackServerHost");
  }

  let runtimeDb = options?.db;
  let runtimePool = options?.pool;
  if (!runtimeDb || !runtimePool) {
    const clientModule = await import("./client");
    runtimeDb ??= clientModule.db;
    runtimePool ??= clientModule.pool;
  }

  const guards = options?.guards ?? getRegisteredModuleSchemaGuards();
  const errors: string[] = [];

  const schemaClient = await runtimePool.connect();
  try {
    const periodColumns = await schemaClient.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='objective_settlement_events' AND column_name IN ('achievement_start','achievement_end')",
    );
    if (periodColumns.rows.length !== 2) {
      throw new DatabaseSchemaMismatchError(["objective_settlement_events achievement period columns are missing; apply migration 0102."]);
    }

    const scoreColumns = await schemaClient.query<{ table_name: string; column_name: string; data_type: string; numeric_scale: number | null }>(
      "SELECT table_name,column_name,data_type,numeric_scale FROM information_schema.columns WHERE table_schema=current_schema() AND ((table_name='objectives' AND column_name IN ('objective_base_points','objective_settlement_points')) OR (table_name='objective_settlement_events' AND column_name IN ('base_points','settlement_points')) OR (table_name='point_ledger' AND column_name='points'))",
    );
    if (
      scoreColumns.rows.length !== 5 ||
      scoreColumns.rows.some((column) =>
        column.column_name === "objective_base_points"
          ? column.data_type !== "numeric" || column.numeric_scale !== 2
          : column.data_type !== "double precision",
      )
    ) {
      throw new DatabaseSchemaMismatchError(["Objective and ledger decimal point types are missing; apply migration 0103."]);
    }

    const columnsResult = await schemaClient.query<RuntimeTableColumn>(
      `select table_name as "tableName", column_name as "columnName", is_nullable as "isNullable"
       from information_schema.columns
       where table_schema = current_schema() and table_name in (${sqlStringList(hostValidatedTableNames)})`,
    );
    const constraintsResult = await schemaClient.query<RuntimeTableConstraint>(
      `select rel.relname as "tableName", con.contype as "constraintType", con.conname as "constraintName", pg_get_constraintdef(con.oid) as "definition"
       from pg_constraint con
       join pg_class rel on rel.oid = con.conrelid
       join pg_namespace nsp on nsp.oid = rel.relnamespace
       where nsp.nspname = current_schema() and rel.relname in (${sqlStringList(hostConstraintTableNames)})`,
    );
    const enumsResult = await schemaClient.query<RuntimeEnumRow>(
      `select t.typname as "enumName", e.enumlabel as "label"
       from pg_enum e
       join pg_type t on t.oid = e.enumtypid
       join pg_namespace nsp on nsp.oid = t.typnamespace
       where nsp.nspname = current_schema() and t.typname in (${sqlStringList(hostValidatedEnumNames)})
       order by t.typname, e.enumsortorder`,
    );

    const columnsFor = (...tableNames: string[]) => {
      const tableSet = new Set(tableNames);
      return columnsResult.rows.filter((column) => tableSet.has(column.tableName));
    };
    const constraintsFor = (tableNames: readonly string[], constraintType?: string) => {
      const tableSet = new Set(tableNames);
      return constraintsResult.rows.filter(
        (constraint) => tableSet.has(constraint.tableName) && (!constraintType || constraint.constraintType === constraintType),
      );
    };
    const enumsByName = groupRuntimeEnumRows(enumsResult.rows);

    errors.push(
      ...validateObjectiveOwnedTaskSchema({ columns: columnsFor("tasks"), constraints: constraintsFor(["tasks"], "f") }),
      ...validateObjectiveProjectDisplaySchema({ columns: columnsFor("objectives"), constraints: [], projectTableColumns: columnsFor("projects") }),
      ...validateTableManifestGroup(columnsResult.rows, projectUpdateAndLogManifests),
      ...validateTeamFeedbackEvidenceSchema({ columns: columnsFor("evidence"), constraints: [] }),
      ...validateCommentTargetSchema(enumsByName.comment_target_type ?? { labels: [] }),
      ...validateNotificationStreamEnum(enumsByName.notification_stream ?? { labels: [] }),
      ...validateDriveContextTypeEnum(enumsByName.drive_context_type ?? { labels: [] }),
      ...validateDrivePreviewKindEnum(enumsByName.drive_file_preview_kind ?? { labels: [] }),
      ...validateNotificationConversationSchema({ columns: columnsFor("notification_events", "notification_receipts", "notification_deliveries") }),
      ...validateSystemChatNotificationSchema({ columns: columnsFor("chat_channels", "chat_messages") }),
      ...validateDriveManagementSchema({
        columns: columnsFor("drive_nodes", "drive_files", "drive_file_versions", "drive_node_events", "drive_node_context_links", "chat_channel_drive_links"),
      }),
      ...validateGitLabOrfChatIntegrationSchema({ columns: columnsFor("gitlab_orf_channel_subscriptions", "gitlab_orf_event_deliveries") }),
      ...validateGitHubOrfChatIntegrationSchema({ columns: columnsFor("github_orf_chat_deliveries") }),
      ...validateWorkLogReminderStateSchema({ columns: columnsFor("work_log_reminder_states") }),
      ...validateWorkLogClassificationDecisionSchema({ columns: columnsFor("work_log_classification_decisions") }),
      ...validateChatPushDeliverySchema({ columns: columnsFor("chat_push_deliveries"), constraints: constraintsFor(["chat_push_deliveries"], "c") }),
      ...validateClientUpdateReceiptSchema({ columns: columnsFor("client_update_receipts") }),
      ...validateChatSyncEventSchema({ columns: columnsFor("chat_sync_events"), constraints: constraintsFor(["chat_sync_events"], "c") }),
      ...validateChatPollSchema({
        columns: columnsFor("chat_polls", "chat_poll_options", "chat_poll_votes"),
        constraints: constraintsFor(["chat_polls", "chat_poll_options", "chat_poll_votes"]),
      }),
    );
  } finally {
    schemaClient.release();
  }

  for (const guard of guards) {
    try {
      await guard.ensureReady(runtimeDb);
    } catch (error) {
      errors.push(...moduleGuardErrorDetails(error));
    }
  }

  if (errors.length > 0) {
    throw new DatabaseSchemaMismatchError(errors);
  }
}
