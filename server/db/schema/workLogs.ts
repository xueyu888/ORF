import { sql } from "drizzle-orm";
import { boolean, check, date, index, integer, jsonb, pgTable, primaryKey, real, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import type {
  WorkLogClassificationDecisionOperation,
  WorkLogClassificationKind,
  WorkLogClassificationSuggestionKind,
  WorkLogReminderStatus,
} from "@orf/contracts/types/orf";
import { notificationEvents } from "./notifications";
import { objectives } from "./objectives";
import { teams, users } from "./usersAndTeams";

// External key only. The registered issue provider owns reference lookup and validation.
const issueKeys = pgTable("feedback", { id: text("id").notNull() });

export const workLogCategories = pgTable(
  "work_log_categories",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    normalizedName: text("normalized_name").notNull(),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { mode: "string", withTimezone: true }).notNull(),
  },
  (table) => ({
    teamName: uniqueIndex("work_log_categories_team_name_idx").on(table.teamId, table.normalizedName),
  }),
);

export const workLogEntries = pgTable(
  "work_log_entries",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    authorUserId: uuid("author_user_id")
      .notNull()
      .references(() => users.id),
    authorNameSnapshot: text("author_name_snapshot").notNull(),
    workDate: date("work_date", { mode: "string" }).notNull(),
    issueId: text("issue_id").references(() => issueKeys.id, { onDelete: "set null" }),
    issueKeySnapshot: text("issue_key_snapshot"),
    issueTitleSnapshot: text("issue_title_snapshot"),
    objectiveId: text("objective_id").references(() => objectives.id, { onDelete: "set null" }),
    objectiveIdSnapshot: text("objective_id_snapshot"),
    objectiveTitleSnapshot: text("objective_title_snapshot"),
    categoryId: text("category_id").references(() => workLogCategories.id, { onDelete: "set null" }),
    categoryIdSnapshot: text("category_id_snapshot"),
    categoryNameSnapshot: text("category_name_snapshot"),
    bodyMarkdown: text("body_markdown").notNull(),
    remainingEstimatePercent: integer("remaining_estimate_percent"),
    durationMinutes: integer("duration_minutes"),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { mode: "string", withTimezone: true }).notNull(),
  },
  (table) => ({
    authorDate: index("work_log_entries_author_date_idx").on(table.teamId, table.authorUserId, table.workDate),
    teamDate: index("work_log_entries_team_date_idx").on(table.teamId, table.workDate),
    issue: index("work_log_entries_issue_idx").on(table.teamId, table.issueId),
    objective: index("work_log_entries_objective_snapshot_idx").on(table.teamId, table.objectiveIdSnapshot),
    category: index("work_log_entries_category_snapshot_idx").on(table.teamId, table.categoryIdSnapshot),
  }),
);

export const workLogClassificationDecisions = pgTable(
  "work_log_classification_decisions",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    entryId: text("entry_id")
      .notNull()
      .references(() => workLogEntries.id, { onDelete: "cascade" }),
    operation: text("operation").$type<WorkLogClassificationDecisionOperation>().notNull(),
    suggestedKind: text("suggested_kind").$type<WorkLogClassificationSuggestionKind>().notNull(),
    suggestedTargetId: text("suggested_target_id"),
    suggestedTargetName: text("suggested_target_name").notNull(),
    suggestedConfidence: real("suggested_confidence").notNull(),
    suggestedReason: text("suggested_reason"),
    bodyMarkdownSnapshot: text("body_markdown_snapshot").notNull(),
    selectedKind: text("selected_kind").$type<WorkLogClassificationKind>().notNull(),
    selectedTargetId: text("selected_target_id"),
    selectedTargetName: text("selected_target_name").notNull(),
    isMatch: boolean("is_match").notNull(),
    createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
  },
  (table) => ({
    operation: check("work_log_classification_decisions_operation_check", sql`${table.operation} IN ('create', 'update')`),
    suggestedKind: check("work_log_classification_decisions_suggested_kind_check", sql`${table.suggestedKind} IN ('objective', 'category', 'newCategory', 'uncategorized')`),
    suggestedConfidence: check("work_log_classification_decisions_confidence_check", sql`${table.suggestedConfidence} >= 0 AND ${table.suggestedConfidence} <= 1`),
    selectedKind: check("work_log_classification_decisions_selected_kind_check", sql`${table.selectedKind} IN ('objective', 'category', 'uncategorized')`),
    teamCreated: index("work_log_classification_decisions_team_created_idx").on(table.teamId, table.createdAt),
    entryCreated: index("work_log_classification_decisions_entry_created_idx").on(table.entryId, table.createdAt),
  }),
);

export const workLogReminderStates = pgTable(
  "work_log_reminder_states",
  {
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    status: text("status").$type<WorkLogReminderStatus>().notNull(),
    windowStartDate: date("window_start_date", { mode: "string" }).notNull(),
    windowEndDate: date("window_end_date", { mode: "string" }).notNull(),
    requiredDates: jsonb("required_dates").$type<string[]>().notNull().default([]),
    missingDates: jsonb("missing_dates").$type<string[]>().notNull().default([]),
    lastRemindedAt: timestamp("last_reminded_at", { mode: "string", withTimezone: true }),
    nextRemindAt: timestamp("next_remind_at", { mode: "string", withTimezone: true }),
    snoozeCount: integer("snooze_count").notNull().default(0),
    notificationEventId: text("notification_event_id").references(() => notificationEvents.id, { onDelete: "set null" }),
    resolvedAt: timestamp("resolved_at", { mode: "string", withTimezone: true }),
    createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { mode: "string", withTimezone: true }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.teamId, table.userId] }),
    statusNextRemindAt: index("work_log_reminder_states_status_next_remind_at_idx").on(table.status, table.nextRemindAt),
    notificationEvent: index("work_log_reminder_states_notification_event_idx").on(table.notificationEventId),
  }),
);
