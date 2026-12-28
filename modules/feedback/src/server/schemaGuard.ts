import { sql } from "drizzle-orm";
import type { ModuleSchemaGuard } from "@orf/module-protocol";
import {
  feedbackActivityTypeValues,
  feedbackImpactValues,
  feedbackPriorityValues,
  feedbackRelationTypeValues,
  feedbackResolutionValues,
  feedbackStageValues,
} from "../contracts";

type NullableFlag = "YES" | "NO";

type FeedbackRuntimeSchemaColumn = {
  columnName: string;
  dataType?: string;
  isNullable: NullableFlag | string;
};

type FeedbackRuntimeTableColumn = FeedbackRuntimeSchemaColumn & {
  tableName: string;
};

type FeedbackRuntimeSchemaConstraint = {
  constraintName: string;
  definition: string;
};

type FeedbackRuntimeSchemaSnapshot = {
  columns: FeedbackRuntimeSchemaColumn[];
  constraints: FeedbackRuntimeSchemaConstraint[];
};

type FeedbackRuntimeEnumSnapshot = {
  labels: string[];
};

type FeedbackTableManifest = {
  readonly table: string;
  readonly notNull?: readonly string[];
  readonly nullable?: readonly string[];
  readonly present?: readonly string[];
  readonly forbidden?: readonly { readonly columns: readonly string[]; readonly messageSuffix: string }[];
  readonly columnTypes?: Readonly<Record<string, { readonly expected: string; readonly message: string }>>;
};

class FeedbackSchemaMismatchError extends Error {
  readonly details: string[];

  constructor(details: string[]) {
    super(`Feedback module database schema is not migrated. ${details.join(" ")}`);
    this.name = "FeedbackSchemaMismatchError";
    this.details = details;
  }
}

const feedbackRootManifest: FeedbackTableManifest = {
  table: "feedback",
  notNull: ["id", "team_id", "title", "description", "stage", "created_by", "version", "created_at", "updated_at",
    "issue_number", "item_kind", "team_adopted", "self_close_eligible"],
  nullable: ["milestone_id", "sort_order", "parent_id", "project_id", "impact", "start_date", "due_date", "source_ref"],
  columnTypes: {
    item_kind: { expected: "text", message: "feedback.item_kind must use the text type." },
    start_date: { expected: "date", message: "feedback.start_date must use the date type." },
    sort_order: { expected: "bigint", message: "feedback.sort_order must use the bigint type." },
    milestone_id: { expected: "text", message: "feedback.milestone_id must use the text type." },
    parent_id: { expected: "text", message: "feedback.parent_id must use the text type." } },
  present: ["resolution", "priority", "assignee_user_id", "updated_by", "closed_at", "closed_by_user_id"],
  forbidden: [{
    columns: ["linked_objective_id", "linked_result_id", "source", "phenomenon", "suggested_adjustment", "status", "owner", "owner_user_id"],
    messageSuffix: "must be dropped; feedback lifecycle facts belong to the feedback module schema.",
  }],
};

