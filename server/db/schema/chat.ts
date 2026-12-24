import { sql } from "drizzle-orm";
import { bigserial, boolean, check, foreignKey, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import type { ChatIntegrationProvider } from "@orf/contracts/domain/chatIntegrationProvider";
import type {
  ChatMessageSource,
  ChatMessageSystemMetadata,
  ChatPollSelectionMode,
  ChatPollVisibility,
  ChatSystemKind,
} from "@orf/contracts/types/orf";
import { chatChannelTypeEnum, chatMemberRoleEnum } from "./enums";
import { driveNodes } from "./drive";
import { projects, teams, users } from "./usersAndTeams";

export const chatChannels = pgTable(
  "chat_channels",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    type: chatChannelTypeEnum("type").notNull(),
    name: text("name"),
    integrationProvider: text("integration_provider").$type<ChatIntegrationProvider>(),
    systemKind: text("system_kind").$type<ChatSystemKind>(),
    systemRecipientUserId: uuid("system_recipient_user_id").references(() => users.id, { onDelete: "cascade" }),
    projectId: text("project_id").references(() => projects.id, { onDelete: "set null" }),
    displayName: text("display_name").notNull(),
    purpose: text("purpose").notNull().default(""),
    header: text("header").notNull().default(""),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    archivedBy: uuid("archived_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { mode: "string", withTimezone: true }).notNull(),
    archivedAt: timestamp("archived_at", { mode: "string", withTimezone: true }),
  },
  (table) => ({
    teamType: index("chat_channels_team_type_idx").on(table.teamId, table.type),
    teamUpdated: index("chat_channels_team_updated_idx").on(table.teamId, table.updatedAt),
    teamNameUnique: uniqueIndex("chat_channels_team_name_unique").on(table.teamId, table.name),
    teamSystemAnnouncementUnique: uniqueIndex("chat_channels_team_system_announcement_unique")
      .on(table.teamId, table.systemKind)
      .where(sql`system_kind = 'teamAnnouncement'`),
    teamSystemPersonalUnique: uniqueIndex("chat_channels_team_system_personal_unique")
      .on(table.teamId, table.systemKind, table.systemRecipientUserId)
      .where(sql`system_kind = 'personalNotification'`),
    project: index("chat_channels_project_idx").on(table.teamId, table.projectId),
  }),
);

export const chatChannelMembers = pgTable(
  "chat_channel_members",
  {
    channelId: text("channel_id")
      .notNull()
      .references(() => chatChannels.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: chatMemberRoleEnum("role").notNull().default("member"),
    favorite: boolean("favorite").notNull().default(false),
    muted: boolean("muted").notNull().default(false),
    manuallyUnread: boolean("manually_unread").notNull().default(false),
    lastViewedAt: timestamp("last_viewed_at", { mode: "string", withTimezone: true }),
    lastReadAt: timestamp("last_read_at", { mode: "string", withTimezone: true }),
    lastReadMessageId: text("last_read_message_id"),
    joinedAt: timestamp("joined_at", { mode: "string", withTimezone: true }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.channelId, table.userId] }),
    user: index("chat_channel_members_user_idx").on(table.userId),
  }),
);

export const chatChannelDriveLinks = pgTable(
  "chat_channel_drive_links",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    channelId: text("channel_id")
      .notNull()
      .references(() => chatChannels.id, { onDelete: "cascade" }),
    nodeId: text("node_id")
      .notNull()
      .references(() => driveNodes.id, { onDelete: "cascade" }),
    label: text("label"),
    isDefaultUploadTarget: boolean("is_default_upload_target").notNull().default(false),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { mode: "string", withTimezone: true }).notNull(),
  },
  (table) => ({
    channelNodeUnique: uniqueIndex("chat_channel_drive_links_channel_node_unique").on(table.channelId, table.nodeId),
    channelDefaultUpload: index("chat_channel_drive_links_channel_default_idx").on(table.channelId, table.isDefaultUploadTarget),
    teamChannel: index("chat_channel_drive_links_team_channel_idx").on(table.teamId, table.channelId),
  }),
);

export const chatMessages = pgTable(
  "chat_messages",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    channelId: text("channel_id")
      .notNull()
      .references(() => chatChannels.id, { onDelete: "cascade" }),
    authorUserId: uuid("author_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    source: text("source").$type<ChatMessageSource>().notNull().default("user"),
    systemMetadata: jsonb("system_metadata").$type<ChatMessageSystemMetadata>().notNull().default({}),
    body: text("body").notNull(),
    rootMessageId: text("root_message_id"),
    parentMessageId: text("parent_message_id"),
    createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { mode: "string", withTimezone: true }).notNull(),
    editedAt: timestamp("edited_at", { mode: "string", withTimezone: true }),
    deletedAt: timestamp("deleted_at", { mode: "string", withTimezone: true }),
    deletedBy: uuid("deleted_by").references(() => users.id, { onDelete: "set null" }),
  },
  (table) => ({
    channelCreated: index("chat_messages_channel_created_idx").on(table.channelId, table.createdAt),
    rootCreated: index("chat_messages_root_created_idx").on(table.rootMessageId, table.createdAt),
    teamCreated: index("chat_messages_team_created_idx").on(table.teamId, table.createdAt),
  }),
);

