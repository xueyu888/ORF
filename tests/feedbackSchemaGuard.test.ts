import assert from "node:assert/strict";
import test from "node:test";
import {
  validateFeedbackDailyDigestRunSchema,
  validateFeedbackLifecycleEnums,
  validateFeedbackMetadataSubscriptionSchema,
  validateTeamFeedbackSchema,
} from "@orf/feedback-module/testing";
import {
  validateCommentTargetSchema,
  validateProjectSchema,
} from "../server/db/schemaGuard";
import { runMigration } from "../server/db/migrationRunner";

test("feedback schema requires nullable project ownership and rejects old metric bindings", () => {
  const baseline = {
    columns: [
      rootColumn("id"),
      rootColumn("team_id"),
      rootColumn("project_id", "YES"),
      rootColumn("parent_id", "YES"),
      rootColumn("sort_order", "YES"),
      rootColumn("milestone_id", "YES"),
      rootColumn("title"),
      rootColumn("description"),
      rootColumn("stage"),
      rootColumn("resolution", "YES"),
      rootColumn("impact", "YES"),
      rootColumn("issue_number"),
      rootColumn("item_kind"),
      rootColumn("start_date", "YES"),
      rootColumn("due_date", "YES"),
      rootColumn("self_close_eligible"),
      rootColumn("team_adopted"),
      rootColumn("source_ref", "YES"),
      rootColumn("priority", "YES"),
      rootColumn("assignee_user_id", "YES"),
      rootColumn("created_by"),
      rootColumn("updated_by", "YES"),
      rootColumn("version"),
      rootColumn("created_at"),
      rootColumn("updated_at"),
      rootColumn("closed_at", "YES"),
      rootColumn("closed_by_user_id", "YES"),
    ],
    constraints: [],
  };
  assert.deepEqual(validateTeamFeedbackSchema(baseline), []);
  assert.deepEqual(validateTeamFeedbackSchema({
    ...baseline, columns: baseline.columns.map((field) => field.columnName === "parent_id" ? { ...field, dataType: "uuid" } : field),
  }), ["feedback.parent_id must use the text type."]);
  for (const [name, dataType] of [["item_kind", "text"], ["start_date", "date"]]) {
    const columns = baseline.columns.map(field => field.columnName === name ? { ...field, dataType: "uuid" } : field);
    assert.deepEqual(validateTeamFeedbackSchema({ columns, constraints: [] }), [`feedback.${name} must use the ${dataType} type.`]);
  }
  const withoutImpact = baseline.columns.filter(({ columnName }) => columnName !== "impact");
  assert.deepEqual(validateTeamFeedbackSchema({ columns: withoutImpact, constraints: [] }), ["feedback.impact is missing."]);
  for (const field of ["sort_order", "milestone_id", "parent_id", "issue_number", "item_kind", "start_date", "due_date", "self_close_eligible", "team_adopted", "source_ref"]) {
    const columns = baseline.columns.filter(({ columnName }) => columnName !== field);
    assert.deepEqual(validateTeamFeedbackSchema({ columns, constraints: [] }), [`feedback.${field} is missing.`]);
  }
  assert.deepEqual(validateTeamFeedbackSchema({ columns: [...withoutImpact, rootColumn("impact")], constraints: [] }),
    ["feedback.impact must be nullable."]);

  const errors = validateTeamFeedbackSchema({
    columns: [
      rootColumn("parent_id", "NO"),
      rootColumn("project_id", "NO"),
      rootColumn("linked_objective_id", "YES"),
      rootColumn("phenomenon"),
    ],
    constraints: [],
  });
  assert.match(errors.join("\n"), /feedback\.parent_id must be nullable/);
  assert.match(errors.join("\n"), /feedback\.project_id must be nullable/);
  assert.match(errors.join("\n"), /linked_objective_id must be dropped/);
  assert.match(errors.join("\n"), /phenomenon must be dropped/);
});

