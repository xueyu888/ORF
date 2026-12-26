import { sql } from "drizzle-orm";
import { boolean, check, index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { chatChannels, chatMessages } from "./chat";
import { teams, users } from "./usersAndTeams";

export const gitLabIssueSyncRules = pgTable("gitlab_issue_sync_rules", {
  id: text("id").primaryKey(),
  teamId: text("team_id").notNull().references(() => teams.id, { onDelete: "cascade" }),
  gitlabInstanceKey: text("gitlab_instance_key").notNull(),
  scope: text("scope").$type<"group" | "project">().notNull(),
  gitlabGroupPath: text("gitlab_group_path").notNull(),
  gitlabProjectId: text("gitlab_project_id"),
  gitlabProjectPath: text("gitlab_project_path"),
  metadataMode: text("metadata_mode").$type<"minimal" | "full">().notNull().default("minimal"),
  enabled: boolean("enabled").notNull().default(true),
  createdByUserId: text("created_by_user_id"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, t => [
  check("gitlab_issue_sync_rules_scope_check", sql`${t.scope} in ('project','group')`),
  check("gitlab_issue_sync_rules_metadata_mode_check", sql`${t.metadataMode} in ('minimal','full')`),
  index("gitlab_issue_rules_instance_idx").on(t.gitlabInstanceKey, t.teamId),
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