export const chatPolls = pgTable(
  "chat_polls",
  {
    messageId: text("message_id")
      .primaryKey()
      .references(() => chatMessages.id, { onDelete: "cascade" }),
    selectionMode: text("selection_mode").$type<ChatPollSelectionMode>().notNull(),
    visibility: text("visibility").$type<ChatPollVisibility>().notNull(),
    closedAt: timestamp("closed_at", { mode: "string", withTimezone: true }),
    closedByUserId: uuid("closed_by_user_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { mode: "string", withTimezone: true }).notNull(),
  },
  (table) => ({
    selectionModeCheck: check("chat_polls_selection_mode_check", sql`${table.selectionMode} IN ('single', 'multiple')`),
    visibilityCheck: check("chat_polls_visibility_check", sql`${table.visibility} IN ('named', 'anonymous')`),
  }),
);

export const chatPollOptions = pgTable(
  "chat_poll_options",
  {
    id: text("id").primaryKey(),
    pollMessageId: text("poll_message_id")
      .notNull()
      .references(() => chatPolls.messageId, { onDelete: "cascade" }),
    label: text("label").notNull(),
    position: integer("position").notNull(),
  },
  (table) => ({
    pollPositionUnique: uniqueIndex("chat_poll_options_poll_position_unique").on(table.pollMessageId, table.position),
    pollOptionUnique: uniqueIndex("chat_poll_options_poll_option_unique").on(table.pollMessageId, table.id),
    positionCheck: check("chat_poll_options_position_check", sql`${table.position} >= 0`),
    labelCheck: check("chat_poll_options_label_check", sql`char_length(btrim(${table.label})) BETWEEN 1 AND 80`),
  }),
);

export const chatPollVotes = pgTable(
  "chat_poll_votes",
  {
    pollMessageId: text("poll_message_id").notNull(),
    optionId: text("option_id").notNull(),
    voterUserId: uuid("voter_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { mode: "string", withTimezone: true }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.pollMessageId, table.voterUserId, table.optionId] }),
    pollOptionForeignKey: foreignKey({
      columns: [table.pollMessageId, table.optionId],
      foreignColumns: [chatPollOptions.pollMessageId, chatPollOptions.id],
      name: "chat_poll_votes_poll_option_fk",
    }).onDelete("cascade"),
    option: index("chat_poll_votes_option_idx").on(table.pollMessageId, table.optionId),
    voter: index("chat_poll_votes_voter_idx").on(table.voterUserId),
  }),
);

export const chatSyncEvents = pgTable(
  "chat_sync_events",
  {
    seq: bigserial("seq", { mode: "bigint" }).primaryKey(),
    teamId: text("team_id").notNull().references(() => teams.id, { onDelete: "cascade" }),
    protocolVersion: integer("protocol_version").notNull().default(1),
    eventType: text("event_type").notNull(),
    objectType: text("object_type").notNull(),
    objectId: text("object_id").notNull(),
    channelId: text("channel_id").notNull(),
    actorUserId: uuid("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    occurredAt: timestamp("occurred_at", { mode: "string", withTimezone: true }).notNull(),
    metadataJson: jsonb("metadata_json").$type<Record<string, boolean | number | string | null>>().notNull().default({}),
  },
  (table) => ({
    teamSeq: index("chat_sync_events_team_seq_idx").on(table.teamId, table.seq),
    teamOccurred: index("chat_sync_events_team_occurred_idx").on(table.teamId, table.occurredAt),
    channelSeq: index("chat_sync_events_channel_seq_idx").on(table.channelId, table.seq),
  }),
);

export const chatPushDeliveries = pgTable(
  "chat_push_deliveries",
  {
    id: text("id").primaryKey(),
    messageId: text("message_id").notNull().references(() => chatMessages.id, { onDelete: "cascade" }),
    teamId: text("team_id").notNull().references(() => teams.id, { onDelete: "cascade" }),
    channelId: text("channel_id").notNull().references(() => chatChannels.id, { onDelete: "cascade" }),
    recipientUserId: uuid("recipient_user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("pending"),
    outcome: text("outcome"),
    attempts: integer("attempts").notNull().default(0),
    targetCount: integer("target_count").notNull().default(0),
    successCount: integer("success_count").notNull().default(0),
    failureCount: integer("failure_count").notNull().default(0),
    lastError: text("last_error"),
    nextAttemptAt: timestamp("next_attempt_at", { mode: "string", withTimezone: true }),
    leaseExpiresAt: timestamp("lease_expires_at", { mode: "string", withTimezone: true }),
    completedAt: timestamp("completed_at", { mode: "string", withTimezone: true }),
    createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { mode: "string", withTimezone: true }).notNull(),
  },
  (table) => ({
    messageRecipient: uniqueIndex("chat_push_deliveries_message_recipient_unique")
      .on(table.messageId, table.recipientUserId),
    retry: index("chat_push_deliveries_retry_idx")
      .on(table.status, table.nextAttemptAt, table.leaseExpiresAt, table.createdAt),
  }),
);

export const chatMessageReactions = pgTable(
  "chat_message_reactions",
  {
    messageId: text("message_id")
      .notNull()
      .references(() => chatMessages.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    emojiName: text("emoji_name").notNull(),
    createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.messageId, table.userId, table.emojiName] }),
    user: index("chat_message_reactions_user_idx").on(table.userId),
  }),
);