test("host guard requires project delivery fields, nullable lead, target and archive date", () => {
  const projectTableColumns = [
    ...["id", "team_id", "name", "created_at", "updated_at", "summary", "status"].map((key) => rootColumn(key)),
    ...["lead_user_id", "target_date", "archived_at"].map((key) => rootColumn(key, "YES")),
  ];
  assert.deepEqual(validateProjectSchema({ columns: projectTableColumns }), []);
  for (const missing of projectTableColumns) {
    assert.deepEqual(validateProjectSchema({
      columns: projectTableColumns.filter((item) => item !== missing),
    }), [`projects.${missing.columnName} is missing.`]);
  }
});

test("feedback schema guard covers metadata activity and subscription tables", () => {
  assert.deepEqual(validateFeedbackMetadataSubscriptionSchema({
    columns: [
      ...["team_id", "next_number", "legacy_max_number"].map((key) => column("feedback_issue_number_counters", key)),
      ...["id", "team_id", "owner_user_id", "scope", "name", "query_text", "filters_json", "sort_key", "created_at", "updated_at"]
        .flatMap(key => ["feedback_saved_views", "feedback_extended_views"].map(table => column(table, key))),
      ...["team_id", "user_id", "last_seen_sequence", "updated_at"].map(key => column("feedback_user_views", key)),
      ...["snoozed_at", "snoozed_until"].map(key => column("feedback_user_views", key, "YES")),
      ...["id", "team_id", "name", "description_template", "default_title_prefix", "default_labels", "sort_order", "created_at", "updated_at"]
        .map(key => column("feedback_templates", key)),
      ...["default_project_id", "default_priority", "created_by"].map(key => column("feedback_templates", key, "YES")),
      ...["id", "team_id", "feedback_id", "provider", "instance_key", "repo_external_id", "repo_path", "link_kind",
        "external_key", "display_ref", "title", "url", "state", "is_draft", "branch_name", "target_branch", "has_closing_keyword", "author_name", "created_at", "updated_at"]
        .map(key => column("feedback_external_links", key)),
      ...["external_updated_at", "pipeline_status", "approval_count", "approvals_required", "merge_status"]
        .map(key => column("feedback_external_links", key, "YES")),
      ...["pipeline_updated_at", "dismissed_at"]
        .map(key => column("feedback_external_links", key, "YES", "timestamp with time zone")),
      ...["feedback_id", "team_id", "instance_key", "gitlab_project_id", "gitlab_project_path", "issue_iid", "web_url",
        "external_author_name", "external_state", "external_assignee_ids", "external_labels", "external_milestone_title",
        "base_title", "base_description", "base_state", "local_revision", "synced_revision", "dirty_fields",
        "sync_status", "conflict_json", "in_flight_json", "attempts", "created_at", "updated_at"]
        .map(key => column("feedback_gitlab_issues", key)),
      ...["gitlab_issue_id", "external_author_id", "primary_gitlab_assignee_id", "external_updated_at",
        "base_assignee_user_id", "last_error", "next_attempt_at", "lease_token", "lease_expires_at"]
        .map(key => column("feedback_gitlab_issues", key, "YES")),
      ...["id", "team_id", "feedback_id", "author_name", "body", "source", "delivery_state", "send_attempted", "attempts", "created_at", "updated_at"]
        .map(key => column("feedback_gitlab_notes", key)),
      ...["gitlab_note_id", "author_user_id", "gitlab_author_id", "last_error", "next_attempt_at", "lease_token", "lease_expires_at", "external_created_at", "external_updated_at"]
        .map(key => column("feedback_gitlab_notes", key, "YES")),
      column("feedback_activity_events", "id"),
      column("feedback_activity_events", "team_id"),
      column("feedback_activity_events", "feedback_id"),
      column("feedback_activity_events", "actor_user_id", "YES"),
      column("feedback_activity_events", "activity_type"),
      column("feedback_activity_events", "payload"),
      column("feedback_activity_events", "sequence"),
      column("feedback_activity_events", "created_at"),
      column("feedback_subscriptions", "team_id"),
      column("feedback_subscriptions", "feedback_id"),
      column("feedback_subscriptions", "user_id"),
      column("feedback_subscriptions", "mode"),
      column("feedback_subscriptions", "created_at"),
      column("feedback_subscriptions", "updated_at"),
      column("feedback_report_attachments", "id"),
      column("feedback_report_attachments", "team_id"),
      column("feedback_report_attachments", "feedback_id"),
      column("feedback_report_attachments", "object_key"),
      column("feedback_report_attachments", "file_name"),
      column("feedback_report_attachments", "mime_type"),
      column("feedback_report_attachments", "file_size"),
      column("feedback_report_attachments", "width", "YES"),
      column("feedback_report_attachments", "height", "YES"),
      column("feedback_report_attachments", "sort_order"),
      column("feedback_report_attachments", "created_by", "YES"),
      column("feedback_report_attachments", "created_at"),
      column("feedback_report_attachments", "source_comment_attachment_id", "YES"),
      column("feedback_cause_categories", "feedback_id"),
      column("feedback_relations", "id"),
      column("feedback_user_views", "feedback_id"),
      column("feedback_participants", "feedback_id"),
      column("feedback_event_dispatches", "id"),
      column("feedback_event_dispatch_recipients", "dispatch_id"),
      column("feedback_import_batches", "id"),
      column("feedback_import_origins", "feedback_id"),
      column("feedback_gitlab_upload_cache", "attachment_id"),
    ],
  }), []);

  const errors = validateFeedbackMetadataSubscriptionSchema({
    columns: [
      column("feedback_activity_events", "id"),
      column("feedback_subscriptions", "team_id"),
    ],
  });
  assert.match(errors.join("\n"), /feedback_issue_number_counters\.next_number/);
  for (const field of ["feedback_extended_views.sort_key", "feedback_user_views.snoozed_at", "feedback_user_views.snoozed_until",
    "feedback_external_links.pipeline_updated_at", "feedback_external_links.dismissed_at",
    "feedback_templates.default_labels", "feedback_gitlab_issues.sync_status", "feedback_gitlab_notes.delivery_state"]) {
    assert.ok(errors.includes(field + " is missing."), field);
  }
  assert.match(errors.join("\n"), /feedback_saved_views\.owner_user_id/);
  assert.match(errors.join("\n"), /feedback_activity_events\.feedback_id/);
  assert.match(errors.join("\n"), /feedback_subscriptions\.mode/);
  assert.match(errors.join("\n"), /feedback_report_attachments\.object_key/);
});

