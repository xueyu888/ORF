import { sql } from "drizzle-orm";
import { boolean, check, date, doublePrecision, index, integer, jsonb, numeric, pgTable, real, serial, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import type {
  BountySource,
  ChallengeApplication,
  LootResultClaim,
  ObjectiveAcceptedResult,
  ObjectiveAlignmentRequestKind,
  ObjectiveAlignmentRequestStatus,
  ObjectiveFlowStatus,
  ObjectiveSettlementRecordKind,
  ObjectiveTrialReviewStatus,
  OrfStage,
  ResultAcceptedResult,
} from "@orf/contracts/types/orf";
import {
  evidenceTypeEnum,
  metricDirectionEnum,
  priorityEnum,
  taskStatusEnum,
  uncertaintyLevelEnum,
  workStatusEnum,
} from "./enums";
import { projects, teams, users } from "./usersAndTeams";

export const objectives = pgTable("objectives", {
  id: text("id").primaryKey(),
  teamId: text("team_id")
    .notNull()
    .references(() => teams.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  description: text("description").notNull(),
  whyItMatters: text("why_it_matters").notNull(),
  projectId: text("project_id").references(() => projects.id, { onDelete: "set null" }),
  cycle: text("cycle").notNull(),
  stage: text("stage").$type<OrfStage>().notNull().default("goalSetting"),
  flowStatus: text("flow_status").$type<ObjectiveFlowStatus>().notNull().default("candidate"),
  status: workStatusEnum("status").notNull(),
  confidence: integer("confidence").notNull(),
  progress: integer("progress").notNull(),
  boundary: text("boundary").notNull(),
  successDefinition: text("success_definition").notNull(),
  finalDueAt: date("final_due_at", { mode: "string" }).notNull().default(sql`(CURRENT_DATE + INTERVAL '14 day')`),
  challengers: jsonb("challengers").$type<string[]>().notNull().default([]),
  challengerUserIds: jsonb("challenger_user_ids").$type<string[]>().notNull().default([]),
  assignedChallengers: jsonb("assigned_challengers").$type<string[]>().notNull().default([]),
  assignedChallengerUserIds: jsonb("assigned_challenger_user_ids").$type<string[]>().notNull().default([]),
  challengeApplications: jsonb("challenge_applications").$type<ChallengeApplication[]>().notNull().default([]),
  acceptedAt: timestamp("accepted_at", { mode: "string", withTimezone: true }),
  confirmationDueAt: timestamp("confirmation_due_at", { mode: "string", withTimezone: true }),
  confirmedAt: timestamp("confirmed_at", { mode: "string", withTimezone: true }),
  lootSubmittedAt: timestamp("loot_submitted_at", { mode: "string", withTimezone: true }),
  acceptedResult: text("accepted_result").$type<ObjectiveAcceptedResult>(),
  completionMultiplier: real("completion_multiplier"),
  objectiveBasePoints: numeric("objective_base_points", { precision: 12, scale: 2, mode: "number" }).notNull().default(0),
  objectiveSettlementPoints: doublePrecision("objective_settlement_points"),
  publishedAt: date("published_at", { mode: "string" }),
  createdAt: date("created_at", { mode: "string" }).notNull(),
  updatedAt: date("updated_at", { mode: "string" }).notNull(),
  createdBy: uuid("created_by").references(() => users.id),
  updatedBy: uuid("updated_by").references(() => users.id),
});

export const objectiveLoot = pgTable("objective_loot", {
  id: text("id").primaryKey(),
  teamId: text("team_id")
    .notNull()
    .references(() => teams.id, { onDelete: "cascade" }),
  objectiveId: text("objective_id")
    .notNull()
    .references(() => objectives.id, { onDelete: "cascade" }),
  submittedBy: text("submitted_by").notNull(),
  submittedByUserId: uuid("submitted_by_user_id").notNull().references(() => users.id),
  body: text("body").notNull(),
  resultClaims: jsonb("result_claims").$type<LootResultClaim[]>().notNull().default([]),
  selfTestReportUrl: text("self_test_report_url"),
  selfTestReportBody: text("self_test_report_body"),
  submittedAt: timestamp("submitted_at", { mode: "string", withTimezone: true }).notNull(),
});

export const objectiveTrialReviews = pgTable(
  "objective_trial_reviews",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    objectiveId: text("objective_id")
      .notNull()
      .references(() => objectives.id, { onDelete: "cascade" }),
    requestedBy: text("requested_by").notNull(),
    requestedByUserId: uuid("requested_by_user_id").notNull().references(() => users.id),
    body: text("body").notNull(),
    resultClaims: jsonb("result_claims").$type<LootResultClaim[]>().notNull().default([]),
    selfTestReportBody: text("self_test_report_body"),
    status: text("status").$type<ObjectiveTrialReviewStatus>().notNull().default("requested"),
    commanderFeedback: text("commander_feedback"),
    reviewedBy: text("reviewed_by"),
    reviewedByUserId: uuid("reviewed_by_user_id").references(() => users.id),
    reviewedAt: timestamp("reviewed_at", { mode: "string", withTimezone: true }),
    requestedAt: timestamp("requested_at", { mode: "string", withTimezone: true }).notNull(),
  },
  (table) => ({
    objectiveOnce: uniqueIndex("objective_trial_reviews_objective_once_idx").on(table.objectiveId),
  }),
);

export const objectiveAlignmentRequests = pgTable(
  "objective_alignment_requests",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    objectiveId: text("objective_id")
      .notNull()
      .references(() => objectives.id, { onDelete: "cascade" }),
    kind: text("kind").$type<ObjectiveAlignmentRequestKind>().notNull(),
    requestedBy: text("requested_by").notNull(),
    requestedByUserId: uuid("requested_by_user_id").notNull().references(() => users.id),
    status: text("status").$type<ObjectiveAlignmentRequestStatus>().notNull().default("requested"),
    proposedAt: timestamp("proposed_at", { mode: "string", withTimezone: true }).notNull(),
    scheduledAt: timestamp("scheduled_at", { mode: "string", withTimezone: true }),
    meetingRoom: text("meeting_room"),
    note: text("note"),
    confirmationDueAt: timestamp("confirmation_due_at", { mode: "string", withTimezone: true }),
    commanderFeedback: text("commander_feedback"),
    reviewedBy: text("reviewed_by"),
    reviewedByUserId: uuid("reviewed_by_user_id").references(() => users.id),
    reviewedAt: timestamp("reviewed_at", { mode: "string", withTimezone: true }),
  },
  (table) => ({
    objectiveKindStatus: index("objective_alignment_requests_objective_kind_status_idx").on(table.objectiveId, table.kind, table.status),
    teamProposedAt: index("objective_alignment_requests_team_proposed_at_idx").on(table.teamId, table.proposedAt),
  }),
);

