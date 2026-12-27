import { sql } from "drizzle-orm";
import { boolean, check, foreignKey, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { chatChannels, chatMessages } from "./chat";
import { projects, teams, users } from "./usersAndTeams";

export const projectGitLabRepositories = pgTable("project_gitlab_repositories", {
  teamId: text("team_id").notNull().references(() => teams.id, { onDelete: "cascade" }),
  instanceKey: text("instance_key").notNull(),
  gitlabProjectId: text("gitlab_project_id").notNull(),
  projectId: text("project_id").notNull(),
  gitlabProjectPath: text("gitlab_project_path").notNull().default(""),
  gitlabProjectUrl: text("gitlab_project_url").notNull().default(""),
  lastSyncedAt: timestamp("last_synced_at", { mode: "string", withTimezone: true }),
  lastSyncError: text("last_sync_error"),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
  updatedAt: timestamp("updated_at", { mode: "string", withTimezone: true }).notNull(),
}, (table) => [
  primaryKey({
    name: "project_gitlab_repositories_pk",
    columns: [table.teamId, table.instanceKey, table.gitlabProjectId],
  }),
  foreignKey({
    name: "project_gitlab_repositories_project_fk",
    columns: [table.teamId, table.projectId],
    foreignColumns: [projects.teamId, projects.id],
  }).onDelete("restrict"),
  index("project_gitlab_repositories_project_idx").on(table.teamId, table.projectId),
]);

export const gitLabUserMappings = pgTable("gitlab_user_mappings", {
  teamId: text("team_id").notNull().references(() => teams.id, { onDelete: "cascade" }),
  instanceKey: text("instance_key").notNull(),
  gitlabUserId: integer("gitlab_user_id").notNull(),
  gitlabUsername: text("gitlab_username").notNull().default(""),
  gitlabName: text("gitlab_name").notNull().default(""),
  gitlabEmail: text("gitlab_email").notNull().default(""),
  orfUserId: uuid("orf_user_id").references(() => users.id, { onDelete: "set null" }),
  matchMethod: text("match_method").$type<"manual" | "email" | "name" | "unmatched">().notNull(),
  createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
  updatedAt: timestamp("updated_at", { mode: "string", withTimezone: true }).notNull(),
}, (table) => [
  primaryKey({
    name: "gitlab_user_mappings_pk",
    columns: [table.teamId, table.instanceKey, table.gitlabUserId],
  }),
  check("gitlab_user_mappings_match_method_check", sql`${table.matchMethod} in ('manual','email','name','unmatched')`),
  uniqueIndex("gitlab_user_mappings_unique_orf_user_idx")
    .on(table.teamId, table.instanceKey, table.orfUserId)
    .where(sql`${table.orfUserId} is not null`),
]);

export const gitLabOrfChannelSubscriptions = pgTable(
  "gitlab_orf_channel_subscriptions",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    chatChannelId: text("chat_channel_id")
      .notNull()
      .references(() => chatChannels.id, { onDelete: "cascade" }),
    gitlabGroupPath: text("gitlab_group_path").notNull(),
    gitlabProjectId: text("gitlab_project_id"),
    gitlabProjectPath: text("gitlab_project_path"),
    gitlabProjectUrl: text("gitlab_project_url").notNull().default(""),
    eventTypes: jsonb("event_types").$type<string[]>().notNull().default(sql`'["push","tag_push","merge_request","issue","pipeline"]'::jsonb`),
    enabled: boolean("enabled").notNull().default(true),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { mode: "string", withTimezone: true }).notNull(),
  },
  (table) => ({
    channel: index("gitlab_orf_channel_subscriptions_channel_idx").on(table.teamId, table.chatChannelId),
    project: index("gitlab_orf_channel_subscriptions_project_idx").on(table.teamId, table.gitlabProjectId),
    enabled: index("gitlab_orf_channel_subscriptions_enabled_idx").on(table.teamId, table.enabled),
    groupUnique: uniqueIndex("gitlab_orf_channel_subscriptions_group_unique")
      .on(table.teamId, table.chatChannelId, table.gitlabGroupPath)
      .where(sql`gitlab_project_id IS NULL`),
    projectUnique: uniqueIndex("gitlab_orf_channel_subscriptions_project_unique")
      .on(table.teamId, table.chatChannelId, table.gitlabProjectId)
      .where(sql`gitlab_project_id IS NOT NULL`),
  }),
);