test("external link clocks must be nullable timestamps with time zone", () => {
  for (const key of ["pipeline_updated_at", "dismissed_at"]) {
    const errors = validateFeedbackMetadataSubscriptionSchema({
      columns: [column("feedback_external_links", key, "NO", "timestamp without time zone")],
    });
    assert.ok(errors.includes(`feedback_external_links.${key} must be nullable.`));
    assert.ok(errors.includes(`feedback_external_links.${key} must be timestamptz.`));
  }
});

test("feedback lifecycle enum guard rejects old status enum and validates module enums", () => {
  const baseline = {
    feedback_activity_type: { labels: ["feedback.created", "feedback.metadata.changed", "feedback.assignee.changed", "feedback.lifecycle.changed", "feedback.relation.added", "feedback.relation.removed", "feedback.comment.created", "feedback.comment.edited", "feedback.report.changed", "feedback.imported"] },
    feedback_impact: { labels: ["low", "medium", "high", "critical"] },
    feedback_priority: { labels: ["p0", "p1", "p2", "p3"] },
    feedback_relation_type: { labels: ["related", "duplicates", "blocks"] },
    feedback_resolution: { labels: ["resolved", "not_needed", "cannot_resolve", "duplicate", "unspecified"] },
    feedback_stage: { labels: ["open", "in_progress", "pending_verification", "closed", "triage"] },
  };
  assert.deepEqual(validateFeedbackLifecycleEnums(baseline), []);
  const validateStages = (labels: string[]) => validateFeedbackLifecycleEnums({ ...baseline, feedback_stage: { labels } });
  const reordered = ["closed", "pending_verification", "open", "in_progress"];
  assert.match(validateStages(reordered).join("\n"), /triage/);
  assert.deepEqual(validateStages(["closed", "triage", "open", "in_progress", "pending_verification"]), []);
  assert.match(validateStages([...reordered, "unexpected"]).join("\n"), /feedback_stage enum/);
  for (const missing of reordered) {
    assert.match(validateStages([...reordered.filter((stage) => stage !== missing), "triage"]).join("\n"), /feedback_stage enum/);
  }
  assert.match(validateFeedbackLifecycleEnums({ ...baseline, feedback_status: { labels: [] } }).join("\n"), /feedback_status enum must be dropped/);

  const errors = validateFeedbackLifecycleEnums({
    ...baseline,
    feedback_activity_type: { labels: [] },
    feedback_impact: { labels: ["Low", "High"] },
    feedback_stage: { labels: ["open", "closed"] },
    feedback_status: { labels: ["Open", "Closed"] },
  });
  assert.match(errors.join("\n"), /feedback_activity_type enum/);
  assert.match(errors.join("\n"), /feedback_impact enum/);
  assert.match(errors.join("\n"), /feedback_stage enum/);
  assert.match(errors.join("\n"), /feedback_status enum must be dropped/);
});