export const chatMessageAckRequests = pgTable(
  "chat_message_ack_requests",
  {
    messageId: text("message_id")
      .primaryKey()
      .references(() => chatMessages.id, { onDelete: "cascade" }),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    channelId: text("channel_id")
      .notNull()
      .references(() => chatChannels.id, { onDelete: "cascade" }),
    requestedByUserId: uuid("requested_by_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    requestedAt: timestamp("requested_at", { mode: "string", withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { mode: "string", withTimezone: true }).notNull(),
  },
  (table) => ({
    teamChannel: index("chat_message_ack_requests_team_channel_idx").on(table.teamId, table.channelId, table.requestedAt),
  }),
);

export const chatMessageAckRecipients = pgTable(
  "chat_message_ack_recipients",
  {
    messageId: text("message_id")
      .notNull()
      .references(() => chatMessageAckRequests.messageId, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    assignedAt: timestamp("assigned_at", { mode: "string", withTimezone: true }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.messageId, table.userId] }),
    user: index("chat_message_ack_recipients_user_idx").on(table.userId),
  }),
);

export const chatMessagePins = pgTable(
  "chat_message_pins",
  {
    messageId: text("message_id")
      .notNull()
      .references(() => chatMessages.id, { onDelete: "cascade" }),
    channelId: text("channel_id")
      .notNull()
      .references(() => chatChannels.id, { onDelete: "cascade" }),
    pinnedBy: uuid("pinned_by")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    pinnedAt: timestamp("pinned_at", { mode: "string", withTimezone: true }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.messageId] }),
    channelPinnedAt: index("chat_message_pins_channel_pinned_at_idx").on(table.channelId, table.pinnedAt),
    pinnedBy: index("chat_message_pins_pinned_by_idx").on(table.pinnedBy),
  }),
);

export const chatMessageSaves = pgTable(
  "chat_message_saves",
  {
    messageId: text("message_id")
      .notNull()
      .references(() => chatMessages.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    savedAt: timestamp("saved_at", { mode: "string", withTimezone: true }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.messageId, table.userId] }),
    userSavedAt: index("chat_message_saves_user_saved_at_idx").on(table.userId, table.savedAt),
  }),
);

export const chatThreadFollows = pgTable(
  "chat_thread_follows",
  {
    rootMessageId: text("root_message_id")
      .notNull()
      .references(() => chatMessages.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    following: boolean("following").notNull().default(true),
    lastViewedAt: timestamp("last_viewed_at", { mode: "string", withTimezone: true }),
    updatedAt: timestamp("updated_at", { mode: "string", withTimezone: true }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.rootMessageId, table.userId] }),
    user: index("chat_thread_follows_user_idx").on(table.userId),
  }),
);

export const chatAttachments = pgTable(
  "chat_attachments",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    channelId: text("channel_id")
      .notNull()
      .references(() => chatChannels.id, { onDelete: "cascade" }),
    messageId: text("message_id").references(() => chatMessages.id, { onDelete: "cascade" }),
    objectKey: text("object_key").notNull(),
    fileName: text("file_name").notNull(),
    mimeType: text("mime_type").notNull(),
    fileSize: integer("file_size").notNull(),
    width: integer("width"),
    height: integer("height"),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
    attachedAt: timestamp("attached_at", { mode: "string", withTimezone: true }),
    expiresAt: timestamp("expires_at", { mode: "string", withTimezone: true }).notNull(),
  },
  (table) => ({
    message: index("chat_attachments_message_idx").on(table.messageId),
    pendingByCreator: index("chat_attachments_pending_creator_idx").on(table.createdBy, table.channelId, table.expiresAt),
    teamChannel: index("chat_attachments_team_channel_idx").on(table.teamId, table.channelId),
  }),
);