export const objectiveAcceptanceReviews = pgTable(
  "objective_acceptance_reviews",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    objectiveId: text("objective_id")
      .notNull()
      .references(() => objectives.id, { onDelete: "cascade" }),
    lootId: text("loot_id")
      .notNull()
      .references(() => objectiveLoot.id, { onDelete: "cascade" }),
    reviewerUserId: uuid("reviewer_user_id").notNull().references(() => users.id),
    acceptedResult: text("accepted_result").$type<ObjectiveAcceptedResult>().notNull(),
    resultReviews: jsonb("result_reviews").$type<Array<{ resultId: string; acceptedResult: ResultAcceptedResult }>>().notNull().default([]),
    reason: text("reason"),
    reviewedAt: timestamp("reviewed_at", { mode: "string", withTimezone: true }).notNull(),
  },
  (table) => ({
    objectiveReviewedAt: index("objective_acceptance_reviews_objective_reviewed_at_idx").on(table.objectiveId, table.reviewedAt),
    teamReviewedAt: index("objective_acceptance_reviews_team_reviewed_at_idx").on(table.teamId, table.reviewedAt),
  }),
);

export const objectiveSettlementEvents = pgTable(
  "objective_settlement_events",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    objectiveId: text("objective_id")
      .notNull()
      .references(() => objectives.id, { onDelete: "cascade" }),
    kind: text("kind").$type<ObjectiveSettlementRecordKind>().notNull(),
    lootId: text("loot_id").references(() => objectiveLoot.id, { onDelete: "set null" }),
    basePoints: doublePrecision("base_points").notNull(),
    multiplier: real("multiplier").notNull(),
    settlementPoints: doublePrecision("settlement_points").notNull(),
    reason: text("reason").notNull(),
    createdByUserId: uuid("created_by_user_id").notNull().references(() => users.id),
    achievementStart: date("achievement_start", { mode: "string" }),
    achievementEnd: date("achievement_end", { mode: "string" }),
    createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
  },
  (table) => ({
    achievementPeriodCheck: check("objective_settlement_events_achievement_period_check", sql`(${table.achievementStart} IS NULL AND ${table.achievementEnd} IS NULL) OR (${table.achievementStart} IS NOT NULL AND ${table.achievementEnd} IS NOT NULL AND ${table.achievementStart} <= ${table.achievementEnd})`),
    objectiveKind: uniqueIndex("objective_settlement_events_objective_kind_idx").on(table.objectiveId, table.kind),
    teamCreatedAt: index("objective_settlement_events_team_created_at_idx").on(table.teamId, table.createdAt),
  }),
);

export const settlementPeriodCorrections = pgTable("settlement_period_corrections", {
  id: text("id").primaryKey(),
  settlementEventId: text("settlement_event_id").notNull().references(() => objectiveSettlementEvents.id),
  oldStart: date("old_start", { mode: "string" }),
  oldEnd: date("old_end", { mode: "string" }),
  newStart: date("new_start", { mode: "string" }).notNull(),
  newEnd: date("new_end", { mode: "string" }).notNull(),
  reason: text("reason").notNull(),
  actorUserId: uuid("actor_user_id").notNull().references(() => users.id),
  createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
}, table => ({ periodOrder: check("settlement_period_corrections_check", sql`${table.newStart} <= ${table.newEnd}`) }));