test("comment target enum guard includes feedback and work log targets", () => {
  assert.deepEqual(validateCommentTargetSchema({ labels: ["objective", "result", "task", "subtask", "feedback", "workLog"] }), []);

  const errors = validateCommentTargetSchema({ labels: ["objective", "result", "task", "subtask", "feedback"] });
  assert.deepEqual(errors, ["comment_target_type enum must include workLog."]);
});

test("feedback daily digest schema guard keeps the per-assignee per-day idempotency key", () => {
  assert.deepEqual(validateFeedbackDailyDigestRunSchema({
    columns: [
      column("feedback_daily_digest_runs", "team_id"),
      column("feedback_daily_digest_runs", "assignee_user_id"),
      column("feedback_daily_digest_runs", "local_date", "NO", "date"),
      column("feedback_daily_digest_runs", "status"),
      column("feedback_daily_digest_runs", "feedback_count"),
      column("feedback_daily_digest_runs", "notification_event_id", "YES"),
      column("feedback_daily_digest_runs", "last_error", "YES"),
      column("feedback_daily_digest_runs", "attempts"),
      column("feedback_daily_digest_runs", "created_at"),
      column("feedback_daily_digest_runs", "updated_at"),
    ],
    constraints: [
      {
        constraintName: "feedback_daily_digest_runs_pk",
        definition: "PRIMARY KEY (team_id, assignee_user_id, local_date)",
      },
      {
        constraintName: "feedback_daily_digest_runs_status_check",
        definition: "CHECK ((status = ANY (ARRAY['pending'::text, 'sent'::text, 'failed'::text])))",
      },
      {
        constraintName: "feedback_daily_digest_runs_attempts_check",
        definition: "CHECK ((attempts >= 0))",
      },
      {
        constraintName: "feedback_daily_digest_runs_feedback_count_check",
        definition: "CHECK ((feedback_count >= 0))",
      },
    ],
  }), []);

  const errors = validateFeedbackDailyDigestRunSchema({
    columns: [
      column("feedback_daily_digest_runs", "team_id"),
      column("feedback_daily_digest_runs", "assignee_user_id"),
      column("feedback_daily_digest_runs", "local_date"),
      column("feedback_daily_digest_runs", "status"),
      column("feedback_daily_digest_runs", "feedback_count"),
      column("feedback_daily_digest_runs", "attempts"),
      column("feedback_daily_digest_runs", "created_at"),
      column("feedback_daily_digest_runs", "updated_at"),
    ],
    constraints: [
      {
        constraintName: "feedback_daily_digest_runs_pk",
        definition: "PRIMARY KEY (team_id, local_date)",
      },
    ],
  });
  assert.match(errors.join("\n"), /notification_event_id/);
  assert.match(errors.join("\n"), /last_error/);
  assert.match(errors.join("\n"), /primary key must include assignee_user_id/);
  assert.match(errors.join("\n"), /status pending is missing/);
  assert.match(errors.join("\n"), /attempts must have a non-negative check constraint/);
  assert.match(errors.join("\n"), /feedback_count must have a non-negative check constraint/);
});