const feedbackCompanionManifests: readonly FeedbackTableManifest[] = [
  ...["feedback_saved_views", "feedback_extended_views"].map(table => ({
    table,
    notNull: ["id", "team_id", "owner_user_id", "scope", "name", "query_text", "filters_json", "sort_key", "created_at", "updated_at"],
  })),
  {
    table: "feedback_user_views",
    notNull: ["team_id", "user_id", "feedback_id", "last_seen_sequence", "updated_at"],
    nullable: ["snoozed_until", "snoozed_at"],
  },
  {
    table: "feedback_templates",
    notNull: ["id", "team_id", "name", "description_template", "default_title_prefix", "default_labels", "sort_order", "created_at", "updated_at"],
    nullable: ["default_project_id", "default_priority", "created_by"],
  },
  {
    table: "feedback_external_links",
    notNull: ["id", "team_id", "feedback_id", "provider", "instance_key", "repo_external_id", "repo_path",
      "link_kind", "external_key", "display_ref", "title", "url", "state", "is_draft", "branch_name", "target_branch", "has_closing_keyword", "author_name", "created_at", "updated_at"],
    nullable: ["external_updated_at", "pipeline_status", "pipeline_updated_at", "dismissed_at", "approval_count", "approvals_required", "merge_status"],
    columnTypes: {
      pipeline_updated_at: { expected: "timestamp with time zone", message: "feedback_external_links.pipeline_updated_at must be timestamptz." },
      dismissed_at: { expected: "timestamp with time zone", message: "feedback_external_links.dismissed_at must be timestamptz." },
    },
  },
  {
    table: "feedback_gitlab_issues",
    notNull: [
      "feedback_id", "team_id", "instance_key", "gitlab_project_id", "gitlab_project_path", "issue_iid", "web_url",
      "external_author_name", "external_state", "external_assignee_ids", "external_labels", "external_milestone_title",
      "base_title", "base_description", "base_state", "local_revision", "synced_revision", "dirty_fields",
      "sync_status", "conflict_json", "in_flight_json", "attempts", "created_at", "updated_at",
    ],
    nullable: [
      "gitlab_issue_id", "external_author_id", "primary_gitlab_assignee_id", "external_updated_at",
      "base_assignee_user_id", "last_error", "next_attempt_at", "lease_token", "lease_expires_at",
    ],
  },
  {
    table: "feedback_gitlab_notes",
    notNull: ["id", "team_id", "feedback_id", "author_name", "body", "source", "delivery_state", "send_attempted", "attempts", "created_at", "updated_at"],
    nullable: ["gitlab_note_id", "author_user_id", "gitlab_author_id", "last_error", "next_attempt_at", "lease_token", "lease_expires_at", "external_created_at", "external_updated_at"],
  },
  {
    table: "feedback_issue_number_counters",
    notNull: ["team_id", "next_number", "legacy_max_number"],
  },
  {
    table: "feedback_activity_events",
    notNull: ["id", "team_id", "feedback_id", "activity_type", "payload", "sequence", "created_at"],
    present: ["actor_user_id"],
    forbidden: [{
      columns: ["actor_name", "action", "metadata"],
      messageSuffix: "must be dropped; activity facts use activity_type and payload.",
    }],
  },
  {
    table: "feedback_subscriptions",
    notNull: ["team_id", "feedback_id", "user_id", "mode", "created_at", "updated_at"],
  },
  {
    table: "feedback_report_attachments",
    notNull: ["id", "team_id", "feedback_id", "object_key", "file_name", "mime_type", "file_size", "sort_order", "created_at"],
    present: ["width", "height", "created_by", "source_comment_attachment_id"],
  },
];

const feedbackPresenceTables = [
  "feedback_cause_categories",
  "feedback_relations",
  "feedback_participants",
  "feedback_event_dispatches",
  "feedback_event_dispatch_recipients",
  "feedback_import_batches",
  "feedback_import_origins",
  "feedback_gitlab_upload_cache",
] as const;

const feedbackDailyDigestManifest: FeedbackTableManifest = {
  table: "feedback_daily_digest_runs",
  notNull: ["team_id", "assignee_user_id", "local_date", "status", "feedback_count", "attempts", "created_at", "updated_at"],
  present: ["last_error", "notification_event_id"],
  columnTypes: {
    local_date: { expected: "date", message: "feedback_daily_digest_runs.local_date must use the date type." },
  },
};

const feedbackExpectedEnums: Readonly<Record<string, readonly string[]>> = {
  feedback_activity_type: feedbackActivityTypeValues,
  feedback_impact: feedbackImpactValues,
  feedback_priority: feedbackPriorityValues,
  feedback_relation_type: feedbackRelationTypeValues,
  feedback_resolution: feedbackResolutionValues,
};

const feedbackTableNames = [
  feedbackRootManifest.table,
  ...feedbackCompanionManifests.map((manifest) => manifest.table),
  ...feedbackPresenceTables,
  feedbackDailyDigestManifest.table,
] as const;

const feedbackEnumNames = [...Object.keys(feedbackExpectedEnums), "feedback_stage", "feedback_status"] as const;

