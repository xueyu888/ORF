import { sql } from "drizzle-orm";
import { boolean, check, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import type {
  CommentTargetType,
  NotificationKind,
  NotificationStream,
  NotificationTargetType,
} from "@orf/contracts/types/orf";
import { chatMessages } from "./chat";
import { commentTargetTypeEnum, notificationStreamEnum } from "./enums";
import { teams, users } from "./usersAndTeams";

export const notificationEvents = pgTable(
  "notification_events",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    stream: notificationStreamEnum("stream").$type<NotificationStream>().notNull(),
    actorUserId: uuid("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    actorName: text("actor_name").notNull().default(""),
    kind: text("kind").$type<NotificationKind>().notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    targetType: text("target_type").$type<NotificationTargetType>().notNull(),
    targetId: text("target_id").notNull(),
    targetHref: text("target_href").notNull(),
    replyTargetType: commentTargetTypeEnum("reply_target_type").$type<CommentTargetType>(),
    replyTargetId: text("reply_target_id"),
    sourceEventKey: text("source_event_key"),
    createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
    metadata: jsonb("metadata").$type<Record<string, string>>().notNull().default({}),
  },
  (table) => ({
    streamCreatedAt: index("notification_events_stream_created_at_idx").on(table.teamId, table.stream, table.createdAt),
    teamSourceEventKeyUnique: uniqueIndex("notification_events_team_source_event_key_unique")
      .on(table.teamId, table.sourceEventKey)
      .where(sql`source_event_key IS NOT NULL`),
    target: index("notification_events_target_idx").on(table.teamId, table.targetType, table.targetId),
  }),
);

export const notificationReceipts = pgTable(
  "notification_receipts",
  {
    eventId: text("event_id")
      .notNull()
      .references(() => notificationEvents.id, { onDelete: "cascade" }),
    recipientUserId: uuid("recipient_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    readAt: timestamp("read_at", { mode: "string", withTimezone: true }),
    deliveredAt: timestamp("delivered_at", { mode: "string", withTimezone: true }).notNull(),
    recipientReasons: jsonb("recipient_reasons").$type<string[]>().notNull().default([]),
    deliveryClass: text("delivery_class").$type<"direct" | "mandatory" | "ordinary">().notNull().default("ordinary"),
    attentionLevel: text("attention_level").$type<"action_required" | "normal">().notNull().default("normal"),
  },
  (table) => ({
    attentionLevelCheck: check("notification_receipts_attention_level_check", sql`${table.attentionLevel} IN ('normal', 'action_required')`),
    deliveryClassCheck: check("notification_receipts_delivery_class_check", sql`${table.deliveryClass} IN ('mandatory', 'direct', 'ordinary')`),
    pk: primaryKey({ columns: [table.eventId, table.recipientUserId] }),
    recipientDeliveredAt: index("notification_receipts_recipient_delivered_at_idx").on(table.recipientUserId, table.deliveredAt),
    recipientUnread: index("notification_receipts_recipient_unread_idx").on(table.recipientUserId, table.readAt),
  }),
);

export const notificationDeliveries = pgTable(
  "notification_deliveries",
  {
    id: text("id").primaryKey(),
    eventId: text("event_id")
      .notNull()
      .references(() => notificationEvents.id, { onDelete: "cascade" }),
    recipientUserId: uuid("recipient_user_id").references(() => users.id, { onDelete: "cascade" }),
    channel: text("channel").notNull(),
    status: text("status").notNull().default("pending"),
    destinationId: text("destination_id"),
    messageId: text("message_id").references(() => chatMessages.id, { onDelete: "set null" }),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    nextAttemptAt: timestamp("next_attempt_at", { mode: "string", withTimezone: true }),
    deliveredAt: timestamp("delivered_at", { mode: "string", withTimezone: true }),
    createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { mode: "string", withTimezone: true }).notNull(),
  },
  (table) => ({
    eventChannel: index("notification_deliveries_event_channel_idx").on(table.eventId, table.channel),
    retry: index("notification_deliveries_retry_idx").on(table.channel, table.status, table.nextAttemptAt),
    teamChatOnce: uniqueIndex("notification_deliveries_team_chat_unique")
      .on(table.eventId, table.channel)
      .where(sql`recipient_user_id IS NULL AND destination_id IS NULL`),
    destinationChatOnce: uniqueIndex("notification_deliveries_destination_chat_unique")
      .on(table.eventId, table.channel, table.destinationId)
      .where(sql`recipient_user_id IS NULL AND destination_id IS NOT NULL`),
    destinationRetry: index("notification_deliveries_destination_retry_idx").on(table.channel, table.destinationId, table.status, table.nextAttemptAt),
    userChatOnce: uniqueIndex("notification_deliveries_user_chat_unique")
      .on(table.eventId, table.recipientUserId, table.channel)
      .where(sql`recipient_user_id IS NOT NULL`),
  }),
);

export const pushDevices = pgTable(
  "push_devices",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    platform: text("platform").notNull(),
    tokenHash: text("token_hash").notNull(),
    token: text("token").notNull(),
    appVersion: text("app_version"),
    appBuild: text("app_build"),
    deviceLabel: text("device_label"),
    deviceManufacturer: text("device_manufacturer"),
    deviceModel: text("device_model"),
    osVersion: text("os_version"),
    sdkInt: integer("sdk_int"),
    googlePlayServicesAvailable: boolean("google_play_services_available"),
    notificationPermission: text("notification_permission"),
    lastClientUpdateVersion: text("last_client_update_version"),
    lastClientUpdatePushedAt: timestamp("last_client_update_pushed_at", { mode: "string", withTimezone: true }),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { mode: "string", withTimezone: true }).notNull(),
    lastSeenAt: timestamp("last_seen_at", { mode: "string", withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { mode: "string", withTimezone: true }),
  },
  (table) => ({
    teamUser: index("push_devices_team_user_idx").on(table.teamId, table.userId, table.enabled),
    tokenUnique: uniqueIndex("push_devices_team_platform_token_unique").on(table.teamId, table.platform, table.tokenHash),
    updated: index("push_devices_updated_idx").on(table.updatedAt),
  }),
);

export const pushRegistrationStatuses = pgTable(
  "push_registration_statuses",
  {
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    platform: text("platform").notNull(),
    status: text("status").notNull(),
    reason: text("reason"),
    detail: text("detail"),
    appVersion: text("app_version"),
    appBuild: text("app_build"),
    deviceLabel: text("device_label"),
    deviceManufacturer: text("device_manufacturer"),
    deviceModel: text("device_model"),
    osVersion: text("os_version"),
    sdkInt: integer("sdk_int"),
    googlePlayServicesAvailable: boolean("google_play_services_available"),
    notificationPermission: text("notification_permission"),
    createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { mode: "string", withTimezone: true }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.teamId, table.userId, table.platform] }),
    teamUpdated: index("push_registration_statuses_team_updated_idx").on(table.teamId, table.updatedAt),
  }),
);
