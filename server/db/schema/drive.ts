import { sql } from "drizzle-orm";
import { bigint, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import {
  driveContextTypeEnum,
  driveNodeEventActionEnum,
  driveNodeTypeEnum,
  drivePreviewKindEnum,
} from "./enums";
import { teams, users } from "./usersAndTeams";

export const driveNodes = pgTable(
  "drive_nodes",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    parentId: text("parent_id"),
    audienceId: text("audience_id"),
    nodeType: driveNodeTypeEnum("node_type").notNull(),
    name: text("name").notNull(),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    updatedBy: uuid("updated_by").references(() => users.id, { onDelete: "set null" }),
    deletedBy: uuid("deleted_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { mode: "string", withTimezone: true }).notNull(),
    deletedAt: timestamp("deleted_at", { mode: "string", withTimezone: true }),
  },
  (table) => ({
    teamParent: index("drive_nodes_team_parent_idx").on(table.teamId, table.parentId),
  }),
);

export const driveFiles = pgTable(
  "drive_files",
  {
    id: text("id").primaryKey(),
    nodeId: text("node_id")
      .notNull()
      .references(() => driveNodes.id, { onDelete: "cascade" }),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    objectKey: text("object_key").notNull(),
    fileName: text("file_name").notNull(),
    mimeType: text("mime_type").notNull(),
    fileSize: bigint("file_size", { mode: "number" }).notNull(),
    previewKind: drivePreviewKindEnum("preview_kind").notNull().default("download"),
    previewObjectKey: text("preview_object_key"),
    previewMimeType: text("preview_mime_type"),
    previewFileSize: bigint("preview_file_size", { mode: "number" }),
    previewGeneratedAt: timestamp("preview_generated_at", { mode: "string", withTimezone: true }),
    previewError: text("preview_error"),
    width: integer("width"),
    height: integer("height"),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
  },
  (table) => ({
    nodeUnique: uniqueIndex("drive_files_node_unique").on(table.nodeId),
    teamCreated: index("drive_files_team_created_idx").on(table.teamId, table.createdAt),
  }),
);

export const driveFileVersions = pgTable(
  "drive_file_versions",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    fileId: text("file_id")
      .notNull()
      .references(() => driveFiles.id, { onDelete: "cascade" }),
    nodeId: text("node_id")
      .notNull()
      .references(() => driveNodes.id, { onDelete: "cascade" }),
    versionNumber: integer("version_number").notNull(),
    objectKey: text("object_key").notNull(),
    fileName: text("file_name").notNull(),
    mimeType: text("mime_type").notNull(),
    fileSize: bigint("file_size", { mode: "number" }).notNull(),
    previewKind: drivePreviewKindEnum("preview_kind").notNull().default("download"),
    previewObjectKey: text("preview_object_key"),
    previewMimeType: text("preview_mime_type"),
    previewFileSize: bigint("preview_file_size", { mode: "number" }),
    previewGeneratedAt: timestamp("preview_generated_at", { mode: "string", withTimezone: true }),
    previewError: text("preview_error"),
    width: integer("width"),
    height: integer("height"),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
  },
  (table) => ({
    fileVersionUnique: uniqueIndex("drive_file_versions_file_version_unique").on(table.fileId, table.versionNumber),
    teamFileCreated: index("drive_file_versions_team_file_created_idx").on(table.teamId, table.fileId, table.createdAt),
  }),
);

export const driveNodeEvents = pgTable(
  "drive_node_events",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    nodeId: text("node_id")
      .notNull()
      .references(() => driveNodes.id, { onDelete: "cascade" }),
    actorUserId: uuid("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    action: driveNodeEventActionEnum("action").notNull(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
  },
  (table) => ({
    teamCreated: index("drive_node_events_team_created_idx").on(table.teamId, table.createdAt),
    nodeCreated: index("drive_node_events_node_created_idx").on(table.nodeId, table.createdAt),
  }),
);

export const driveNodeContextLinks = pgTable(
  "drive_node_context_links",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    nodeId: text("node_id")
      .notNull()
      .references(() => driveNodes.id, { onDelete: "cascade" }),
    contextType: driveContextTypeEnum("context_type").notNull(),
    contextId: text("context_id").notNull(),
    label: text("label"),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { mode: "string", withTimezone: true }).notNull(),
  },
  (table) => ({
    nodeContextUnique: uniqueIndex("drive_node_context_links_node_context_unique").on(table.teamId, table.nodeId, table.contextType, table.contextId),
    contextLookup: index("drive_node_context_links_context_idx").on(table.teamId, table.contextType, table.contextId),
  }),
);
