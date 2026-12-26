import { sql } from "drizzle-orm";
import { check, index, numeric, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { POINT_GRADE_VALUES, type PointGrade } from "@orf/contracts/domain/pointsLeaderboard";
import { teams, users } from "./usersAndTeams";

export const pointRecords = pgTable("point_records", {
  id: text("id").primaryKey(),
  teamId: text("team_id").notNull().references(() => teams.id, { onDelete: "cascade" }),
  billingMonth: text("billing_month").notNull(),
  sourceKind: text("source_kind").$type<"issue" | "special">().notNull(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "restrict" }),
  // The cross-module FK (ON DELETE SET NULL) lives in 0108. Feedback owns its schema.
  issueId: text("issue_id"),
  issueKeySnapshot: text("issue_key_snapshot"),
  issueTitleSnapshot: text("issue_title_snapshot"),
  specialCategory: text("special_category"),
  grade: text("grade").$type<PointGrade>(),
  points: numeric("points", { precision: 12, scale: 2, mode: "number" }).notNull(),
  note: text("note").notNull().default(""),
  createdBy: uuid("created_by").notNull().references(() => users.id, { onDelete: "restrict" }),
  updatedBy: uuid("updated_by").notNull().references(() => users.id, { onDelete: "restrict" }),
  createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
  updatedAt: timestamp("updated_at", { mode: "string", withTimezone: true }).notNull(),
}, t => [
  check("point_records_billing_month_check", sql`${t.billingMonth} ~ '^\\d{4}-(0[1-9]|1[0-2])$'`),
  check("point_records_source_kind_check", sql`${t.sourceKind} IN ('issue', 'special')`),
  check("point_records_grade_check", sql`${t.grade} IS NULL OR ${t.grade} IN (${sql.raw(POINT_GRADE_VALUES.map(g => `'${g}'`).join(","))})`),
  check("point_records_points_check", sql`${t.points} <> 0`),
  check("point_records_shape_check", sql`
    (${t.sourceKind} = 'issue' AND ${t.specialCategory} IS NULL AND (${t.issueId} IS NOT NULL OR ${t.issueKeySnapshot} IS NOT NULL))
    OR (${t.sourceKind} = 'special' AND ${t.issueId} IS NULL AND ${t.issueKeySnapshot} IS NULL
        AND ${t.issueTitleSnapshot} IS NULL AND ${t.specialCategory} IS NOT NULL AND btrim(${t.specialCategory}) <> '')`),
  index("point_records_team_month_idx").on(t.teamId, t.billingMonth),
  index("point_records_team_issue_idx").on(t.teamId, t.issueId).where(sql`${t.issueId} IS NOT NULL`),
  index("point_records_team_user_month_idx").on(t.teamId, t.userId, t.billingMonth),
]);