export const gitLabOrfEventDeliveries = pgTable(
  "gitlab_orf_event_deliveries",
  {
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    externalEventKey: text("external_event_key").notNull(),
    subscriptionId: text("subscription_id").references(() => gitLabOrfChannelSubscriptions.id, { onDelete: "set null" }),
    gitlabProjectId: text("gitlab_project_id").notNull(),
    gitlabProjectPath: text("gitlab_project_path").notNull().default(""),
    gitlabProjectUrl: text("gitlab_project_url").notNull().default(""),
    eventType: text("event_type").notNull(),
    chatChannelId: text("chat_channel_id").references(() => chatChannels.id, { onDelete: "set null" }),
    chatMessageId: text("chat_message_id").references(() => chatMessages.id, { onDelete: "set null" }),
    status: text("status").$type<"reserved" | "delivered" | "failed" | "ignored">().notNull(),
    error: text("error"),
    receivedAt: timestamp("received_at", { mode: "string", withTimezone: true }).notNull(),
    deliveredAt: timestamp("delivered_at", { mode: "string", withTimezone: true }),
    updatedAt: timestamp("updated_at", { mode: "string", withTimezone: true }).notNull(),
  },
  (table) => ({
    channelEventUnique: uniqueIndex("gitlab_orf_event_deliveries_channel_event_unique").on(table.teamId, table.chatChannelId, table.externalEventKey),
    subscription: index("gitlab_orf_event_deliveries_subscription_idx").on(table.subscriptionId, table.receivedAt),
    project: index("gitlab_orf_event_deliveries_project_idx").on(table.teamId, table.gitlabProjectId, table.receivedAt),
    status: index("gitlab_orf_event_deliveries_status_idx").on(table.teamId, table.status, table.updatedAt),
  }),
);

export const gitlabWebhookDeliveries = pgTable(
  "gitlab_webhook_deliveries",
  {
    id: text("id").primaryKey(),
    deliveryKey: text("delivery_key").unique(),
    eventKind: text("event_kind").notNull(),
    instanceKey: text("instance_key").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    status: text("status").$type<"pending" | "processing" | "done" | "failed">().notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { mode: "string", withTimezone: true }).notNull().defaultNow(),
    leaseUntil: timestamp("lease_until", { mode: "string", withTimezone: true }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "string", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    statusCheck: check("gitlab_webhook_deliveries_status_check", sql`${table.status} in ('pending','processing','done','failed')`),
    pendingIdx: index("gitlab_webhook_deliveries_pending_idx")
      .on(table.status, table.nextAttemptAt)
      .where(sql`${table.status} in ('pending','failed')`),
  }),
);

export const gitHubOrfChatDeliveries = pgTable(
  "github_orf_chat_deliveries",
  {
    deliveryKey: text("delivery_key").primaryKey(),
    repository: text("repository").notNull(),
    eventType: text("event_type").$type<"push" | "issue" | "issues-snapshot">().notNull(),
    subject: text("subject").notNull(),
    externalId: text("external_id").notNull(),
    channelId: text("channel_id")
      .notNull()
      .references(() => chatChannels.id, { onDelete: "cascade" }),
    source: text("source").$type<"webhook" | "api-poll" | "git-poll">().notNull(),
    status: text("status").$type<"reserved" | "delivered" | "failed">().notNull().default("reserved"),
    chatMessageId: text("chat_message_id").references(() => chatMessages.id, { onDelete: "set null" }),
    error: text("error"),
    createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "string", withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    repositoryEvent: index("github_orf_chat_deliveries_repo_event_idx").on(table.repository, table.eventType, table.subject, table.createdAt),
    status: index("github_orf_chat_deliveries_status_idx").on(table.status, table.updatedAt),
  }),
);