export const pointLedger = pgTable("point_ledger", {
  id: text("id").primaryKey(),
  teamId: text("team_id")
    .notNull()
    .references(() => teams.id, { onDelete: "cascade" }),
  objectiveId: text("objective_id")
    .notNull()
    .references(() => objectives.id, { onDelete: "cascade" }),
  settlementEventId: text("settlement_event_id").references(() => objectiveSettlementEvents.id, { onDelete: "set null" }),
  userId: uuid("user_id").notNull().references(() => users.id),
  memberName: text("member_name").notNull(),
  points: doublePrecision("points").notNull(),
  reason: text("reason").notNull(),
  createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
});

export const results = pgTable("results", {
  id: text("id").primaryKey(),
  teamId: text("team_id")
    .notNull()
    .references(() => teams.id, { onDelete: "cascade" }),
  objectiveId: text("objective_id")
    .notNull()
    .references(() => objectives.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  detail: text("detail").notNull(),
  uncertaintyLevel: uncertaintyLevelEnum("uncertainty_level"),
  baseline: real("baseline").notNull(),
  current: real("current").notNull(),
  target: real("target").notNull(),
  unit: text("unit").notNull(),
  direction: metricDirectionEnum("direction").notNull(),
  status: workStatusEnum("status").notNull(),
  confidence: integer("confidence").notNull(),
  source: text("source").$type<BountySource>().notNull().default("managerDefined"),
  definer: text("definer").notNull().default(""),
  definerUserId: uuid("definer_user_id").notNull().references(() => users.id),
  uncertaintyScore: integer("uncertainty_score").notNull().default(0),
  executionCompleted: boolean("execution_completed").notNull().default(false),
  acceptedResult: text("accepted_result").$type<ResultAcceptedResult>().notNull().default("unreviewed"),
  reviewCadence: text("review_cadence").notNull(),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: date("created_at", { mode: "string" }).notNull(),
  updatedAt: date("updated_at", { mode: "string" }).notNull(),
  createdBy: uuid("created_by").references(() => users.id),
  updatedBy: uuid("updated_by").references(() => users.id),
});

export const resultTrendPoints = pgTable("result_trend_points", {
  id: serial("id").primaryKey(),
  resultId: text("result_id")
    .notNull()
    .references(() => results.id, { onDelete: "cascade" }),
  date: text("date").notNull(),
  value: real("value").notNull(),
  sortOrder: integer("sort_order").notNull(),
});

export const tasks = pgTable("tasks", {
  id: text("id").primaryKey(),
  teamId: text("team_id")
    .notNull()
    .references(() => teams.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  description: text("description").notNull(),
  status: taskStatusEnum("status").notNull(),
  priority: priorityEnum("priority").notNull(),
  assignee: text("assignee").notNull(),
  assigneeUserId: uuid("assignee_user_id").notNull().references(() => users.id),
  linkedObjectiveId: text("linked_objective_id")
    .notNull()
    .references(() => objectives.id, { onDelete: "cascade" }),
  dueDate: date("due_date", { mode: "string" }).notNull(),
  tags: jsonb("tags").$type<string[]>().notNull(),
  createdAt: date("created_at", { mode: "string" }).notNull(),
  updatedAt: date("updated_at", { mode: "string" }).notNull(),
  sortOrder: integer("sort_order").notNull().default(0),
  createdBy: uuid("created_by").references(() => users.id),
  updatedBy: uuid("updated_by").references(() => users.id),
  definitionContributorUserIds: jsonb("definition_contributor_user_ids").$type<string[]>().notNull().default([]),
});

export const taskChecklistItems = pgTable("task_checklist_items", {
  id: text("id").primaryKey(),
  taskId: text("task_id")
    .notNull()
    .references(() => tasks.id, { onDelete: "cascade" }),
  label: text("label").notNull(),
  done: boolean("done").notNull(),
  sortOrder: integer("sort_order").notNull(),
  updatedAt: date("updated_at", { mode: "string" }).notNull(),
});

export const evidence = pgTable("evidence", {
  id: text("id").primaryKey(),
  teamId: text("team_id")
    .notNull()
    .references(() => teams.id, { onDelete: "cascade" }),
  type: evidenceTypeEnum("type").notNull(),
  title: text("title").notNull(),
  summary: text("summary").notNull(),
  source: text("source").notNull(),
  date: date("date", { mode: "string" }).notNull(),
  owner: text("owner").notNull(),
  ownerUserId: uuid("owner_user_id").notNull().references(() => users.id),
  linkedResultId: text("linked_result_id")
    .notNull()
    .references(() => results.id, { onDelete: "cascade" }),
  createdBy: uuid("created_by").references(() => users.id),
  updatedBy: uuid("updated_by").references(() => users.id),
});