function validateTableManifest(
  columnsByName: ReadonlyMap<string, FeedbackRuntimeSchemaColumn>,
  manifest: FeedbackTableManifest,
): string[] {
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
    for (const columnName of rule.columns) {
      if (columnsByName.has(columnName)) errors.push(`${manifest.table}.${columnName} ${rule.messageSuffix}`);
    }
  }
  for (const [columnName, typeRule] of Object.entries(manifest.columnTypes ?? {})) {
    const column = columnsByName.get(columnName);
    if (column?.dataType && column.dataType !== typeRule.expected) errors.push(typeRule.message);
  }
  return errors;
}

function groupColumnsByTable(columns: readonly FeedbackRuntimeTableColumn[]) {
  const map = new Map<string, Map<string, FeedbackRuntimeTableColumn>>();
  for (const column of columns) {
    let tableColumns = map.get(column.tableName);
    if (!tableColumns) {
      tableColumns = new Map<string, FeedbackRuntimeTableColumn>();
      map.set(column.tableName, tableColumns);
    }
    tableColumns.set(column.columnName, column);
  }
  return map;
}

function groupEnumRows(rows: readonly { enumName: string; label: string | null }[]) {
  return rows.reduce<Record<string, FeedbackRuntimeEnumSnapshot>>((map, row) => {
    const current = map[row.enumName] ?? { labels: [] };
    if (row.label !== null) current.labels.push(row.label);
    map[row.enumName] = current;
    return map;
  }, {});
}

export function validateTeamFeedbackSchema(snapshot: FeedbackRuntimeSchemaSnapshot): string[] {
  return validateTableManifest(new Map(snapshot.columns.map((column) => [column.columnName, column])), feedbackRootManifest);
}

export function validateFeedbackMetadataSubscriptionSchema(snapshot: { columns: FeedbackRuntimeTableColumn[] }): string[] {
  const columnsByTable = groupColumnsByTable(snapshot.columns);
  const errors = feedbackCompanionManifests.flatMap((manifest) =>
    validateTableManifest(columnsByTable.get(manifest.table) ?? new Map(), manifest),
  );
  for (const tableName of feedbackPresenceTables) {
    if (!columnsByTable.has(tableName)) errors.push(`${tableName} table is missing.`);
  }
  return errors;
}

export function validateFeedbackLifecycleEnums(snapshot: Record<string, FeedbackRuntimeEnumSnapshot>): string[] {
  const errors: string[] = [];
  for (const [enumName, expectedLabels] of Object.entries(feedbackExpectedEnums)) {
    const actual = (snapshot[enumName]?.labels ?? []).join(",");
    const wanted = expectedLabels.join(",");
    if (actual !== wanted) errors.push(`${enumName} enum must be exactly ${wanted}; got ${actual}.`);
  }
  const stages = snapshot.feedback_stage?.labels ?? [];
  const allowedStages: readonly string[] = feedbackStageValues;
  if (feedbackStageValues.some((stage) => !stages.includes(stage)) || stages.some((stage) => !allowedStages.includes(stage))) {
    errors.push(`feedback_stage enum requires ${feedbackStageValues.join(",")} and allows only ${allowedStages.join(",")}. Got ${stages.join(",")}.`);
  }
  if (snapshot.feedback_status) {
    errors.push("feedback_status enum must be dropped; feedback uses feedback_stage and feedback_resolution.");
  }
  return errors;
}

export function validateFeedbackDailyDigestRunSchema(snapshot: {
  columns: FeedbackRuntimeTableColumn[];
  constraints?: FeedbackRuntimeSchemaConstraint[];
}): string[] {
  const errors = validateTableManifest(new Map(snapshot.columns.map((column) => [column.columnName, column])), feedbackDailyDigestManifest);
  const constraintByName = new Map(
    (snapshot.constraints ?? []).map((constraint) => [constraint.constraintName, constraint.definition.toLowerCase()]),
  );
  const pkDefinition = constraintByName.get("feedback_daily_digest_runs_pk") ?? "";
  for (const columnName of ["team_id", "assignee_user_id", "local_date"]) {
    if (!pkDefinition.includes(columnName)) errors.push(`feedback_daily_digest_runs primary key must include ${columnName}.`);
  }
  const statusDefinition = constraintByName.get("feedback_daily_digest_runs_status_check") ?? "";
  for (const status of ["pending", "sent", "failed"]) {
    if (!statusDefinition.includes(`'${status}'`)) {
      errors.push(`feedback_daily_digest_runs status ${status} is missing from the status guard.`);
    }
  }
  for (const [constraintName, columnName] of [
    ["feedback_daily_digest_runs_attempts_check", "attempts"],
    ["feedback_daily_digest_runs_feedback_count_check", "feedback_count"],
  ] as const) {
    const definition = constraintByName.get(constraintName) ?? "";
    if (!definition.includes(columnName) || !definition.includes(">= 0")) {
      errors.push(`feedback_daily_digest_runs.${columnName} must have a non-negative check constraint.`);
    }
  }
  return errors;
}

