import { index, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { commentStatusEnum, commentTargetTypeEnum } from "./enums";
import { teams, users } from "./usersAndTeams";

export const commentThreads = pgTable(
  "comment_threads",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    targetType: commentTargetTypeEnum("target_type").notNull(),
    targetId: text("target_id").notNull(),
    targetTitle: text("target_title").notNull(),
    status: commentStatusEnum("status").notNull().default("open"),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { mode: "string", withTimezone: true }).notNull(),
  },
  (table) => ({
    teamTarget: index("comment_threads_team_target_idx").on(table.teamId, table.targetType, table.targetId),
  }),
);

export const commentMessages = pgTable(
  "comment_messages",
  {
    id: text("id").primaryKey(),
    threadId: text("thread_id")
      .notNull()
      .references(() => commentThreads.id, { onDelete: "cascade" }),
    authorUserId: uuid("author_user_id")
      .notNull()
      .references(() => users.id),
    author: text("author").notNull(),
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
    parentMessageId: text("parent_message_id"),
    replyToMessageId: text("reply_to_message_id"),
    replyToAuthor: text("reply_to_author"),
    sortOrder: integer("sort_order").notNull().default(0),
  },
  (table) => ({
    threadCreated: index("comment_messages_thread_created_idx").on(table.threadId, table.createdAt, table.id),
  }),
);

export const commentAttachments = pgTable(
  "comment_attachments",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    targetType: commentTargetTypeEnum("target_type").notNull(),
    targetId: text("target_id").notNull(),
    messageId: text("message_id").references(() => commentMessages.id, { onDelete: "cascade" }),
    objectKey: text("object_key").notNull(),
    fileName: text("file_name").notNull(),
    mimeType: text("mime_type").notNull(),
    fileSize: integer("file_size").notNull(),
    width: integer("width"),
    height: integer("height"),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
    attachedAt: timestamp("attached_at", { mode: "string", withTimezone: true }),
    expiresAt: timestamp("expires_at", { mode: "string", withTimezone: true }).notNull(),
  },
  (table) => ({
    message: index("comment_attachments_message_idx").on(table.messageId),
    pendingByCreator: index("comment_attachments_pending_creator_idx").on(table.createdBy, table.targetType, table.targetId, table.expiresAt),
    teamTarget: index("comment_attachments_team_target_idx").on(table.teamId, table.targetType, table.targetId),
  }),
);