function column(
  tableName: string,
  columnName: string,
  isNullable: "YES" | "NO" = "NO",
  dataType?: string,
) {
  return { columnName, dataType, isNullable, tableName };
}

function rootColumn(columnName: string, isNullable: "YES" | "NO" = "NO") {
  return { columnName, isNullable };
}

const journal = 'insert into "__drizzle_migrations" (hash, created_at) values ($1, $2)';
const migration = { hash: "migration-hash", folderMillis: 123, bps: true };

function recordingPool(...failOn: string[]) {
  const events: string[] = [];
  return {
    events,
    async connect() {
      events.push("connect");
      return {
        async query(sql: string, params?: (string | number)[]) {
          events.push(sql);
          if (sql === journal) assert.deepEqual(params, [migration.hash, migration.folderMillis]);
          if (failOn.includes(sql)) throw new Error(`failed ${sql}`);
        },
        release(discard?: boolean) {
          events.push(discard ? "discard" : "release");
        },
      };
    },
  };
}

test("ordinary migration uses one client for all statements, journal and commit", async () => {
  const pool = recordingPool();
  const sql = ["SELECT 'ALTER TYPE feedback_stage ADD VALUE'", "SELECT 2"];
  await runMigration(pool, { ...migration, sql: [sql[0], "  ", sql[1]] });
  assert.deepEqual(pool.events, ["connect", "BEGIN", ...sql, journal, "COMMIT", "release"]);
});

test("statement and journal failures roll back on the same client and release it", async () => {
  const sql = ["SELECT 1", "SELECT 2"];
  for (const failure of [sql[1], journal, "COMMIT"]) {
    const pool = recordingPool(failure);
    await assert.rejects(runMigration(pool, { ...migration, sql }), { message: `failed ${failure}` });
    const commands = ["BEGIN", ...sql, journal, "COMMIT"];
    assert.deepEqual(pool.events, ["connect", ...commands.slice(0, commands.indexOf(failure) + 1), "ROLLBACK", "release"]);
  }
  const pool = recordingPool(sql[0], "ROLLBACK");
  await assert.rejects(runMigration(pool, { ...migration, sql }), AggregateError);
  assert.deepEqual(pool.events, ["connect", "BEGIN", sql[0], "ROLLBACK", "discard"]);
});

test("enum migration autocommits retry-safe additions before the next transactional file", async () => {
  const pool = recordingPool();
  const addition = `-- expand\nALTER TYPE "public"."feedback_stage"\nADD VALUE 'triage' BEFORE 'open';`;
  const guarded = "alter type feedback_stage add value if not exists 'open';";
  const usage = "SELECT 'triage'::feedback_stage";
  await runMigration(pool, { ...migration, sql: [addition, guarded] });
  await runMigration(pool, { ...migration, sql: [usage] });
  assert.deepEqual(pool.events, [
    "connect", addition.replace("ADD VALUE", "ADD VALUE IF NOT EXISTS"), guarded, journal, "release",
    "connect", "BEGIN", usage, journal, "COMMIT", "release",
  ]);
});

test("explicit nontransactional migration journals only complete runs and never rolls back", async () => {
  const sql = ["-- orf-no-transaction\nSELECT 1", "SELECT 2"];
  const pool = recordingPool();
  await runMigration(pool, { ...migration, sql });
  assert.deepEqual(pool.events, ["connect", ...sql, journal, "release"]);
  const failing = recordingPool(sql[1]);
  await assert.rejects(runMigration(failing, { ...migration, sql }), /failed SELECT 2/);
  assert.deepEqual(failing.events, ["connect", ...sql, "release"]);
});
