import { sql } from "drizzle-orm";
import { check, date, foreignKey, integer, unique, index, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import type { ProjectDetails, ProjectUpdate, UserStatus } from "@orf/contracts/types/orf";
import { teamRoleEnum } from "./enums";

export const teams = pgTable("teams", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  createdAt: date("created_at", { mode: "string" }).notNull(),
});

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey(),
    name: text("name").notNull(),
    email: text("email"),
    oryIdentityId: text("ory_identity_id"),
    status: text("status").$type<UserStatus>().notNull().default("active"),
    createdAt: date("created_at", { mode: "string" }).notNull(),
    lastOnlineAt: timestamp("last_online_at", { mode: "string", withTimezone: true }),
    avatarObjectKey: text("avatar_object_key"),
    avatarMimeType: text("avatar_mime_type"),
    avatarUpdatedAt: timestamp("avatar_updated_at", { mode: "string", withTimezone: true }),
  },
  (table) => ({
    oryIdentityIdUnique: uniqueIndex("users_ory_identity_id_unique").on(table.oryIdentityId),
  }),
);

export const teamMembers = pgTable(
  "team_members",
  {
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: teamRoleEnum("role").notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.teamId, table.userId] }),
  }),
);

export const rolePermissions = pgTable(
  "role_permissions",
  {
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    role: teamRoleEnum("role").notNull(),
    stage: text("stage").notNull(),
    resource: text("resource").notNull(),
    actions: jsonb("actions").$type<string[]>().notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.teamId, table.role, table.stage, table.resource] }),
  }),
);

export const projects = pgTable(
  "projects",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id").notNull(),
    name: text("name").notNull(),
    summary: text("summary").notNull().default(""),
    status: text("status").$type<ProjectDetails["status"]>().notNull().default("active"),
    leadUserId: uuid("lead_user_id").references(() => users.id, { onDelete: "set null" }),
    targetDate: date("target_date", { mode: "string" }),
    archivedAt: timestamp("archived_at", { mode: "string", withTimezone: true }),
    createdAt: date("created_at", { mode: "string" }).notNull(),
    updatedAt: date("updated_at", { mode: "string" }).notNull(),
    createdBy: uuid("created_by"),
    updatedBy: uuid("updated_by"),
  },
  (table) => ({
    teamIdUnique: unique("projects_team_id_unique").on(table.teamId, table.id),
    teamNameUnique: uniqueIndex("projects_team_name_unique").on(table.teamId, table.name),
    status: check("projects_status_check", sql`${table.status} IN ('planned', 'active', 'paused', 'completed', 'canceled')`),
  }),
);

export const projectMilestones = pgTable("project_milestones", {
  id: text("id").primaryKey(),
  teamId: text("team_id").notNull(),
  projectId: text("project_id").notNull(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  targetDate: text("target_date"),
  sortOrder: integer("sort_order").notNull().default(0),
  archivedAt: text("archived_at"),
  createdBy: text("created_by"),
  updatedBy: text("updated_by"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, t => [
  foreignKey({ name: "milestone_project_fk", columns: [t.teamId, t.projectId],
    foreignColumns: [projects.teamId, projects.id] }).onDelete("restrict"),
  unique("milestone_team_project_id_unique").on(t.teamId, t.projectId, t.id),
  uniqueIndex("milestone_active_name_unique").on(t.teamId, t.projectId, sql`lower(${t.name})`).where(sql`${t.archivedAt} is null`),
]);

export const projectUpdates = pgTable(
  "project_updates",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id").notNull().references(() => teams.id, { onDelete: "cascade" }),
    projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    authorUserId: uuid("author_user_id").references(() => users.id, { onDelete: "set null" }),
    health: text("health").$type<ProjectUpdate["health"]>().notNull().default("on_track"),
    bodyMarkdown: text("body_markdown").notNull(),
    createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { mode: "string", withTimezone: true }).notNull(),
  },
  (table) => ({
    health: check("project_updates_health_check", sql`${table.health} IN ('on_track', 'at_risk', 'off_track')`),
    projectCreated: index("project_updates_project_created_idx").on(table.teamId, table.projectId, table.createdAt),
  }),
);