async function runSchemaQuery<T extends Record<string, unknown>>(database: unknown, queryText: string): Promise<T[]> {
  if (database && typeof database === "object") {
    if ("query" in database && typeof (database as { query?: unknown }).query === "function") {
      const result = await (database as { query: (text: string) => Promise<{ rows: T[] }> }).query(queryText);
      return result.rows;
    }
    if ("execute" in database && typeof (database as { execute?: unknown }).execute === "function") {
      const result = await (database as { execute: (statement: ReturnType<typeof sql.raw>) => Promise<{ rows: T[] }> }).execute(
        sql.raw(queryText),
      );
      return result.rows;
    }
  }
  throw new Error("Unsupported database handle passed to feedback module schema guard.");
}

function sqlStringList(values: readonly string[]) {
  return values.map((value) => `'${value}'`).join(", ");
}

async function ensureFeedbackDatabaseSchemaReady(database: unknown): Promise<void> {
  const columnsRows = await runSchemaQuery<FeedbackRuntimeTableColumn>(
    database,
    `select table_name as "tableName", column_name as "columnName", data_type as "dataType", is_nullable as "isNullable"
     from information_schema.columns
     where table_schema = current_schema() and table_name in (${sqlStringList(feedbackTableNames)})`,
  );
  const dailyDigestConstraints = await runSchemaQuery<FeedbackRuntimeSchemaConstraint>(
    database,
    `select con.conname as "constraintName", pg_get_constraintdef(con.oid) as "definition"
     from pg_constraint con
     join pg_class rel on rel.oid = con.conrelid
     join pg_namespace nsp on nsp.oid = rel.relnamespace
     where nsp.nspname = current_schema() and rel.relname = 'feedback_daily_digest_runs' and con.contype in ('p', 'c')`,
  );
  const enumRows = await runSchemaQuery<{ enumName: string; label: string | null }>(
    database,
    `select t.typname as "enumName", e.enumlabel as "label"
     from pg_type t
     left join pg_enum e on t.oid = e.enumtypid
     join pg_namespace nsp on nsp.oid = t.typnamespace
     where nsp.nspname = current_schema() and t.typtype = 'e' and t.typname in (${sqlStringList(feedbackEnumNames)})
     order by t.typname, e.enumsortorder`,
  );

  const errors = [
    ...validateTeamFeedbackSchema({
      columns: columnsRows.filter((column) => column.tableName === "feedback"),
      constraints: [],
    }),
    ...validateFeedbackMetadataSubscriptionSchema({
      columns: columnsRows.filter((column) => column.tableName !== "feedback" && column.tableName !== "feedback_daily_digest_runs"),
    }),
    ...validateFeedbackLifecycleEnums(groupEnumRows(enumRows)),
    ...validateFeedbackDailyDigestRunSchema({
      columns: columnsRows.filter((column) => column.tableName === "feedback_daily_digest_runs"),
      constraints: dailyDigestConstraints,
    }),
  ];
  if (errors.length > 0) throw new FeedbackSchemaMismatchError(errors);
}

export function createFeedbackSchemaGuard(): ModuleSchemaGuard<unknown> {
  return {
    moduleId: "feedback",
    protocolVersion: 1,
    ensureReady(database) {
      return ensureFeedbackDatabaseSchemaReady(database);
    },
  };
}
